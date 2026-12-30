import { emptyObjectSchema, genericArraySchema, genericObjectSchema } from './common.js';
import { labelOverrideSchemas } from './label-override-schemas.js';

const nullableNumber = { type: ['number', 'null'] } as const;
const nullableTime = { type: ['string', 'null'], format: 'date-time' } as const;

const groupPolicyProperties = {
  id: { type: 'string', description: 'Random identifier used as the API path key' },
  group: {
    type: 'string',
    minLength: 1,
    description:
      'The exact group name, matched without trimming or case folding. Immutable after creation.',
  },
  revision: {
    type: 'integer',
    minimum: 1,
    description: 'Starts at 1 and increases by one on every change. Send it back to write.',
  },
  updatePolicy: { $ref: '#/components/schemas/ContainerDeclarativeUpdatePolicy' },
  actions: { $ref: '#/components/schemas/GroupPolicyActions' },
  createdAt: { type: 'string', format: 'date-time' },
  createdBy: { type: 'string', description: '`user:<username>` or `api-key:<keyId>`' },
  updatedAt: { type: 'string', format: 'date-time' },
  updatedBy: { type: 'string', description: '`user:<username>` or `api-key:<keyId>`' },
} as const;

const groupPolicyRequired = [
  'id',
  'group',
  'revision',
  'updatePolicy',
  'actions',
  'createdAt',
  'createdBy',
  'updatedAt',
  'updatedBy',
] as const;

const effectivePolicySources = ['default', 'env', 'group', 'label', 'override'] as const;

/** One update-policy field of the effective-policy response: its value, owner and layers. */
function effectivePolicyField(value: Record<string, unknown>, description: string) {
  return {
    type: 'object',
    description,
    properties: {
      value,
      source: { type: 'string', enum: effectivePolicySources },
      layers: {
        type: 'object',
        description:
          'The value each layer that sets this field holds, so a layer shadowed by a later one is still visible.',
        properties: { env: value, group: value, label: value, override: value },
        additionalProperties: false,
      },
    },
    required: ['value', 'source', 'layers'],
    additionalProperties: false,
  } as const;
}

const effectivePolicyStrings = { type: 'array', items: { type: 'string' } } as const;

/** A paginated envelope whose `data` items use the given schema. */
function paginatedResultSchema(items: Record<string, unknown>) {
  return {
    type: 'object',
    properties: {
      data: {
        type: 'array',
        items,
      },
      total: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 0 },
      offset: { type: 'integer', minimum: 0 },
      hasMore: { type: 'boolean' },
      _links: { $ref: '#/components/schemas/PaginationLinks' },
    },
    required: ['data', 'total', 'limit', 'offset', 'hasMore'],
    additionalProperties: true,
  } as const;
}

