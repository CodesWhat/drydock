import type { Request, Response } from 'express';
import express from 'express';
import rateLimit from 'express-rate-limit';
import nocache from 'nocache';
import setValue from 'set-value';
import {
  getActionEditSnapshot,
  getNotificationTriggerEditSnapshot,
  getWatcherEditSnapshot,
  writeActionEdits,
  writeNotificationTriggerEdits,
  writeWatcherEdits,
} from '../configuration/file/editor.js';
import { flattenConfigTree } from '../configuration/file/flatten.js';
import { getConfigFileInfo } from '../configuration/file/layer.js';
import { reloadConfiguration } from '../configuration/file/reload.js';
import {
  type ConfigWriteOutcome,
  writeConfigurationSection as writeConfigurationSectionToFile,
} from '../configuration/file/write.js';
import { configFileSources, ddEnvVars, getServerConfiguration } from '../configuration/index.js';
import { redactConfigurationTree } from '../debug/redact.js';
import log from '../log/index.js';
import { getErrorMessage } from '../util/error.js';
import { refuseAnonymousEnrollment } from './anonymous-enrollment.js';
import { recordAuditEvent } from './audit-events.js';
import { patchWatcherImages, readWatcherImages } from './config-images.js';
import { validateCandidateConfiguration } from './config-validate.js';
import { API_ERROR_CODES, defaultErrorCodeForStatus } from './error-codes.js';
import { sendErrorResponse, sendRateLimitResponse } from './error-response.js';
import type { PrincipalCarrier } from './principal.js';
import {
  createAuthenticatedRouteRateLimitKeyGenerator,
  isIdentityAwareRateLimitKeyingEnabled,
} from './rate-limit-key.js';
import { refuseRecoveryAssuranceSession } from './recovery-assurance.js';
import { SESSION_ONLY, scoped } from './route-scopes.js';

/**
 * `GET /api/v1/config` — the effective, redacted configuration
 * (roadmap 7.1 slice 4, spec-7.1-config-file.md section 4). This is a read
 * of already-computed module state: `ddEnvVars` and `configFileSources` are
 * populated once at boot (`configuration/index.ts`), and
 * `getConfigFileInfo()` is populated once at boot
 * (`configuration/file/layer.ts`). Nothing here does its own filesystem I/O,
 * at import time or at request time.
 *
 * `SESSION_ONLY`, not `read`: this is an environment reveal in the same
 * category as the debug dump and the container env reveal
 * (`route-scopes.ts`'s `SESSION_ONLY` doc comment), so an API key — even one
 * holding `admin` — never reaches it.
 */

const router = express.Router();

interface ConfigFileField {
  present: boolean;
  path?: string;
  modifiedAt?: string;
}

interface EffectiveConfigurationResponse {
  file: ConfigFileField;
  sections: Record<string, Record<string, unknown>>;
  sources: Record<string, string>;
  // Always empty in this slice — populated once reload lands (roadmap 7.1
  // slice 6), which is the first slice that can tell a reloadable section
  // change from one that needs a restart.
  restartRequired: string[];
}

function buildFileField(): ConfigFileField {
  const info = getConfigFileInfo();
  if (!info) {
    return { present: false };
  }
  return { present: true, path: info.path, modifiedAt: info.modifiedAt };
}

const DD_ENV_KEY_PREFIX = 'DD_';
const AUTH_SECTION = 'auth';
// The env keys a write would produce that run a program or steer one: a command
// action (`DD_ACTION_COMMAND_<NAME>_CMD`, a `/bin/sh -c` run as drydock; the
// trigger loader also registers it from the `notification` namespace, so
// `DD_NOTIFICATION_COMMAND_<NAME>_CMD` is the same program), a
// scanner `command` (`DD_SECURITY_<PROVIDER>_COMMAND`, an exec path) and scanner
// `args` (`DD_SECURITY_<PROVIDER>_ARGS`, extra flags that can make the scanner
// write a file such as drydock.yml with `--template` or `-o`). Matched on the
// flattened key, not the body's spelling, so `Command`, `command_x` and a
// `_file` marker land on the same pattern the writer's own flattening does.
const COMMAND_EXECUTION_ENV_KEYS = [
  /^DD_(ACTION|NOTIFICATION)_COMMAND(_|$)/,
  /^DD_SECURITY_(.+_)?COMMAND(_|$)/,
  /^DD_SECURITY_(.+_)?ARGS(_|$)/,
];

