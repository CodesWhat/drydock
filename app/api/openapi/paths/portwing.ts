import { errorResponse, jsonResponse, noContentResponse } from '../common.js';

const agentKeyRecord = {
  type: 'object',
  required: ['keyId', 'pubkey', 'label', 'createdAt', 'revokedAt'],
  properties: {
    keyId: {
      type: 'string',
      description: 'Derived key identifier: hex(SHA-256(raw32Bytes)[:8]) — 16 lowercase hex chars',
      pattern: '^[0-9a-f]{16}$',
    },
    pubkey: {
      type: 'string',
      description: 'Ed25519 public key encoded as standard base64 (44 chars)',
      minLength: 44,
      maxLength: 44,
    },
    label: {
      type: 'string',
      description: 'Human-readable name assigned by the operator',
    },
    createdAt: {
      type: 'string',
      format: 'date-time',
      description: 'ISO-8601 UTC timestamp when the key was registered',
    },
    revokedAt: {
      type: ['string', 'null'],
      format: 'date-time',
      description: 'ISO-8601 UTC timestamp when the key was revoked, or null if still active',
    },
  },
  additionalProperties: false,
} as const;

const enrollmentCodeFields = {
  codeId: {
    type: 'string',
    description: 'Non-secret code identifier: 12 lowercase hex chars. Safe to log and display.',
    pattern: '^[0-9a-f]{12}$',
  },
  label: { type: 'string', description: 'Operator-supplied description, at most 64 characters' },
  createdAt: { type: 'string', format: 'date-time' },
  createdBy: { type: 'string', description: 'Who minted the code, as user:<username>' },
  expiresAt: { type: 'string', format: 'date-time' },
  status: {
    type: 'string',
    enum: ['pending', 'consumed', 'expired', 'revoked'],
    description: 'Derived at read time. consumed wins over revoked, which wins over expired.',
  },
  revokedAt: { type: 'string', format: 'date-time' },
  revokedBy: { type: 'string' },
  consumedAt: { type: 'string', format: 'date-time' },
  consumedKeyId: {
    type: 'string',
    description: 'Key id the agent enrolled with: 16 lowercase hex chars',
  },
  consumedAgentName: { type: 'string', description: 'Agent name the enrolled key bound' },
} as const;

const enrollmentCodeRecord = {
  type: 'object',
  required: ['codeId', 'label', 'createdAt', 'createdBy', 'expiresAt', 'status'],
  properties: enrollmentCodeFields,
  additionalProperties: false,
} as const;

const codeIdPathParam = {
  name: 'codeId',
  in: 'path',
  required: true,
  description: 'Enrollment code identifier: exactly 12 lowercase hex characters',
  schema: { type: 'string', pattern: '^[0-9a-f]{12}$' },
} as const;

const availabilityNote =
  'Enabled by default; set DD_EXPERIMENTAL_PORTWING=false for an emergency disable.';

const keyIdPathParam = {
  name: 'keyId',
  in: 'path',
  required: true,
  description: 'Key identifier — exactly 16 lowercase hex characters',
  schema: { type: 'string', pattern: '^[0-9a-f]{16}$' },
} as const;

