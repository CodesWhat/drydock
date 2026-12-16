/**
 * Reading and writing the serialized user inside an express-session payload.
 *
 * Split out of auth-session.ts so the authenticator chain can restore an
 * identity without pulling in the session store, its secret, and LokiJS behind
 * it. Nothing here touches state: it parses a string and validates its shape.
 *
 * Three shapes exist. The legacy `{ username }` shape is what every release up
 * to v1.7 wrote and stays readable. Schema v2 adds a `kind`: `local` carries the
 * stable subject fields (spec 11.1.2), `oidc` marks a session whose identity the
 * identity provider owns. Whether a parsed session is still *valid* (subject
 * version, factor assurance) is decided in totp-identity.ts, not here.
 */

import joi from 'joi';
import type { SessionUser } from './auth-types.js';
import { ROLES, type Role } from './roles.js';

const SUBJECT_ID_PATTERN = /^[0-9a-f]{64}$/;

const legacySchema = joi
  .object({
    username: joi.string().required(),
  })
  .required()
  .unknown(false);

const v2LocalSchema = joi
  .object({
    v: joi.number().valid(2).required(),
    kind: joi.string().valid('local').required(),
    username: joi.string().required(),
    subjectId: joi.string().pattern(SUBJECT_ID_PATTERN).required(),
    providerId: joi.string().required(),
    assurance: joi.string().valid('password', 'totp', 'recovery').required(),
    factorVersion: joi.number().integer().min(0).required(),
    // Absent on a session minted before the revocation marker existed: it
    // reads as issued at 0, which is older than any marker ever set.
    issuedAt: joi.number().integer().min(0),
  })
  .required()
  .unknown(false);

const v2OidcSchema = joi
  .object({
    v: joi.number().valid(2).required(),
    kind: joi.string().valid('oidc').required(),
    username: joi.string().required(),
    // Absent on a session minted before group-to-role mapping, or while none is configured.
    role: joi.string().valid(...ROLES),
    // Absent on a session minted before the provider was recorded.
    providerId: joi.string(),
    // Absent on a session minted before OIDC identities were linked.
    identityId: joi.string(),
    // The provider's session id and subject, kept for back-channel logout.
    // Absent when the provider sent none, and on older sessions.
    idpSidHash: joi.string(),
    idpSubHash: joi.string(),
    idpIssHash: joi.string(),
    idpClientIdHash: joi.string(),
    // When the login completed. A back-channel logout only ends sessions at or before it.
    issuedAt: joi.number().integer().min(0),
  })
  .required()
  .unknown(false);

const validationOptions = { convert: false, stripUnknown: false };

type ParsedObject = Record<string, unknown>;

function validate(schema: joi.ObjectSchema, value: unknown): ParsedObject {
  const validated = schema.validate(value, validationOptions);
  if (validated.error) {
    throw new Error(validated.error.message);
  }
  return validated.value as ParsedObject;
}

/** Parse an already JSON-decoded session user into its typed shape. */
function parseSessionUserValue(value: unknown): SessionUser {
  const version = (value as ParsedObject | null)?.v;
  if (version === undefined) {
    return { username: validate(legacySchema, value).username as string };
  }

  const kind = (value as ParsedObject).kind;
  if (kind === 'oidc') {
    const oidc = validate(v2OidcSchema, value);
    const role = oidc.role as Role | undefined;
    const providerId = oidc.providerId as string | undefined;
    const identityId = oidc.identityId as string | undefined;
    const idpSidHash = oidc.idpSidHash as string | undefined;
    const idpSubHash = oidc.idpSubHash as string | undefined;
    const idpIssHash = oidc.idpIssHash as string | undefined;
    const idpClientIdHash = oidc.idpClientIdHash as string | undefined;
    const issuedAt = oidc.issuedAt as number | undefined;
    return {
      username: oidc.username as string,
      identity: {
        type: 'oidc',
        ...(role === undefined ? {} : { role }),
        ...(providerId === undefined ? {} : { providerId }),
        ...(identityId === undefined ? {} : { identityId }),
        ...(idpSidHash === undefined ? {} : { idpSidHash }),
        ...(idpSubHash === undefined ? {} : { idpSubHash }),
        ...(idpIssHash === undefined ? {} : { idpIssHash }),
        ...(idpClientIdHash === undefined ? {} : { idpClientIdHash }),
        ...(issuedAt === undefined ? {} : { issuedAt }),
      },
    };
  }

  const local = validate(v2LocalSchema, value);
  return {
    username: local.username as string,
    identity: {
      type: 'local',
      subjectId: local.subjectId as string,
      providerId: local.providerId as string,
      assurance: local.assurance as 'password' | 'totp' | 'recovery',
      factorVersion: local.factorVersion as number,
      issuedAt: (local.issuedAt as number | undefined) ?? 0,
    },
  };
}