/**
 * The inverse of `file/flatten.ts`'s `toEnvKey`: every underscore-delimited
 * segment after the `DD_` prefix becomes one nesting level, lowercased. The
 * first segment is the section name.
 */
function ddEnvKeyToSegments(envKey: string): string[] {
  return envKey
    .slice(DD_ENV_KEY_PREFIX.length)
    .split('_')
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.toLowerCase());
}

/**
 * Every section this endpoint can report, derived from `ddEnvVars` itself
 * rather than a hardcoded list of the components this codebase happens to
 * have routers for today. A key groups under its first segment
 * (`DD_AUTH_BASIC_JOHN_HASH` → `auth`; `DD_STORE_PATH` → `store`;
 * `DD_SERVER_PORT` → `server`), with every remaining segment
 * building one more level of nesting the same way for every section — no
 * per-kind builder, so nothing that reaches drydock only as a `DD_*`
 * variable (auth, agent, store, log, ui, security, hooks, webhooks, ...) can
 * silently vanish from the response the way a fixed five-name list would
 * drop it. A key with no segment past the section name (there is
 * currently exactly one, `DD_VERSION`) is skipped: it names a root-level
 * scalar, not a section, and this endpoint's contract is "sections", not
 * "everything at any depth".
 *
 * Redaction is the same key-name-substring rule for every section
 * (`redactConfigurationTree`, `app/debug/redact.ts`) rather than each
 * component's own `maskConfiguration()` allowlist — a generic, prefix-only
 * derivation has no component object to ask, and a single denylist applied
 * uniformly is the only rule that can cover a section (`auth`, `log`, ...)
 * nothing else in this codebase already knows how to mask.
 */
function buildSections(): Record<string, Record<string, unknown>> {
  const sections: Record<string, Record<string, unknown>> = {};

  for (const [envKey, value] of Object.entries(redactConfigurationTree(ddEnvVars))) {
    if (value === undefined || !envKey.toUpperCase().startsWith(DD_ENV_KEY_PREFIX)) {
      continue;
    }
    const segments = ddEnvKeyToSegments(envKey);
    // Fewer than two segments means no key past the section name (or, in
    // principle, no segments at all) — see this function's doc comment.
    if (segments.length < 2) {
      continue;
    }
    const [section, ...rest] = segments;
    sections[section] ??= {};
    setValue(sections[section], rest.join('.'), value);
  }

  for (const sectionName of Object.keys(sections)) {
    sections[sectionName] = redactConfigurationTree(sections[sectionName]);
  }

  return sections;
}

/**
 * Build the whole `GET /api/v1/config` payload. The disjointness test
 * (spec-7.1-config-file.md section 3: the set of section keys this can
 * report must never intersect the settings store's own keys) exercises this
 * through the real HTTP handler rather than calling it directly.
 */
function buildEffectiveConfigurationResponse(): EffectiveConfigurationResponse {
  return {
    file: buildFileField(),
    sections: buildSections(),
    sources: { ...configFileSources },
    restartRequired: [],
  };
}

function getEffectiveConfiguration(_req: Request, res: Response): void {
  try {
    const response = buildEffectiveConfigurationResponse();
    // Audited before the body is sent, matching debug.ts's ordering
    // rationale: an audit failure has to become the 500 below, and writing
    // after send() would throw ERR_HTTP_HEADERS_SENT.
    recordAuditEvent({
      action: 'config-read',
      containerName: 'diagnostics',
      status: 'info',
      details: 'Read the effective configuration',
    });
    res.status(200).json(response);
  } catch {
    sendErrorResponse(res, 500, 'Unable to build the effective configuration');
  }
}

