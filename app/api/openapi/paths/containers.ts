import {
  containerIdPathParam,
  containerListQueryParams,
  destructiveConfirmationHeaderParam,
  errorResponse,
  jsonResponse,
  noContentResponse,
  paginationQueryParams,
  triggerAgentPathParam,
  triggerNamePathParam,
  triggerTypePathParam,
} from '../common.js';

type ErrorResponses = Record<number, ReturnType<typeof errorResponse>>;

const CONTAINER_ACTION_TAGS = ['Containers', 'Actions'];
const CONTAINER_ID_ACTION_PARAMETERS = [containerIdPathParam];
const CONTAINER_ACTION_RESPONSE_SCHEMA = '#/components/schemas/ContainerActionResponse';

function createContainerIdActionPost({
  summary,
  operationId,
  successDescription,
  successSchemaRef,
  successStatus = 200,
  errorResponses,
}: {
  summary: string;
  operationId: string;
  successDescription: string;
  successSchemaRef: string;
  successStatus?: 200 | 202;
  errorResponses: ErrorResponses;
}) {
  return {
    post: {
      tags: CONTAINER_ACTION_TAGS,
      summary,
      operationId,
      parameters: CONTAINER_ID_ACTION_PARAMETERS,
      responses: {
        [successStatus]: jsonResponse(successDescription, {
          $ref: successSchemaRef,
        }),
        ...errorResponses,
      },
    },
  };
}

function createRuntimeContainerActionPath({
  summary,
  operationId,
  successDescription,
  failureDescription,
  successSchemaRef = CONTAINER_ACTION_RESPONSE_SCHEMA,
  successStatus = 200,
  additionalErrorResponses = {},
}: {
  summary: string;
  operationId: string;
  successDescription: string;
  failureDescription: string;
  successSchemaRef?: string;
  successStatus?: 200 | 202;
  additionalErrorResponses?: ErrorResponses;
}) {
  return createContainerIdActionPost({
    summary,
    operationId,
    successDescription,
    successSchemaRef,
    successStatus,
    errorResponses: {
      ...additionalErrorResponses,
      401: errorResponse('Authentication required'),
      403: errorResponse('Container actions feature disabled'),
      404: errorResponse('Container or docker trigger not found'),
      500: errorResponse(failureDescription),
    },
  });
}

