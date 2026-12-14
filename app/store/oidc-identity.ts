/**
 * OIDC identities keyed by (issuer, subject) (OIDC-SUBJECT-KEY, slice S1).
 *
 * A username comes from a claim the IdP can change, and an IdP can hand an old
 * name to someone else, so a username cannot be what a person's stored settings
 * hang off. The pair (issuer, `sub`) can: it is what the IdP vouches for.
 *
 * Backed by the `oidc_identities` table. A row is one subject at one issuer and
 * carries an opaque `id`. Synced UI preferences for a linked identity are filed
 * in `ui_preferences` under `oidc:<id>` (see {@link preferencesKeyFor}), so they
 * follow the subject through a rename. Rows for local users, and legacy rows
 * nobody has claimed yet, stay keyed by plain username.
 *
 * Local users never appear here: nothing in this module touches them.
 */
import crypto from 'node:crypto';
import logger from '../log/index.js';
import type { Database, Row } from './db/driver.js';
import { oidcSubjectKey, userOwner } from './oidc-subject-key.js';

const log = logger.child({ component: 'store.oidc-identity' });

export interface OidcIdentity {
  id: string;
  issuer: string;
  subject: string;
  /**
   * The username the IdP's claim last gave this subject. Every identity this
   * module returns holds its name; the stored column goes NULL only when
   * another subject takes the name, and the next login of this one refills it.
   */
  username: string;
  createdAt: string;
  updatedAt: string;
}

export interface OidcIdentityClaims {
  /** The IdP's issuer identifier, from its discovery metadata. */
  issuer: string;
  /** The `sub` claim, already verified against the ID token. */
  subject: string;
  /** The username this login resolved to. */
  username: string;
  now?: Date;
}

let db: Database | undefined;

/**
 * Wire the store to the shared SQLite database. Schema creation is the
 * migration runner's job; this only captures the handle.
 * @param database
 */
export function createCollections(database: Database): void {
  db = database;
}

function rowToIdentity(row: Row): OidcIdentity {
  return {
    id: String(row.id),
    issuer: String(row.issuer),
    subject: String(row.subject),
    username: String(row.username),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/** The `ui_preferences` key a linked identity's settings are filed under. */
export function preferencesKeyFor(identity: Pick<OidcIdentity, 'id'>): string {
  return oidcSubjectKey(identity.id);
}

/**
 * The linked identity currently holding a username, newest first when more
 * than one issuer shares it. Undefined for a name no subject holds.
 * @param username
 */
export function findOidcIdentityByUsername(username: string): OidcIdentity | undefined {
  if (!db) {
    return undefined;
  }
  const row = db
    .prepare(
      'SELECT * FROM oidc_identities WHERE username = ? ORDER BY updated_at DESC, id LIMIT 1',
    )
    .get(username);
  return row ? rowToIdentity(row) : undefined;
}

/**
 * The `ui_preferences` key for a signed-in OIDC user: the linked identity's
 * key, or the plain username while no login has linked one yet (a legacy row).
 * @param username
 */
export function resolveOidcPreferencesKey(username: string): string {
  const identity = findOidcIdentityByUsername(username);
  return identity ? preferencesKeyFor(identity) : username;
}

/**
 * Resolve a validated OIDC login to its identity, linking it on first sight.
 *
 * - (issuer, subject) already linked: that identity. A changed username is
 *   written through; preferences follow because they key on the identity.
 * - Unknown subject, username free, and a legacy preferences row exists for it:
 *   a new identity inherits that row, once. This is the migration path.
 * - Unknown subject, username already held by another subject: a fresh
 *   identity with no inherited settings, and the previous holder's copy of the
 *   name is released. The old settings stay with the old subject.
 *
 * Returns undefined only when the store is not initialized. The whole decision
 * runs in one immediate transaction.
 * @param claims
 */
export function linkOidcIdentity(claims: OidcIdentityClaims): OidcIdentity | undefined {
  const database = db;
  if (!database) {
    return undefined;
  }
  const { issuer, subject, username } = claims;
  const nowIso = (claims.now ?? new Date()).toISOString();

  return database.transaction(() => {
    const existing = database
      .prepare('SELECT * FROM oidc_identities WHERE issuer = ? AND subject = ?')
      .get(issuer, subject);
    if (existing && existing.username === username) {
      return rowToIdentity(existing);
    }

    const holders = database
      .prepare('SELECT id, issuer FROM oidc_identities WHERE username = ? AND id <> ?')
      .all(username, existing ? String(existing.id) : '');
    if (holders.length > 0) {
      log.warn(
        { issuer, heldBy: holders.map((holder) => String(holder.id)) },
        'OIDC username already linked to a different subject; the previous holder keeps its settings',
      );
    }
    // The (issuer, username) unique index allows one holder per issuer, so the
    // previous holder at this issuer lets go of the name before it is taken.
    database
      .prepare(
        'UPDATE oidc_identities SET username = NULL, updated_at = ? WHERE issuer = ? AND username = ? AND id <> ?',
      )
      .run(nowIso, issuer, username, existing ? String(existing.id) : '');

    if (existing) {
      database
        .prepare('UPDATE oidc_identities SET username = ?, updated_at = ? WHERE id = ?')
        .run(username, nowIso, String(existing.id));
      log.info({ id: String(existing.id), issuer }, 'OIDC identity username changed');
      return rowToIdentity(
        database
          .prepare('SELECT * FROM oidc_identities WHERE id = ?')
          .get(String(existing.id)) as Row,
      );
    }

    const id = crypto.randomUUID();
    database
      .prepare(
        `INSERT INTO oidc_identities (id, issuer, subject, username, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, issuer, subject, username, nowIso, nowIso);

    if (holders.length === 0) {
      const inherited = database
        .prepare('UPDATE ui_preferences SET username = ? WHERE username = ?')
        .run(preferencesKeyFor({ id }), username);
      if (inherited.changes > 0) {
        log.info({ id, issuer }, 'OIDC identity linked a legacy preferences row');
      }
      // Keys the name minted before it was linked follow the identity too, the
      // way preferences did, unless a local user holds the name: `user:<name>`
      // is then not provably this subject's and stays where it is.
      const keys = database
        .prepare(
          `UPDATE api_keys SET created_by = ?, created_by_name = ?
            WHERE parent_key_id IS NULL AND created_by = ?
              AND NOT EXISTS (SELECT 1 FROM users WHERE username_key = ?)`,
        )
        .run(userOwner(username, id), username.trim(), userOwner(username), username.toLowerCase());
      if (keys.changes > 0) {
        log.info({ id, issuer, keys: keys.changes }, 'OIDC identity linked legacy API keys');
      }
    }
    log.info({ id, issuer }, 'Created OIDC identity');
    return rowToIdentity(
      database.prepare('SELECT * FROM oidc_identities WHERE id = ?').get(id) as Row,
    );
  });
}