export const portwingPaths = {
  '/api/v1/portwing/enrollment-codes': {
    get: {
      tags: ['Portwing'],
      summary: 'List edge enrollment codes',
      operationId: 'listPortwingEnrollmentCodes',
      description: `Returns every enrollment code, newest first, with a derived status. Only a digest of each code is stored, so no secret is ever returned. Codes that expired unused are audited the first time they are listed after lapsing. Session only: an API key gets 403. ${availabilityNote}`,
      responses: {
        200: jsonResponse('Array of enrollment code records', {
          type: 'array',
          items: enrollmentCodeRecord,
        }),
        401: errorResponse('Authentication required'),
        403: errorResponse('The caller is an API key, or lacks the admin role'),
      },
    },
    post: {
      tags: ['Portwing'],
      summary: 'Mint a single-use edge enrollment code',
      operationId: 'createPortwingEnrollmentCode',
      description: `Mints a 128-bit, single-use code an agent presents as \`ENROLL_CODE\` on its first Edge connection to register a key it generated itself. The plaintext \`code\` is in this response only and is stored as a digest, so it cannot be shown again. A code lives 24 hours by default and at most 7 days. Plaintext (non-TLS) enrollment is refused unless both DD_PORTWING_ALLOW_INSECURE_ENROLLMENT and DD_PORTWING_ALLOW_INSECURE_EDGE_URL are set on the controller. A browser session that signed in with a two-factor recovery code is refused with 403 and \`details.reason\` of \`recovery-assurance\`. ${availabilityNote}`,
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['label'],
              properties: {
                label: {
                  type: 'string',
                  maxLength: 64,
                  description:
                    'Human-readable description. The enrolled key is registered under it.',
                },
                expiresInHours: {
                  type: 'number',
                  exclusiveMinimum: 0,
                  maximum: 168,
                  default: 24,
                  description: 'Lifetime in hours, at most 168 (7 days)',
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        201: jsonResponse('Code minted. Copy the code now: it is not retrievable later.', {
          type: 'object',
          required: [...enrollmentCodeRecord.required, 'code'],
          properties: {
            ...enrollmentCodeFields,
            code: {
              type: 'string',
              description: 'The plaintext enrollment code, `dde_<codeId>_<secret>`',
              pattern: '^dde_[0-9a-f]{12}_[A-Za-z0-9_-]{22}$',
            },
          },
          additionalProperties: false,
        }),
        400: errorResponse('Invalid label or expiresInHours'),
        401: errorResponse('Authentication required'),
        403: errorResponse(
          'The caller is an API key or lacks the admin role, or the calling session signed in with a recovery code',
        ),
        409: errorResponse('Too many enrollment codes are pending; revoke unused ones first'),
      },
    },
  },
  '/api/v1/portwing/enrollment-codes/{codeId}': {
    delete: {
      tags: ['Portwing'],
      summary: 'Revoke an unused enrollment code',
      operationId: 'revokePortwingEnrollmentCode',
      description: `Revokes a code that has not been used. A later enrollment with it is refused with \`enroll-code-revoked\`. A key an agent already enrolled with is unaffected: revoke that through the key registry. ${availabilityNote}`,
      parameters: [codeIdPathParam],
      responses: {
        204: noContentResponse,
        400: errorResponse('Invalid codeId format: must be exactly 12 lowercase hex characters'),
        401: errorResponse('Authentication required'),
        403: errorResponse('The caller is an API key, or lacks the admin role'),
        404: errorResponse('No enrollment code with the given codeId'),
        409: errorResponse('The code was already used or revoked'),
      },
    },
  },
  '/api/v1/portwing/keys': {
    get: {
      tags: ['Portwing'],
      summary: 'List all registered edge-agent keys',
      operationId: 'listPortwingKeys',
      description: `Returns all keys — active and revoked. ${availabilityNote}`,
      responses: {
        200: jsonResponse('Array of agent key records', {
          type: 'array',
          items: agentKeyRecord,
        }),
        401: errorResponse('Authentication required'),
        403: errorResponse('The caller is an API key, or lacks the admin role'),
      },
    },
    post: {
      tags: ['Portwing'],
      summary: 'Register a new authorized edge-agent key',
      operationId: 'createPortwingKey',
      description: `Registers a new Ed25519 public key for edge agent authentication. ${availabilityNote} A browser session that signed in with a two-factor recovery code is refused with 403 and \`details.reason\` of \`recovery-assurance\`: an agent key outlives a factor reset, so registering one needs a sign-in with a code from the authenticator app. Such a session can still list and revoke keys.`,
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['pubkeyBase64', 'label'],
              properties: {
                pubkeyBase64: {
                  type: 'string',
                  description:
                    'Ed25519 public key encoded as standard base64; must decode to exactly 32 bytes',
                },
                label: {
                  type: 'string',
                  description: 'Human-readable identifier for this key',
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        201: jsonResponse('Key registered', {
          type: 'object',
          required: ['keyId', 'label', 'createdAt'],
          properties: {
            keyId: {
              type: 'string',
              pattern: '^[0-9a-f]{16}$',
              description: 'Derived 16-char hex key identifier',
            },
            label: { type: 'string' },
            createdAt: { type: 'string', format: 'date-time' },
          },
          additionalProperties: false,
        }),
        400: errorResponse('Malformed request — invalid pubkeyBase64 or missing fields'),
        401: errorResponse('Authentication required'),
        403: errorResponse(
          'The caller is an API key, anonymous, or lacks the admin role, or the calling session signed in with a recovery code',
        ),
        409: errorResponse('An active key with this keyId already exists'),
      },
    },
  },
  '/api/v1/portwing/keys/{keyId}': {
    delete: {
      tags: ['Portwing'],
      summary: 'Revoke a registered edge-agent key',
      operationId: 'revokePortwingKey',
      description: `Revokes the key and disconnects any live WebSocket session authenticated with it. ${availabilityNote}`,
      parameters: [keyIdPathParam],
      responses: {
        204: noContentResponse,
        400: errorResponse('Invalid keyId format — must be exactly 16 lowercase hex characters'),
        401: errorResponse('Authentication required'),
        403: errorResponse('The caller is an API key, or lacks the admin role'),
        404: errorResponse('No active key found with the given keyId'),
      },
    },
  },
} as const;
