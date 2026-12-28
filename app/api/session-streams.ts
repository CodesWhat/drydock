/**
 * Long-lived streams (SSE, the log WebSockets, the stats streams) authenticate
 * once, at connect, and then stay open. A session that is revoked afterwards
 * has no event to tell them, so whatever destroys sessions has to say so. The
 * streams live in modules that would be heavy and circular to import from the
 * session code, so they are tracked here and the session code calls this module
 * only.
 *
 * A stream that already keeps its own registry of open connections registers
 * one closer for all of them. A stream that keeps none tracks each connection
 * under the session that opened it and forgets it when it ends.
 *
 * Being told is the fast path. Under it is a floor: every session that holds a
 * stream is asked about again on a timer, so a session that ended without
 * anything saying so (a row deleted behind the store, a revocation whose
 * cleanup failed part-way) still loses its streams. The tracked streams are
 * asked about from here; the event stream asks from its own heartbeat.
 *
 * A stream opened with an `Authorization: Basic` header has no session to end
 * with. It is tracked under the stable subject of the account the header
 * proved, never under the credential, and closed when a password alone stops
 * letting that account in: at once when its factor is activated, and by the
 * same floor for anything that says so only in the store.
 *
 * A stream opened with an API key is tracked under the key's id and closed when
 * the key is revoked, the whole cascade at once. The floor asks the store
 * whether the key would still authenticate, so a key that expired, or lost a
 * parent, or lost its record, loses its streams too.
 */
import logger from '../log/index.js';
import { isApiKeyLive } from '../store/api-key.js';
import { getSession } from '../store/session.js';
import { getErrorMessage } from '../util/error.js';
import type { AuthenticatedPrincipal } from './principal.js';
import { SESSION_USER_KEY, validateSessionUser } from './session-principal.js';
import { isSecondFactorRequired } from './totp-identity.js';
import { listOrphanedFactors } from './totp-orphans.js';

export type SessionStreamCloser = (revokedSessionIds: ReadonlySet<string>) => number;

interface TrackedStream {
  close: () => void;
}

/** Open streams by what authenticated them: a session id, or a local account's subject. */
type TrackedStreams = Map<string, Set<TrackedStream>>;

/** The pace of the event stream's heartbeat, so every kind of stream has the same floor. */
const SESSION_RECHECK_INTERVAL_MS = 15_000;

/**
 * How many re-checks in a row the store may fail to answer for a session
 * before its streams are closed anyway; the next one closes them. At the
 * re-check's pace that is a store unreadable for 45 to 60 seconds.
 *
 * A store that cannot answer says nothing about the session, and closing at
 * once turned every fault longer than a reconnect into a sign-out: the browser
 * reconnects within two seconds, is refused while the store is still down, and
 * reloads to the login page with its session intact. One unanswered re-check
 * has to be survivable, since a single locked read already waited out the
 * driver's five second busy timeout, and three cover a stall several times
 * that long. It stays this short because waiting is the one place the floor
 * fails open: a session that ended without its streams being told keeps them
 * for that long, on top of the one interval it always could. No request of
 * that session is let in meanwhile, ending a session needs the same store, and
 * past a minute the store is not having a blip.
 */
const MAX_UNANSWERED_RECHECKS = 3;

const closers = new Set<SessionStreamCloser>();
const streamsBySession: TrackedStreams = new Map();
const streamsBySubject: TrackedStreams = new Map();
const streamsByApiKey: TrackedStreams = new Map();
let recheckTimer: ReturnType<typeof setInterval> | undefined;

function startRecheckingIfNeeded(): void {
  if (recheckTimer !== undefined) {
    return;
  }
  // Made with the timer: nothing was asked while it was stopped, so no count
  // of unanswered re-checks is carried into its next run.
  const recheckSessions = createSessionStreamRecheck();
  const recheckSubjects = createRecheck(readLocalSubjectStanding, closeStreamsForLocalSubjects);
  const recheckApiKeys = createRecheck(readApiKeyStanding, closeStreamsForRevokedApiKeys);
  recheckTimer = setInterval(() => {
    recheckSessions(streamsBySession.keys());
    recheckSubjects(streamsBySubject.keys());
    recheckApiKeys(streamsByApiKey.keys());
  }, SESSION_RECHECK_INTERVAL_MS);
  // The streams keep the process alive; asking about them must not.
  recheckTimer.unref();
}

function stopRecheckingIfIdle(): void {
  if (
    recheckTimer === undefined ||
    streamsBySession.size > 0 ||
    streamsBySubject.size > 0 ||
    streamsByApiKey.size > 0
  ) {
    return;
  }
  clearInterval(recheckTimer);
  recheckTimer = undefined;
}

/** Register a closer for one kind of stream. Registering the same function twice is a no-op. */
export function registerSessionStreamCloser(closer: SessionStreamCloser): void {
  closers.add(closer);
}