export const containerPaths = {
  '/api/v1/containers/dependencies': {
    get: {
      tags: ['Containers'],
      summary: 'Get the full resolved dependency graph',
      description:
        'Thin serializer over the pure dependency graph engine — nodes, edges, cycles, unresolved and ambiguous dependsOn targets, and cross-host edges ignored by design. Powers the dependency hierarchy view in one call.',
      operationId: 'getContainerDependencies',
      responses: {
        200: jsonResponse('Dependency graph', {
          $ref: '#/components/schemas/DependencyGraphResponse',
        }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/containers/{id}/update-chain-preview': {
    post: {
      tags: ['Containers', 'Actions'],
      summary: 'Preview the dependency-ordered wave dispatch for this container',
      description:
        'Dry run; returns the ordered wave list that would execute if this container dependency chain were updated now. Calls the exact same graph-partition function used at dispatch time, so the preview always matches what actually runs.',
      operationId: 'previewUpdateChain',
      parameters: [containerIdPathParam],
      responses: {
        200: jsonResponse('Update chain preview', {
          $ref: '#/components/schemas/UpdateChainPreviewResponse',
        }),
        401: errorResponse('Authentication required'),
        404: errorResponse('Container not found'),
      },
    },
  },
  '/api/v1/containers/groups': {
    get: {
      tags: ['Containers'],
      summary: 'Get containers grouped by stack/group label',
      operationId: 'getContainerGroups',
      responses: {
        200: jsonResponse('Container groups', {
          $ref: '#/components/schemas/CollectionResult',
        }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/containers': {
    get: {
      tags: ['Containers'],
      summary: 'List containers',
      operationId: 'listContainers',
      parameters: containerListQueryParams,
      responses: {
        200: jsonResponse('Containers', { $ref: '#/components/schemas/ContainerPage' }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/containers/watch': {
    post: {
      tags: ['Containers', 'Actions'],
      summary: 'Trigger watch cycle for all watchers and return containers',
      operationId: 'watchAllContainers',
      requestBody: {
        required: false,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/WatchContainersRequest' },
          },
        },
      },
      responses: {
        200: jsonResponse('Updated containers', { $ref: '#/components/schemas/ContainerPage' }),
        400: errorResponse('Invalid watch request payload'),
        401: errorResponse('Authentication required'),
        404: errorResponse('Container not found'),
        500: errorResponse('Watch operation failed'),
      },
    },
  },
  '/api/v1/containers/update': {
    post: {
      tags: ['Containers', 'Actions'],
      summary: 'Request updates for multiple containers',
      operationId: 'updateContainers',
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                containerIds: {
                  type: 'array',
                  items: { type: 'string' },
                },
              },
              required: ['containerIds'],
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        200: jsonResponse('Container update requests processed', {
          $ref: '#/components/schemas/ContainerBulkUpdateResponse',
        }),
        400: errorResponse('containerIds must be a non-empty array of container ids'),
        401: errorResponse('Authentication required'),
        403: errorResponse('Container actions feature disabled'),
        500: errorResponse('Unable to accept container updates'),
      },
    },
  },
  '/api/v1/containers/scan-all': {
    post: {
      tags: ['Containers', 'Actions'],
      summary: 'Trigger a bulk security scan for all or a subset of containers',
      operationId: 'bulkScanContainers',
      requestBody: {
        required: false,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                requestId: {
                  type: 'string',
                  pattern: '^[a-f0-9]{32}$',
                  minLength: 32,
                  maxLength: 32,
                  description:
                    'Optional fresh client correlation ID, echoed in acceptance and cumulative SSE progress. Not an idempotency key.',
                },
                containerIds: {
                  type: 'array',
                  items: { type: 'string' },
                  description:
                    'Optional list of container IDs to scan. When omitted, all containers are scanned.',
                },
                severity: {
                  type: 'string',
                  enum: ['critical', 'high', 'all'],
                  description:
                    'Minimum severity threshold for emitting alerts. Defaults to "all" (critical or high).',
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        202: jsonResponse('Bulk scan accepted — work runs asynchronously', {
          type: 'object',
          properties: {
            requestId: {
              type: 'string',
              pattern: '^[a-f0-9]{32}$',
              minLength: 32,
              maxLength: 32,
              description:
                'Echoed only when supplied by the client. The server-generated cycleId remains authoritative.',
            },
            cycleId: {
              type: 'string',
              description:
                'UUID v7 correlation ID for this scan cycle. Appears on SSE events and emitted security alerts.',
            },
            scheduledCount: {
              type: 'integer',
              minimum: 0,
              description: 'Number of containers scheduled to be scanned in this cycle.',
            },
          },
          required: ['cycleId', 'scheduledCount'],
          additionalProperties: false,
        }),
        400: errorResponse(
          'Security scanner not configured, invalid request body, or unknown container ID',
        ),
        401: errorResponse('Authentication required'),
        429: errorResponse('Bulk scan rate limit exceeded. Max 1 per 60 seconds.'),
      },
    },
  },
  '/api/v1/containers/summary': {
    get: {
      tags: ['Containers'],
      summary: 'Get lightweight container/security summary',
      operationId: 'getContainerSummary',
      responses: {
        200: jsonResponse('Container summary', {
          $ref: '#/components/schemas/ContainerSummaryResponse',
        }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/containers/recent-status': {
    get: {
      tags: ['Containers'],
      summary: 'Get recent update status by container',
      operationId: 'getContainerRecentStatus',
      responses: {
        200: jsonResponse('Recent container statuses', {
          $ref: '#/components/schemas/ContainerRecentStatusResponse',
        }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/containers/security/vulnerabilities': {
    get: {
      tags: ['Containers'],
      summary: 'Get aggregated vulnerability data grouped by image',
      operationId: 'getContainerSecurityVulnerabilities',
      parameters: paginationQueryParams,
      responses: {
        200: jsonResponse('Security vulnerability overview', {
          type: 'object',
          properties: {
            totalContainers: { type: 'integer', minimum: 0 },
            scannedContainers: { type: 'integer', minimum: 0 },
            latestScannedAt: { type: ['string', 'null'] },
            total: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 0 },
            offset: { type: 'integer', minimum: 0 },
            hasMore: { type: 'boolean' },
            _links: { $ref: '#/components/schemas/PaginationLinks' },
            images: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  image: {
                    type: 'string',
                    description: 'Container label (display name or name), not the image reference.',
                  },
                  containerName: { type: 'string', description: 'Same value as image.' },
                  imageName: {
                    type: 'string',
                    description:
                      'Image reference as repo:tag (repo@digest for a digest-pinned tag).',
                  },
                  imageKey: {
                    type: 'string',
                    description:
                      'Image digest or id, else imageName. Containers on one image share it.',
                  },
                  containerIds: {
                    type: 'array',
                    items: { type: 'string' },
                  },
                  updateSummary: { $ref: '#/components/schemas/VulnerabilitySummary' },
                  kevCount: {
                    type: 'integer',
                    minimum: 0,
                    description:
                      'How many of the container findings are in the CISA KEV catalog. Present only while the KEV feed is loaded (DD_SECURITY_KEV_ENABLED).',
                  },
                  vulnerabilities: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        severity: { type: 'string' },
                        package: { type: 'string' },
                        version: { type: 'string' },
                        fixedIn: { type: ['string', 'null'] },
                        title: { type: 'string' },
                        target: { type: 'string' },
                        primaryUrl: { type: 'string' },
                        publishedDate: { type: 'string' },
                        kev: {
                          type: 'boolean',
                          enum: [true],
                          description:
                            'Present and true only when the CVE is in the CISA KEV catalog.',
                        },
                      },
                      required: [
                        'id',
                        'severity',
                        'package',
                        'version',
                        'fixedIn',
                        'title',
                        'target',
                        'primaryUrl',
                        'publishedDate',
                      ],
                      additionalProperties: false,
                    },
                  },
                },
                required: ['image', 'containerIds', 'vulnerabilities'],
                additionalProperties: false,
              },
            },
            scanFailures: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  image: { type: 'string' },
                  containerIds: {
                    type: 'array',
                    items: { type: 'string' },
                  },
                  error: { type: 'string' },
                  failedAt: { type: 'string' },
                },
                required: ['image', 'containerIds', 'error', 'failedAt'],
                additionalProperties: false,
              },
            },
          },
          required: [
            'totalContainers',
            'scannedContainers',
            'latestScannedAt',
            'total',
            'limit',
            'offset',
            'hasMore',
            'images',
            'scanFailures',
          ],
          additionalProperties: false,
        }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/containers/{id}/stats': {
    get: {
      tags: ['Containers'],
      summary: 'Get latest resource metrics for a single container',
      operationId: 'getContainerStats',
      parameters: [containerIdPathParam],
      responses: {
        200: jsonResponse('Container resource metrics', {
          $ref: '#/components/schemas/ContainerStatsResponse',
        }),
        401: errorResponse('Authentication required'),
        404: errorResponse('Container not found'),
      },
    },
  },
  '/api/v1/containers/{id}/stats/stream': {
    get: {
      tags: ['Containers'],
      summary: 'Stream live resource metrics for a single container via SSE',
      operationId: 'streamContainerStats',
      parameters: [containerIdPathParam],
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
        404: errorResponse('Container not found'),
      },
    },
  },
  '/api/v1/containers/{id}': {
    get: {
      tags: ['Containers'],
      summary: 'Get a container by id',
      operationId: 'getContainerById',
      parameters: [containerIdPathParam],
      responses: {
        200: jsonResponse('Container details', {
          $ref: '#/components/schemas/ContainerResource',
        }),
        401: errorResponse('Authentication required'),
        404: errorResponse('Container not found'),
      },
    },
    delete: {
      tags: ['Containers'],
      summary: 'Delete a container by id',
      operationId: 'deleteContainerById',
      parameters: [containerIdPathParam, destructiveConfirmationHeaderParam('container-delete')],
      responses: {
        204: noContentResponse,
        401: errorResponse('Authentication required'),
        428: errorResponse('Destructive confirmation header is required'),
        403: errorResponse('Delete feature disabled'),
        404: errorResponse('Container not found'),
        500: errorResponse('Delete operation failed'),
      },
    },
  },
  '/api/v1/containers/{id}/intermediate-release-notes': {
    get: {
      tags: ['Containers'],
      summary: 'Get intermediate release notes between two image tags',
      operationId: 'getContainerIntermediateReleaseNotes',
      parameters: [
        containerIdPathParam,
        {
          name: 'from',
          in: 'query',
          required: true,
          description: 'Current running tag (lower bound, exclusive)',
          schema: { type: 'string' },
        },
        {
          name: 'to',
          in: 'query',
          required: false,
          description:
            "Update target tag; defaults to the container's pending update tag when omitted",
          schema: { type: 'string' },
        },
      ],
      responses: {
        200: jsonResponse('Intermediate release notes', {
          type: 'object',
          properties: {
            releaseNotes: {
              type: 'array',
              items: { $ref: '#/components/schemas/ReleaseNotesResource' },
            },
            hiddenCount: {
              type: 'integer',
              minimum: 0,
            },
          },
          required: ['releaseNotes', 'hiddenCount'],
          additionalProperties: false,
        }),
        400: errorResponse("Query parameter 'from' is required"),
        401: errorResponse('Authentication required'),
        404: errorResponse('Container not found'),
        422: errorResponse('Cannot determine target tag'),
        500: errorResponse('Error retrieving intermediate release notes'),
      },
    },
  },
  '/api/v1/containers/{id}/release-notes': {
    get: {
      tags: ['Containers'],
      summary: 'Get full release notes for the current update target',
      operationId: 'getContainerReleaseNotes',
      parameters: [containerIdPathParam],
      responses: {
        200: jsonResponse('Release notes', {
          $ref: '#/components/schemas/ReleaseNotesResource',
        }),
        401: errorResponse('Authentication required'),
        404: errorResponse('Release notes not available'),
      },
    },
  },
  '/api/v1/containers/{id}/update-operations': {
    get: {
      tags: ['Containers'],
      summary: 'Get persisted update-operation history for a container',
      operationId: 'getContainerUpdateOperations',
      parameters: [containerIdPathParam, ...paginationQueryParams],
      responses: {
        200: jsonResponse('Update operations', { $ref: '#/components/schemas/CollectionResult' }),
        401: errorResponse('Authentication required'),
        404: errorResponse('Container not found'),
      },
    },
  },
  '/api/v1/containers/{id}/triggers': {
    get: {
      tags: ['Containers'],
      summary: 'Get triggers associated to a container',
      operationId: 'getContainerTriggers',
      parameters: [containerIdPathParam],
      responses: {
        200: jsonResponse('Container triggers', {
          type: 'object',
          properties: {
            data: {
              type: 'array',
              items: { $ref: '#/components/schemas/ContainerAssociatedTrigger' },
            },
            total: { type: 'integer', minimum: 0 },
            unassociatedTriggers: {
              type: 'array',
              items: { $ref: '#/components/schemas/ContainerUnassociatedTrigger' },
              description:
                'Triggers that do not apply to this container, each with a reason (DR-78).',
            },
            notificationSkips: {
              type: 'array',
              items: { $ref: '#/components/schemas/ContainerNotificationSkip' },
              description: 'Last reason each notification trigger skipped this container (DR-85).',
            },
          },
          required: ['data', 'total'],
          additionalProperties: true,
        }),
        401: errorResponse('Authentication required'),
        404: errorResponse('Container not found'),
      },
    },
  },
  '/api/v1/containers/{id}/triggers/{triggerType}/{triggerName}': {
    post: {
      tags: ['Containers', 'Actions'],
      summary: 'Run a local trigger for a container',
      operationId: 'runContainerTrigger',
      parameters: [containerIdPathParam, triggerTypePathParam, triggerNamePathParam],
      responses: {
        200: jsonResponse('Trigger executed', { $ref: '#/components/schemas/EmptyObject' }),
        202: jsonResponse('Update operation accepted', {
          $ref: '#/components/schemas/OperationAcceptedResponse',
        }),
        400: errorResponse('Invalid trigger request'),
        401: errorResponse('Authentication required'),
        404: errorResponse('Container or trigger not found'),
        409: errorResponse('Update cannot be queued'),
        500: errorResponse('Trigger execution failed'),
      },
    },
  },
  '/api/v1/containers/{id}/triggers/{triggerType}/{triggerName}/{triggerAgent}': {
    post: {
      tags: ['Containers', 'Actions'],
      summary: 'Run a remote trigger for a container',
      operationId: 'runRemoteContainerTrigger',
      parameters: [
        containerIdPathParam,
        triggerTypePathParam,
        triggerNamePathParam,
        triggerAgentPathParam,
      ],
      responses: {
        200: jsonResponse('Trigger executed', { $ref: '#/components/schemas/EmptyObject' }),
        202: jsonResponse('Update operation accepted', {
          $ref: '#/components/schemas/OperationAcceptedResponse',
        }),
        400: errorResponse('Invalid trigger request'),
        401: errorResponse('Authentication required'),
        404: errorResponse('Container or trigger not found'),
        409: errorResponse('Cannot update temporary rollback container'),
        500: errorResponse('Trigger execution failed'),
      },
    },
  },
  '/api/v1/containers/{id}/effective-policy': {
    get: {
      tags: ['Containers'],
      summary: 'Get the effective policy of a container',
      operationId: 'getContainerEffectivePolicy',
      description:
        'Where each update-policy field and action restriction comes from (default, env, group, label or override), and what dispatch will do with them. It is computed with the same resolvers dispatch uses, from the container as it stands now, the live group policy and the live global update mode. It reports only policy: no runtime environment is served.',
      parameters: [containerIdPathParam],
      responses: {
        200: jsonResponse('Effective policy', {
          $ref: '#/components/schemas/EffectiveContainerPolicy',
        }),
        401: errorResponse('Authentication required'),
        403: errorResponse('API key is missing the required scope'),
        404: errorResponse('Container not found'),
      },
    },
  },
  '/api/v1/containers/{id}/update-policy': {
    patch: {
      tags: ['Containers'],
      summary: 'Patch update policy for a container',
      operationId: 'patchContainerUpdatePolicy',
      parameters: [containerIdPathParam],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['action'],
              properties: {
                action: {
                  type: 'string',
                  enum: [
                    'skip-current',
                    'remove-skip',
                    'clear-skips',
                    'snooze',
                    'unsnooze',
                    'set-maturity-policy',
                    'clear-maturity-policy',
                    'revert-to-declarative',
                    'clear',
                  ],
                },
                kind: { type: 'string', enum: ['tag', 'digest'] },
                value: { type: 'string' },
                scope: {
                  type: 'string',
                  enum: ['tag', 'minor', 'major'],
                  default: 'tag',
                  description:
                    'For skip-current: skip the exact tag, or the whole minor (X.Y) or major (X) line. Line scopes are refused for digest updates and non-semver tags.',
                },
                days: { type: 'number' },
                snoozeUntil: { type: 'string', format: 'date-time' },
                mode: { type: 'string', enum: ['all', 'mature'] },
                minAgeDays: { type: 'integer', minimum: 1, maximum: 365 },
                skipReleases: { type: 'integer', minimum: 0, maximum: 100 },
                releaseFallbackDays: { type: 'integer', minimum: 0, maximum: 365 },
                field: {
                  type: 'string',
                  enum: [
                    'maturityMode',
                    'maturityMinAgeDays',
                    'maturitySkipReleases',
                    'maturityReleaseFallbackDays',
                    'skipTags',
                    'skipDigests',
                  ],
                  description:
                    'Override field to revert; omit to revert all declarative policy overrides.',
                },
              },
              additionalProperties: true,
            },
          },
        },
      },
      responses: {
        200: jsonResponse('Updated container', {
          $ref: '#/components/schemas/ContainerResource',
        }),
        400: errorResponse('Invalid update policy request'),
        401: errorResponse('Authentication required'),
        404: errorResponse('Container not found'),
      },
    },
  },
  '/api/v1/containers/{id}/watch': {
    post: {
      tags: ['Containers', 'Actions'],
      summary: 'Watch a specific container',
      operationId: 'watchContainerById',
      parameters: [containerIdPathParam],
      responses: {
        200: jsonResponse('Updated container', {
          $ref: '#/components/schemas/ContainerResource',
        }),
        401: errorResponse('Authentication required'),
        404: errorResponse('Container not found'),
        500: errorResponse('Watch operation failed'),
      },
    },
  },
  '/api/v1/containers/{id}/vulnerabilities': {
    get: {
      tags: ['Containers'],
      summary: 'Get vulnerability scan result for a container',
      operationId: 'getContainerVulnerabilities',
      parameters: [containerIdPathParam],
      responses: {
        200: jsonResponse('Vulnerability scan result', {
          $ref: '#/components/schemas/VulnerabilityScanResult',
        }),
        401: errorResponse('Authentication required'),
        404: errorResponse('Container not found'),
      },
    },
  },
  '/api/v1/containers/{id}/sbom': {
    get: {
      tags: ['Containers'],
      summary: 'Get or generate SBOM for a container image',
      operationId: 'getContainerSbom',
      parameters: [
        containerIdPathParam,
        {
          name: 'format',
          in: 'query',
          required: false,
          description: 'SBOM format (defaults to spdx-json)',
          schema: {
            type: 'string',
            enum: ['spdx-json', 'cyclonedx-json'],
          },
        },
      ],
      responses: {
        200: jsonResponse('SBOM document', {
          $ref: '#/components/schemas/SbomDocumentResponse',
        }),
        400: errorResponse('Unsupported SBOM format'),
        401: errorResponse('Authentication required'),
        403: errorResponse(
          'API key is missing the containers:watch scope needed to generate an SBOM',
        ),
        404: errorResponse('Container not found'),
        429: errorResponse(
          'Another scan or SBOM generation held the on-demand slot for the whole wait (up to 2 minutes). The request queues for the slot first.',
        ),
        503: errorResponse('Security scanner is not configured'),
        500: errorResponse('SBOM generation failed'),
      },
    },
  },
  '/api/v1/containers/{id}/env/reveal': createContainerIdActionPost({
    summary: 'Reveal unredacted environment variables for a container',
    operationId: 'revealContainerEnv',
    successDescription: 'Container environment variables',
    successSchemaRef: '#/components/schemas/ContainerEnvResponse',
    errorResponses: {
      401: errorResponse('Authentication required'),
      403: errorResponse('Anonymous access and API keys cannot reveal environment variables'),
      404: errorResponse('Container not found'),
      429: errorResponse('Too many requests'),
      500: errorResponse('Environment could not be read from Docker or the agent'),
      501: errorResponse('Endpoint unavailable, or the agent needs upgrading'),
    },
  }),
  '/api/v1/containers/{id}/scan': createContainerIdActionPost({
    summary: 'Run on-demand security scan for a container image',
    operationId: 'scanContainer',
    successDescription: 'Updated container with security state',
    successSchemaRef: '#/components/schemas/ContainerResource',
    errorResponses: {
      400: errorResponse('Security scanner is not configured'),
      401: errorResponse('Authentication required'),
      404: errorResponse('Container not found'),
      409: errorResponse(
        'Scan skipped (code image-not-pinned): the running image is not pinned by digest',
      ),
      429: errorResponse(
        'Another scan or SBOM generation held the on-demand slot for the whole wait (up to 2 minutes). The request queues for the slot first.',
      ),
      500: errorResponse('Security scan failed'),
    },
  }),
  '/api/v1/containers/{id}/logs': {
    get: {
      tags: ['Logs'],
      summary: 'Download container logs',
      operationId: 'getContainerLogs',
      parameters: [
        containerIdPathParam,
        {
          name: 'stdout',
          in: 'query',
          required: false,
          schema: { type: 'boolean' },
        },
        {
          name: 'stderr',
          in: 'query',
          required: false,
          schema: { type: 'boolean' },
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
          schema: {
            oneOf: [
              { type: 'integer', minimum: 0 },
              { type: 'string', format: 'date-time' },
            ],
          },
        },
        {
          name: 'timestamps',
          in: 'query',
          required: false,
          description:
            'Prefix each log line with its RFC3339 timestamp. Honored for both local containers and containers behind an edge (Portwing) agent.',
          schema: { type: 'boolean' },
        },
      ],
      responses: {
        200: {
          description: 'Container logs download',
          content: {
            'text/plain': {
              schema: { type: 'string' },
            },
          },
          headers: {
            'Content-Disposition': {
              description: 'Attachment filename',
              schema: { type: 'string' },
            },
          },
        },
        401: errorResponse('Authentication required'),
        404: errorResponse('Container not found'),
        500: errorResponse('Unable to fetch logs'),
      },
    },
  },
  '/api/v1/containers/{id}/preview': {
    post: {
      tags: ['Containers', 'Actions'],
      summary: 'Preview container update actions',
      description:
        'Returns generic Docker preview fields, compose mutation metadata for dockercompose triggers, or Portainer stack mutation metadata for portainer triggers.',
      operationId: 'previewContainerUpdate',
      parameters: [containerIdPathParam],
      responses: {
        200: jsonResponse('Preview result', {
          $ref: '#/components/schemas/PreviewResponse',
        }),
        401: jsonResponse('Authentication required or registry credentials rejected', {
          oneOf: [
            { $ref: '#/components/schemas/ErrorResponse' },
            { $ref: '#/components/schemas/PreviewErrorResponse' },
          ],
        }),
        404: jsonResponse('Container, runtime container, or action trigger not found', {
          $ref: '#/components/schemas/PreviewErrorResponse',
        }),
        422: jsonResponse('Registry configuration or image manifest cannot satisfy the preview', {
          $ref: '#/components/schemas/PreviewErrorResponse',
        }),
        500: jsonResponse('Container runtime could not prepare the preview', {
          $ref: '#/components/schemas/PreviewErrorResponse',
        }),
        503: jsonResponse('Registry or container runtime is unreachable', {
          $ref: '#/components/schemas/PreviewErrorResponse',
        }),
      },
    },
  },
  '/api/v1/containers/backups': {
    get: {
      tags: ['Containers'],
      summary: 'List all image backups',
      operationId: 'listBackups',
      parameters: [
        {
          name: 'containerName',
          in: 'query',
          required: false,
          description: 'Optional container name filter',
          schema: { type: 'string' },
        },
      ],
      responses: {
        200: jsonResponse('Image backups', { $ref: '#/components/schemas/CollectionResult' }),
        401: errorResponse('Authentication required'),
      },
    },
  },
  '/api/v1/containers/{id}/backups': {
    get: {
      tags: ['Containers'],
      summary: 'Get backups for a container',
      operationId: 'getContainerBackups',
      parameters: [containerIdPathParam],
      responses: {
        200: jsonResponse('Container backups', { $ref: '#/components/schemas/CollectionResult' }),
        401: errorResponse('Authentication required'),
        404: errorResponse('Container not found'),
      },
    },
  },
  '/api/v1/containers/{id}/rollback': {
    post: {
      tags: ['Containers', 'Actions'],
      summary: 'Rollback container to backup image',
      operationId: 'rollbackContainer',
      parameters: [containerIdPathParam, destructiveConfirmationHeaderParam('container-rollback')],
      requestBody: {
        required: false,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                backupId: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        200: jsonResponse('Rollback successful', {
          $ref: '#/components/schemas/ContainerRollbackResponse',
        }),
        501: errorResponse("Lifecycle actions unsupported by this container's agent connection"),
        401: errorResponse('Authentication required'),
        428: errorResponse('Destructive confirmation header is required'),
        404: errorResponse('Container, backup, or trigger not found'),
        409: errorResponse(
          'Portainer action triggers do not support manual rollback; configure a Docker action for rollback.',
        ),
        500: errorResponse('Rollback failed'),
      },
    },
  },
  '/api/v1/containers/{id}/start': createRuntimeContainerActionPath({
    summary: 'Start container',
    operationId: 'startContainer',
    successDescription: 'Container started',
    failureDescription: 'Container start failed',
    additionalErrorResponses: {
      501: errorResponse("Lifecycle actions unsupported by this container's agent connection"),
    },
  }),
  '/api/v1/containers/{id}/stop': createRuntimeContainerActionPath({
    summary: 'Stop container',
    operationId: 'stopContainer',
    successDescription: 'Container stopped',
    failureDescription: 'Container stop failed',
    additionalErrorResponses: {
      501: errorResponse("Lifecycle actions unsupported by this container's agent connection"),
    },
  }),
  '/api/v1/containers/{id}/restart': createRuntimeContainerActionPath({
    summary: 'Restart container',
    operationId: 'restartContainer',
    successDescription: 'Container restarted',
    failureDescription: 'Container restart failed',
    additionalErrorResponses: {
      501: errorResponse("Lifecycle actions unsupported by this container's agent connection"),
    },
  }),
  '/api/v1/containers/{id}/update': createRuntimeContainerActionPath({
    summary: 'Update container to latest available image',
    operationId: 'updateContainer',
    successDescription: 'Container update accepted',
    failureDescription: 'Container update failed',
    successSchemaRef: '#/components/schemas/ContainerUpdateAcceptedResponse',
    successStatus: 202,
    additionalErrorResponses: {
      400: errorResponse('No update available for container'),
      409: errorResponse(
        'Container update already queued or in progress, blocked by security, or targeting a rollback container',
      ),
    },
  }),
} as const;