export function deserializeSessionUser(serializedUser: unknown): SessionUser {
  if (typeof serializedUser !== 'string') {
    throw new Error('Serialized user must be a JSON string');
  }

  let parsedUser: unknown;
  try {
    parsedUser = JSON.parse(serializedUser);
  } catch {
    throw new Error('Serialized user JSON is malformed');
  }

  return parseSessionUserValue(parsedUser);
}

/**
 * The stored form of a session user. A user with no identity serializes to the
 * legacy shape byte for byte, so a session that was legacy stays unchanged.
 */
export function serializeSessionUser(user: SessionUser): string {
  const { identity } = user;
  if (identity === undefined) {
    return JSON.stringify({ username: user.username });
  }
  if (identity.type === 'oidc') {
    return JSON.stringify({
      v: 2,
      kind: 'oidc',
      username: user.username,
      ...(identity.role === undefined ? {} : { role: identity.role }),
      ...(identity.providerId === undefined ? {} : { providerId: identity.providerId }),
      ...(identity.identityId === undefined ? {} : { identityId: identity.identityId }),
      ...(identity.idpSidHash === undefined ? {} : { idpSidHash: identity.idpSidHash }),
      ...(identity.idpSubHash === undefined ? {} : { idpSubHash: identity.idpSubHash }),
      ...(identity.idpIssHash === undefined ? {} : { idpIssHash: identity.idpIssHash }),
      ...(identity.idpClientIdHash === undefined
        ? {}
        : { idpClientIdHash: identity.idpClientIdHash }),
      ...(identity.issuedAt === undefined ? {} : { issuedAt: identity.issuedAt }),
    });
  }
  return JSON.stringify({
    v: 2,
    kind: 'local',
    username: user.username,
    subjectId: identity.subjectId,
    providerId: identity.providerId,
    assurance: identity.assurance,
    factorVersion: identity.factorVersion,
    issuedAt: identity.issuedAt,
  });
}

/**
 * The username a stored session payload names, for code that scans raw session
 * rows (the concurrent-session limit, the upgrade rate-limit key). Accepts the
 * string form express-session stores and an already-decoded object, and
 * answers undefined for anything that would not deserialize. It says nothing
 * about whether the session is still valid.
 */
export function readSessionUsername(rawUser: unknown): string | undefined {
  return readSessionUser(rawUser)?.username;
}

function readSessionUser(rawUser: unknown): SessionUser | undefined {
  let value = rawUser;
  if (typeof rawUser === 'string') {
    try {
      value = JSON.parse(rawUser);
    } catch {
      return undefined;
    }
  }
  if (value === null || typeof value !== 'object') {
    return undefined;
  }

  try {
    return parseSessionUserValue(value);
  } catch {
    return undefined;
  }
}

/**
 * The key a person's sessions are grouped under: the linked OIDC identity when
 * the session recorded one, the username otherwise. A rename at the IdP keeps
 * the identity, and a name handed to another subject starts a new group. The
 * two forms are prefixed so an IdP-chosen username can never spell an identity.
 */
export function sessionSubjectKey(username: string, identityId?: string): string {
  return identityId === undefined ? `user:${username}` : `identity:${identityId}`;
}

/**
 * {@link sessionSubjectKey} of a stored session payload, for code that scans
 * raw session rows. Undefined for anything that would not deserialize.
 */
export function readSessionSubjectKey(rawUser: unknown): string | undefined {
  const user = readSessionUser(rawUser);
  if (user === undefined) {
    return undefined;
  }
  return sessionSubjectKey(
    user.username,
    user.identity?.type === 'oidc' ? user.identity.identityId : undefined,
  );
}
