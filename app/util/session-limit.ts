import { validateSessionUser } from '../api/session-principal.js';
import { closeStreamsForRevokedSessions } from '../api/session-streams.js';
import {
  deserializeSessionUser,
  readSessionSubjectKey,
  readSessionUsername,
  sessionSubjectKey,
} from '../api/session-user.js';

export interface SessionStoreLike {
  all?: (callback: (error: unknown, sessions?: unknown) => void) => void;
  get?: (sid: string, callback: (error: unknown, session?: unknown) => void) => void;
  destroy?: (sid: string, callback: (error?: unknown) => void) => void;
}

interface EnforceConcurrentSessionLimitOptions {
  username: string;
  /**
   * The linked OIDC identity of the login. Sessions are counted per identity
   * when it is set, so a rename keeps the count and a reused name doesn't
   * share it. Without one the username is the subject (local users, legacy
   * OIDC sessions).
   */
  identityId?: string;
  maxConcurrentSessions: number;
  sessionStore?: SessionStoreLike;
  currentSessionId?: string;
}

interface StoredSession {
  sid: string;
  username?: string;
  /** What the session is grouped under: its OIDC identity, else its username. */
  subjectKey?: string;
  /** The stored user, kept so validity can be re-checked against the store later. */
  rawUser?: unknown;
  sortTimestamp: number;
}

/**
 * `rawUser` is absent for the session a login has just recorded: it was minted
 * a moment ago, so it is taken as valid until the index is rebuilt.
 */
interface IndexedSession {
  sortTimestamp: number;
  rawUser?: unknown;
}

type UsernameSessionIndex = Map<string, Map<string, IndexedSession>>;

const sessionIndexByStore = new WeakMap<SessionStoreLike, UsernameSessionIndex>();
const loadingSessionIndexByStore = new WeakMap<SessionStoreLike, Promise<UsernameSessionIndex>>();