function getConfigurationSection(req: Request<{ section: string }>, res: Response): void {
  try {
    const response = buildEffectiveConfigurationResponse();
    const section = response.sections[req.params.section];
    if (section === undefined) {
      sendErrorResponse(res, 404, 'Unknown configuration section');
      return;
    }
    recordAuditEvent({
      action: 'config-read',
      containerName: 'diagnostics',
      status: 'info',
      details: `Read the "${req.params.section}" configuration section`,
    });
    res.status(200).json(section);
  } catch {
    sendErrorResponse(res, 500, 'Unable to build the effective configuration');
  }
}

/**
 * `POST /api/v1/config/reload` — re-read `drydock.yml` and reconcile
 * registered components by difference (roadmap 7.1 slice 6,
 * spec-7.1-config-file.md section 4.1). The engine
 * (`configuration/file/reload.ts`'s `reloadConfiguration`) owns every I/O
 * and mutation step; this handler's only job is the HTTP/audit wrapping
 * every other route in this file already follows — always `200` with an
 * outcome field in the body (`applied`), matching `/validate`'s
 * `valid`/errors shape, rather than a 4xx/5xx for "the candidate didn't
 * validate", which is an expected, well-formed outcome, not a request error.
 */
function summarizeReconcile(
  reconcile: Awaited<ReturnType<typeof reloadConfiguration>>['reconcile'],
) {
  if (!reconcile) {
    return undefined;
  }
  return {
    added: reconcile.added.length,
    changed: reconcile.changed.length,
    removed: reconcile.removed.length,
    unchanged: reconcile.unchanged.length,
    errors: reconcile.errors.length,
  };
}

// `reconcileSummary` is only ever undefined when `result.applied` is false
// (`reloadConfiguration`'s own contract: `reconcile` is set iff the reload
// applied), so the applied branch below can read it directly rather than
// guard against a case the type system can't rule out but the contract
// already does.
function describeReload(
  result: Awaited<ReturnType<typeof reloadConfiguration>>,
  reconcileSummary: ReturnType<typeof summarizeReconcile>,
): string {
  if (!result.applied) {
    return `Reloaded configuration: refused (${result.errors.length} error(s))`;
  }
  const summary = reconcileSummary as NonNullable<typeof reconcileSummary>;
  const orphanedRuleCount = result.orphanedRules?.length ?? 0;
  return (
    `Reloaded configuration: applied (added ${summary.added}, ` +
    `changed ${summary.changed}, removed ${summary.removed}, ` +
    `unchanged ${summary.unchanged}, errors ${summary.errors}, ` +
    `orphaned notification rule references ${orphanedRuleCount})`
  );
}

async function reloadEffectiveConfiguration(_req: Request, res: Response): Promise<void> {
  try {
    const result = await reloadConfiguration();
    const reconcileSummary = summarizeReconcile(result.reconcile);
    const details = describeReload(result, reconcileSummary);
    recordAuditEvent({
      action: 'config-reloaded',
      containerName: 'diagnostics',
      status: result.applied ? 'info' : 'error',
      details,
    });
    res.status(200).json({
      applied: result.applied,
      errors: result.errors,
      diff: result.diff,
      reconcile: reconcileSummary,
      orphanedRules: result.orphanedRules,
    });
  } catch {
    sendErrorResponse(res, 500, 'Unable to reload the configuration');
  }
}

/**
 * `PUT /api/v1/config/:section` — write a configuration section through the
 * file (roadmap 7.1 slice 7, spec-7.1-config-file.md section 4.4). The
 * engine (`configuration/file/write.ts`'s `writeConfigurationSection`) owns
 * every I/O, validation, and mutation step, exactly as `reload.ts` does for
 * `/reload`; this handler is the same HTTP/audit wrapping.
 *
 * `admin`, same reasoning as `/validate` and `/reload`: never returns a raw
 * configuration value, only a section name, key names, counts, and error
 * text. The audit `details` built below follow the same rule — key *names*
 * only, never a value — even for the refusal branches, none of which
 * include anything a caller supplied.
 */
