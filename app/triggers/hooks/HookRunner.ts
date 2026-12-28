import { type ChildProcess, spawn } from 'node:child_process';
import log from '../../log/index.js';
import { buildHookCommandEnvironment } from '../../runtime/child-process-env.js';
import { isHooksExecutionEnabled } from './hook-flags.js';

const MAX_OUTPUT_BYTES = 10 * 1024; // 10 KB
const DEFAULT_TIMEOUT_MS = 60_000; // 1 minute
// How long a hook gets to exit after SIGTERM before its process group is SIGKILLed.
export const HOOK_KILL_GRACE_MS = 2_000;
const HOOKS_DISABLED_MESSAGE =
  'Lifecycle hooks are disabled. Set DD_HOOKS_ENABLED=true to enable execution.';
const INVALID_HOOK_COMMAND_MESSAGE =
  'Hook command contains unsupported shell syntax. Use a single command with arguments and optional $VAR expansions.';

let hasLoggedAllowlistWarning = false;

export function resetAllowlistWarningStateForTests() {
  hasLoggedAllowlistWarning = false;
}

interface HookRunnerOptions {
  timeout?: number;
  env?: Record<string, string>;
  label: string;
}

interface HookResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when nothing ran, so a zero exit code is not read as success. */
  skipped?: boolean;
}

type HookLogger = Pick<typeof log, 'info' | 'warn'>;

/**
 * Extract the first whitespace-delimited token from a hook command string.
 * This is the binary/command name that will be executed.
 */
function extractCommandToken(command: string): string {
  // trim() + split on whitespace always yields at least one element when called
  // after isAllowedHookCommand validation (which rejects empty/ws-only input).
  return command.trim().split(/\s+/)[0]!;
}

/**
 * Check whether a hook command is permitted by DD_HOOKS_ALLOWED_COMMANDS.
 *
 * - When DD_HOOKS_ALLOWED_COMMANDS is UNSET: all commands are permitted (logs
 *   a one-time warning recommending the allowlist).
 * - When DD_HOOKS_ALLOWED_COMMANDS is SET: the first token of the command must
 *   match an entry. For entries containing '/', an exact match is required.
 *   Entries without '/' authorize only an unqualified command token. This
 *   prevents an arbitrary path containing a lookalike basename from bypassing
 *   the allowlist; path-qualified commands require an exact path entry.
 *
 * Returns null if allowed, or an error message string if denied.
 */
function checkAllowedCommand(command: string, hookLog: HookLogger): string | null {
  const rawAllowlist = process.env.DD_HOOKS_ALLOWED_COMMANDS;

  if (rawAllowlist === undefined || rawAllowlist.trim() === '') {
    if (!hasLoggedAllowlistWarning) {
      hasLoggedAllowlistWarning = true;
      hookLog.warn(
        'DD_HOOKS_ALLOWED_COMMANDS is not set. Set it to a comma-separated list of allowed command names to restrict which binaries hook labels can invoke.',
      );
    }
    return null;
  }

  const allowedEntries = rawAllowlist
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);

  const firstToken = extractCommandToken(command);

  for (const entry of allowedEntries) {
    if (entry.includes('/')) {
      // Path entry: require exact match
      if (firstToken === entry) {
        return null;
      }
    } else {
      // Name entry: only an unqualified command token is allowed.
      if (firstToken === entry) {
        return null;
      }
    }
  }

  return `Hook command "${firstToken}" is not in DD_HOOKS_ALLOWED_COMMANDS allowlist`;
}

/**
 * Signal the hook's whole process group. The hook runs detached, so its pid is
 * also its group id and the signal reaches every descendant, not only `sh`. A
 * group that is already gone (ESRCH) is not an error; any other failure falls
 * back to signalling the shell itself.
 */
function signalHookGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) {
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      child.kill(signal);
    }
  }
}

function isHookWhitespace(character: string): boolean {
  return character === ' ' || character === '\t';
}

function isSafeHookCharacter(character: string): boolean {
  return /[A-Za-z0-9_./:@%+=,-]/.test(character);
}

function consumeVariableReference(command: string, start: number): number | undefined {
  const nextCharacter = command[start + 1];
  if (!nextCharacter) {
    return undefined;
  }

  if (/[A-Za-z_]/.test(nextCharacter)) {
    let index = start + 2;
    while (index < command.length && /[A-Za-z0-9_]/.test(command[index])) {
      index += 1;
    }
    return index;
  }

  if (nextCharacter !== '{' || !/[A-Za-z_]/.test(command[start + 2] ?? '')) {
    return undefined;
  }

  let index = start + 3;
  while (index < command.length && /[A-Za-z0-9_]/.test(command[index])) {
    index += 1;
  }

  return command[index] === '}' ? index + 1 : undefined;
}

function consumeSingleQuotedSegment(command: string, start: number): number | undefined {
  let index = start + 1;

  while (index < command.length) {
    const character = command[index];
    if (character === "'") {
      return index + 1;
    }
    index += 1;
  }

  return undefined;
}