function parseTimestamp(value: unknown): number {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 0 : value.getTime();
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function extractSessionPayload(rawSession: unknown): Record<string, unknown> | undefined {
  if (typeof rawSession === 'string') {
    try {
      const parsed = JSON.parse(rawSession);
      if (parsed && typeof parsed === 'object') {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  if (!rawSession || typeof rawSession !== 'object') {
    return undefined;
  }

  const sessionRecord = rawSession as Record<string, unknown>;
  if (sessionRecord.session && typeof sessionRecord.session === 'object') {
    return sessionRecord.session as Record<string, unknown>;
  }
  return sessionRecord;
}

function extractSessionUser(sessionPayload: Record<string, unknown>): unknown {
  const passport = sessionPayload.passport;
  if (!passport || typeof passport !== 'object') {
    return undefined;
  }

  return (passport as Record<string, unknown>).user;
}

function extractSortTimestamp(sessionPayload: Record<string, unknown>): number {
  const cookie = sessionPayload.cookie;
  if (!cookie || typeof cookie !== 'object') {
    return 0;
  }

  const cookieRecord = cookie as Record<string, unknown>;
  return (
    parseTimestamp(cookieRecord.expires) ||
    parseTimestamp(cookieRecord._expires) ||
    parseTimestamp(cookieRecord.originalMaxAge) ||
    0
  );
}

function toStoredSession(sid: string, rawSession: unknown): StoredSession | undefined {
  if (sid.length === 0) {
    return undefined;
  }

  const sessionPayload = extractSessionPayload(rawSession);
  if (!sessionPayload) {
    return undefined;
  }

  const rawUser = extractSessionUser(sessionPayload);
  return {
    sid,
    username: readSessionUsername(rawUser),
    subjectKey: readSessionSubjectKey(rawUser),
    rawUser,
    sortTimestamp: extractSortTimestamp(sessionPayload),
  };
}

function toStoredSessionFromArrayEntry(entry: unknown): StoredSession | undefined {
  if (!entry || typeof entry !== 'object') {
    return undefined;
  }

  const entryRecord = entry as Record<string, unknown>;
  const sid = typeof entryRecord.sid === 'string' ? entryRecord.sid : '';
  const rawSessionPayload = Object.hasOwn(entryRecord, 'session')
    ? entryRecord.session
    : entryRecord;
  return toStoredSession(sid, rawSessionPayload);
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

function normalizeStoredSessions(rawSessions: unknown): StoredSession[] {
  if (!rawSessions || typeof rawSessions !== 'object') {
    return [];
  }

  if (Array.isArray(rawSessions)) {
    return rawSessions.map(toStoredSessionFromArrayEntry).filter(isDefined);
  }

  return Object.entries(rawSessions as Record<string, unknown>)
    .map(([sid, rawSession]) => toStoredSession(sid, rawSession))
    .filter(isDefined);
}

function listStoredSessions(sessionStore: SessionStoreLike): Promise<StoredSession[]> {
  return new Promise((resolve, reject) => {
    if (typeof sessionStore.all !== 'function') {
      resolve([]);
      return;
    }

    sessionStore.all((error, sessions) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(normalizeStoredSessions(sessions));
    });
  });
}

function destroyStoredSession(sessionStore: SessionStoreLike, sid: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // A revocation that cannot delete the row must say so; never settling would
    // hang the request that asked for it.
    if (typeof sessionStore.destroy !== 'function') {
      reject(new Error('session store does not support destroy'));
      return;
    }
    sessionStore.destroy(sid, (error?: unknown) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

/** Does the store still hold this session with somebody signed in to it? */
function hasStoredSession(
  getSession: NonNullable<SessionStoreLike['get']>,
  sid: string,
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    getSession(sid, (error, session) => {
      if (error) {
        reject(error);
        return;
      }
      const payload = extractSessionPayload(session);
      resolve(
        payload !== undefined && readSessionUsername(extractSessionUser(payload)) !== undefined,
      );
    });
  });
}

function buildUsernameSessionIndex(sessions: StoredSession[]): UsernameSessionIndex {
  const sessionIndex: UsernameSessionIndex = new Map();
  for (const session of sessions) {
    if (!session.username || session.username.length === 0 || !session.subjectKey) {
      continue;
    }
    let userSessions = sessionIndex.get(session.subjectKey);
    if (!userSessions) {
      userSessions = new Map<string, IndexedSession>();
      sessionIndex.set(session.subjectKey, userSessions);
    }
    userSessions.set(session.sid, {
      sortTimestamp: session.sortTimestamp,
      rawUser: session.rawUser,
    });
  }
  return sessionIndex;
}

function getCachedUsernameSessionIndex(
  sessionStore: SessionStoreLike,
): UsernameSessionIndex | undefined {
  return sessionIndexByStore.get(sessionStore);
}

async function getOrCreateUsernameSessionIndex(
  sessionStore: SessionStoreLike,
): Promise<UsernameSessionIndex> {
  const cachedIndex = getCachedUsernameSessionIndex(sessionStore);
  if (cachedIndex) {
    return cachedIndex;
  }

  const loadingIndex = loadingSessionIndexByStore.get(sessionStore);
  if (loadingIndex) {
    return loadingIndex;
  }

  const loadingPromise = listStoredSessions(sessionStore)
    .then((sessions) => {
      const sessionIndex = buildUsernameSessionIndex(sessions);
      sessionIndexByStore.set(sessionStore, sessionIndex);
      return sessionIndex;
    })
    .finally(() => {
      loadingSessionIndexByStore.delete(sessionStore);
    });

  loadingSessionIndexByStore.set(sessionStore, loadingPromise);
  return loadingPromise;
}

function listIndexedSessionsForUser(
  sessionIndex: UsernameSessionIndex,
  subjectKey: string,
  currentSessionId?: string,
): StoredSession[] {
  const userSessions = sessionIndex.get(subjectKey);
  if (!userSessions) {
    return [];
  }

  return Array.from(userSessions.entries())
    .filter(([sid]) => !currentSessionId || sid !== currentSessionId)
    .map(([sid, indexed]) => ({
      sid,
      subjectKey,
      rawUser: indexed.rawUser,
      sortTimestamp: indexed.sortTimestamp,
    }))
    .sort((s1, s2) => {
      if (s1.sortTimestamp !== s2.sortTimestamp) {
        return s1.sortTimestamp - s2.sortTimestamp;
      }
      return s1.sid.localeCompare(s2.sid);
    });
}

type SessionStanding = 'valid' | 'stale' | 'unavailable';

function standingOf(session: StoredSession): SessionStanding {
  if (session.rawUser === undefined) {
    return 'valid';
  }
  const serialized =
    typeof session.rawUser === 'string' ? session.rawUser : JSON.stringify(session.rawUser);
  const validation = validateSessionUser(serialized);
  if (validation.status === 'valid') {
    return 'valid';
  }
  return validation.status === 'unavailable' ? 'unavailable' : 'stale';
}

function removeDestroyedSessionsFromIndex(
  sessionIndex: UsernameSessionIndex,
  subjectKey: string,
  sessionsToDestroy: StoredSession[],
): void {
  const userSessions = sessionIndex.get(subjectKey);
  if (!userSessions) {
    return;
  }

  sessionsToDestroy.forEach((session) => {
    userSessions.delete(session.sid);
  });

  if (userSessions.size === 0) {
    sessionIndex.delete(subjectKey);
  }
}

/**
 * The index hears of a session when a login records it and never hears that it
 * ended: a logout, an expiry and a regenerated id all remove the row behind its
 * back, and a login that fails after it was recorded saves a row with nobody
 * signed in to it. A session with no row, or with a row that names nobody,
 * cannot authenticate, so it must not hold a slot against one that can. Each of
 * these sessions is checked against the store, and the ones that ended either
 * way are dropped from the index.
 */
async function forgetEndedSessions(
  sessionStore: SessionStoreLike,
  sessionIndex: UsernameSessionIndex,
  subjectKey: string,
  sessions: StoredSession[],
): Promise<void> {
  if (typeof sessionStore.get !== 'function') {
    return;
  }
  const getSession = sessionStore.get.bind(sessionStore);
  const stored = await Promise.all(
    sessions.map((session) => hasStoredSession(getSession, session.sid)),
  );
  removeDestroyedSessionsFromIndex(
    sessionIndex,
    subjectKey,
    sessions.filter((_session, position) => !stored[position]),
  );
}

function recordCurrentSessionInIndex(
  sessionIndex: UsernameSessionIndex,
  subjectKey: string,
  currentSessionId?: string,
): void {
  if (!currentSessionId || currentSessionId.length === 0) {
    return;
  }

  let userSessions = sessionIndex.get(subjectKey);
  if (!userSessions) {
    userSessions = new Map<string, IndexedSession>();
    sessionIndex.set(subjectKey, userSessions);
  }

  userSessions.set(currentSessionId, { sortTimestamp: Date.now() });
}

export async function enforceConcurrentSessionLimit({
  username,
  identityId,
  maxConcurrentSessions,
  sessionStore,
  currentSessionId,
}: EnforceConcurrentSessionLimitOptions): Promise<number> {
  if (!sessionStore || typeof sessionStore.destroy !== 'function') {
    return 0;
  }

  if (
    typeof sessionStore.all !== 'function' &&
    getCachedUsernameSessionIndex(sessionStore) === undefined
  ) {
    return 0;
  }

  if (typeof username !== 'string' || username.trim().length === 0) {
    return 0;
  }

  if (!Number.isInteger(maxConcurrentSessions) || maxConcurrentSessions < 1) {
    return 0;
  }

  const subjectKey = sessionSubjectKey(username.trim(), identityId);
  const sessionIndex = await getOrCreateUsernameSessionIndex(sessionStore);
  await forgetEndedSessions(
    sessionStore,
    sessionIndex,
    subjectKey,
    listIndexedSessionsForUser(sessionIndex, subjectKey, currentSessionId),
  );
  // Listed again after the store was read, so a login that recorded its session
  // in the meantime is still counted.
  const existingUserSessions = listIndexedSessionsForUser(
    sessionIndex,
    subjectKey,
    currentSessionId,
  );

  // A session that is no longer valid must not hold a slot against a person
  // who can still log in, so those are destroyed first and never counted.
  // When the store cannot say which sessions are valid, nothing is destroyed:
  // counting unknowns would evict valid sessions in favour of ones that may be
  // stale, and destroying unknowns would kill sessions that may be fine.
  const standings = existingUserSessions.map((session) => ({
    session,
    standing: standingOf(session),
  }));
  if (standings.some(({ standing }) => standing === 'unavailable')) {
    recordCurrentSessionInIndex(sessionIndex, subjectKey, currentSessionId);
    return 0;
  }

  const staleSessions = standings
    .filter(({ standing }) => standing === 'stale')
    .map(({ session }) => session);
  const validSessions = standings
    .filter(({ standing }) => standing === 'valid')
    .map(({ session }) => session);

  const overflowCount = Math.max(0, validSessions.length + 1 - maxConcurrentSessions);
  const sessionsToDestroy = [...staleSessions, ...validSessions.slice(0, overflowCount)];
  if (sessionsToDestroy.length === 0) {
    recordCurrentSessionInIndex(sessionIndex, subjectKey, currentSessionId);
    return 0;
  }

  await Promise.all(
    sessionsToDestroy.map((session) => destroyStoredSession(sessionStore, session.sid)),
  );

  removeDestroyedSessionsFromIndex(sessionIndex, subjectKey, sessionsToDestroy);
  recordCurrentSessionInIndex(sessionIndex, subjectKey, currentSessionId);
  return sessionsToDestroy.length;
}

/**
 * Destroy every other session that belongs to one local subject, and every
 * legacy session of its username. A recovery login uses it (spec 11.1.2
 * decision 8): the codes are bearer secrets, so a session minted with one must
 * not leave older ones standing beside it. A factor change uses it for the
 * sessions the new version leaves behind. A legacy session names no subject,
 * and the validator refuses it for good once any subject of its username has
 * enrolled, which is true of every caller here, so it goes too rather than
 * keeping a row and a stream nothing else would close. It reads the store
 * afresh rather than the cached username index, because sessions minted since
 * the index was built carry no stored user there.
 */
export async function destroyOtherSubjectSessions({
  subjectId,
  username,
  sessionStore,
  currentSessionId,
}: {
  subjectId: string;
  username: string;
  sessionStore: SessionStoreLike;
  currentSessionId?: string;
}): Promise<number> {
  const sessions = await listStoredSessions(sessionStore);
  const doomed = sessions.filter((session) => {
    if (session.sid === currentSessionId || session.username !== username) {
      return false;
    }
    try {
      const { identity } = deserializeSessionUser(session.rawUser);
      return (
        identity === undefined || (identity.type === 'local' && identity.subjectId === subjectId)
      );
    } catch {
      return false;
    }
  });
  // Before the deletes: the marker already makes these sessions invalid, so a
  // failing delete must not leave their open streams reading.
  closeStreamsForRevokedSessions(doomed.map((session) => session.sid));
  await Promise.all(doomed.map((session) => destroyStoredSession(sessionStore, session.sid)));
  const index = getCachedUsernameSessionIndex(sessionStore);
  if (index !== undefined) {
    removeDestroyedSessionsFromIndex(index, sessionSubjectKey(username), doomed);
  }
  return doomed.length;
}

/**
 * Destroy every other stored session of one OIDC identity: the same linked
 * identity signed in through the same provider. A caller whose session carries
 * no identity id (minted before ids were recorded) matches the sessions that
 * carry none either, by username; sessions that name an identity are never
 * taken for it, because the name may have moved to another subject since.
 * An OIDC session carries no revocation
 * marker, so the rows going is the whole revocation, and a failed delete
 * rejects so the caller can say so rather than claim the sessions are gone.
 * The rejection carries `destroyed`, the rows that were deleted before it.
 * Streams close first, as for a local subject.
 */
export async function destroyOtherOidcSessions({
  username,
  identityId,
  providerId,
  sessionStore,
  currentSessionId,
}: {
  username: string;
  identityId?: string;
  providerId?: string;
  sessionStore: SessionStoreLike;
  currentSessionId?: string;
}): Promise<number> {
  const sessions = await listStoredSessions(sessionStore);
  const subjectKey = sessionSubjectKey(username, identityId);
  const doomed = sessions.filter((session) => {
    if (session.sid === currentSessionId || session.subjectKey !== subjectKey) {
      return false;
    }
    try {
      const { identity } = deserializeSessionUser(session.rawUser);
      return identity?.type === 'oidc' && identity.providerId === providerId;
    } catch {
      return false;
    }
  });
  return destroyOidcSessions(sessionStore, doomed);
}

/**
 * Close the streams of these sessions, then delete their rows and drop them
 * from the cached index. A failed delete rejects once every delete has been
 * tried, carrying `destroyed`, the rows that did go.
 */
async function destroyOidcSessions(
  sessionStore: SessionStoreLike,
  doomed: StoredSession[],
): Promise<number> {
  closeStreamsForRevokedSessions(doomed.map((session) => session.sid));
  const results = await Promise.allSettled(
    doomed.map((session) => destroyStoredSession(sessionStore, session.sid)),
  );
  const destroyed = doomed.filter((_session, position) => results[position].status === 'fulfilled');
  const index = getCachedUsernameSessionIndex(sessionStore);
  if (index !== undefined) {
    const destroyedBySubject = new Map<string, StoredSession[]>();
    for (const session of destroyed) {
      // Every doomed session parsed as an OIDC user, so it has a subject key.
      const subjectKey = session.subjectKey as string;
      destroyedBySubject.set(subjectKey, [...(destroyedBySubject.get(subjectKey) ?? []), session]);
    }
    for (const [subjectKey, sessions] of destroyedBySubject) {
      removeDestroyedSessionsFromIndex(index, subjectKey, sessions);
    }
  }
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure !== undefined) {
    // The rows that did go stay gone, so the caller needs their count to audit.
    const reason: unknown = failure.reason;
    throw Object.assign(reason instanceof Error ? reason : new Error(String(reason)), {
      destroyed: destroyed.length,
    });
  }
  return doomed.length;
}

/**
 * Destroy the stored sessions an identity provider's back-channel logout names.
 * A session has to have signed in through this provider, against this issuer
 * and client, compared by the SHA-256 digests the login stored, so an issuer or
 * client id of any length can be matched. The `sid` and `sub` are matched the
 * same way, as digests. A `sid` then ends only the sessions with that provider
 * session id; without one, `sub` ends every session of that provider subject.
 *
 * Only a session whose login finished at or before `notAfterMs` is ended, so a
 * logout that is retried can never take a newer login with it. A session
 * minted before the issuer, client and login time were recorded lacks them and
 * is never matched. Revocation is the same as for the other OIDC sessions:
 * streams close first, then the rows go, and a failed delete rejects with the
 * count that did.
 */
export async function destroyOidcSessionsForIdpLogout({
  providerId,
  issuerHash,
  clientIdHash,
  sidHash,
  subHash,
  notAfterMs,
  sessionStore,
}: {
  providerId: string;
  issuerHash: string;
  clientIdHash: string;
  sidHash?: string;
  subHash?: string;
  notAfterMs: number;
  sessionStore: SessionStoreLike;
}): Promise<number> {
  if (sidHash === undefined && subHash === undefined) {
    return 0;
  }
  const sessions = await listStoredSessions(sessionStore);
  const doomed = sessions.filter((session) => {
    try {
      const { identity } = deserializeSessionUser(session.rawUser);
      if (
        identity?.type !== 'oidc' ||
        identity.providerId !== providerId ||
        identity.idpIssHash !== issuerHash ||
        identity.idpClientIdHash !== clientIdHash ||
        identity.issuedAt === undefined ||
        identity.issuedAt > notAfterMs
      ) {
        return false;
      }
      return sidHash === undefined
        ? identity.idpSubHash === subHash
        : identity.idpSidHash === sidHash;
    } catch {
      return false;
    }
  });
  return destroyOidcSessions(sessionStore, doomed);
}