function describeWrite(outcome: ConfigWriteOutcome): string {
  const { section } = outcome;
  switch (outcome.kind) {
    case 'written':
      return (
        `Wrote configuration section "${section}": ${outcome.changedKeys.length} key(s) changed` +
        (outcome.restartRequired ? ' (restart required)' : '')
      );
    case 'no-file':
      return `Wrote configuration section "${section}": refused (no configuration file exists)`;
    case 'invalid':
      return `Wrote configuration section "${section}": refused (${outcome.errors.length} error(s))`;
    case 'env-sourced':
      return (
        `Wrote configuration section "${section}": refused ` +
        `(env-sourced keys: ${outcome.keys.join(', ')})`
      );
    case 'db-owned':
      return `Wrote configuration section "${section}": refused (DB-owned section)`;
  }
}

/**
 * A session that signed in with a two-factor recovery code cannot write the
 * configuration file: not through `PUT /:section`, whatever the section, and
 * not through the editors. Whatever it left there would still work after the
 * owner reset the factor, and the file is full of such things: accounts and
 * `auth.totp.allowhttp` under `auth`, the webhook and metrics credentials
 * under `server`, `registry` and `agent` secrets, command actions. One rule
 * for every write, instead of a list of sections, is a rule that does not have
 * to be kept in step as sections gain secrets.
 *
 * Anonymous access is refused for the same reason, and for every section: an
 * `auth` account written into the file outlives the anonymous access that
 * created it, as do the other secrets above.
 *
 * Every handler that writes the file asks this first, before it reads the
 * section name or the body: the refusal is about who is asking. The reads do
 * not ask.
 */
function refuseConfigurationWrite(req: PrincipalCarrier, res: Response): boolean {
  return (
    refuseAnonymousEnrollment(req, res, 'change the configuration file') ||
    refuseRecoveryAssuranceSession(req, res, 'change the configuration file')
  );
}

/**
 * An API key cannot write the `auth` section. That section holds the accounts
 * and providers people sign in with, so a write is a new login that outlives
 * the key: it never expires, is not revoked with the key, and is not bound by
 * the key's scopes or the `api-keys:manage` split that stops a key minting
 * itself a successor. A person signed in with a session can still write it.
 *
 * The name is resolved the way the writer resolves it (trimmed, lowercased), so
 * ` AUTH ` is refused the same as `auth`. A name that is not a section at all,
 * such as `auth_basic_eve`, is the writer's to answer with a 400: it never
 * reaches the file. Asked after the recovery check, which refuses everything.
 */
function refuseApiKeyAuthConfigurationWrite(
  req: Request<{ section: string }>,
  res: Response,
): boolean {
  if (req.principal?.kind !== 'api-key') {
    return false;
  }
  if (String(req.params.section).trim().toLowerCase() !== AUTH_SECTION) {
    return false;
  }
  sendErrorResponse(res, 403, {
    message:
      'An API key cannot change the authentication configuration. Sign in with a user session and try again.',
    details: { reason: 'api-key-auth-configuration' },
  });
  return true;
}

/**
 * The body a section write would add to the file, as the env keys the writer
 * would flatten it to. A body that does not flatten has no keys: the writer
 * refuses it with a 400 and nothing reaches the file.
 */
function flattenedSectionKeys(section: string, body: unknown): string[] {
  try {
    return Object.keys(flattenConfigTree(Object.fromEntries([[section, body]])));
  } catch {
    return [];
  }
}

/**
 * An API key cannot write a section body that runs a program. A command action
 * runs through `/bin/sh -c` with drydock's privileges and a scanner `command`
 * is an exec path, both reloadable or read at the next scan, and scanner `args`
 * can point a scanner's output at a file (`-o`, `--template`), so any of them lets
 * a key rewrite drydock.yml's `auth` section and keep a login after the key is
 * gone: the same outcome the `auth` refusal above stops.
 * Docker and compose actions, scanner timeouts and every other key in these
 * sections stay writable. A person signed in with a session can write them all.
 */
