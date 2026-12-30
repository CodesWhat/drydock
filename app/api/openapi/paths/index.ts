import {
  agentNamePathParam,
  containerNamePathParam,
  errorResponse,
  genericObjectSchema,
  iconProviderPathParam,
  iconSlugPathParam,
  jsonResponse,
  notificationRuleIdPathParam,
  operationIdPathParam,
} from '../common.js';
import { apiKeyPaths } from './api-keys.js';
import { approvalPaths } from './approvals.js';
import { authPaths } from './auth.js';
import { buildPaths } from './builds.js';
import { categoryTriggerPaths } from './category-triggers.js';
import { cleanupPaths } from './cleanup.js';
import { componentReadPaths } from './component-read.js';
import { configPaths } from './config.js';
import { containerPaths } from './containers.js';
import { dependencyGroupPaths } from './dependency-groups.js';
import { gpuPaths } from './gpus.js';
import { groupPolicyPaths } from './group-policies.js';
import { imagePaths } from './images.js';
import { labelOverridePaths } from './label-overrides.js';
import { notificationOutboxPaths } from './notification-outbox.js';
import { notificationSilencePaths } from './notification-silences.js';
import { portwingPaths } from './portwing.js';
import { statsPaths } from './stats.js';
import { totpFactorPaths } from './totp-factor.js';
import { triggerPaths } from './triggers.js';
import { userPaths } from './users.js';
import { volumePaths } from './volumes.js';
import { watcherInventoryPaths } from './watcher-inventory.js';

const updateOperationIdPathParam = {
  name: 'id',
  in: 'path',
  required: true,
  description: 'Update operation identifier',
  schema: { type: 'string' },
} as const;

const webhookAgentQueryParam = {
  name: 'agent',
  in: 'query',
  required: false,
  description:
    'Agent name used to disambiguate duplicate container names; use __local__ for controller-local containers without an agent',
  schema: { type: 'string' },
} as const;

const webhookWatcherQueryParam = {
  name: 'watcher',
  in: 'query',
  required: false,
  description: 'Watcher name used to disambiguate duplicate container names',
  schema: { type: 'string' },
} as const;

type ErrorResponses = Record<number, ReturnType<typeof errorResponse>>;

function createWebhookContainerActionPost({
  summary,
  operationId,
  successDescription,
  notFoundMessage,
}: {
  summary: string;
  operationId: string;
  successDescription: string;
  notFoundMessage: string;
}) {
  const errorResponses: ErrorResponses = {
    401: errorResponse('Missing or invalid webhook authorization header'),
    403: errorResponse('Webhooks are disabled for container'),
    404: errorResponse(notFoundMessage),
    409: errorResponse(
      operationId === 'webhookUpdateContainer'
        ? 'Ambiguous container name or update cannot be queued'
        : 'Ambiguous container name',
    ),
    500: errorResponse('Webhook execution failed'),
  };

  const successResponses =
    operationId === 'webhookUpdateContainer'
      ? {
          202: jsonResponse('Container update accepted', {
            $ref: '#/components/schemas/WebhookContainerUpdateAcceptedResponse',
          }),
        }
      : {
          200: jsonResponse(successDescription, {
            $ref: '#/components/schemas/WebhookContainerActionResponse',
          }),
        };

  return {
    post: {
      tags: ['Webhook', 'Actions'],
      summary,
      operationId,
      security: [{ webhookBearerAuth: [] }],
      parameters: [containerNamePathParam, webhookAgentQueryParam, webhookWatcherQueryParam],
      responses: {
        ...successResponses,
        ...errorResponses,
      },
    },
  };
}

const registryWebhookProviderPathParam = {
  name: 'provider',
  in: 'path',
  required: true,
  description:
    'Registry provider: dockerhub, ghcr, harbor, quay, acr, ecr or distribution. Use distribution for Docker Distribution notification envelopes (registry:2, GitLab, Gitea, Forgejo, Nexus), sent as application/json or application/vnd.docker.distribution.events.v1+json / v2+json.',
  schema: {
    type: 'string',
    enum: ['dockerhub', 'ghcr', 'harbor', 'quay', 'acr', 'ecr', 'distribution'],
  },
} as const;

const registryWebhookSecretPathParam = {
  name: 'secret',
  in: 'path',
  required: true,
  description:
    'Static registry webhook secret (DD_SERVER_WEBHOOK_STATICSECRET or the provider secret). It appears in registry-side logs, so use a dedicated, rotatable value.',
  schema: { type: 'string' },
} as const;