function consumeDoubleQuotedSegment(command: string, start: number): number | undefined {
  let index = start + 1;

  while (index < command.length) {
    const character = command[index];
    if (character === '"') {
      return index + 1;
    }
    if (character === '\n' || character === '\r' || character === '\0' || character === '`') {
      return undefined;
    }
    if (character === '\\') {
      if (
        index + 1 >= command.length ||
        command[index + 1] === '\n' ||
        command[index + 1] === '\r'
      ) {
        return undefined;
      }
      index += 2;
      continue;
    }
    if (character === '$') {
      const nextIndex = consumeVariableReference(command, index);
      if (nextIndex === undefined) {
        return undefined;
      }
      index = nextIndex;
      continue;
    }
    index += 1;
  }

  return undefined;
}

function consumeHookSegment(command: string, start: number): number | undefined {
  const character = command[start];

  if (character === "'") {
    return consumeSingleQuotedSegment(command, start);
  }
  if (character === '"') {
    return consumeDoubleQuotedSegment(command, start);
  }
  if (character === '$') {
    return consumeVariableReference(command, start);
  }
  if (!isSafeHookCharacter(character)) {
    return undefined;
  }

  let index = start + 1;
  while (index < command.length && isSafeHookCharacter(command[index])) {
    index += 1;
  }
  return index;
}

function isAllowedHookCommand(command: string): boolean {
  if (/[\r\n\0]/.test(command)) {
    return false;
  }

  const trimmedCommand = command.trim();
  if (trimmedCommand.length === 0) {
    return false;
  }

  let index = 0;
  let sawToken = false;

  while (index < trimmedCommand.length) {
    while (index < trimmedCommand.length && isHookWhitespace(trimmedCommand[index])) {
      index += 1;
    }

    sawToken = true;

    while (index < trimmedCommand.length && !isHookWhitespace(trimmedCommand[index])) {
      const nextIndex = consumeHookSegment(trimmedCommand, index);
      if (nextIndex === undefined || nextIndex === index) {
        return false;
      }
      index = nextIndex;
    }
  }

  return sawToken;
}

function logHookResult(
  hookLog: HookLogger,
  label: string,
  timeout: number,
  result: HookResult,
): void {
  if (result.timedOut) {
    hookLog.warn(`Hook ${label} timed out after ${timeout}ms`);
    return;
  }

  if (result.exitCode === 0) {
    hookLog.info(`Hook ${label} completed successfully`);
    return;
  }

  hookLog.warn(`Hook ${label} failed with exit code ${result.exitCode}: ${result.stderr}`);
}

/**
 * Run a shell command as a lifecycle hook.
 *
 * Hook commands are restricted to a single command invocation with arguments,
 * quoted strings, and simple $VAR expansions before being executed via
 * `/bin/sh -c`.
 *
 * The hook runs in its own process group. Past its timeout the whole group gets
 * SIGTERM, and SIGKILL once HOOK_KILL_GRACE_MS has gone by, so a hook that
 * ignores SIGTERM or leaves a descendant holding its output pipes can't stall
 * the update. Output past MAX_OUTPUT_BYTES per stream stops the hook the same
 * way.
 */
export async function runHook(command: string, options: HookRunnerOptions): Promise<HookResult> {
  const hookLog: HookLogger = log.child({ hook: options.label });
  if (!isHooksExecutionEnabled()) {
    hookLog.info(`Skipping ${options.label} hook because DD_HOOKS_ENABLED is not true`);
    return {
      exitCode: 0,
      stdout: '',
      stderr: HOOKS_DISABLED_MESSAGE,
      timedOut: false,
      skipped: true,
    };
  }

  const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;

  if (!isAllowedHookCommand(command)) {
    const result = {
      exitCode: 1,
      stdout: '',
      stderr: INVALID_HOOK_COMMAND_MESSAGE,
      timedOut: false,
    };
    logHookResult(hookLog, options.label, timeout, result);
    return result;
  }

  const allowlistError = checkAllowedCommand(command, hookLog);
  if (allowlistError !== null) {
    const result = {
      exitCode: 1,
      stdout: '',
      stderr: allowlistError,
      timedOut: false,
    };
    logHookResult(hookLog, options.label, timeout, result);
    return result;
  }

  hookLog.info(`Running ${options.label} hook`);

  return new Promise<HookResult>((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], {
      env: buildHookCommandEnvironment(options.env),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let stopping = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    const settle = (exitCode: number) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(graceTimer);
      const result: HookResult = {
        exitCode: timedOut || overflowed ? 1 : exitCode,
        stdout,
        stderr,
        timedOut,
      };
      logHookResult(hookLog, options.label, timeout, result);
      resolve(result);
    };

    const stop = () => {
      if (stopping) {
        return;
      }
      stopping = true;
      signalHookGroup(child, 'SIGTERM');
      graceTimer = setTimeout(() => {
        signalHookGroup(child, 'SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
        settle(1);
      }, HOOK_KILL_GRACE_MS);
    };

    const capture = (
      stream: NodeJS.ReadableStream,
      read: () => string,
      write: (v: string) => void,
    ) => {
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        const next = read() + chunk;
        write(next.slice(0, MAX_OUTPUT_BYTES));
        if (next.length > MAX_OUTPUT_BYTES) {
          overflowed = true;
          stop();
        }
      });
    };
    capture(
      child.stdout,
      () => stdout,
      (value) => (stdout = value),
    );
    capture(
      child.stderr,
      () => stderr,
      (value) => (stderr = value),
    );

    child.on('error', () => settle(1));
    child.on('close', (code) => settle(code ?? 1));

    if (timeout > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeout);
    }
  });
}