function refuseApiKeyCommandConfigurationWrite(
  req: Request<{ section: string }>,
  res: Response,
): boolean {
  if (req.principal?.kind !== 'api-key') {
    return false;
  }
  const section = String(req.params.section).trim().toLowerCase();
  const writesCommand = flattenedSectionKeys(section, req.body).some((envKey) =>
    COMMAND_EXECUTION_ENV_KEYS.some((pattern) => pattern.test(envKey)),
  );
  if (!writesCommand) {
    return false;
  }
  sendErrorResponse(res, 403, {
    message:
      'An API key cannot write a command action, a scanner command or scanner arguments. Sign in with a user session and try again.',
    details: { reason: 'api-key-command-configuration' },
  });
  return true;
}

const logger = log.child({ component: 'api-config' });

const UNWRITABLE_CONFIG_FILE_CODES = new Set(['EBUSY', 'EROFS', 'EACCES', 'EPERM']);

/**
 * The response for a write that threw. A read-only or single-file bind mount
 * (EBUSY, EROFS, EACCES, EPERM) is named so the operator can tell it from a
 * fault in Drydock; nothing from the error itself is echoed, because its
 * message carries filesystem paths.
 */
function describeWriteFailure(error: unknown): { code?: string; message: string } {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  if (typeof code === 'string' && UNWRITABLE_CONFIG_FILE_CODES.has(code)) {
    return {
      code,
      message: `Unable to write the configuration section: the configuration file is read-only or busy (${code}). Check that it is not mounted read-only.`,
    };
  }
  return { message: 'Unable to write the configuration section' };
}

async function writeConfigurationSection(
  req: Request<{ section: string }>,
  res: Response,
): Promise<void> {
  if (refuseConfigurationWrite(req, res)) {
    return;
  }
  if (refuseApiKeyAuthConfigurationWrite(req, res)) {
    return;
  }
  if (refuseApiKeyCommandConfigurationWrite(req, res)) {
    return;
  }
  try {
    const outcome = await writeConfigurationSectionToFile(req.params.section, req.body);
    // Audited before the body is sent, matching every other route in this
    // file, and unconditionally — a refusal is as much an "attempt" as a
    // success, exactly as `/reload` audits both `applied` and refused.
    // An audit store that throws here must not turn a completed write into a
    // 500 or an error audit: the file is already changed, so log the audit
    // failure and answer for the outcome.
    try {
      recordAuditEvent({
        action: 'config-written',
        containerName: 'diagnostics',
        status: outcome.kind === 'written' ? 'info' : 'error',
        details: describeWrite(outcome),
      });
    } catch (auditError: unknown) {
      logger.warn(`Unable to audit configuration write outcome (${getErrorMessage(auditError)})`);
    }

    switch (outcome.kind) {
      case 'written':
        res.status(200).json({
          applied: true,
          section: outcome.section,
          changedKeys: outcome.changedKeys,
          restartRequired: outcome.restartRequired,
          reload: {
            applied: outcome.reload.applied,
            diff: outcome.reload.diff,
            reconcile: summarizeReconcile(outcome.reload.reconcile),
            orphanedRules: outcome.reload.orphanedRules,
          },
        });
        return;
      case 'no-file':
        sendErrorResponse(
          res,
          409,
          'No configuration file exists to write to. Mount one at /config/drydock.yml ' +
            '(or wherever DD_CONFIG_FILE points) before writing a section through this endpoint.',
        );
        return;
      case 'invalid':
        res.status(400).json({ code: API_ERROR_CODES.BAD_REQUEST, errors: outcome.errors });
        return;
      case 'env-sourced':
        sendErrorResponse(
          res,
          409,
          `Cannot write section "${outcome.section}": the following keys are set by the environment ` +
            `and would not take effect: ${outcome.keys.join(', ')}`,
        );
        return;
      case 'db-owned':
        sendErrorResponse(
          res,
          409,
          `Section "${outcome.section}" is managed through PATCH /api/v1/settings, not the configuration file.`,
        );
        return;
    }
  } catch (error: unknown) {
    const failure = describeWriteFailure(error);
    logger.warn(`Unable to write configuration section (${getErrorMessage(error)})`);
    try {
      recordAuditEvent({
        action: 'config-written',
        containerName: 'diagnostics',
        status: 'error',
        details: failure.code
          ? `Configuration write failed (${failure.code})`
          : 'Configuration write failed',
      });
    } catch {
      // The audit store being down must not hide the write failure from the caller.
    }
    sendErrorResponse(res, 500, failure.message);
  }
}

