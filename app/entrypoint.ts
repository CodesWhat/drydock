import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Node entrypoint for the shell-less `:hardened` image, the counterpart of
 * `Docker.entrypoint.sh`. Nothing in the default runtime imports it.
 *
 * The hardened image starts as UID 1000, so there is no privilege drop:
 * Docker applies `group_add` directly, and the `/etc/group` surgery and
 * `su-exec` of the shell entrypoint have no equivalent here. A drop done
 * through `child_process.spawn({ uid, gid })` would lose the supplementary
 * groups (BUG-1440), which is why nothing here spawns anything.
 *
 * Every check is a small pure function over injected deps, so the tests never
 * touch the real filesystem, environment or process identity.
 */

type Env = Record<string, string | undefined>;

/** Same default as `Docker.entrypoint.sh` and the watcher schema. */
export const DEFAULT_DOCKER_SOCKET_PATH = '/var/run/docker.sock';

/** Same default as `Docker.entrypoint.sh` (`DD_STORE_PATH`, else `/store`). */
export const DEFAULT_STORE_PATH = '/store';

export const SHELL_PATH = '/bin/sh';

/** `Docker.entrypoint.sh` runs `umask 077` before anything else. */
export const ENTRYPOINT_UMASK = 0o077;

export interface EntrypointFs {
  statSync(
    path: string,
    options: { throwIfNoEntry: false },
  ): { gid: number; uid: number; isDirectory(): boolean } | undefined;
  accessSync(path: string, mode: number): void;
  existsSync(path: string): boolean;
}

export interface EntrypointDeps {
  env: Env;
  fs: EntrypointFs;
  getuid(): number;
  getgid(): number;
  umask(mask: number): unknown;
  stderr(message: string): void;
  setExitCode(code: number): void;
  importApp(): Promise<unknown>;
  /** Arguments after `node dist/entrypoint.js`: the image's CMD, if any. */
  argv: string[];
  cwd(): string;
  /** The directory this file runs from; the only place a delegated script may live. */
  distDir: string;
  setScriptArgv(script: string, args: string[]): void;
  importScript(script: string): Promise<unknown>;
}

export interface DelegatedScript {
  script: string;
  args: string[];
}

export interface RootGuardResult {
  failure?: string;
  warning?: string;
}

const BREAK_GLASS_HELP = `Recommended fix (secure): use a Docker socket proxy and run Drydock as non-root.
Break-glass override (less secure): set BOTH:
  - DD_RUN_AS_ROOT=true
  - DD_ALLOW_INSECURE_ROOT=true`;

/**
 * Same semantics as the root branch of `Docker.entrypoint.sh`: root is only
 * allowed with both flags set to exactly `true`. The shell script drops to
 * `node` when `DD_RUN_AS_ROOT` is unset; the hardened image has no drop, so
 * that case is a refusal here.
 */
export function checkRootGuard(uid: number, env: Env): RootGuardResult {
  if (uid !== 0) {
    return {};
  }
  if (env.DD_RUN_AS_ROOT !== 'true') {
    return {
      failure: `Refusing implicit root mode: the hardened image has no privilege drop, so it must start as a non-root user.\n\n${BREAK_GLASS_HELP}`,
    };
  }
  if (env.DD_ALLOW_INSECURE_ROOT !== 'true') {
    return {
      failure: `Refusing to run Drydock in root mode without explicit break-glass acknowledgment.\n\n${BREAK_GLASS_HELP}`,
    };
  }
  return {
    warning: 'WARNING: insecure root mode enabled (DD_RUN_AS_ROOT + DD_ALLOW_INSECURE_ROOT)',
  };
}

/**
 * Local Docker socket paths the configured watchers will use. A watcher with a
 * `host` talks TCP and has no socket to check. With no watcher configured the
 * default local watcher uses the default socket. `DD_ENTRYPOINT_DOCKER_SOCK`
 * overrides the default path, as it does in the shell entrypoint.
 */