function createRegistryWebhookProviderPost({ withPathSecret }: { withPathSecret: boolean }) {
  return {
    tags: ['Webhook', 'Actions'],
    summary: withPathSecret
      ? 'Process a registry webhook authenticated by a secret in the URL path'
      : 'Process a registry webhook authenticated by Bearer, ?secret= or HMAC',
    operationId: withPathSecret
      ? 'processRegistryWebhookWithPathSecret'
      : 'processRegistryWebhookForProvider',
    parameters: withPathSecret
      ? [registryWebhookProviderPathParam, registryWebhookSecretPathParam]
      : [registryWebhookProviderPathParam],
    security: [{ registryWebhookStaticSecret: [] }, { registryWebhookSignature: [] }],
    responses: {
      202: jsonResponse('Registry webhook processed', {
        $ref: '#/components/schemas/RegistryWebhookResponse',
      }),
      400: errorResponse('Unsupported registry webhook payload or provider mismatch'),
      401: errorResponse('Missing or invalid registry webhook credentials'),
      403: errorResponse('Registry webhooks are disabled'),
      404: errorResponse('Unknown registry webhook provider'),
      429: errorResponse('Too many registry webhook requests'),
    },
  } as const;
}

export const openApiPaths = {
  '/health': {
    get: {
      tags: ['System'],
      summary: 'Health check',
      operationId: 'getHealth',
      security: [],
      responses: {
        200: jsonResponse('Health check response', {
          $ref: '#/components/schemas/HealthResponse',
        }),
        503: jsonResponse('Service is starting', {
          type: 'object',
          required: ['status', 'code', 'reason'],
          properties: {
            status: { type: 'string', enum: ['starting'] },
            code: {
              type: 'string',
              enum: ['service-unavailable'],
              description: 'Machine-readable error code.',
            },
            reason: { type: 'string' },
          },
          additionalProperties: false,
        }),
      },
    },
  },
  '/api/v1/openapi.json': {
    get: {
      tags: ['Docs'],
      summary: 'Get OpenAPI document',
      operationId: 'getOpenApiDocument',
      security: [],
      responses: {
        200: jsonResponse('OpenAPI document', { ...genericObjectSchema }),
      },
    },
  },
  '/api/v1/app': {
    get: {
      tags: ['System'],
      summary: 'Get application information',
      operationId: 'getAppInfo',
      responses: {
        200: jsonResponse('Application metadata', { $ref: '#/components/schemas/AppInfo' }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/webhook/watch': {
    post: {
      tags: ['Webhook', 'Actions'],
      summary: 'Trigger full watch cycle on all watchers',
      operationId: 'webhookWatchAll',
      security: [{ webhookBearerAuth: [] }],
      responses: {
        200: jsonResponse('Watch cycle triggered', {
          $ref: '#/components/schemas/WebhookWatchAllResponse',
        }),
        401: errorResponse('Missing or invalid webhook authorization header'),
        403: errorResponse('Webhooks are disabled'),
        500: errorResponse('Webhook execution failed'),
      },
    },
  },
  '/api/v1/webhook/watch/{containerName}': createWebhookContainerActionPost({
    summary: 'Trigger watch for a specific container by name',
    operationId: 'webhookWatchContainer',
    successDescription: 'Container watch triggered',
    notFoundMessage: 'Container not found',
  }),
  '/api/v1/webhook/update/{containerName}': createWebhookContainerActionPost({
    summary: 'Trigger update for a specific container by name',
    operationId: 'webhookUpdateContainer',
    successDescription: 'Container update triggered',
    notFoundMessage: 'Container or docker trigger not found',
  }),
  '/api/v1/webhooks/registry': {
    post: {
      tags: ['Webhook', 'Actions'],
      summary: 'Process a signed registry webhook and trigger matching container checks',
      operationId: 'processRegistryWebhook',
      security: [{ registryWebhookSignature: [] }],
      responses: {
        202: jsonResponse('Registry webhook processed', {
          $ref: '#/components/schemas/RegistryWebhookResponse',
        }),
        400: errorResponse('Unsupported registry webhook payload'),
        401: errorResponse('Missing or invalid registry webhook signature'),
        403: errorResponse('Registry webhooks are disabled'),
        429: errorResponse('Too many registry webhook requests'),
        500: errorResponse('Registry webhook secret is not configured'),
      },
    },
  },
  '/api/v1/webhooks/registry/{provider}': {
    post: createRegistryWebhookProviderPost({ withPathSecret: false }),
  },
  '/api/v1/webhooks/registry/{provider}/{secret}': {
    post: createRegistryWebhookProviderPost({ withPathSecret: true }),
  },
  ...apiKeyPaths,
  ...userPaths,
  ...authPaths,
  ...totpFactorPaths,
  '/api/v1/events/ui': {
    get: {
      tags: ['Realtime'],
      summary: 'Open authenticated UI SSE stream',
      operationId: 'openUiEventStream',
      responses: {
        200: {
          description: 'SSE stream',
          content: {
            'text/event-stream': {
              schema: { type: 'string' },
            },
          },
        },
        401: errorResponse('Authentication required'),
        429: errorResponse('SSE connection limit exceeded'),
      },
    },
  },
  '/api/v1/events/ui/self-update/{operationId}/ack': {
    post: {
      tags: ['Realtime', 'Actions'],
      summary: 'Acknowledge self-update event for this SSE client',
      operationId: 'acknowledgeSelfUpdate',
      parameters: [operationIdPathParam],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['clientId', 'clientToken'],
              properties: {
                clientId: { type: 'string' },
                clientToken: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        202: jsonResponse('Acknowledgement processed', {
          $ref: '#/components/schemas/SelfUpdateAckResponse',
        }),
        400: errorResponse('Missing required fields'),
        401: errorResponse('Authentication required'),
        403: errorResponse('Client token rejected'),
      },
    },
  },
  '/api/v1/log': {
    get: {
      tags: ['Logs'],
      summary: 'Get current log settings',
      operationId: 'getLogSettings',
      responses: {
        200: jsonResponse('Log settings', { $ref: '#/components/schemas/LogSettings' }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/log/entries': {
    get: {
      tags: ['Logs'],
      summary: 'Get buffered log entries',
      operationId: 'getLogEntries',
      parameters: [
        {
          name: 'level',
          in: 'query',
          required: false,
          schema: { type: 'string', enum: ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] },
        },
        {
          name: 'component',
          in: 'query',
          required: false,
          schema: { type: 'string' },
        },
        {
          name: 'tail',
          in: 'query',
          required: false,
          schema: { type: 'integer', minimum: 0 },
        },
        {
          name: 'since',
          in: 'query',
          required: false,
          schema: { type: 'integer', minimum: 0 },
        },
      ],
      responses: {
        200: jsonResponse('Log entries', { $ref: '#/components/schemas/GenericArray' }),
        400: errorResponse('Invalid log query parameter'),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/log/components': {
    get: {
      tags: ['Logs'],
      summary: 'Get known log component names',
      operationId: 'getLogComponents',
      responses: {
        200: jsonResponse('Log component names', {
          type: 'array',
          items: { type: 'string' },
        }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/store': {
    get: {
      tags: ['System'],
      summary: 'Get storage configuration',
      operationId: 'getStoreConfig',
      responses: {
        200: jsonResponse('Store configuration', {
          $ref: '#/components/schemas/StoreConfigurationResponse',
        }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/debug/dump': {
    get: {
      tags: ['System'],
      summary: 'Download diagnostic debug dump',
      operationId: 'downloadDebugDump',
      parameters: [
        {
          name: 'minutes',
          in: 'query',
          required: false,
          description: 'How many recent minutes of event history to include',
          schema: { type: 'integer', minimum: 1, maximum: 1440, default: 30 },
        },
      ],
      responses: {
        200: {
          description: 'Redacted diagnostic dump JSON attachment',
          headers: {
            'Content-Disposition': {
              description: 'Attachment filename for the exported dump',
              schema: { type: 'string' },
            },
          },
          content: {
            'application/json': {
              schema: { ...genericObjectSchema },
            },
          },
        },
        401: errorResponse('Authentication required'),
        429: errorResponse('Debug dump rate limit exceeded'),
        500: errorResponse('Unable to generate debug dump'),
      },
    },
  },
  ...configPaths,
  ...labelOverridePaths,
  '/api/v1/server': {
    get: {
      tags: ['System'],
      summary: 'Get server configuration and compatibility details',
      operationId: 'getServerInfo',
      responses: {
        200: jsonResponse('Server details', { $ref: '#/components/schemas/ServerInfoResponse' }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/server/security/runtime': {
    get: {
      tags: ['System'],
      summary: 'Get runtime status of security tooling',
      operationId: 'getSecurityRuntimeStatus',
      responses: {
        200: jsonResponse('Security runtime status', {
          $ref: '#/components/schemas/SecurityRuntimeStatusResponse',
        }),
        401: errorResponse('Authentication required'),
        500: errorResponse('Runtime status lookup failed'),
      },
    },
  },
  '/api/v1/server/security/assets/{provider}/{operation}': {
    post: {
      tags: ['System'],
      summary: 'Pull or warm a Docker-backed scanner asset',
      operationId: 'manageScannerAsset',
      parameters: [
        {
          name: 'provider',
          in: 'path',
          required: true,
          schema: { type: 'string', enum: ['trivy', 'grype', 'syft', 'cosign'] },
        },
        {
          name: 'operation',
          in: 'path',
          required: true,
          schema: { type: 'string', enum: ['pull', 'warm'] },
        },
      ],
      requestBody: {
        required: false,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                username: { type: 'string' },
                password: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        200: jsonResponse('Scanner asset status', {
          $ref: '#/components/schemas/ScannerAssetStatus',
        }),
        400: errorResponse('Unsupported provider or operation'),
        401: errorResponse('Authentication required'),
        503: errorResponse('Scanner asset operation failed'),
      },
    },
  },
  ...containerPaths,
  ...statsPaths,
  ...gpuPaths,
  ...imagePaths,
  ...buildPaths,
  ...cleanupPaths,
  ...volumePaths,
  ...dependencyGroupPaths,
  ...groupPolicyPaths,
  '/api/v1/operations/summary': {
    get: {
      tags: ['Containers'],
      summary: 'Count update outcomes per UTC day',
      description:
        'Counts finished update operations per UTC day over the last 7, 30 or 90 days, ' +
        'zero-filled so every day is present. succeeded counts as applied, failed as failed ' +
        'and rolled-back as rolledBack. Queued, in-progress, expired and skipped-dependency ' +
        'operations are not counted, and neither are dry runs and staged writes, which ' +
        'replace no container. Operations run by agents are included. ' +
        'by=agent adds a per-agent total.',
      operationId: 'getOperationsSummary',
      parameters: [
        {
          name: 'range',
          in: 'query',
          required: false,
          description: 'Window ending today (UTC). Defaults to 30d.',
          schema: { type: 'string', enum: ['7d', '30d', '90d'], default: '30d' },
        },
        {
          name: 'by',
          in: 'query',
          required: false,
          description: 'agent adds a per-agent breakdown to the response.',
          schema: { type: 'string', enum: ['agent'] },
        },
      ],
      responses: {
        200: jsonResponse('Update outcomes per day', {
          $ref: '#/components/schemas/OperationsSummary',
        }),
        400: errorResponse('Invalid range or by parameter'),
        401: errorResponse('Authentication required'),
        500: errorResponse('Internal server error'),
      },
    },
  },
  '/api/v1/operations/{id}/cancel': {
    post: {
      tags: ['Containers', 'Actions'],
      summary: 'Request cancellation of an active update operation',
      operationId: 'cancelUpdateOperation',
      parameters: [updateOperationIdPathParam],
      responses: {
        200: jsonResponse('Operation cancelled immediately', {
          type: 'object',
          properties: {
            data: { $ref: '#/components/schemas/UpdateOperation' },
          },
          required: ['data'],
          additionalProperties: false,
        }),
        202: jsonResponse(
          'Cancellation requested; operation will abort at the next safe checkpoint',
          {
            type: 'object',
            properties: {
              data: { $ref: '#/components/schemas/UpdateOperation' },
            },
            required: ['data'],
            additionalProperties: false,
          },
        ),
        401: errorResponse('Authentication required'),
        404: errorResponse('Operation not found'),
        409: errorResponse('Operation is not active'),
        500: errorResponse('Internal server error'),
      },
    },
  },
  '/api/v1/update-operations/{id}': {
    get: {
      tags: ['Containers'],
      summary: 'Get a single update operation by id',
      operationId: 'getUpdateOperationById',
      parameters: [updateOperationIdPathParam],
      responses: {
        200: jsonResponse('Update operation', {
          $ref: '#/components/schemas/UpdateOperation',
        }),
        400: errorResponse('Operation id is required'),
        401: errorResponse('Authentication required'),
        404: errorResponse('Update operation not found'),
      },
    },
  },
  '/api/v1/self-update/{operationId}/status': {
    get: {
      tags: ['System'],
      summary: 'Get self-update operation status',
      operationId: 'getSelfUpdateOperationStatus',
      security: [],
      parameters: [operationIdPathParam],
      responses: {
        200: jsonResponse('Self-update operation status', {
          type: 'object',
          required: ['operationId', 'status', 'phase'],
          properties: {
            operationId: { type: 'string' },
            status: { type: 'string' },
            phase: { type: 'string' },
            completedAt: { type: 'string' },
          },
          additionalProperties: false,
        }),
        400: errorResponse('operationId is required'),
        404: errorResponse('Self-update operation not found'),
      },
    },
  },
  ...triggerPaths,
  ...categoryTriggerPaths,
  ...portwingPaths,
  ...componentReadPaths,
  ...watcherInventoryPaths,
  '/api/v1/agents': {
    get: {
      tags: ['Agents'],
      summary: 'List known agents with health and inventory stats',
      operationId: 'listAgents',
      responses: {
        200: jsonResponse('Agent list', {
          type: 'object',
          required: ['data', 'total'],
          properties: {
            data: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  hostMetricsUnavailable: {
                    type: 'boolean',
                    description:
                      'True when the edge agent reports that host metrics cannot be collected.',
                  },
                },
              },
            },
            total: { type: 'integer', minimum: 0 },
          },
        }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/agents/roster': {
    get: {
      tags: ['Agents'],
      summary: 'List exact names of live configured agent clients without status or configuration',
      operationId: 'getAgentRoster',
      responses: {
        200: jsonResponse('Agent identities', {
          type: 'object',
          required: ['data', 'total'],
          additionalProperties: false,
          properties: {
            data: {
              type: 'array',
              items: {
                type: 'object',
                required: ['name'],
                additionalProperties: false,
                properties: { name: { type: 'string' } },
              },
            },
            total: { type: 'integer', minimum: 0 },
          },
        }),
        401: errorResponse('Authentication required'),
        403: errorResponse('Missing required read scope'),
      },
    },
  },
  '/api/v1/agents/{name}/key-rotation': {
    get: {
      tags: ['Agents'],
      summary: 'Get public managed signing key status',
      operationId: 'getAgentKeyRotation',
      description:
        'Existing session access policy. API keys are rejected. Reports controller state without private credentials.',
      parameters: [agentNamePathParam],
      responses: {
        200: jsonResponse('Public rotation status', {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            root_key_id: { type: 'string' },
            current_key_id: { type: 'string' },
            pending_key_id: { type: 'string' },
            phase: { type: 'string', enum: ['idle', 'pending', 'awaiting-reconnect', 'aborted'] },
          },
        }),
        401: errorResponse('Authentication required'),
        403: errorResponse('API keys are not permitted'),
        404: errorResponse('Agent not found'),
      },
    },
    post: {
      tags: ['Agents'],
      summary: 'Rotate or abort an opted-in Portwing signing key',
      operationId: 'changeAgentKeyRotation',
      description:
        'Existing session access policy. API keys and recovery-assurance writes are rejected. Edge 202 means a fresh signed reconnect is still pending. Check status after reconnect or an uncertain result.',
      parameters: [agentNamePathParam],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['action'],
              additionalProperties: false,
              properties: { action: { type: 'string', enum: ['rotate', 'abort'] } },
            },
          },
        },
      },
      responses: {
        200: jsonResponse('Completed Standard rotation or cancellation; public key IDs only', {
          type: 'object',
        }),
        202: jsonResponse('Edge activation pending signed reconnect; public key IDs only', {
          type: 'object',
          properties: {
            current_key_id: { type: 'string' },
            pending_key_id: { type: 'string' },
            phase: { type: 'string', enum: ['awaiting-reconnect'] },
          },
        }),
        400: errorResponse('Provide exactly action rotate or abort'),
        401: errorResponse('Authentication required'),
        403: errorResponse('Credential management is not permitted'),
        404: errorResponse('Agent not found'),
        409: errorResponse('Managed rotation is disabled'),
        502: errorResponse('Remote result could not be confirmed; check status before retrying'),
      },
    },
  },
  '/api/v1/agents/{name}/audience-pin': {
    delete: {
      tags: ['Agents'],
      summary: 'Clear the pinned Portwing agent ID and rediscover it',
      operationId: 'clearAgentAudiencePin',
      description:
        'Admin role, session only. API keys and recovery-assurance sessions are rejected. Forgets the agent ID Drydock pinned for signature v3, lifts the signing stop an ID mismatch caused, and reads the ID the agent reports now. Use it after replacing a Portwing agent on purpose. An ID set with DD_AGENT_{name}_AUDIENCE is configuration and is not cleared here.',
      parameters: [agentNamePathParam],
      responses: {
        200: jsonResponse('Pin cleared', {
          type: 'object',
          required: ['cleared'],
          properties: {
            cleared: { type: 'boolean', description: 'False when the agent had no pin' },
            previous: { type: 'string', description: 'The agent ID that was pinned' },
            audience: { type: 'string', description: 'The agent ID pinned after rediscovery' },
          },
        }),
        401: errorResponse('Authentication required'),
        403: errorResponse('API keys and recovery-assurance sessions are not permitted'),
        404: errorResponse('Agent not found'),
        409: errorResponse(
          'The agent does not sign per request, or its ID is set by configuration',
        ),
        500: errorResponse('The pin file could not be changed'),
      },
    },
  },
  '/api/v1/agents/{name}/log/entries': {
    get: {
      tags: ['Agents'],
      summary: 'Get log entries from a connected agent',
      operationId: 'getAgentLogEntries',
      parameters: [
        agentNamePathParam,
        {
          name: 'level',
          in: 'query',
          required: false,
          schema: { type: 'string', enum: ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] },
        },
        {
          name: 'component',
          in: 'query',
          required: false,
          schema: { type: 'string' },
        },
        {
          name: 'tail',
          in: 'query',
          required: false,
          schema: { type: 'integer', minimum: 0 },
        },
        {
          name: 'since',
          in: 'query',
          required: false,
          schema: { type: 'integer', minimum: 0 },
        },
      ],
      responses: {
        200: jsonResponse('Agent log entries', { $ref: '#/components/schemas/GenericArray' }),
        400: errorResponse('Invalid log query parameter'),
        401: errorResponse('Authentication required'),
        404: errorResponse('Agent not found'),
        502: errorResponse('Failed to fetch logs from agent'),
        503: errorResponse('Agent is not connected'),
      },
    },
  },
  '/api/v1/audit': {
    get: {
      tags: ['Audit'],
      summary: 'Get audit entries with pagination and filtering',
      operationId: 'getAuditEntries',
      parameters: [
        { name: 'offset', in: 'query', required: false, schema: { type: 'integer', minimum: 0 } },
        {
          name: 'limit',
          in: 'query',
          required: false,
          schema: { type: 'integer', minimum: 1, maximum: 200 },
        },
        { name: 'action', in: 'query', required: false, schema: { type: 'string' } },
        { name: 'actions', in: 'query', required: false, schema: { type: 'string' } },
        { name: 'container', in: 'query', required: false, schema: { type: 'string' } },
        {
          name: 'actor',
          in: 'query',
          required: false,
          description:
            'Only entries caused by this user or API key; `system` matches automated events',
          schema: { type: 'string' },
        },
        {
          name: 'from',
          in: 'query',
          required: false,
          description:
            'Start of the range, inclusive. A timestamp is taken exactly; a bare date (`2026-11-29`) starts at 00:00 UTC that day. An unreadable value, or a `from` after `to`, is a 400.',
          schema: { type: 'string' },
        },
        {
          name: 'to',
          in: 'query',
          required: false,
          description:
            'End of the range, inclusive. A timestamp is taken exactly; a bare date (`2026-11-29`) runs to the end of that UTC day.',
          schema: { type: 'string' },
        },
      ],
      responses: {
        200: jsonResponse(
          'Audit entries page, with `retentionDays`: how many days entries are kept (`DD_AUDIT_RETENTION_DAYS`)',
          { $ref: '#/components/schemas/PaginatedResult' },
        ),
        400: errorResponse('Invalid audit query parameter or date range'),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/audit/export': {
    get: {
      tags: ['Audit'],
      summary: 'Export audit entries as CSV or JSON',
      operationId: 'exportAuditEntries',
      parameters: [
        {
          name: 'format',
          in: 'query',
          required: false,
          schema: { type: 'string', enum: ['csv', 'json'], default: 'csv' },
        },
        { name: 'action', in: 'query', required: false, schema: { type: 'string' } },
        { name: 'actions', in: 'query', required: false, schema: { type: 'string' } },
        { name: 'container', in: 'query', required: false, schema: { type: 'string' } },
        { name: 'actor', in: 'query', required: false, schema: { type: 'string' } },
        {
          name: 'from',
          in: 'query',
          required: false,
          description:
            'Start of the range, inclusive. A timestamp is taken exactly; a bare date (`2026-11-29`) starts at 00:00 UTC that day. An unreadable value, or a `from` after `to`, is a 400.',
          schema: { type: 'string' },
        },
        {
          name: 'to',
          in: 'query',
          required: false,
          description:
            'End of the range, inclusive. A timestamp is taken exactly; a bare date (`2026-11-29`) runs to the end of that UTC day.',
          schema: { type: 'string' },
        },
      ],
      responses: {
        200: {
          description:
            'Every matching entry, newest first, capped at 100000 rows (`X-Total-Count` carries the full match count and `X-Audit-Export-Truncated: true` is set when the cap cut the file short). CSV cells that start with =, +, - or @ are prefixed with an apostrophe.',
          content: {
            'text/csv': { schema: { type: 'string' } },
            'application/json': { schema: { $ref: '#/components/schemas/GenericArray' } },
          },
        },
        400: errorResponse('Invalid audit query parameter or date range'),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/icons/{provider}/{slug}': {
    get: {
      tags: ['Icons'],
      summary: 'Get icon from cache, bundled assets, or upstream CDN',
      operationId: 'getIcon',
      parameters: [iconProviderPathParam, iconSlugPathParam],
      responses: {
        200: {
          description: 'Icon content',
          content: {
            'image/svg+xml': { schema: { type: 'string', format: 'binary' } },
            'image/png': { schema: { type: 'string', format: 'binary' } },
          },
        },
        400: errorResponse('Invalid icon request'),
        401: errorResponse('Authentication required'),
        404: errorResponse('Icon not found'),
        429: errorResponse('Too many requests'),
        502: errorResponse('Unable to fetch icon upstream'),
      },
    },
  },
  '/api/v1/icons/cache': {
    delete: {
      tags: ['Icons'],
      summary: 'Clear icon cache',
      operationId: 'clearIconCache',
      responses: {
        200: jsonResponse('Cache clear result', {
          $ref: '#/components/schemas/IconCacheClearResponse',
        }),
        401: errorResponse('Authentication required'),
        500: errorResponse('Failed to clear icon cache'),
      },
    },
  },
  '/api/v1/settings': {
    get: {
      tags: ['System'],
      summary: 'Get API settings',
      operationId: 'getSettings',
      responses: {
        200: jsonResponse('Settings payload', { $ref: '#/components/schemas/Settings' }),
        401: errorResponse('Authentication required'),
      },
    },
    patch: {
      tags: ['System'],
      summary: 'Partially update API settings',
      operationId: 'updateSettings',
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                internetlessMode: { type: 'boolean' },
                updateMode: { type: 'string', enum: ['notify', 'manual', 'auto'] },
              },
              minProperties: 1,
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        200: jsonResponse('Updated settings', { $ref: '#/components/schemas/Settings' }),
        400: errorResponse('Invalid settings payload'),
        401: errorResponse('Authentication required'),
      },
    },
    put: {
      tags: ['System'],
      summary: 'Update API settings (deprecated; use PATCH)',
      operationId: 'updateSettingsDeprecatedPut',
      deprecated: true,
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                internetlessMode: { type: 'boolean' },
                updateMode: { type: 'string', enum: ['notify', 'manual', 'auto'] },
              },
              minProperties: 1,
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        200: jsonResponse('Updated settings', { $ref: '#/components/schemas/Settings' }),
        400: errorResponse('Invalid settings payload'),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/preferences': {
    get: {
      tags: ['System'],
      summary: 'Get synced UI preferences for the current user',
      operationId: 'getPreferences',
      responses: {
        200: jsonResponse('Preferences payload', { $ref: '#/components/schemas/Preferences' }),
        401: errorResponse('Authentication required'),
        403: errorResponse('Sync is not available in anonymous mode or to API keys'),
      },
    },
    patch: {
      tags: ['System'],
      summary: 'Replace synced UI preferences for the current user (full-replace semantics)',
      operationId: 'updatePreferences',
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                apiVersion: { type: 'integer', enum: [1] },
                schemaVersion: { type: 'integer', minimum: 1 },
                preferences: { type: 'object', additionalProperties: true },
                // The `revision` from the last GET/PATCH response. When it no longer
                // matches the stored document the write is refused with 409
                // PREFERENCES_REVISION_STALE. Omit for an unconditional write.
                revision: { type: 'integer', minimum: 0 },
              },
              required: ['apiVersion', 'schemaVersion', 'preferences'],
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        200: jsonResponse('Updated preferences', { $ref: '#/components/schemas/Preferences' }),
        400: errorResponse('Invalid preferences payload'),
        401: errorResponse('Authentication required'),
        403: errorResponse('Sync is not available in anonymous mode or to API keys'),
        409: errorResponse(
          'Either PREFERENCES_API_VERSION_MISMATCH (apiVersion !== supported version) or PREFERENCES_REVISION_STALE (revision is behind the stored document; body carries currentRevision, re-fetch, merge and retry)',
        ),
        413: errorResponse(
          'Payload exceeds the global 256kb request body limit applied to all mutating /api/v1/* routes (app/api/api.ts) — no per-route override exists for this endpoint',
        ),
      },
    },
  },
  '/api/v1/notifications': {
    get: {
      tags: ['Notifications'],
      summary: 'List notification rules',
      operationId: 'listNotificationRules',
      responses: {
        200: jsonResponse('Notification rules', {
          $ref: '#/components/schemas/CollectionResult',
        }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  ...notificationOutboxPaths,
  ...notificationSilencePaths,
  ...approvalPaths,
  '/api/v1/notifications/{id}': {
    patch: {
      tags: ['Notifications'],
      summary: 'Update notification rule',
      operationId: 'updateNotificationRule',
      parameters: [notificationRuleIdPathParam],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                enabled: { type: 'boolean' },
                triggers: {
                  type: 'array',
                  items: { type: 'string' },
                  uniqueItems: true,
                },
                bellEnabled: { type: 'boolean' },
                bellThreshold: { type: 'string', enum: ['all', 'major', 'minor', 'patch'] },
                templates: {
                  type: 'object',
                  additionalProperties: {
                    type: 'object',
                    properties: {
                      simpleTitle: { type: 'string' },
                      simpleBody: { type: 'string' },
                      batchTitle: { type: 'string' },
                    },
                    additionalProperties: false,
                  },
                },
              },
              minProperties: 1,
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        200: jsonResponse('Updated notification rule', {
          $ref: '#/components/schemas/NotificationRule',
        }),
        400: errorResponse('Invalid notification rule update'),
        401: errorResponse('Authentication required'),
        404: errorResponse('Notification rule not found'),
      },
    },
  },
  '/api/v1/notifications/{id}/preview': {
    post: {
      tags: ['Notifications'],
      summary: 'Preview notification templates',
      operationId: 'previewNotificationTemplates',
      parameters: [notificationRuleIdPathParam],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                triggerId: { type: 'string' },
                templates: {
                  type: 'object',
                  properties: {
                    simpleTitle: { type: 'string' },
                    simpleBody: { type: 'string' },
                    batchTitle: { type: 'string' },
                  },
                  additionalProperties: false,
                },
              },
              required: ['triggerId'],
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        200: jsonResponse('Rendered notification template preview', {
          type: 'object',
          properties: {
            simpleTitle: { type: 'string' },
            simpleBody: { type: 'string' },
            batchTitle: { type: 'string' },
          },
          required: ['simpleTitle', 'simpleBody', 'batchTitle'],
          additionalProperties: false,
        }),
        400: errorResponse('Invalid notification template preview'),
        401: errorResponse('Authentication required'),
        404: errorResponse('Notification rule not found'),
      },
    },
  },
  '/metrics': {
    get: {
      tags: ['Metrics'],
      summary: 'Get Prometheus metrics',
      operationId: 'getPrometheusMetrics',
      description:
        'Returns Prometheus metrics. Auth modes: (1) bearer token via DD_SERVER_METRICS_TOKEN (recommended for Prometheus scrapers), (2) session/basic auth fallback when no token is set, (3) no auth when DD_SERVER_METRICS_AUTH=false.',
      security: [{ metricsBearerAuth: [] }, { sessionAuth: [] }, {}],
      responses: {
        200: {
          description: 'Prometheus metrics text',
          content: {
            'text/plain': {
              schema: { type: 'string' },
            },
          },
        },
        401: errorResponse('Authentication required when metrics auth is enabled'),
      },
    },
  },
} as const;