export function init() {
  const serverConfiguration = getServerConfiguration() as Record<string, unknown>;
  const identityAwareRateLimitKeyGenerator = createAuthenticatedRouteRateLimitKeyGenerator(
    isIdentityAwareRateLimitKeyingEnabled(serverConfiguration),
  );
  const identityAwareRateLimitOptions = identityAwareRateLimitKeyGenerator
    ? { keyGenerator: identityAwareRateLimitKeyGenerator }
    : {};
  const configReadRateLimit = rateLimit({
    windowMs: 60_000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    handler: sendRateLimitResponse,
    message: 'Config read rate limit exceeded. Max 5 per 60 seconds.',
    ...identityAwareRateLimitOptions,
  });
  // Same shape as the read limiter (5 per 60 s, identity-aware keying when
  // enabled) — a validate call is cheap for us but still worth bounding,
  // since a candidate document is attacker-controlled input run through
  // every component schema.
  const configValidateRateLimit = rateLimit({
    windowMs: 60_000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    handler: sendRateLimitResponse,
    message: 'Config validate rate limit exceeded. Max 5 per 60 seconds.',
    ...identityAwareRateLimitOptions,
  });
  // Same shape again: a reload is heavier than a validate (it also
  // reconciles every registered component), so if anything it deserves a
  // tighter cap, but 5/60s already bounds the expensive path and there is no
  // reason for this route's limit to diverge from its two siblings.
  const configReloadRateLimit = rateLimit({
    windowMs: 60_000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    handler: sendRateLimitResponse,
    message: 'Config reload rate limit exceeded. Max 5 per 60 seconds.',
    ...identityAwareRateLimitOptions,
  });
  // Same shape again: a write does everything reload does, plus a disk
  // write, so it is at least as expensive and no reason to diverge either.
  const configWriteRateLimit = rateLimit({
    windowMs: 60_000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    handler: sendRateLimitResponse,
    message: 'Config write rate limit exceeded. Max 5 per 60 seconds.',
    ...identityAwareRateLimitOptions,
  });

  router.use(nocache());
  router.get(
    '/editor/watchers',
    configReadRateLimit,
    scoped(SESSION_ONLY, readWatcherEditor, { role: 'admin' }),
  );
  router.patch('/editor/watchers', configWriteRateLimit, scoped('admin', patchWatcherEditor));
  router.get(
    '/editor/watchers/:name/images',
    configReadRateLimit,
    scoped(SESSION_ONLY, readWatcherImages, { role: 'admin' }),
  );
  router.patch(
    '/editor/watchers/:name/images',
    configWriteRateLimit,
    scoped('admin', patchWatcherImages),
  );
  router.get(
    '/editor/triggers',
    configReadRateLimit,
    scoped(SESSION_ONLY, readTriggerEditor, { role: 'admin' }),
  );
  router.patch('/editor/triggers', configWriteRateLimit, scoped('admin', patchTriggerEditor));
  router.get(
    '/editor/actions',
    configReadRateLimit,
    scoped(SESSION_ONLY, readActionEditor, { role: 'admin' }),
  );
  router.patch('/editor/actions', configWriteRateLimit, scoped('admin', patchActionEditor));
  router.get(
    '/',
    configReadRateLimit,
    scoped(SESSION_ONLY, getEffectiveConfiguration, { role: 'admin' }),
  );
  router.get(
    '/:section',
    configReadRateLimit,
    scoped(SESSION_ONLY, getConfigurationSection, { role: 'admin' }),
  );
  // `admin`, not SESSION_ONLY: this route never returns a configuration
  // value, only paths/env-key names/error text, so an API key holding
  // `admin` is the right reach — see config-validate.ts's module doc
  // comment.
  router.post(
    '/validate',
    configValidateRateLimit,
    scoped('admin', validateCandidateConfiguration),
  );
  // `admin`, same reasoning as `/validate` above: reload's response is the
  // same paths/env-key-names/error-text/counts shape, never a raw
  // configuration value.
  router.post('/reload', configReloadRateLimit, scoped('admin', reloadEffectiveConfiguration));
  // `admin`, same reasoning again: the response is a section name, key
  // names, counts and error text — never a raw configuration value, so this
  // never widens past what `/validate` and `/reload` already allow.
  router.put('/:section', configWriteRateLimit, scoped('admin', writeConfigurationSection));
  return router;
}