function trackStream(tracked: TrackedStreams, key: unknown, close: () => void): () => void {
  if (typeof key !== 'string' || key === '') {
    return () => {};
  }
  const stream: TrackedStream = { close };
  let streams = tracked.get(key);
  if (streams === undefined) {
    streams = new Set();
    tracked.set(key, streams);
  }
  streams.add(stream);
  startRecheckingIfNeeded();
  return () => {
    const held = tracked.get(key);
    held?.delete(stream);
    if (held?.size === 0) {
      tracked.delete(key);
    }
    stopRecheckingIfIdle();
  };
}

/**
 * Track one open stream under the session that authenticated it, so ending the
 * session closes it. A stream that was not opened by a session (an API key, a
 * credential-less deployment) has no session id and is left alone.
 * @returns a function that forgets the stream, to call when it ends by itself
 */
export function trackSessionStream(sessionId: unknown, close: () => void): () => void {
  return trackStream(streamsBySession, sessionId, close);
}

/**
 * Track one open stream under the local account whose `Authorization: Basic`
 * header authenticated it, so it closes when that header stops being let in.
 * Any other principal is left alone: it has a session, a key or nothing to end.
 * @returns a function that forgets the stream, to call when it ends by itself
 */
export function trackBasicHeaderStream(
  principal: AuthenticatedPrincipal | undefined,
  close: () => void,
): () => void {
  return trackStream(
    streamsBySubject,
    principal?.kind === 'basic' ? principal.identity.subjectId : undefined,
    close,
  );
}

/**
 * Track one open stream under the API key that authenticated it, so revoking
 * the key, or anything above it, closes the stream. Any other principal is
 * left alone.
 * @returns a function that forgets the stream, to call when it ends by itself
 */
export function trackApiKeyStream(
  principal: AuthenticatedPrincipal | undefined,
  close: () => void,
): () => void {
  return trackStream(
    streamsByApiKey,
    principal?.kind === 'api-key' ? principal.keyId : undefined,
    close,
  );
}

/** Track an open WebSocket; a revoked session closes it with a policy close. */
export function trackSessionSocket(
  sessionId: unknown,
  webSocket: { close: (code: number, reason: string) => void },
): () => void {
  return trackSessionStream(sessionId, () => webSocket.close(1008, 'Session revoked'));
}

// The session id is a credential, so the warning names the failure and not
// the session, and a subject is left out the same way.
function warnOfFailedClose(error: unknown): void {
  logger
    .child({ component: 'api.session-streams' })
    .warn(`Failed to close a stream whose sign-in ended (${getErrorMessage(error)})`);
}

function closeTrackedStreams(tracked: TrackedStreams, keys: Iterable<string>): number {
  let closed = 0;
  for (const key of keys) {
    for (const stream of [...(tracked.get(key) ?? [])]) {
      try {
        stream.close();
        closed += 1;
      } catch (error: unknown) {
        warnOfFailedClose(error);
      }
    }
    // What authenticated them is gone for good, so nothing of it is kept: not
    // a stream that failed to close, and not one that never reports that it ended.
    tracked.delete(key);
  }
  stopRecheckingIfIdle();
  return closed;
}

/**
 * Close every open stream that authenticated with one of these sessions.
 *
 * Never throws. The callers are in the middle of ending a session, and a stream
 * that fails to close must not stop the session row from being deleted or the
 * remaining streams from being closed, so each failure is logged and skipped.
 * @returns how many streams were closed
 */
export function closeStreamsForRevokedSessions(revokedSessionIds: readonly string[]): number {
  if (revokedSessionIds.length === 0) {
    return 0;
  }
  const revoked = new Set(revokedSessionIds);
  let closed = closeTrackedStreams(streamsBySession, revoked);
  for (const closer of closers) {
    try {
      closed += closer(revoked);
    } catch (error: unknown) {
      warnOfFailedClose(error);
    }
  }
  return closed;
}

/**
 * Close every open stream an `Authorization: Basic` header of one of these
 * local accounts opened. Called when a password alone stops letting the
 * account in. Never throws, for the reason `closeStreamsForRevokedSessions`
 * does not: the caller has just changed the factor and must still answer.
 * @returns how many streams were closed
 */
export function closeStreamsForLocalSubjects(subjectIds: readonly string[]): number {
  return closeTrackedStreams(streamsBySubject, new Set(subjectIds));
}

/**
 * Close every open stream that authenticated with one of these API keys.
 * Called with the whole cascade a revocation produced, since a child's stream
 * is as dead as its parent's. Never throws, for the reason
 * `closeStreamsForRevokedSessions` does not: the key is already revoked and the
 * caller must still answer.
 * @returns how many streams were closed
 */
export function closeStreamsForRevokedApiKeys(revokedKeyIds: readonly string[]): number {
  return closeTrackedStreams(streamsByApiKey, new Set(revokedKeyIds));
}