export const openApiSchemas = {
  ...labelOverrideSchemas,
  ErrorResponse: {
    type: 'object',
    properties: {
      error: { type: 'string' },
      code: {
        type: 'string',
        description:
          'Machine-readable error code. Defaults from the HTTP status; a few responses carry a more specific one.',
        enum: [
          'bad-request',
          'unauthorized',
          'forbidden',
          'not-found',
          'conflict',
          'gone',
          'payload-too-large',
          'unsupported-media-type',
          'unprocessable',
          'locked',
          'precondition-required',
          'rate-limited',
          'internal-error',
          'not-implemented',
          'bad-gateway',
          'service-unavailable',
          'gateway-timeout',
          'stale-revision',
          'dependency-chain-changed',
          'image-not-pinned',
          'container-not-found',
          'container-runtime-not-found',
          'manifest-fetch-failed',
          'no-trigger-configured',
          'preview-runtime-error',
          'registry-auth-failed',
          'registry-network-error',
          'registry-not-found',
          'image-tag-exists',
          'image-build-busy',
          'image-build-unsupported',
          'image-build-image-missing',
          'image-build-args-required',
          'image-build-secrets-required',
          'image-build-git-auth-required',
        ],
      },
      details: { ...genericObjectSchema },
    },
    required: ['error'],
    additionalProperties: true,
  },
  PreviewErrorResponse: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        enum: [
          'container-not-found',
          'container-runtime-not-found',
          'manifest-fetch-failed',
          'no-trigger-configured',
          'preview-runtime-error',
          'registry-auth-failed',
          'registry-network-error',
          'registry-not-found',
        ],
      },
      message: { type: 'string' },
      details: {
        type: 'object',
        properties: {
          reason: { type: 'string' },
          registry: { type: 'string' },
        },
        required: ['reason'],
        additionalProperties: false,
      },
      action: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            enum: ['open-registry-settings', 'open-trigger-settings'],
          },
          href: { type: 'string', enum: ['/registries', '/triggers'] },
        },
        required: ['code', 'href'],
        additionalProperties: false,
      },
    },
    required: ['code', 'message'],
    additionalProperties: false,
  },
  GenericObject: genericObjectSchema,
  GenericArray: genericArraySchema,
  PaginationLinks: {
    type: 'object',
    properties: {
      self: { type: 'string' },
      next: { type: 'string' },
    },
    required: ['self'],
    additionalProperties: false,
  },
  PaginatedResult: paginatedResultSchema({ ...genericObjectSchema }),
  ContainerPage: paginatedResultSchema({ $ref: '#/components/schemas/ContainerResource' }),
  CollectionResult: {
    type: 'object',
    properties: {
      data: {
        type: 'array',
        items: { ...genericObjectSchema },
      },
      total: { type: 'integer', minimum: 0 },
    },
    required: ['data', 'total'],
    additionalProperties: true,
  },
  ActionResult: {
    type: 'object',
    properties: {
      message: { type: 'string' },
      result: {},
    },
    required: ['message', 'result'],
    additionalProperties: true,
  },
  EmptyObject: emptyObjectSchema,
  HealthResponse: {
    type: 'object',
    properties: {
      uptime: { type: 'number' },
      message: { type: 'string' },
      timestamp: { type: 'number' },
    },
    required: ['uptime'],
    additionalProperties: true,
  },
  AppInfo: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      version: {
        type: 'string',
        description:
          'Base product version, with any prerelease suffix removed (for example 1.6.1).',
      },
      build: {
        type: 'string',
        description:
          'Full build identity (for example 1.6.1-rc.15). A stable release is the promoted release candidate image, so this names the candidate it was promoted from. Equal to version when the build has no prerelease suffix.',
      },
    },
    required: ['name', 'version', 'build'],
    additionalProperties: true,
  },
  WebhookWatchAllResponse: {
    type: 'object',
    properties: {
      message: { type: 'string' },
      result: {
        type: 'object',
        properties: {
          watchers: { type: 'integer', minimum: 0 },
          coalesced: {
            type: 'boolean',
            description:
              "True when at least one watcher scan landed while a scan was already in flight (cron, another manual request, ...) and was coalesced into that scan's single follow-up rather than starting an independent one.",
          },
          incomplete: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Watchers whose scan could not see every container. Absent when all scans were complete.',
          },
        },
        required: ['watchers', 'coalesced'],
        additionalProperties: false,
      },
    },
    required: ['message', 'result'],
    additionalProperties: true,
  },
  WebhookContainerActionResponse: {
    type: 'object',
    properties: {
      message: { type: 'string' },
      result: {
        type: 'object',
        properties: {
          container: { type: 'string' },
          error: {
            type: 'string',
            description: 'Present when the check ran but the registry lookup failed.',
          },
        },
        required: ['container'],
        additionalProperties: false,
      },
    },
    required: ['message', 'result'],
    additionalProperties: true,
  },
  WebhookContainerUpdateAcceptedResponse: {
    type: 'object',
    properties: {
      message: { type: 'string' },
      operationId: { type: 'string' },
      result: {
        type: 'object',
        properties: {
          container: { type: 'string' },
        },
        required: ['container'],
        additionalProperties: false,
      },
    },
    required: ['message', 'operationId', 'result'],
    additionalProperties: false,
  },
  RegistryWebhookResponse: {
    type: 'object',
    properties: {
      message: { type: 'string' },
      result: {
        type: 'object',
        properties: {
          provider: { type: 'string' },
          referencesMatched: { type: 'integer', minimum: 0 },
          containersMatched: { type: 'integer', minimum: 0 },
          checksTriggered: { type: 'integer', minimum: 0 },
          checksFailed: { type: 'integer', minimum: 0 },
          watchersMissing: { type: 'integer', minimum: 0 },
        },
        // A Distribution envelope gets only provider and referencesMatched, so the
        // response never says whether a container on any registry matched.
        required: ['provider', 'referencesMatched'],
        additionalProperties: false,
      },
    },
    required: ['message', 'result'],
    additionalProperties: false,
  },
  AuthUser: {
    type: 'object',
    properties: {
      username: { type: 'string' },
      role: {
        type: 'string',
        enum: ['viewer', 'operator', 'admin'],
        description:
          'The role a signed-in person holds. Absent for an API key, which has scopes instead. For the UI to hide controls; the server enforces the role on every route.',
      },
      scopes: {
        type: 'array',
        items: { type: 'string' },
        description:
          'The scopes the caller holds: the role scopes for a person, the key scopes for an API key.',
      },
      apiKeyReviewPending: {
        type: 'boolean',
        description:
          'Present and true while the session signed in with a recovery code and API keys still exist. The UI holds the user on the API keys view until POST /auth/api-key-review/acknowledge. Absent otherwise.',
      },
      sessionLogin: {
        type: 'boolean',
        description:
          'Present and true when the caller is signed in with a session cookie, as opposed to an API key or an Authorization header. The UI shows the sign-out-other-sessions control only then.',
      },
    },
    required: ['username'],
    additionalProperties: true,
  },
  SessionsRevoked: {
    type: 'object',
    properties: {
      revoked: {
        type: 'integer',
        minimum: 0,
        description: 'How many other sessions were ended.',
      },
    },
    required: ['revoked'],
    additionalProperties: false,
  },
  ApiKeyReviewAcknowledgement: {
    type: 'object',
    properties: {
      apiKeyReviewPending: { type: 'boolean', enum: [false] },
    },
    required: ['apiKeyReviewPending'],
    additionalProperties: false,
  },
  LoginChallengeResponse: {
    type: 'object',
    properties: {
      challenge: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          expiresAt: { type: 'string', format: 'date-time' },
          methods: { type: 'array', items: { type: 'string', enum: ['totp', 'recovery'] } },
        },
        required: ['id', 'expiresAt', 'methods'],
        additionalProperties: false,
      },
    },
    required: ['challenge'],
    additionalProperties: false,
  },
  LoginChallengeCompletion: {
    type: 'object',
    description: 'Exactly one of `code` or `recoveryCode`, plus an optional `remember`.',
    properties: {
      code: { type: 'string', pattern: '^[0-9]{6}$' },
      recoveryCode: { type: 'string', maxLength: 64 },
      remember: { type: 'boolean' },
    },
    additionalProperties: false,
  },
  TotpPendingEnrollment: {
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      expiresAt: { type: 'string', format: 'date-time' },
      replacesFactor: { type: 'boolean' },
    },
    required: ['id', 'expiresAt', 'replacesFactor'],
    additionalProperties: false,
  },
  TotpFactorStatus: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['unenrolled', 'active'] },
      activatedAt: { type: 'string', format: 'date-time' },
      recoveryCodesRemaining: { type: 'integer', minimum: 0 },
      pendingEnrollment: { $ref: '#/components/schemas/TotpPendingEnrollment' },
      managementAllowed: {
        type: 'boolean',
        description:
          'Whether this connection may enroll, replace or remove a factor. False when the request is plain HTTP from a non-local client and the operator has not set `DD_AUTH_TOTP_ALLOWHTTP=true`.',
      },
      reason: {
        type: 'string',
        enum: ['https-required'],
        description: 'Present only when `managementAllowed` is false.',
      },
    },
    required: ['status', 'recoveryCodesRemaining', 'managementAllowed'],
    additionalProperties: false,
  },
  TotpReauthenticationRequest: {
    type: 'object',
    description:
      'The caller proves themselves again in the request. `password` is always required. While a factor is active exactly one of `code` or `recoveryCode` is also required; with no factor active neither may be sent.',
    properties: {
      password: { type: 'string', minLength: 1, maxLength: 1024 },
      code: { type: 'string', pattern: '^[0-9]{6}$', description: 'Current TOTP code' },
      recoveryCode: { type: 'string', maxLength: 64, description: 'An unused recovery code' },
    },
    required: ['password'],
    additionalProperties: false,
  },
  TotpEnrollmentReveal: {
    type: 'object',
    description:
      'Shown once. `secret` is the base32 seed and `otpauthUri` carries it; neither is readable again.',
    properties: {
      id: { type: 'string', format: 'uuid' },
      secret: { type: 'string', pattern: '^[A-Z2-7]{32}$' },
      otpauthUri: { type: 'string' },
      expiresAt: { type: 'string', format: 'date-time' },
      replacesFactor: { type: 'boolean' },
    },
    required: ['id', 'secret', 'otpauthUri', 'expiresAt', 'replacesFactor'],
    additionalProperties: false,
  },
  TotpEnrollmentConfirmation: {
    type: 'object',
    properties: {
      code: { type: 'string', pattern: '^[0-9]{6}$' },
    },
    required: ['code'],
    additionalProperties: false,
  },
  TotpFactorActivated: {
    type: 'object',
    description: 'Shown once. `recoveryCodes` is not readable again.',
    properties: {
      status: { type: 'string', enum: ['active'] },
      activatedAt: { type: 'string', format: 'date-time' },
      recoveryCodesRemaining: { type: 'integer', minimum: 0 },
      recoveryCodes: { type: 'array', items: { type: 'string' }, minItems: 10, maxItems: 10 },
    },
    required: ['status', 'activatedAt', 'recoveryCodesRemaining', 'recoveryCodes'],
    additionalProperties: false,
  },
  TotpRecoveryCodeSet: {
    type: 'object',
    description: 'Shown once. `recoveryCodes` is not readable again.',
    properties: {
      recoveryCodes: { type: 'array', items: { type: 'string' }, minItems: 10, maxItems: 10 },
      recoveryCodesRemaining: { type: 'integer', minimum: 0 },
    },
    required: ['recoveryCodes', 'recoveryCodesRemaining'],
    additionalProperties: false,
  },
  AuthStatusResponse: {
    type: 'object',
    properties: {
      providers: {
        type: 'array',
        items: { type: 'object', additionalProperties: true },
      },
      errors: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            provider: { type: 'string' },
            error: { type: 'string' },
          },
          required: ['provider', 'error'],
          additionalProperties: false,
        },
      },
    },
    required: ['providers', 'errors'],
    additionalProperties: false,
  },
  RememberMeResponse: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
    },
    required: ['ok'],
    additionalProperties: false,
  },
  LogoutResponse: {
    type: 'object',
    properties: {
      logoutUrl: { type: 'string' },
    },
    additionalProperties: false,
  },
  SelfUpdateAckResponse: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['accepted', 'ignored', 'rejected'] },
      operationId: { type: 'string' },
      reason: { type: 'string' },
      ackedClients: { type: 'integer', minimum: 0 },
      clientsAtEmit: { type: 'integer', minimum: 0 },
    },
    required: ['status', 'operationId'],
    additionalProperties: false,
  },
  OperationAcceptedResponse: {
    type: 'object',
    properties: {
      operationId: { type: 'string' },
    },
    required: ['operationId'],
    additionalProperties: false,
  },
  LogSettings: {
    type: 'object',
    properties: {
      level: { type: 'string' },
    },
    required: ['level'],
    additionalProperties: true,
  },
  StoreConfigurationResponse: {
    type: 'object',
    properties: {
      configuration: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          file: { type: 'string' },
          dbFile: { type: 'string' },
        },
        required: ['path', 'file'],
        additionalProperties: true,
      },
    },
    required: ['configuration'],
    additionalProperties: true,
  },
  LegacyInputSourceSummary: {
    type: 'object',
    properties: {
      total: { type: 'integer', minimum: 0 },
      keys: {
        type: 'array',
        items: { type: 'string' },
      },
      lastSeen: {
        type: 'object',
        description: 'ISO timestamp of the most recent hit per key (api source only).',
        additionalProperties: { type: 'string', format: 'date-time' },
      },
    },
    required: ['total', 'keys'],
    additionalProperties: false,
  },
  LegacyInputSummary: {
    type: 'object',
    properties: {
      total: { type: 'integer', minimum: 0 },
      env: { $ref: '#/components/schemas/LegacyInputSourceSummary' },
      label: { $ref: '#/components/schemas/LegacyInputSourceSummary' },
      api: { $ref: '#/components/schemas/LegacyInputSourceSummary' },
    },
    required: ['total', 'env', 'label', 'api'],
    additionalProperties: false,
  },
  CurlHealthcheckOverrideCompatibility: {
    type: 'object',
    properties: {
      detected: { type: 'boolean' },
      commandPreview: { type: 'string' },
      containerName: { type: 'string' },
    },
    required: ['detected'],
    additionalProperties: false,
  },
  ServerInfoResponse: {
    type: 'object',
    properties: {
      configuration: {
        type: 'object',
        properties: {
          webhook: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
            },
            required: ['enabled'],
            additionalProperties: true,
          },
        },
        required: ['webhook'],
        additionalProperties: true,
      },
      compatibility: {
        type: 'object',
        properties: {
          legacyInputs: { $ref: '#/components/schemas/LegacyInputSummary' },
          curlHealthcheckOverride: {
            $ref: '#/components/schemas/CurlHealthcheckOverrideCompatibility',
          },
        },
        required: ['legacyInputs', 'curlHealthcheckOverride'],
        additionalProperties: true,
      },
    },
    required: ['configuration', 'compatibility'],
    additionalProperties: true,
  },
  SecurityRuntimeToolStatus: {
    type: 'object',
    properties: {
      enabled: { type: 'boolean' },
      command: { type: 'string' },
      commandAvailable: { type: ['boolean', 'null'] },
      status: { type: 'string', enum: ['ready', 'missing', 'disabled'] },
      message: { type: 'string' },
    },
    required: ['enabled', 'command', 'commandAvailable', 'status', 'message'],
    additionalProperties: true,
  },
  SecurityRuntimeProviderStatus: {
    type: 'object',
    allOf: [
      { $ref: '#/components/schemas/SecurityRuntimeToolStatus' },
      {
        type: 'object',
        properties: {
          provider: { type: 'string', enum: ['trivy', 'grype', 'syft'] },
          role: { type: 'string', enum: ['scanner', 'sbom'] },
        },
        required: ['provider', 'role'],
        additionalProperties: true,
      },
    ],
  },
  SecurityRuntimeStatusResponse: {
    type: 'object',
    properties: {
      checkedAt: { type: 'string', format: 'date-time' },
      ready: { type: 'boolean' },
      backend: { type: 'string', enum: ['auto', 'command', 'docker', 'remote'] },
      availabilityPolicy: { type: 'string', enum: ['block', 'warn'] },
      gate: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['on', 'off'] },
          allowNoWorse: { type: 'boolean' },
        },
        required: ['mode', 'allowNoWorse'],
        additionalProperties: false,
      },
      scanner: {
        type: 'object',
        allOf: [
          { $ref: '#/components/schemas/SecurityRuntimeToolStatus' },
          {
            type: 'object',
            properties: {
              scanner: { type: 'string', enum: ['', 'trivy', 'grype', 'both'] },
              server: { type: 'string' },
            },
            required: ['scanner', 'server'],
            additionalProperties: true,
          },
        ],
      },
      signature: { $ref: '#/components/schemas/SecurityRuntimeToolStatus' },
      sbom: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          formats: {
            type: 'array',
            items: { type: 'string', enum: ['spdx-json', 'cyclonedx-json'] },
          },
          generator: { type: 'string', enum: ['trivy', 'syft'] },
        },
        required: ['enabled', 'formats', 'generator'],
        additionalProperties: true,
      },
      providers: {
        type: 'array',
        items: { $ref: '#/components/schemas/SecurityRuntimeProviderStatus' },
      },
      assets: {
        type: 'array',
        items: { $ref: '#/components/schemas/ScannerAssetStatus' },
      },
      requirements: {
        type: 'array',
        items: { type: 'string' },
      },
    },
    required: [
      'checkedAt',
      'ready',
      'backend',
      'availabilityPolicy',
      'gate',
      'scanner',
      'signature',
      'sbom',
      'providers',
      'assets',
      'requirements',
    ],
    additionalProperties: true,
  },
  ScannerAssetStatus: {
    type: 'object',
    properties: {
      provider: { type: 'string', enum: ['trivy', 'grype', 'syft', 'cosign'] },
      backend: { type: 'string', enum: ['command', 'docker', 'remote'] },
      configuredImage: { type: 'string' },
      resolvedDigest: { type: 'string' },
      version: { type: 'string' },
      state: { type: 'string', enum: ['missing', 'pulling', 'warming', 'ready', 'error'] },
      operationId: { type: 'string' },
      inspectedAt: { type: 'string', format: 'date-time' },
      startedAt: { type: 'string', format: 'date-time' },
      completedAt: { type: 'string', format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
      cacheUpdatedAt: { type: 'string', format: 'date-time' },
      databaseUpdatedAt: { type: 'string', format: 'date-time' },
      lastError: { type: 'string' },
    },
    required: ['provider', 'backend', 'configuredImage', 'state'],
    additionalProperties: true,
  },
  ContainerSummaryResponse: {
    type: 'object',
    properties: {
      containers: {
        type: 'object',
        properties: {
          total: { type: 'integer', minimum: 0 },
          running: { type: 'integer', minimum: 0 },
          stopped: { type: 'integer', minimum: 0 },
          updatesAvailable: { type: 'integer', minimum: 0 },
        },
        required: ['total', 'running', 'stopped', 'updatesAvailable'],
        additionalProperties: false,
      },
      security: {
        type: 'object',
        properties: {
          issues: { type: 'integer', minimum: 0 },
        },
        required: ['issues'],
        additionalProperties: false,
      },
      hotUpdates: { type: 'integer', minimum: 0 },
      matureUpdates: { type: 'integer', minimum: 0 },
    },
    required: ['containers', 'security', 'hotUpdates', 'matureUpdates'],
    additionalProperties: false,
  },
  ContainerRecentStatusResponse: {
    type: 'object',
    properties: {
      statuses: {
        type: 'object',
        additionalProperties: {
          type: 'string',
          enum: ['updated', 'pending', 'failed'],
        },
      },
      statusesByIdentity: {
        type: 'object',
        additionalProperties: {
          type: 'string',
          enum: ['updated', 'pending', 'failed'],
        },
      },
    },
    required: ['statuses', 'statusesByIdentity'],
    additionalProperties: false,
  },
  WatchContainersRequest: {
    type: 'object',
    properties: {
      containerIds: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: 200,
      },
    },
    additionalProperties: false,
  },
  ContainerDeclarativeUpdatePolicy: {
    type: 'object',
    properties: {
      maturityMode: { type: 'string', enum: ['all', 'mature'] },
      maturityMinAgeDays: { type: 'integer', minimum: 1, maximum: 365 },
      maturitySkipReleases: { type: 'integer', minimum: 0, maximum: 100 },
      maturityReleaseFallbackDays: { type: 'integer', minimum: 0, maximum: 365 },
      skipTags: { type: 'array', items: { type: 'string' } },
      skipDigests: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: false,
  },
  ContainerUpdatePolicy: {
    type: ['object', 'null'],
    properties: {
      maturityMode: { type: 'string', enum: ['all', 'mature'] },
      maturityMinAgeDays: { type: 'integer', minimum: 1, maximum: 365 },
      maturitySkipReleases: { type: 'integer', minimum: 0, maximum: 100 },
      maturityReleaseFallbackDays: { type: 'integer', minimum: 0, maximum: 365 },
      skipTags: { type: 'array', items: { type: 'string' } },
      skipDigests: { type: 'array', items: { type: 'string' } },
      snoozeUntil: { type: 'string', format: 'date-time' },
    },
    additionalProperties: false,
  },
  ContainerUpdatePolicyDeclarative: {
    type: ['object', 'null'],
    properties: {
      env: { $ref: '#/components/schemas/ContainerDeclarativeUpdatePolicy' },
      label: { $ref: '#/components/schemas/ContainerDeclarativeUpdatePolicy' },
    },
    required: ['env', 'label'],
    additionalProperties: false,
  },
  ContainerUpdatePolicySources: {
    type: ['object', 'null'],
    properties: {
      maturityMode: { type: 'string', enum: ['env', 'group', 'label', 'override'] },
      maturityMinAgeDays: { type: 'string', enum: ['env', 'group', 'label', 'override'] },
      maturitySkipReleases: { type: 'string', enum: ['env', 'group', 'label', 'override'] },
      maturityReleaseFallbackDays: { type: 'string', enum: ['env', 'group', 'label', 'override'] },
      skipTags: { type: 'string', enum: ['env', 'group', 'label', 'override'] },
      skipDigests: { type: 'string', enum: ['env', 'group', 'label', 'override'] },
    },
    additionalProperties: false,
  },
  GroupPolicyActions: {
    type: 'object',
    description:
      'Restrict-only action rules. They lower what a member may do and never grant: `updateMode` can only be `manual` or `notify` and is composed with the global mode as the more restrictive of the two, and `exclude` is a hard stop that a member include or auto label cannot lift. Each `exclude` entry uses the `dd.action.exclude` grammar: a trigger id or name with an optional `:threshold`.',
    properties: {
      updateMode: { type: 'string', enum: ['manual', 'notify'] },
      exclude: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        uniqueItems: true,
      },
    },
    additionalProperties: false,
  },
  ContainerGroupPolicySnapshot: {
    type: 'object',
    description:
      'The group policy a container was last resolved against, recorded with the container so its effective policy and the policy that shaped it come from one write. Absent when no group policy applies.',
    properties: {
      id: { type: 'string' },
      group: { type: 'string', minLength: 1 },
      revision: { type: 'integer', minimum: 1 },
      updatePolicy: { $ref: '#/components/schemas/ContainerDeclarativeUpdatePolicy' },
      actions: { $ref: '#/components/schemas/GroupPolicyActions' },
    },
    required: ['id', 'group', 'revision', 'updatePolicy', 'actions'],
    additionalProperties: false,
  },
  GroupPolicy: {
    type: 'object',
    properties: groupPolicyProperties,
    required: groupPolicyRequired,
    additionalProperties: false,
  },
  GroupPolicyMembers: {
    type: 'object',
    description: 'The containers whose current labels resolve to the policy group.',
    properties: {
      count: { type: 'integer', minimum: 0 },
      agents: {
        type: 'array',
        description: 'Distinct hosts the members run on. `null` is the controller.',
        items: { type: ['string', 'null'] },
      },
    },
    required: ['count', 'agents'],
    additionalProperties: false,
  },
  GroupPolicyWithMembers: {
    type: 'object',
    properties: {
      ...groupPolicyProperties,
      members: { $ref: '#/components/schemas/GroupPolicyMembers' },
    },
    required: [...groupPolicyRequired, 'members'],
    additionalProperties: false,
  },
  GroupPolicyWriteResult: {
    type: 'object',
    properties: {
      changed: {
        type: 'boolean',
        description:
          'Present on replace and delete. False when a replace changed nothing, so nothing was written, the revision did not move and no audit entry was recorded.',
      },
      policy: { $ref: '#/components/schemas/GroupPolicy' },
      applied: {
        type: 'object',
        properties: {
          members: {
            type: 'integer',
            minimum: 0,
            description: 'Stored container records that were re-resolved against the change',
          },
        },
        required: ['members'],
        additionalProperties: false,
      },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['policy', 'applied', 'warnings'],
    additionalProperties: false,
  },
  EffectiveContainerPolicy: {
    type: 'object',
    description:
      'Where each update-policy field and action restriction on one container comes from, and what dispatch will do with it. Computed with the same resolvers dispatch uses, from the container as it stands now and the live group policy and global update mode.',
    properties: {
      group: {
        type: ['object', 'null'],
        description: 'The group the container belongs to, or null when no label names one.',
        properties: {
          name: { type: 'string', description: 'The exact group name. May be empty.' },
          label: {
            type: 'string',
            enum: ['dd.group', 'com.docker.compose.project', 'com.docker.stack.namespace'],
            description: 'The label that supplied the name.',
          },
          policyId: { type: ['string', 'null'] },
          revision: { type: ['integer', 'null'] },
        },
        required: ['name', 'label', 'policyId', 'revision'],
        additionalProperties: false,
      },
      updatePolicy: {
        type: 'object',
        properties: {
          maturityMode: effectivePolicyField(
            { type: 'string', enum: ['all', 'mature'] },
            'Defaults to `all`.',
          ),
          maturityMinAgeDays: effectivePolicyField(
            { type: 'integer', minimum: 1, maximum: 365 },
            'Defaults to 7.',
          ),
          maturitySkipReleases: effectivePolicyField(
            { type: 'integer', minimum: 0, maximum: 100 },
            'Defaults to 0, which disables release-count maturity.',
          ),
          maturityReleaseFallbackDays: effectivePolicyField(
            { type: 'integer', minimum: 0, maximum: 365 },
            'Defaults to 0, which disables the age fallback for release-count maturity.',
          ),
          skipTags: effectivePolicyField(effectivePolicyStrings, 'Defaults to none.'),
          skipDigests: effectivePolicyField(effectivePolicyStrings, 'Defaults to none.'),
          snoozeUntil: {
            type: 'object',
            description: 'Snooze is per-container, so it is an override or nothing.',
            properties: {
              value: { type: ['string', 'null'] },
              source: { type: 'string', enum: ['default', 'override'] },
            },
            required: ['value', 'source'],
            additionalProperties: false,
          },
        },
        required: [
          'maturityMode',
          'maturityMinAgeDays',
          'maturitySkipReleases',
          'maturityReleaseFallbackDays',
          'skipTags',
          'skipDigests',
          'snoozeUntil',
        ],
        additionalProperties: false,
      },
      actions: {
        type: 'object',
        properties: {
          updateMode: {
            type: 'object',
            description:
              'The update mode that binds the container: the more restrictive of the global mode and the group rule.',
            properties: {
              value: { type: 'string', enum: ['notify', 'manual', 'auto'] },
              source: {
                type: 'string',
                enum: ['global', 'group'],
                description: '`group` only when the group is strictly more restrictive.',
              },
              global: { type: 'string', enum: ['notify', 'manual', 'auto'] },
              group: { type: 'string', enum: ['manual', 'notify'] },
            },
            required: ['value', 'source', 'global'],
            additionalProperties: false,
          },
          exclude: {
            type: 'object',
            description:
              'Trigger exclusions, kept apart by owner. Both are hard stops, and the container own one wins the attribution when both match.',
            properties: {
              label: {
                type: 'string',
                description: 'The container `dd.action.exclude`, from its label or an override.',
              },
              labelSource: { type: 'string', enum: ['label', 'override'] },
              group: { ...effectivePolicyStrings, description: 'The group exclusion entries.' },
            },
            required: ['group'],
            additionalProperties: false,
          },
          dispatch: {
            type: 'object',
            properties: {
              automatic: {
                type: 'boolean',
                description: 'Whether the automatic paths will apply an update on their own.',
              },
              trigger: {
                type: ['object', 'null'],
                description:
                  'The action trigger the resolver selects. Null when none is authorized.',
                properties: {
                  id: { type: 'string' },
                  state: { type: 'string', enum: ['blocked', 'manual', 'auto'] },
                  reason: { type: 'string', enum: ['excluded', 'not-included'] },
                  excludedBy: { type: 'string', enum: ['label', 'group'] },
                },
                required: ['id', 'state'],
                additionalProperties: false,
              },
              manualUpdate: {
                type: 'object',
                properties: {
                  allowed: { type: 'boolean' },
                  blockedBy: {
                    type: 'string',
                    enum: ['group-notify-only', 'global-notify', 'trigger-excluded', 'no-trigger'],
                  },
                },
                required: ['allowed'],
                additionalProperties: false,
              },
            },
            required: ['automatic', 'trigger', 'manualUpdate'],
            additionalProperties: false,
          },
        },
        required: ['updateMode', 'exclude', 'dispatch'],
        additionalProperties: false,
      },
    },
    required: ['group', 'updatePolicy', 'actions'],
    additionalProperties: false,
  },
  UpdateBlocker: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        enum: [
          'no-update-available',
          'rollback-container',
          'active-operation',
          'security-scan-blocked',
          'last-update-rolled-back',
          'snoozed',
          'skip-tag',
          'skip-digest',
          'maturity-not-reached',
          'maturity-releases-not-reached',
          'threshold-not-reached',
          'trigger-excluded',
          'trigger-not-included',
          'group-notify-only',
          'agent-mismatch',
          'no-update-trigger-configured',
          'self-update-unavailable',
          'maintenance-window-closed',
          'update-available-rule-disabled',
        ],
      },
      severity: { type: 'string', enum: ['hard', 'soft'] },
      message: { type: 'string' },
      actionable: { type: 'boolean' },
      actionHint: { type: 'string' },
      liftableAt: { type: 'string', format: 'date-time' },
      details: {
        type: 'object',
        properties: {
          clockSource: { type: 'string', enum: ['publishedAt', 'detectedAt'] },
          clockStartAt: { type: 'string', format: 'date-time' },
          minAgeDays: { type: 'integer', minimum: 1 },
          remainingMs: { type: 'number', minimum: 0 },
          requiredReleases: { type: 'integer', minimum: 0, maximum: 100 },
          earlierReleases: { type: 'integer', minimum: 0 },
          evidenceAvailable: { type: 'boolean' },
          version: { type: 'string' },
          family: { type: 'string' },
          source: {
            type: 'string',
            enum: ['family', 'channel'],
            description:
              'Where the release count came from: a version family, or the digest history of a floating tag with no concrete version.',
          },
          channel: { type: 'string' },
          anchorDigest: { type: 'string' },
          successors: { type: 'integer', minimum: 0 },
          coldStart: { type: 'boolean' },
          fallbackDays: { type: 'integer', minimum: 1, maximum: 365 },
          policySource: { type: 'string' },
        },
        additionalProperties: true,
      },
    },
    required: ['reason', 'severity', 'message', 'actionable'],
    additionalProperties: false,
  },
  ActionPolicy: {
    type: 'object',
    description:
      'Non-blocker reflection of the action-policy resolver verdict for this container ' +
      '(spec-6.0.1-action-policy.md). Omitted entirely from UpdateEligibility when no ' +
      'compatible docker/dockercompose/portainer action trigger exists at all — the ' +
      'no-update-trigger-configured/agent-mismatch blockers own that messaging in that case. ' +
      "A `state` of 'manual' or 'auto' never produces an UpdateEligibility blocker; a " +
      "`state` of 'blocked' duplicates information already carried by the trigger-excluded/" +
      'trigger-not-included blocker. Drives the UI "Auto" badge.',
    properties: {
      state: { type: 'string', enum: ['blocked', 'manual', 'auto'] },
      triggerId: { type: 'string' },
      reason: { type: 'string', enum: ['excluded', 'not-included'] },
    },
    required: ['state'],
    additionalProperties: false,
  },
  UpdateEligibilityUpdateMode: {
    type: 'object',
    description:
      "The update mode that binds this container: the global mode, or its group policy's when that is strictly more restrictive. `source` is `group` only in that case, and `group` then names it.",
    properties: {
      value: { type: 'string', enum: ['notify', 'manual', 'auto'] },
      source: { type: 'string', enum: ['global', 'group'] },
      group: { type: 'string' },
    },
    required: ['value', 'source'],
    additionalProperties: false,
  },
  UpdateEligibility: {
    type: 'object',
    properties: {
      eligible: { type: 'boolean' },
      blockers: {
        type: 'array',
        items: { $ref: '#/components/schemas/UpdateBlocker' },
      },
      evaluatedAt: { type: 'string', format: 'date-time' },
      actionPolicy: { $ref: '#/components/schemas/ActionPolicy' },
      updateMode: { $ref: '#/components/schemas/UpdateEligibilityUpdateMode' },
      securityFastLane: {
        type: 'object',
        description:
          'Set when the container opted in to the security fast lane and the pending candidate fixes critical or high vulnerabilities present in the running image.',
        properties: {
          fixedIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Capped list of fixed vulnerability IDs.',
          },
          fixedCount: { type: 'integer', minimum: 1 },
          fixedCritical: { type: 'integer', minimum: 0 },
          fixedHigh: { type: 'integer', minimum: 0 },
          fixedKev: {
            type: 'integer',
            minimum: 1,
            description:
              'CISA KEV findings of other severities the candidate fixes (DD_SECURITY_FASTLANE_KEV); included in fixedCount.',
          },
          bypassedHolds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Holds (snoozed, maturity, maintenance window) lifted on this evaluation.',
          },
        },
        required: ['fixedIds', 'fixedCount', 'fixedCritical', 'fixedHigh', 'bypassedHolds'],
        additionalProperties: false,
      },
    },
    required: ['eligible', 'blockers', 'evaluatedAt'],
    additionalProperties: false,
  },
  ImagePreload: {
    type: 'object',
    description:
      'State of the optional background download of a held update candidate. Absent means none. ' +
      'Only reported while it matches the current candidate.',
    properties: {
      status: { type: 'string', enum: ['pending', 'done', 'failed'] },
      image: { type: 'string', description: 'Image reference that was pulled.' },
      digest: {
        type: 'string',
        description: 'Immutable digest the candidate was pinned to, when known.',
      },
      updatedAt: { type: 'string', format: 'date-time' },
      error: { type: 'string' },
    },
    required: ['status', 'image', 'updatedAt'],
    additionalProperties: false,
  },
  ContainerResource: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      status: { type: 'string' },
      watcher: { type: 'string' },
      agent: { type: ['string', 'null'] },
      identityKey: { type: 'string' },
      updateAvailable: { type: 'boolean' },
      tagPinGated: { type: 'boolean' },
      updateEligibility: { $ref: '#/components/schemas/UpdateEligibility' },
      result: {
        type: 'object',
        description:
          'Latest registry lookup. result.tag is the highest allowed update; ' +
          'result.updateCandidates adds the best newer tag per update type.',
        properties: {
          tag: { type: 'string' },
          digest: { type: 'string' },
          updateCandidates: { $ref: '#/components/schemas/UpdateCandidates' },
        },
        additionalProperties: true,
      },
      imagePreload: { $ref: '#/components/schemas/ImagePreload' },
      effectiveRollback: {
        type: 'object',
        description:
          'Post-update auto-rollback settings this container runs with. Each dd.rollback.* label wins over its DD_ROLLBACK_* default, one setting at a time.',
        properties: {
          auto: { type: 'boolean' },
          window: { type: 'integer', minimum: 1, description: 'Watch window in milliseconds.' },
          interval: { type: 'integer', minimum: 1, description: 'Check interval in milliseconds.' },
        },
        required: ['auto', 'window', 'interval'],
      },
      notificationSkips: {
        type: 'array',
        items: { $ref: '#/components/schemas/ContainerNotificationSkip' },
        description:
          'Last reason each notification trigger skipped this container (DR-85). Only present ' +
          'on GET /containers/{id}; list responses omit it.',
      },
      dependencyCount: {
        type: 'integer',
        minimum: 0,
        description:
          'Number of containers this one declares as a dependency (dd.depends_on). Cheap badge count for the list view; full graph detail is at GET /containers/dependencies.',
      },
      dependentCount: {
        type: 'integer',
        minimum: 0,
        description:
          'Number of containers that declare this one as a dependency. Cheap badge count for the list view; full graph detail is at GET /containers/dependencies.',
      },
      image: { ...genericObjectSchema },
      updatePolicy: { $ref: '#/components/schemas/ContainerUpdatePolicy' },
      updatePolicyDeclarative: {
        $ref: '#/components/schemas/ContainerUpdatePolicyDeclarative',
      },
      updatePolicyOverrides: { $ref: '#/components/schemas/ContainerUpdatePolicy' },
      updatePolicySources: { $ref: '#/components/schemas/ContainerUpdatePolicySources' },
      groupPolicy: { $ref: '#/components/schemas/ContainerGroupPolicySnapshot' },
      actionTriggerInclude: {
        type: ['string', 'null'],
        example: 'dockercompose.local:minor',
        description:
          'Comma-separated action trigger ids or names, each with an optional :threshold, that may fire for this container. From the dd.action.include label. The legacy dd.trigger.include fallback was removed in v1.7.0. Applies only to action triggers (docker, dockercompose, portainer, command).',
      },
      actionTriggerExclude: {
        type: ['string', 'null'],
        example: 'docker.local',
        description:
          'Comma-separated action trigger ids or names that must not fire for this container. From the dd.action.exclude label. The legacy dd.trigger.exclude fallback was removed in v1.7.0. Applies only to action triggers.',
      },
      actionTriggerAuto: {
        type: ['string', 'null'],
        example: 'dockercompose.local:minor',
        description:
          "Comma-separated action trigger ids or names, each with an optional :threshold, that may fire AUTOMATICALLY for this container. From the dd.action.auto label. Only consulted by a trigger configured with AUTO=onauto: listing a trigger here grants both manual and automatic access for it (matching dd.action.include's grant of manual access), independent of and with an optionally different threshold than actionTriggerInclude. No effect under AUTO=all/oninclude/none.",
      },
      notificationTriggerInclude: {
        type: ['string', 'null'],
        example: 'smtp.gmail,slack.alerts:major',
        description:
          'Comma-separated notification trigger ids or names, each with an optional :threshold, that may fire for this container. From the dd.notification.include label. The legacy dd.trigger.include fallback was removed in v1.7.0. Applies only to notification triggers.',
      },
      notificationTriggerExclude: {
        type: ['string', 'null'],
        example: 'pushover.mobile',
        description:
          'Comma-separated notification trigger ids or names that must not fire for this container. From the dd.notification.exclude label. The legacy dd.trigger.exclude fallback was removed in v1.7.0. Applies only to notification triggers.',
      },
      triggerInclude: {
        type: ['string', 'null'],
        deprecated: true,
        description:
          'Deprecated compat mirror of actionTriggerInclude/notificationTriggerInclude, kept for old API/agent consumers. Matching code no longer reads this field — use actionTriggerInclude/notificationTriggerInclude.',
      },
      triggerExclude: {
        type: ['string', 'null'],
        deprecated: true,
        description:
          'Deprecated compat mirror of actionTriggerExclude/notificationTriggerExclude, kept for old API/agent consumers. Matching code no longer reads this field — use actionTriggerExclude/notificationTriggerExclude.',
      },
      labelOwnedSources: {
        $ref: '#/components/schemas/LabelOwnedSources',
      },
    },
    required: ['id', 'name'],
    additionalProperties: true,
  },
  UpdateCandidate: {
    type: 'object',
    properties: {
      tag: { type: 'string' },
      digest: {
        type: 'string',
        description: 'Only set when the lookup resolved a digest for this tag.',
      },
      indexDigest: {
        type: 'string',
        description:
          'Digest of the manifest list the digest was picked from. Only set alongside digest, and only for a multi-arch image.',
      },
      releaseMaturity: {
        type: 'object',
        description:
          'Earlier releases of this candidate line in the tag list. Only set when an update policy counts releases and the tag has a concrete version inside the running pin.',
        properties: {
          version: { type: 'string' },
          family: { type: 'string' },
          earlierReleases: { type: 'integer', minimum: 0 },
        },
        required: ['version', 'family', 'earlierReleases'],
      },
      firstSeenAt: {
        type: 'string',
        format: 'date-time',
        description:
          'When this candidate was first seen. The minimum-age gate ages a selected candidate from this, not from the primary update.',
      },
      semverDiff: { type: 'string', enum: ['patch', 'minor', 'major'] },
    },
    required: ['tag', 'semverDiff'],
    additionalProperties: false,
  },
  UpdateCandidates: {
    type: 'object',
    description:
      'Best newer tag per update type relative to the running version, after include/exclude, ' +
      'family, ceiling and skip rules. A type with no candidate is omitted. Only present for ' +
      'semver tag updates with candidates of at least two types.',
    properties: {
      patch: { $ref: '#/components/schemas/UpdateCandidate' },
      minor: { $ref: '#/components/schemas/UpdateCandidate' },
      major: { $ref: '#/components/schemas/UpdateCandidate' },
    },
    additionalProperties: false,
  },
  ReleaseNotesResource: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      body: { type: 'string' },
      url: { type: 'string' },
      publishedAt: { type: 'string', format: 'date-time' },
      provider: { type: 'string', enum: ['github', 'gitlab', 'gitea'] },
    },
    required: ['title', 'body', 'url', 'publishedAt', 'provider'],
    additionalProperties: false,
  },
  VulnerabilitySummary: {
    type: 'object',
    properties: {
      unknown: { type: 'integer', minimum: 0 },
      low: { type: 'integer', minimum: 0 },
      medium: { type: 'integer', minimum: 0 },
      high: { type: 'integer', minimum: 0 },
      critical: { type: 'integer', minimum: 0 },
    },
    required: ['unknown', 'low', 'medium', 'high', 'critical'],
    additionalProperties: false,
  },
  VulnerabilityScanResult: {
    type: 'object',
    properties: {
      scanner: { type: ['string', 'null'] },
      image: { type: 'string' },
      imageDigest: { type: 'string' },
      scannedAt: nullableTime,
      status: { type: 'string', enum: ['not-scanned', 'passed', 'blocked', 'error'] },
      blockSeverities: {
        type: 'array',
        items: { type: 'string', enum: ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] },
      },
      blockingCount: { type: 'integer', minimum: 0 },
      summary: { $ref: '#/components/schemas/VulnerabilitySummary' },
      kevCount: {
        type: 'integer',
        minimum: 0,
        description:
          'How many of the stored findings are in the CISA KEV catalog; each of those carries kev: true. Present only while the KEV feed is loaded (DD_SECURITY_KEV_ENABLED).',
      },
      vulnerabilities: {
        type: 'array',
        items: { ...genericObjectSchema },
      },
      provenance: {
        type: 'array',
        description:
          'Scanner version and vulnerability DB build behind the scan, one entry per provider. Absent on scans stored before it was recorded.',
        items: {
          type: 'object',
          properties: {
            scanner: { type: 'string', enum: ['trivy', 'grype'] },
            version: { type: 'string' },
            dbBuild: { type: 'string' },
          },
          required: ['scanner', 'version', 'dbBuild'],
          additionalProperties: false,
        },
      },
      relativeGate: {
        type: 'object',
        properties: {
          decision: { type: 'string', enum: ['passed', 'blocked'] },
          reason: {
            type: 'string',
            enum: ['no-worse-than-current', 'candidate-worse', 'current-scan-unavailable'],
          },
          currentSummary: { $ref: '#/components/schemas/VulnerabilitySummary' },
        },
        required: ['decision', 'reason'],
        additionalProperties: false,
      },
      error: { type: 'string' },
    },
    required: ['status', 'blockSeverities', 'blockingCount', 'summary', 'vulnerabilities'],
    additionalProperties: true,
  },
  SbomDocumentResponse: {
    type: 'object',
    properties: {
      generator: { type: 'string' },
      image: { type: 'string' },
      generatedAt: { type: 'string', format: 'date-time' },
      format: { type: 'string', enum: ['spdx-json', 'cyclonedx-json'] },
      document: { ...genericObjectSchema },
      error: { type: 'string' },
    },
    required: ['generator', 'image', 'generatedAt', 'format', 'document'],
    additionalProperties: true,
  },
  ContainerEnvEntry: {
    type: 'object',
    properties: {
      key: { type: 'string' },
      value: { type: 'string' },
      sensitive: { type: 'boolean' },
    },
    required: ['key', 'value', 'sensitive'],
    additionalProperties: false,
  },
  ContainerEnvResponse: {
    type: 'object',
    properties: {
      env: {
        type: 'array',
        items: { $ref: '#/components/schemas/ContainerEnvEntry' },
      },
    },
    required: ['env'],
    additionalProperties: false,
  },
  ContainerLogsResponse: {
    type: 'object',
    properties: {
      logs: { type: 'string' },
    },
    required: ['logs'],
    additionalProperties: true,
  },
  ContainerStatsSnapshot: {
    type: 'object',
    properties: {
      containerId: { type: 'string' },
      cpuPercent: { type: 'number', minimum: 0 },
      memoryUsageBytes: { type: 'number', minimum: 0 },
      memoryLimitBytes: { type: 'number', minimum: 0 },
      memoryPercent: { type: 'number', minimum: 0 },
      networkRxBytes: { type: 'number', minimum: 0 },
      networkTxBytes: { type: 'number', minimum: 0 },
      blockReadBytes: { type: 'number', minimum: 0 },
      blockWriteBytes: { type: 'number', minimum: 0 },
      timestamp: { type: 'string', format: 'date-time' },
    },
    required: [
      'containerId',
      'cpuPercent',
      'memoryUsageBytes',
      'memoryLimitBytes',
      'memoryPercent',
      'networkRxBytes',
      'networkTxBytes',
      'blockReadBytes',
      'blockWriteBytes',
      'timestamp',
    ],
    additionalProperties: false,
  },
  ContainerStatsResponse: {
    type: 'object',
    properties: {
      data: {
        anyOf: [{ $ref: '#/components/schemas/ContainerStatsSnapshot' }, { type: 'null' }],
      },
      history: {
        type: 'array',
        items: { $ref: '#/components/schemas/ContainerStatsSnapshot' },
      },
    },
    required: ['data', 'history'],
    additionalProperties: false,
  },
  PreviewResponse: {
    type: 'object',
    properties: {
      containerName: { type: 'string' },
      currentImage: { type: 'string' },
      newImage: { type: 'string' },
      updateKind: { ...genericObjectSchema },
      isRunning: { type: 'boolean' },
      networks: {
        type: 'array',
        items: { type: 'string' },
      },
      compose: {
        type: 'object',
        properties: {
          files: {
            type: 'array',
            items: { type: 'string' },
          },
          paths: {
            type: 'array',
            items: { type: 'string' },
          },
          service: { type: 'string' },
          mutation: {
            type: 'object',
            properties: {
              intent: { type: 'string' },
              dryRun: { type: 'boolean' },
              willWrite: { type: 'boolean' },
            },
            required: ['intent', 'dryRun', 'willWrite'],
            additionalProperties: false,
          },
          patch: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              format: { type: 'string' },
              diff: { type: 'string' },
            },
            required: ['path', 'format', 'diff'],
            additionalProperties: false,
          },
        },
        required: ['files', 'paths', 'service', 'mutation'],
        additionalProperties: false,
      },
      portainer: {
        type: 'object',
        properties: {
          stackId: { type: 'integer' },
          stackName: { type: 'string' },
          endpointId: { type: 'integer' },
          service: { type: 'string' },
          mode: { type: 'string', enum: ['env', 'compose'] },
          versionVar: { type: 'string' },
          mutation: {
            type: 'object',
            properties: {
              intent: { type: 'string' },
              dryRun: { type: 'boolean' },
              willWrite: { type: 'boolean' },
            },
            required: ['intent', 'dryRun', 'willWrite'],
            additionalProperties: false,
          },
        },
        required: ['stackId', 'service', 'mode', 'mutation'],
        additionalProperties: false,
      },
    },
    additionalProperties: true,
  },
  ImageBackup: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      containerId: { type: 'string' },
      containerName: { type: 'string' },
      imageName: { type: 'string' },
      imageTag: { type: 'string' },
      imageDigest: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
      triggerName: { type: 'string' },
    },
    required: [
      'id',
      'containerId',
      'containerName',
      'imageName',
      'imageTag',
      'timestamp',
      'triggerName',
    ],
    additionalProperties: false,
  },
  ContainerRollbackResponse: {
    type: 'object',
    properties: {
      message: { type: 'string' },
      backup: { $ref: '#/components/schemas/ImageBackup' },
    },
    required: ['message', 'backup'],
    additionalProperties: true,
  },
  ContainerActionResponse: {
    type: 'object',
    properties: {
      message: { type: 'string' },
      result: { $ref: '#/components/schemas/ContainerResource' },
    },
    required: ['message', 'result'],
    additionalProperties: true,
  },
  ContainerUpdateAcceptedResponse: {
    type: 'object',
    properties: {
      message: { type: 'string' },
      operationId: { type: 'string' },
    },
    required: ['message', 'operationId'],
    additionalProperties: false,
  },
  ContainerBulkUpdateAcceptedItem: {
    type: 'object',
    properties: {
      containerId: { type: 'string' },
      containerName: { type: 'string' },
      operationId: { type: 'string' },
    },
    required: ['containerId', 'containerName', 'operationId'],
    additionalProperties: false,
  },
  ContainerBulkUpdateRejectedItem: {
    type: 'object',
    properties: {
      containerId: { type: 'string' },
      containerName: { type: 'string' },
      statusCode: { type: 'integer' },
      message: { type: 'string' },
    },
    required: ['containerId', 'containerName', 'statusCode', 'message'],
    additionalProperties: false,
  },
  ContainerBulkUpdateResponse: {
    type: 'object',
    properties: {
      message: { type: 'string' },
      accepted: {
        type: 'array',
        items: { $ref: '#/components/schemas/ContainerBulkUpdateAcceptedItem' },
      },
      rejected: {
        type: 'array',
        items: { $ref: '#/components/schemas/ContainerBulkUpdateRejectedItem' },
      },
    },
    required: ['message', 'accepted', 'rejected'],
    additionalProperties: false,
  },
  DependencyGraphNode: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      displayName: { type: 'string' },
      watcher: { type: 'string' },
      agent: { type: ['string', 'null'] },
    },
    required: ['id', 'name', 'displayName'],
    additionalProperties: false,
  },
  DependencyGraphEdge: {
    type: 'object',
    properties: {
      from: { type: 'string', description: "The dependent container's id." },
      to: { type: 'string', description: 'The dependency (must dispatch first).' },
      action: { type: 'string', enum: ['update', 'restart'] },
      source: {
        type: 'string',
        enum: ['label', 'compose', 'override'],
        description:
          'Where the dependency was declared: a Docker label, Compose depends_on, or a Drydock label override.',
      },
      fromAgent: {
        type: 'string',
        description:
          'Agent running the dependent container. Present only with DD_UPDATE_CROSS_HOST_ORDERING=true, and omitted for a controller-local container.',
      },
      toAgent: {
        type: 'string',
        description:
          'Agent running the dependency. Present only with DD_UPDATE_CROSS_HOST_ORDERING=true, and omitted for a controller-local container.',
      },
      crossHost: {
        type: 'boolean',
        description:
          'True when the two ends run on different hosts. Present only with DD_UPDATE_CROSS_HOST_ORDERING=true.',
      },
    },
    required: ['from', 'to', 'action', 'source'],
    additionalProperties: false,
  },
  DependencyGraphUnresolvedEdge: {
    type: 'object',
    properties: {
      nodeId: { type: 'string' },
      missingTarget: { type: 'string' },
    },
    required: ['nodeId', 'missingTarget'],
    additionalProperties: false,
  },
  DependencyGraphAmbiguousEdge: {
    type: 'object',
    description:
      'A qualified <agent>:<name> reference that matched more than one container on that agent. The edge is dropped.',
    properties: {
      nodeId: { type: 'string' },
      target: { type: 'string', description: 'The reference as written, e.g. edge-1:db.' },
      candidateIds: { type: 'array', items: { type: 'string' } },
    },
    required: ['nodeId', 'target', 'candidateIds'],
    additionalProperties: false,
  },
  DependencyGraphCrossHostIgnoredEdge: {
    type: 'object',
    properties: {
      from: { type: 'string' },
      to: { type: 'string' },
    },
    required: ['from', 'to'],
    additionalProperties: false,
  },
  DependencyGraphResponse: {
    type: 'object',
    properties: {
      nodes: { type: 'array', items: { $ref: '#/components/schemas/DependencyGraphNode' } },
      edges: { type: 'array', items: { $ref: '#/components/schemas/DependencyGraphEdge' } },
      cycles: {
        type: 'array',
        items: { type: 'array', items: { type: 'string' } },
        description: 'Groups of node ids involved in a cycle (unordered among themselves).',
      },
      unresolved: {
        type: 'array',
        items: { $ref: '#/components/schemas/DependencyGraphUnresolvedEdge' },
      },
      ambiguous: {
        type: 'array',
        items: { $ref: '#/components/schemas/DependencyGraphAmbiguousEdge' },
      },
      crossHostIgnored: {
        type: 'array',
        items: { $ref: '#/components/schemas/DependencyGraphCrossHostIgnoredEdge' },
      },
    },
    required: ['nodes', 'edges', 'cycles', 'unresolved', 'ambiguous', 'crossHostIgnored'],
    additionalProperties: false,
  },
  UpdateChainPreviewWaveContainer: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      actionKind: { type: 'string', enum: ['update', 'restart'] },
      agent: {
        type: 'string',
        description:
          'Agent running the container. Present only with DD_UPDATE_CROSS_HOST_ORDERING=true, and omitted for a controller-local container.',
      },
    },
    required: ['id', 'name', 'actionKind'],
    additionalProperties: false,
  },
  UpdateChainPreviewWave: {
    type: 'object',
    properties: {
      index: { type: 'integer', minimum: 0 },
      containers: {
        type: 'array',
        items: { $ref: '#/components/schemas/UpdateChainPreviewWaveContainer' },
      },
    },
    required: ['index', 'containers'],
    additionalProperties: false,
  },
  UpdateChainPreviewResponse: {
    type: 'object',
    properties: {
      waves: { type: 'array', items: { $ref: '#/components/schemas/UpdateChainPreviewWave' } },
      edges: {
        type: 'array',
        items: { $ref: '#/components/schemas/DependencyGraphEdge' },
        description:
          'Resolved edges inside the chain, with the agent on each end. Present only with DD_UPDATE_CROSS_HOST_ORDERING=true.',
      },
      warnings: {
        type: 'object',
        properties: {
          cycles: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
          unresolved: {
            type: 'array',
            items: { $ref: '#/components/schemas/DependencyGraphUnresolvedEdge' },
          },
          ambiguous: {
            type: 'array',
            items: { $ref: '#/components/schemas/DependencyGraphAmbiguousEdge' },
          },
        },
        required: ['cycles', 'unresolved', 'ambiguous'],
        additionalProperties: false,
      },
    },
    required: ['waves', 'warnings'],
    additionalProperties: false,
  },
  DependencyGroupBulkUpdateAcceptedItem: {
    type: 'object',
    properties: {
      containerId: { type: 'string' },
      containerName: { type: 'string' },
      operationId: { type: 'string' },
      wave: { type: 'integer', minimum: 0 },
      actionKind: { type: 'string', enum: ['update', 'restart'] },
    },
    required: ['containerId', 'containerName', 'operationId', 'wave', 'actionKind'],
    additionalProperties: false,
  },
  DependencyGroupBulkUpdateResponse: {
    type: 'object',
    properties: {
      message: { type: 'string' },
      accepted: {
        type: 'array',
        items: { $ref: '#/components/schemas/DependencyGroupBulkUpdateAcceptedItem' },
      },
      rejected: {
        type: 'array',
        items: { $ref: '#/components/schemas/ContainerBulkUpdateRejectedItem' },
      },
    },
    required: ['message', 'accepted', 'rejected'],
    additionalProperties: false,
  },
  ComponentItem: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      type: { type: 'string' },
      name: { type: 'string' },
      configuration: { ...genericObjectSchema },
      agent: { type: ['string', 'null'] },
    },
    required: ['id', 'type', 'name'],
    additionalProperties: true,
  },
  ContainerAssociatedTrigger: {
    type: 'object',
    description:
      'A trigger associated with a container (GET /containers/{id}/triggers), same shape as ' +
      'ComponentItem plus the action-policy resolvedState.',
    allOf: [
      { $ref: '#/components/schemas/ComponentItem' },
      {
        type: 'object',
        properties: {
          resolvedState: {
            type: 'string',
            enum: ['blocked', 'manual', 'auto'],
            description:
              'Action-policy resolver verdict (spec-6.0.1-action-policy.md) for this trigger ' +
              'against the requested container. Only present for docker/dockercompose/portainer ' +
              '(update-action) triggers — notification and command triggers have no ' +
              'automatic-execution policy and never carry this field. A trigger can appear ' +
              "here with resolvedState 'blocked' (e.g. AUTO=oninclude with no matching " +
              'dd.action.include label): association in this list only reflects the ' +
              'include/exclude labels, not the auto-mode-driven default-access rule.',
          },
        },
        additionalProperties: true,
      },
    ],
  },
  ContainerNotificationSkip: {
    type: 'object',
    description:
      'The last reason a notification trigger skipped a container (DR-85). Held in memory, ' +
      'cleared when a notification for the pair is sent, and lost on restart.',
    properties: {
      trigger: { type: 'string', description: 'Trigger id, e.g. smtp.ops.' },
      reason: {
        type: 'string',
        enum: [
          'rule-disabled',
          'threshold-not-met',
          'trigger-excluded',
          'once-already-sent',
          'recently-applied',
          'digest-buffered',
        ],
      },
      at: { type: 'string', format: 'date-time' },
    },
    required: ['trigger', 'reason', 'at'],
    additionalProperties: false,
  },
  TriggerSkip: {
    type: 'object',
    description:
      'The most recent skip of one container by a notification trigger (DR-85). ' +
      'containerName is null when the container is no longer in the store.',
    properties: {
      containerId: { type: 'string' },
      containerName: { type: 'string', nullable: true },
      reason: {
        type: 'string',
        enum: [
          'rule-disabled',
          'threshold-not-met',
          'trigger-excluded',
          'once-already-sent',
          'recently-applied',
          'digest-buffered',
        ],
      },
      at: { type: 'string', format: 'date-time' },
    },
    required: ['containerId', 'containerName', 'reason', 'at'],
    additionalProperties: false,
  },
  TriggerSkipsResult: {
    type: 'object',
    description:
      'Recent skips for a trigger, newest first. limit defaults to 50 and is capped at 200.',
    properties: {
      data: { type: 'array', items: { $ref: '#/components/schemas/TriggerSkip' } },
      total: { type: 'integer' },
      limit: { type: 'integer' },
      offset: { type: 'integer' },
      hasMore: { type: 'boolean' },
    },
    required: ['data', 'total', 'limit', 'offset', 'hasMore'],
    additionalProperties: false,
  },
  ContainerUnassociatedTrigger: {
    type: 'object',
    description:
      'A trigger that does not apply to the requested container (GET /containers/{id}/triggers, ' +
      'DR-78), with the reason it was excluded from `data`.',
    properties: {
      id: { type: 'string' },
      type: { type: 'string' },
      name: { type: 'string' },
      agent: { type: ['string', 'null'] },
      reason: {
        type: 'string',
        enum: ['agentOwnership', 'structuralIncompatibility', 'labelScope'],
        description:
          "'agentOwnership' — the trigger belongs to a different agent than the container. " +
          "'structuralIncompatibility' — a dockercompose/portainer trigger whose compose " +
          "project/service or file does not match the container. 'labelScope' — excluded, or " +
          'omitted from a configured include list, by the dd.action.*/dd.notification.* labels.',
      },
    },
    required: ['id', 'type', 'name', 'reason'],
    additionalProperties: false,
  },
  IconCacheClearResponse: {
    type: 'object',
    properties: {
      cleared: { type: 'integer', minimum: 0 },
    },
    required: ['cleared'],
    additionalProperties: false,
  },
  Settings: {
    type: 'object',
    properties: {
      internetlessMode: { type: 'boolean' },
      updateMode: { type: 'string', enum: ['notify', 'manual', 'auto'] },
    },
    required: ['internetlessMode', 'updateMode'],
    additionalProperties: false,
  },
  Preferences: {
    type: 'object',
    properties: {
      apiVersion: { type: 'integer', minimum: 1 },
      username: { type: 'string' },
      schemaVersion: { type: ['integer', 'null'], minimum: 1 },
      // Deliberately open — the server stores the client's PreferencesSchema
      // blob opaquely and never validates its inner shape (same "opaque
      // object" precedent as genericObjectSchema in common.ts). null when no
      // synced document exists yet for this user.
      preferences: { type: ['object', 'null'], additionalProperties: true },
      updatedAt: { type: ['string', 'null'], format: 'date-time' },
      // Write counter for the stored document; 0 until the user has synced once.
      revision: { type: 'integer', minimum: 0 },
    },
    required: ['apiVersion', 'username', 'schemaVersion', 'preferences', 'updatedAt', 'revision'],
    additionalProperties: false,
  },
  NotificationRule: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      description: { type: 'string' },
      enabled: { type: 'boolean' },
      triggers: {
        type: 'array',
        items: { type: 'string' },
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
    required: [
      'id',
      'name',
      'description',
      'enabled',
      'triggers',
      'bellEnabled',
      'bellThreshold',
      'templates',
    ],
    additionalProperties: false,
  },
  GpuHistoryPoint: {
    type: 'object',
    description: 'One slot of history. Every value is null for a slot with no reading.',
    properties: {
      at: { type: 'string', format: 'date-time' },
      utilizationPercent: nullableNumber,
      utilizationPeakPercent: nullableNumber,
      memoryUsedBytes: nullableNumber,
      memoryUsedPeakBytes: nullableNumber,
      temperatureCelsius: nullableNumber,
      temperaturePeakCelsius: nullableNumber,
      powerWatts: nullableNumber,
      powerPeakWatts: nullableNumber,
    },
    required: ['at'],
    additionalProperties: false,
  },
  GpuDevice: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '`<source>:<uuid or index>`' },
      host: {
        type: 'object',
        properties: { watcher: { type: 'string' }, agent: { type: ['string', 'null'] } },
        required: ['watcher', 'agent'],
        additionalProperties: false,
      },
      vendor: { type: 'string', enum: ['NVIDIA', 'AMD'] },
      index: { type: ['integer', 'null'] },
      uuid: { type: ['string', 'null'] },
      model: { type: ['string', 'null'] },
      utilizationPercent: nullableNumber,
      memoryUsedBytes: nullableNumber,
      memoryTotalBytes: nullableNumber,
      temperatureCelsius: nullableNumber,
      temperatureSensor: {
        type: ['string', 'null'],
        enum: ['junction', 'edge', null],
        description: 'Which AMD sensor the temperature comes from. Null for NVIDIA.',
      },
      powerWatts: nullableNumber,
      powerLimitWatts: nullableNumber,
      encoderPercent: nullableNumber,
      decoderPercent: nullableNumber,
      sampledAt: { type: 'string', format: 'date-time' },
      stale: {
        type: 'boolean',
        description: 'Three scrapes in a row had no reading; the values are the last known ones.',
      },
      missing: {
        type: 'boolean',
        description: 'The source answers without this GPU. Listed for 24 hours.',
      },
      limits: {
        type: 'object',
        description: 'Limits in effect. Null where none applies.',
        properties: {
          utilizationPercent: nullableNumber,
          memoryPercent: nullableNumber,
          temperatureCelsius: nullableNumber,
        },
        required: ['utilizationPercent', 'memoryPercent', 'temperatureCelsius'],
        additionalProperties: false,
      },
      peak24h: {
        type: 'object',
        description: 'Highest values of the last 24 hours, and the minute each happened.',
        properties: {
          utilizationPercent: nullableNumber,
          utilizationAt: nullableTime,
          memoryUsedBytes: nullableNumber,
          memoryUsedAt: nullableTime,
          temperatureCelsius: nullableNumber,
          temperatureAt: nullableTime,
          powerWatts: nullableNumber,
          powerAt: nullableTime,
        },
        required: ['utilizationPercent', 'memoryUsedBytes', 'temperatureCelsius', 'powerWatts'],
        additionalProperties: false,
      },
      over: {
        type: 'array',
        description: 'Values at or over their limit now.',
        items: {
          type: 'object',
          properties: {
            metric: { type: 'string', enum: ['utilization', 'memory', 'temperature'] },
            since: { type: 'string', format: 'date-time' },
            alertedAt: {
              ...nullableTime,
              description: 'Null until the alert is raised, and while the alert rule is off.',
            },
          },
          required: ['metric', 'since', 'alertedAt'],
          additionalProperties: false,
        },
      },
      memoryAttributed: {
        type: 'boolean',
        description: 'The exporter says which container holds how much of this GPU memory.',
      },
      containers: {
        type: 'array',
        description: 'Containers given this GPU or holding its memory, biggest holder first.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            memoryBytes: { type: 'number', minimum: 0 },
          },
          required: ['id', 'name'],
          additionalProperties: false,
        },
      },
      history: {
        type: 'array',
        items: { $ref: '#/components/schemas/GpuHistoryPoint' },
      },
    },
    required: ['id', 'host', 'vendor', 'sampledAt', 'stale', 'missing', 'containers'],
    additionalProperties: false,
  },
  GpuSource: {
    type: 'object',
    description: 'A configured exporter. Its URL and credentials are never returned.',
    properties: {
      name: { type: 'string' },
      watcher: { type: 'string' },
      agent: { type: ['string', 'null'] },
      status: { type: 'string', enum: ['pending', 'ok', 'error'] },
      errorCode: { type: ['string', 'null'] },
      error: { type: ['string', 'null'] },
      lastSuccessAt: { type: ['string', 'null'], format: 'date-time' },
      gpuCount: { type: 'integer', minimum: 0 },
      containerCount: { type: 'integer', minimum: 0 },
    },
    required: ['name', 'watcher', 'agent', 'status', 'gpuCount', 'containerCount'],
    additionalProperties: false,
  },
  GpuResponse: {
    type: 'object',
    properties: {
      data: { type: 'array', items: { $ref: '#/components/schemas/GpuDevice' } },
      sources: { type: 'array', items: { $ref: '#/components/schemas/GpuSource' } },
      unmatched: {
        type: 'array',
        description: 'Running GPU containers that are on no GPU here, and why.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            watcher: { type: 'string' },
            agent: { type: ['string', 'null'] },
            reason: { type: 'string', enum: ['no-source', 'unidentified', 'not-reported'] },
          },
          required: ['id', 'name', 'watcher', 'agent', 'reason'],
          additionalProperties: false,
        },
      },
      historyVersion: { type: 'integer', minimum: 0 },
    },
    required: ['data', 'sources', 'unmatched', 'historyVersion'],
    additionalProperties: false,
  },
  FleetStatsSummaryRow: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      cpuPercent: { type: 'number', minimum: 0 },
      memoryUsageBytes: { type: 'number', minimum: 0 },
      memoryLimitBytes: { type: 'number', minimum: 0 },
      memoryPercent: { type: 'number', minimum: 0 },
    },
    required: ['id', 'name', 'cpuPercent', 'memoryUsageBytes', 'memoryLimitBytes', 'memoryPercent'],
    additionalProperties: false,
  },
  FleetStatsSummary: {
    type: 'object',
    properties: {
      timestamp: { type: 'string', format: 'date-time' },
      watchedCount: { type: 'integer', minimum: 0 },
      avgCpuPercent: { type: 'number', minimum: 0 },
      totalMemoryUsageBytes: { type: 'number', minimum: 0 },
      totalMemoryLimitBytes: { type: 'number', minimum: 0 },
      totalMemoryPercent: { type: 'number', minimum: 0 },
      topCpu: {
        type: 'array',
        items: { $ref: '#/components/schemas/FleetStatsSummaryRow' },
      },
      topMemory: {
        type: 'array',
        items: { $ref: '#/components/schemas/FleetStatsSummaryRow' },
      },
    },
    required: [
      'timestamp',
      'watchedCount',
      'avgCpuPercent',
      'totalMemoryUsageBytes',
      'totalMemoryLimitBytes',
      'totalMemoryPercent',
      'topCpu',
      'topMemory',
    ],
    additionalProperties: false,
  },
  FleetStatsSummaryResponse: {
    type: 'object',
    properties: {
      data: { $ref: '#/components/schemas/FleetStatsSummary' },
    },
    required: ['data'],
    additionalProperties: false,
  },
  NotificationOutboxEntry: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      eventName: { type: 'string' },
      payload: { type: 'object', additionalProperties: true },
      triggerId: { type: 'string' },
      containerId: { type: ['string', 'null'] },
      attempts: { type: 'integer', minimum: 0 },
      maxAttempts: { type: 'integer', minimum: 0 },
      nextAttemptAt: { type: 'string', format: 'date-time' },
      status: {
        type: 'string',
        enum: ['pending', 'delivered', 'dead-letter'],
      },
      lastError: { type: ['string', 'null'] },
      createdAt: { type: 'string', format: 'date-time' },
      deliveredAt: nullableTime,
      failedAt: nullableTime,
    },
    required: [
      'id',
      'eventName',
      'payload',
      'triggerId',
      'attempts',
      'maxAttempts',
      'nextAttemptAt',
      'status',
      'createdAt',
    ],
    additionalProperties: false,
  },
  NotificationOutboxResult: {
    type: 'object',
    properties: {
      data: {
        type: 'array',
        items: { $ref: '#/components/schemas/NotificationOutboxEntry' },
      },
      total: { type: 'integer', minimum: 0 },
      counts: {
        type: 'object',
        properties: {
          pending: { type: 'integer', minimum: 0 },
          delivered: { type: 'integer', minimum: 0 },
          deadLetter: { type: 'integer', minimum: 0 },
        },
        required: ['pending', 'delivered', 'deadLetter'],
        additionalProperties: false,
      },
    },
    required: ['data', 'total', 'counts'],
    additionalProperties: false,
  },
  NotificationSilence: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      ruleId: { type: 'string', description: 'Absent for a silence on every rule' },
      reason: { type: 'string' },
      createdAt: { type: 'string', format: 'date-time' },
      expiresAt: { type: 'string', format: 'date-time' },
      createdBy: { type: 'string' },
    },
    required: ['id', 'createdAt', 'expiresAt'],
    additionalProperties: false,
  },
  NotificationSilenceResult: {
    type: 'object',
    properties: {
      data: { type: 'array', items: { $ref: '#/components/schemas/NotificationSilence' } },
      total: { type: 'integer', minimum: 0 },
      quietHours: {
        type: ['object', 'null'],
        properties: {
          schedule: { type: 'string' },
          timezone: { type: 'string' },
          rules: { type: 'array', items: { type: 'string' } },
          exempt: { type: 'array', items: { type: 'string' } },
          activeNow: { type: 'boolean' },
        },
        required: ['schedule', 'timezone', 'rules', 'exempt', 'activeNow'],
        additionalProperties: false,
      },
      suppressed: {
        type: 'array',
        description: 'Notifications dropped since the process started, per rule and reason',
        items: {
          type: 'object',
          properties: {
            ruleId: { type: 'string' },
            reason: { type: 'string', enum: ['quiet-hours', 'silenced'] },
            count: { type: 'integer', minimum: 1 },
          },
          required: ['ruleId', 'reason', 'count'],
          additionalProperties: false,
        },
      },
    },
    required: ['data', 'total', 'quietHours', 'suppressed'],
    additionalProperties: false,
  },
  Approval: {
    type: 'object',
    description:
      'One pending-approval ledger row, inserted the first time a candidate is sighted ' +
      '(spec-ca-2-approval-queue.md). The row records the decision and the candidate it ' +
      'points at; everything live — eligibility, hold reasons, release-notes body, current ' +
      'vulnerability counts — is read from the container at render time and is never frozen ' +
      'into the row.',
    properties: {
      schemaVersion: { type: 'integer', minimum: 1 },
      id: { type: 'string' },
      containerId: { type: 'string' },
      containerIdentityKey: { type: 'string' },
      containerName: { type: 'string' },
      watcher: { type: 'string' },
      agent: { type: 'string' },
      image: { type: 'string' },
      fromRef: { type: 'string' },
      toRef: { type: 'string' },
      candidateRef: { type: 'string' },
      updateKind: { type: 'string', enum: ['tag', 'digest', 'unknown'] },
      semverDiff: {
        type: 'string',
        enum: ['major', 'minor', 'patch', 'prerelease', 'unknown'],
      },
      releaseNotesUrl: { type: 'string' },
      scanCritical: { type: 'integer', minimum: 0 },
      scanHigh: { type: 'integer', minimum: 0 },
      scanMedium: { type: 'integer', minimum: 0 },
      scanLow: { type: 'integer', minimum: 0 },
      scanUnknown: { type: 'integer', minimum: 0 },
      scanAt: { type: 'string', format: 'date-time' },
      securityFastLane: {
        type: 'object',
        description:
          'Set when the container opted in to the security fast lane and the pending candidate fixes critical or high vulnerabilities present in the running image.',
        properties: {
          fixedIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Capped list of fixed vulnerability IDs.',
          },
          fixedCount: { type: 'integer', minimum: 1 },
          fixedCritical: { type: 'integer', minimum: 0 },
          fixedHigh: { type: 'integer', minimum: 0 },
          fixedKev: {
            type: 'integer',
            minimum: 1,
            description:
              'CISA KEV findings of other severities the candidate fixes (DD_SECURITY_FASTLANE_KEV); included in fixedCount.',
          },
        },
        required: ['fixedIds', 'fixedCount', 'fixedCritical', 'fixedHigh'],
        additionalProperties: false,
      },
      createdAt: { type: 'string', format: 'date-time' },
      createdAtMs: { type: 'integer', minimum: 0 },
      decision: { type: 'string', enum: ['pending', 'approved', 'rejected', 'deferred'] },
      decidedAt: { type: 'string', format: 'date-time' },
      decidedBy: { type: 'string' },
      decisionNote: { type: 'string' },
      deferredUntil: { type: 'string', format: 'date-time' },
      operationId: { type: 'string' },
      outcome: { type: 'string', enum: ['applied', 'rolled-back', 'failed'] },
      resolvedAt: { type: 'string', format: 'date-time' },
      resolution: {
        type: 'string',
        enum: ['superseded', 'container-removed', 'candidate-withdrawn', 'auto-applied'],
      },
    },
    required: [
      'schemaVersion',
      'id',
      'containerId',
      'containerIdentityKey',
      'containerName',
      'watcher',
      'image',
      'fromRef',
      'toRef',
      'candidateRef',
      'updateKind',
      'semverDiff',
      'createdAt',
      'createdAtMs',
      'decision',
    ],
    additionalProperties: false,
  },
  ApprovalListResult: {
    type: 'object',
    properties: {
      data: {
        type: 'array',
        items: { $ref: '#/components/schemas/Approval' },
      },
      total: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 0 },
      offset: { type: 'integer', minimum: 0 },
      hasMore: { type: 'boolean' },
      _links: { $ref: '#/components/schemas/PaginationLinks' },
    },
    required: ['data', 'total', 'limit', 'offset', 'hasMore'],
    additionalProperties: false,
  },
  ApprovalSummary: {
    type: 'object',
    description: 'Counts behind the nav badge and the dashboard tile.',
    properties: {
      pending: { type: 'integer', minimum: 0 },
      deferred: { type: 'integer', minimum: 0 },
      decidedToday: { type: 'integer', minimum: 0 },
    },
    required: ['pending', 'deferred', 'decidedToday'],
    additionalProperties: false,
  },
  OperationsSummary: {
    type: 'object',
    description: 'Update outcomes per UTC day behind the dashboard history widget.',
    properties: {
      range: { type: 'string', enum: ['7d', '30d', '90d'] },
      from: { type: 'string', format: 'date-time', description: 'Start of the first UTC day.' },
      to: { type: 'string', format: 'date-time' },
      days: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            date: { type: 'string', description: 'UTC date, YYYY-MM-DD.' },
            applied: { type: 'integer', minimum: 0 },
            failed: { type: 'integer', minimum: 0 },
            rolledBack: { type: 'integer', minimum: 0 },
          },
          required: ['date', 'applied', 'failed', 'rolledBack'],
          additionalProperties: false,
        },
      },
      totals: {
        type: 'object',
        properties: {
          applied: { type: 'integer', minimum: 0 },
          failed: { type: 'integer', minimum: 0 },
          rolledBack: { type: 'integer', minimum: 0 },
        },
        required: ['applied', 'failed', 'rolledBack'],
        additionalProperties: false,
      },
      agents: {
        type: 'array',
        description: 'Present with by=agent. agent is null for the controller itself.',
        items: {
          type: 'object',
          properties: {
            agent: { type: ['string', 'null'] },
            applied: { type: 'integer', minimum: 0 },
            failed: { type: 'integer', minimum: 0 },
            rolledBack: { type: 'integer', minimum: 0 },
          },
          required: ['agent', 'applied', 'failed', 'rolledBack'],
          additionalProperties: false,
        },
      },
    },
    required: ['range', 'from', 'to', 'days', 'totals'],
    additionalProperties: false,
  },
  ApprovalDecisionResult: {
    type: 'object',
    description: 'The row as it stands after a reject or a defer.',
    properties: {
      approval: { $ref: '#/components/schemas/Approval' },
    },
    required: ['approval'],
    additionalProperties: false,
  },
  ApprovalBulkRequest: {
    type: 'object',
    properties: {
      ids: {
        type: 'array',
        minItems: 1,
        maxItems: 200,
        items: { type: 'string' },
        description: 'Approval ids to decide. Duplicates are collapsed.',
      },
      action: { type: 'string', enum: ['approve', 'reject', 'defer'] },
      until: {
        type: 'string',
        format: 'date-time',
        description:
          'Defer only. Explicit expiry, an RFC 3339 date-time in the future and at most 365 ' +
          'days from now. Takes precedence over days.',
      },
      days: {
        type: 'integer',
        minimum: 1,
        maximum: 365,
        description: 'Defer only. Days from now. Defaults to 7 when neither field is given.',
      },
      note: {
        type: 'string',
        maxLength: 500,
        description: 'Free-text reason recorded on every decided row and its audit entry',
      },
      scope: {
        type: 'string',
        enum: ['tag', 'minor', 'major'],
        description:
          'Reject only. Skip just the tag (default), its whole X.Y line, or its whole X line.',
      },
    },
    required: ['ids', 'action'],
    additionalProperties: false,
  },
  ApprovalBulkResponse: {
    type: 'object',
    properties: {
      message: { type: 'string' },
      accepted: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            containerId: { type: 'string' },
            containerName: { type: 'string' },
            decision: { type: 'string', enum: ['approved', 'rejected', 'deferred'] },
            operationId: { type: 'string', description: 'Present for approve' },
            deferredUntil: {
              type: 'string',
              format: 'date-time',
              description: 'Present for defer',
            },
          },
          required: ['id', 'containerId', 'containerName', 'decision'],
          additionalProperties: false,
        },
      },
      rejected: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            statusCode: { type: 'integer' },
            message: { type: 'string' },
          },
          required: ['id', 'statusCode', 'message'],
          additionalProperties: false,
        },
      },
    },
    required: ['message', 'accepted', 'rejected'],
    additionalProperties: false,
  },
  ApprovalDetail: {
    type: 'object',
    description:
      'A row plus everything live about it. `eligibility` is recomputed per request and is ' +
      'omitted when the container the row points at no longer exists. `holdReasons` is its ' +
      'soft blockers: what is holding the candidate back without hiding it. A hard blocker ' +
      'stays in `eligibility.blockers` carrying the exact message a manual update would ' +
      'return.',
    properties: {
      approval: { $ref: '#/components/schemas/Approval' },
      eligibility: { $ref: '#/components/schemas/UpdateEligibility' },
      holdReasons: {
        type: 'array',
        items: { $ref: '#/components/schemas/UpdateBlocker' },
      },
    },
    required: ['approval', 'holdReasons'],
    additionalProperties: false,
  },
  UpdateOperation: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      status: {
        type: 'string',
        enum: [
          'queued',
          'in-progress',
          'succeeded',
          'failed',
          'rolled-back',
          'expired',
          'skipped-dependency',
        ],
      },
      phase: { type: 'string' },
      kind: { type: 'string' },
      containerName: { type: 'string' },
      containerId: { type: 'string' },
      triggerName: { type: 'string' },
      batchId: { type: 'string' },
      queuePosition: { type: 'integer', minimum: 0 },
      queueTotal: { type: 'integer', minimum: 0 },
      oldContainerId: { type: 'string' },
      oldName: { type: 'string' },
      tempName: { type: 'string' },
      oldContainerWasRunning: { type: 'boolean' },
      oldContainerStopped: { type: 'boolean' },
      replacementNeverStarted: { type: 'boolean' },
      newContainerId: { type: 'string' },
      fromVersion: { type: 'string' },
      toVersion: { type: 'string' },
      targetImage: { type: 'string' },
      rollbackReason: { type: 'string' },
      lastError: { type: 'string' },
      recoveredAt: { type: 'string', format: 'date-time' },
      completedAt: { type: 'string', format: 'date-time' },
      cancelRequested: { type: 'boolean' },
      createdAt: { type: 'string', format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
    },
    required: ['id', 'status', 'phase', 'containerName', 'createdAt', 'updatedAt'],
    additionalProperties: true,
  },
  ImageInventoryItem: {
    type: 'object',
    description: 'One image on one image host, with its reclaimable share of shared layers.',
    properties: {
      id: { type: 'string' },
      repoTags: { type: 'array', items: { type: 'string' } },
      repoDigests: { type: 'array', items: { type: 'string' } },
      size: { type: 'integer', minimum: 0 },
      reclaimable: { type: 'integer', minimum: 0 },
      created: { type: 'string', format: 'date-time' },
      containers: { type: 'integer', minimum: 0 },
      dangling: { type: 'boolean' },
      watcher: { type: 'string' },
      agent: { type: 'string' },
      lastSeen: { type: 'string', format: 'date-time' },
    },
    required: [
      'id',
      'repoTags',
      'repoDigests',
      'size',
      'reclaimable',
      'created',
      'containers',
      'dangling',
      'watcher',
    ],
    additionalProperties: false,
  },
  ImageHostSummary: {
    type: 'object',
    description:
      'One Docker watcher host that image inventory can be requested from. `supported` is false for an agent-owned watcher without controller Docker transport, in which case `reason` explains why.',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      agent: { type: 'string' },
      supported: { type: 'boolean' },
      reason: { type: 'string', enum: ['agent-transport-unsupported'] },
      error: { type: 'string' },
    },
    required: ['id', 'name', 'supported'],
    additionalProperties: false,
  },
  ImageInventoryResponse: {
    type: 'object',
    properties: {
      data: {
        type: 'array',
        items: { $ref: '#/components/schemas/ImageInventoryItem' },
      },
      total: { type: 'integer', minimum: 0 },
      hosts: {
        type: 'array',
        items: { $ref: '#/components/schemas/ImageHostSummary' },
      },
    },
    required: ['data', 'total', 'hosts'],
    additionalProperties: false,
  },
  PruneEstimate: {
    type: 'object',
    description:
      'A dry-run estimate of what a prune with this mode would reclaim, no images deleted.',
    properties: {
      host: { type: 'string' },
      mode: { type: 'string', enum: ['dangling', 'unused'] },
      images: { type: 'integer', minimum: 0 },
      reclaimable: { type: 'integer', minimum: 0 },
    },
    required: ['host', 'mode', 'images', 'reclaimable'],
    additionalProperties: false,
  },
  ImagePruneResult: {
    type: 'object',
    properties: {
      host: { type: 'string' },
      mode: { type: 'string', enum: ['dangling', 'unused'] },
      imagesDeleted: { type: 'integer', minimum: 0 },
      spaceReclaimed: { type: 'integer', minimum: 0 },
    },
    required: ['host', 'mode', 'imagesDeleted', 'spaceReclaimed'],
    additionalProperties: false,
  },
  ImagePruneResponse: {
    type: 'object',
    properties: {
      message: { type: 'string' },
      result: { $ref: '#/components/schemas/ImagePruneResult' },
    },
    required: ['message', 'result'],
    additionalProperties: true,
  },
} as const;