export function collectDockerSockets(env: Env): string[] {
  const defaultSocket = env.DD_ENTRYPOINT_DOCKER_SOCK || DEFAULT_DOCKER_SOCKET_PATH;
  const watchers = new Map<string, { socket?: string; host?: string }>();
  for (const [key, value] of Object.entries(env)) {
    const match = /^DD_WATCHER_(.+)_(SOCKET|HOST)$/i.exec(key);
    if (!match) {
      continue;
    }
    const name = match[1].toLowerCase();
    const entry = watchers.get(name) ?? {};
    entry[match[2].toLowerCase() as 'socket' | 'host'] = value;
    watchers.set(name, entry);
  }
  if (watchers.size === 0) {
    return [defaultSocket];
  }
  const sockets = new Set<string>();
  for (const { socket, host } of watchers.values()) {
    if (host) {
      continue;
    }
    sockets.add(socket || defaultSocket);
  }
  return [...sockets];
}

/**
 * Fails when a configured socket exists but this process can't read and write
 * it, and names the `group_add` entry that fixes it. A missing socket is not
 * this check's business (the watcher reports that itself).
 */
export function checkDockerSockets(
  sockets: string[],
  deps: Pick<EntrypointDeps, 'fs' | 'getuid' | 'getgid'>,
): string | undefined {
  for (const socketPath of sockets) {
    const stats = deps.fs.statSync(socketPath, { throwIfNoEntry: false });
    if (!stats) {
      continue;
    }
    try {
      deps.fs.accessSync(socketPath, fs.constants.R_OK | fs.constants.W_OK);
    } catch {
      return `Drydock can't read and write the Docker socket at ${socketPath} as uid ${deps.getuid()} (gid ${deps.getgid()}). The socket is owned by gid ${stats.gid}.

Fix (secure): add the socket's group to the container:
  group_add: ["${stats.gid}"]
or put a Docker socket proxy such as sockguard in front of the socket and point the watcher at it with DD_WATCHER_<name>_HOST.`;
    }
  }
  return undefined;
}

/** Env settings that make Drydock run `/bin/sh -c` for the operator. */
export function findShellFeatures(env: Env): string[] {
  const features: string[] = [];
  if (env.DD_HOOKS_ENABLED?.trim().toLowerCase() === 'true') {
    features.push('lifecycle hooks (DD_HOOKS_ENABLED=true)');
  }
  const commandKeys = Object.keys(env).filter((key) => /^DD_ACTION_COMMAND_/i.test(key));
  if (commandKeys.length > 0) {
    features.push(`the command action (${commandKeys[0]})`);
  }
  return features;
}

/** Hooks and the command action run through `/bin/sh -c`, which this image lacks. */
export function checkShellDependencies(
  env: Env,
  deps: Pick<EntrypointDeps, 'fs'>,
): string | undefined {
  const features = findShellFeatures(env);
  if (features.length === 0 || deps.fs.existsSync(SHELL_PATH)) {
    return undefined;
  }
  return `This image has no ${SHELL_PATH}, but ${features.join(' and ')} need${features.length === 1 ? 's' : ''} a shell to run.

Use the default (non-hardened) Drydock image for hooks and the command action, or remove that configuration.`;
}

/**
 * Same condition as the shell entrypoint's `[ -d "$STORE_DIR" ] && [ ! -w
 * "$STORE_DIR" ]`: a store folder that exists but isn't writable fails early
 * with a readable message instead of SQLite's bare "unable to open database
 * file". A missing folder is fine, the app creates it.
 */
export function checkStoreDirectory(
  env: Env,
  deps: Pick<EntrypointDeps, 'fs' | 'getuid' | 'getgid'>,
): string | undefined {
  const storeDir = env.DD_STORE_PATH || DEFAULT_STORE_PATH;
  if (!deps.fs.statSync(storeDir, { throwIfNoEntry: false })?.isDirectory()) {
    return undefined;
  }
  try {
    deps.fs.accessSync(storeDir, fs.constants.W_OK);
  } catch {
    const uid = deps.getuid();
    const gid = deps.getgid();
    return `Drydock can't write to the store folder ${storeDir} as uid ${uid} (gid ${gid}).

Fix: make the host folder mounted at ${storeDir} writable by that user, e.g.
  chown -R ${uid}:${gid} <host path>`;
  }
  return undefined;
}

