import { errorResponse, jsonResponse, noContentResponse } from '../common.js';

const ROLE_VALUES = ['viewer', 'operator', 'admin'] as const;

const userRecord = {
  type: 'object',
  required: [
    'id',
    'username',
    'role',
    'disabled',
    'source',
    'createdAt',
    'updatedAt',
    'twoFactor',
  ],
  properties: {
    id: {
      type: 'string',
      description:
        'A UUID for a database user. For an environment user, the id of its Basic provider.',
    },
    username: { type: 'string' },
    role: { type: 'string', enum: ROLE_VALUES },
    disabled: { type: 'boolean' },
    source: {
      type: 'string',
      enum: ['database', 'environment'],
      description: 'Environment users come from DD_AUTH_BASIC_* and are read-only here.',
    },
    createdAt: { type: ['string', 'null'], format: 'date-time' },
    updatedAt: { type: ['string', 'null'], format: 'date-time' },
    twoFactor: {
      type: 'boolean',
      description: 'Whether the user has an active second factor.',
    },
    shadowed: {
      type: 'boolean',
      description:
        'Present and true on a database user hidden by an environment user of the same name. It cannot sign in.',
    },
  },
  additionalProperties: false,
} as const;

const userIdPathParam = {
  name: 'id',
  in: 'path',
  required: true,
  description: 'User id',
  schema: { type: 'string' },
} as const;

const SESSION_ONLY_NOTE =
  'Session only: an API key gets 403 whatever its scopes. Needs the admin role.';

export const userPaths = {
  '/api/v1/users': {
    get: {
      tags: ['Users'],
      summary: 'List local users',
      operationId: 'listUsers',
      description: `Returns the database users followed by the users configured through DD_AUTH_BASIC_*, which are read-only. The password hash is never returned. ${SESSION_ONLY_NOTE}`,
      responses: {
        200: jsonResponse('The users', {
          type: 'object',
          required: ['data'],
          properties: { data: { type: 'array', items: userRecord } },
        }),
        401: errorResponse('Authentication required'),
        403: errorResponse('The caller is an API key, or lacks the admin role'),
      },
    },
    post: {
      tags: ['Users'],
      summary: 'Create a local user',
      operationId: 'createUser',
      description: `Creates a database user whose password is stored as an argon2id hash. Usernames are 1 to 64 characters of letters, digits, ".", "_", "@" and "-", unique ignoring case, and cannot be changed later. A name already used by an environment user is a 409 with details.reason managed-by-environment. Passwords are 12 to 1024 characters and cannot contain a colon, which a Basic credential cannot carry. Anonymous access and a session signed in with a recovery code get 403. Audited as user-created. ${SESSION_ONLY_NOTE}`,
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['username', 'password', 'role'],
              properties: {
                username: { type: 'string', minLength: 1, maxLength: 64 },
                password: { type: 'string', minLength: 12, maxLength: 1024 },
                role: { type: 'string', enum: ROLE_VALUES },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        201: jsonResponse('The created user', userRecord),
        400: errorResponse('Invalid username, password or role'),
        401: errorResponse('Authentication required'),
        403: errorResponse('The caller is an API key, anonymous, or lacks the admin role'),
        409: errorResponse(
          'The name is taken (details.reason username-taken) or configured in the environment (managed-by-environment)',
        ),
      },
    },
  },
  '/api/v1/users/{id}': {
    patch: {
      tags: ['Users'],
      summary: 'Change a local user',
      operationId: 'updateUser',
      description: `Changes the role, the disabled flag or the password of a database user. A role change applies on that user's next request. Disabling a user or resetting a password signs the user out everywhere at once. You cannot disable or lower your own account (409, details.reason self-modification), and a change that would leave nothing granting admin is refused (409, last-admin). An environment user is 409 managed-by-environment. Audited as user-updated; the audit row names the fields, never the password. ${SESSION_ONLY_NOTE}`,
      parameters: [userIdPathParam],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              minProperties: 1,
              properties: {
                role: { type: 'string', enum: ROLE_VALUES },
                disabled: { type: 'boolean' },
                password: { type: 'string', minLength: 12, maxLength: 1024 },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        200: jsonResponse('The updated user', userRecord),
        400: errorResponse('Invalid or empty body'),
        401: errorResponse('Authentication required'),
        403: errorResponse('The caller is an API key, anonymous, or lacks the admin role'),
        404: errorResponse('No such user'),
        409: errorResponse('self-modification, last-admin or managed-by-environment'),
      },
    },
    delete: {
      tags: ['Users'],
      summary: 'Delete a local user',
      operationId: 'deleteUser',
      description: `Deletes a database user, signs the user out everywhere, and removes the user's second factor and recovery codes so a later user with the same name inherits nothing. You cannot delete yourself (409, self-modification) or the last admin (409, last-admin). Audited as user-deleted. ${SESSION_ONLY_NOTE}`,
      parameters: [userIdPathParam],
      responses: {
        204: noContentResponse,
        401: errorResponse('Authentication required'),
        403: errorResponse('The caller is an API key, anonymous, or lacks the admin role'),
        404: errorResponse('No such user'),
        409: errorResponse('self-modification, last-admin or managed-by-environment'),
      },
    },
  },
} as const;