async function readWatcherEditor(_req: Request, res: Response): Promise<void> {
  return readConfigurationEditor(res, 'watchers');
}

async function readTriggerEditor(_req: Request, res: Response): Promise<void> {
  return readConfigurationEditor(res, 'triggers');
}

async function readActionEditor(_req: Request, res: Response): Promise<void> {
  return readConfigurationEditor(res, 'actions');
}

async function readConfigurationEditor(
  res: Response,
  editor: 'watchers' | 'triggers' | 'actions',
): Promise<void> {
  const label =
    editor === 'watchers'
      ? 'watcher configuration editor'
      : editor === 'triggers'
        ? 'notification policy editor'
        : 'action policy editor';
  try {
    const snapshot =
      editor === 'watchers'
        ? await getWatcherEditSnapshot()
        : editor === 'triggers'
          ? await getNotificationTriggerEditSnapshot()
          : await getActionEditSnapshot();
    recordAuditEvent({
      action: 'config-read',
      containerName: 'diagnostics',
      status: 'info',
      details: `Read the ${label}`,
    });
    res.status(200).json(snapshot);
  } catch {
    sendErrorResponse(res, 500, `Unable to read the ${label}`);
  }
}

async function patchWatcherEditor(req: Request, res: Response): Promise<void> {
  return patchConfigurationEditor(req, res, 'watchers');
}

async function patchTriggerEditor(req: Request, res: Response): Promise<void> {
  return patchConfigurationEditor(req, res, 'triggers');
}

async function patchActionEditor(req: Request, res: Response): Promise<void> {
  return patchConfigurationEditor(req, res, 'actions');
}

async function patchConfigurationEditor(
  req: Request,
  res: Response,
  editor: 'watchers' | 'triggers' | 'actions',
): Promise<void> {
  if (refuseConfigurationWrite(req, res)) {
    return;
  }
  try {
    const { status, ...outcome } =
      editor === 'watchers'
        ? await writeWatcherEdits(req.body)
        : editor === 'triggers'
          ? await writeNotificationTriggerEdits(req.body)
          : await writeActionEdits(req.body);
    try {
      recordAuditEvent({
        action: 'config-written',
        containerName: 'diagnostics',
        status: outcome.applied ? 'info' : 'error',
        details: `${editor === 'watchers' ? 'Watcher configuration' : editor === 'triggers' ? 'Notification policy' : 'Action policy'} edit: saved=${outcome.saved}, applied=${outcome.applied}; changed keys: ${outcome.changedKeys.join(', ')}`,
      });
    } catch {
      outcome.errors.push({
        path: 'document',
        envKey: 'DD_CONFIG_FILE',
        message: 'Configuration outcome could not be audited',
      });
    }
    res
      .status(status)
      .json(status >= 400 ? { ...outcome, code: defaultErrorCodeForStatus(status) } : outcome);
  } catch {
    sendErrorResponse(
      res,
      500,
      editor === 'watchers'
        ? 'Unable to save watcher configuration'
        : editor === 'triggers'
          ? 'Unable to save notification policy configuration'
          : 'Unable to save action policy configuration',
    );
  }
}