/** Runs every startup check, in order. Returns the refusal message, if any. */
export function runPreflight(deps: EntrypointDeps): string | undefined {
  const root = checkRootGuard(deps.getuid(), deps.env);
  if (root.failure) {
    return root.failure;
  }
  if (root.warning) {
    deps.stderr(root.warning);
  }
  return (
    checkStoreDirectory(deps.env, deps) ??
    checkDockerSockets(collectDockerSockets(deps.env), deps) ??
    checkShellDependencies(deps.env, deps)
  );
}

function isInside(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  return relative !== '' && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative);
}

/**
 * The hardened ENTRYPOINT is `tini -g -- node dist/entrypoint.js`, so a container
 * command lands here as arguments. The self-update helper is created with the
 * command `node dist/triggers/.../self-update-controller-entrypoint.js`, which
 * arrives as `['node', '<script>']`: run the guards, then run that script in
 * place of Drydock. Nothing is spawned, so the supplementary groups survive.
 *
 * Only scripts under dist/ are allowed, so the entrypoint can't be turned into
 * a way to run arbitrary files. Returns undefined when there is nothing to
 * delegate (the normal start), or the refusal message.
 */
export function resolveDelegatedScript(
  argv: string[],
  deps: Pick<EntrypointDeps, 'cwd' | 'distDir' | 'fs'>,
): DelegatedScript | { failure: string } | undefined {
  if (argv.length === 0) {
    return undefined;
  }
  const command = path.basename(argv[0]) === 'node' ? argv.slice(1) : argv;
  if (command.length === 0) {
    return {
      failure: `Refusing to start: "${argv[0]}" was given but no script was given.\n\nThe hardened image only runs scripts under ${deps.distDir}.`,
    };
  }
  const [script, ...args] = command;
  const resolved = path.resolve(deps.cwd(), script);
  if (!isInside(deps.distDir, resolved)) {
    return {
      failure: `Refusing to run ${script}: the hardened image only runs scripts under ${deps.distDir}.\n\nUse the default (non-hardened) Drydock image to run other commands.`,
    };
  }
  if (!deps.fs.existsSync(resolved)) {
    return { failure: `Refusing to run ${script}: ${resolved} does not exist.` };
  }
  return { script: resolved, args };
}

function createDefaultDeps(): EntrypointDeps {
  return {
    env: process.env,
    fs,
    getuid: () => process.getuid(),
    getgid: () => process.getgid(),
    umask: (mask) => process.umask(mask),
    stderr: (message) => {
      process.stderr.write(`${message}\n`);
    },
    // Set rather than process.exit(1): exit right after a stderr write can
    // truncate the message on a pipe, and nothing here keeps the loop alive.
    setExitCode: (code) => {
      process.exitCode = code;
    },
    importApp: () => import('./index.js'),
    argv: process.argv.slice(2),
    cwd: () => process.cwd(),
    distDir: path.dirname(fileURLToPath(import.meta.url)),
    setScriptArgv: (script, args) => {
      process.argv = [process.argv[0], script, ...args];
    },
    importScript: (script) => import(pathToFileURL(script).href),
  };
}

export async function main(overrides: Partial<EntrypointDeps> = {}): Promise<void> {
  const deps: EntrypointDeps = { ...createDefaultDeps(), ...overrides };
  deps.umask(ENTRYPOINT_UMASK);
  const failure = runPreflight(deps);
  if (failure) {
    deps.stderr(failure);
    deps.setExitCode(1);
    return;
  }
  const delegated = resolveDelegatedScript(deps.argv, deps);
  if (delegated === undefined) {
    await deps.importApp();
    return;
  }
  if ('failure' in delegated) {
    deps.stderr(delegated.failure);
    deps.setExitCode(1);
    return;
  }
  deps.setScriptArgv(delegated.script, delegated.args);
  await deps.importScript(delegated.script);
}

/** True when this module is the process entry (`node dist/entrypoint.js`). */
export function isEntrypoint(moduleUrl: string, argv1: string | undefined): boolean {
  return argv1 !== undefined && pathToFileURL(path.resolve(argv1)).href === moduleUrl;
}

if (isEntrypoint(import.meta.url, process.argv[1])) {
  await main();
}