/** The user a stored session payload holds, or undefined when it holds none or does not parse. */
function readStoredUser(data: string): unknown {
  try {
    const payload = JSON.parse(data) as Record<string, { user?: unknown } | undefined> | null;
    return payload?.[SESSION_USER_KEY]?.user;
  } catch {
    return undefined;
  }
}

type Standing = 'live' | 'ended' | 'unanswered';

/**
 * Would a request carrying this session id still be let in? Asked of the store
 * and not of what the stream saw at connect: the row has to be there, unexpired,
 * and holding a user the validator HTTP restoration and the WebSocket upgrade
 * use still accepts. `unanswered` is the store failing to say, which is not the
 * same as the session having ended.
 */
function readSessionStanding(sessionId: string, now: number): Standing {
  try {
    const row = getSession(sessionId);
    if (row === undefined || row.expiresAt <= now) {
      return 'ended';
    }
    const { status } = validateSessionUser(readStoredUser(row.data));
    if (status === 'valid') {
      return 'live';
    }
    return status === 'unavailable' ? 'unanswered' : 'ended';
  } catch (error: unknown) {
    // The session id is a credential, so the warning names the failure and not the session.
    logger
      .child({ component: 'api.session-streams' })
      .warn(`Unable to read a session to re-check its streams (${getErrorMessage(error)})`);
    return 'unanswered';
  }
}

/**
 * Would an `Authorization: Basic` header of this account still be let in, given
 * the right password? Not once the account has a factor of its own, and not
 * while any factor is orphaned: that refuses every account without one. These
 * are the checks the Basic provider makes after the password, read from the
 * store without logging the refusal it would log.
 */
function readLocalSubjectStanding(subjectId: string): Standing {
  try {
    return isSecondFactorRequired(subjectId) || listOrphanedFactors().length > 0 ? 'ended' : 'live';
  } catch (error: unknown) {
    logger
      .child({ component: 'api.session-streams' })
      .warn(`Unable to read an account to re-check its streams (${getErrorMessage(error)})`);
    return 'unanswered';
  }
}

/**
 * Would a request carrying this key still be let in? The store's answer to the
 * checks authentication makes after the secret: revoked, expired, a parent that
 * is neither. A store that cannot answer is `unanswered`, not `ended`. The key
 * id is not logged: it names a credential record.
 */
function readApiKeyStanding(keyId: string, now: number): Standing {
  try {
    return isApiKeyLive(keyId, new Date(now)) ? 'live' : 'ended';
  } catch (error: unknown) {
    logger
      .child({ component: 'api.session-streams' })
      .warn(`Unable to read an API key to re-check its streams (${getErrorMessage(error)})`);
    return 'unanswered';
  }
}

function shouldCloseStream(
  id: string,
  standing: Standing,
  unansweredRechecks: Map<string, number>,
) {
  const unanswered = standing === 'unanswered' ? (unansweredRechecks.get(id) ?? 0) + 1 : 0;
  if (unanswered > 0 && unanswered <= MAX_UNANSWERED_RECHECKS) {
    unansweredRechecks.set(id, unanswered);
    return false;
  }
  unansweredRechecks.delete(id);
  return standing !== 'live';
}

/**
 * Build the re-check one asker runs on its clock: handed what its streams
 * authenticated with, it closes the streams of everything that has ended since.
 *
 * Something the store cannot answer for is waited for, up to
 * `MAX_UNANSWERED_RECHECKS` in a row, and closed on the next. The count is
 * the asker's own, which is why this is built per asker and once per run of
 * its clock: a session two askers hold must not run out of patience twice as
 * fast, and a count must not outlive the clock that kept it.
 */
function createRecheck(
  readStanding: (id: string, now: number) => Standing,
  closeStreams: (ids: string[]) => unknown,
): (ids: Iterable<string>) => void {
  const unansweredRechecks = new Map<string, number>();
  return (ids) => {
    const now = Date.now();
    // Copied first: closing removes entries from the map the ids may be read from.
    const asked = new Set(ids);
    // In a row means asked every time: one that left is not remembered.
    for (const id of [...unansweredRechecks.keys()]) {
      if (!asked.has(id)) {
        unansweredRechecks.delete(id);
      }
    }
    const ended: string[] = [];
    for (const id of asked) {
      const standing = readStanding(id, now);
      if (shouldCloseStream(id, standing, unansweredRechecks)) ended.push(id);
    }
    closeStreams(ended);
  };
}

/**
 * The re-check of the sessions that hold streams: the floor under
 * `closeStreamsForRevokedSessions`. The tracked streams have one, run from the
 * timer here; a stream that keeps a registry of its own makes one and calls it
 * with the sessions it holds.
 */
export function createSessionStreamRecheck(): (sessionIds: Iterable<string>) => void {
  return createRecheck(readSessionStanding, closeStreamsForRevokedSessions);
}
