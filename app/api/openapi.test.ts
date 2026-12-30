import appPackageJson from '../package.json';
import { errorResponse, jsonResponse, paginationQueryParams } from './openapi/common.js';
import { openApiDocument as openApiDocumentFromIndex } from './openapi/index.js';
import { openApiDocument } from './openapi.js';

/**
 * Walks the document recursively and returns every $ref value that points at
 * #/components/schemas/<Name> where <Name> is not present in the provided
 * schemas set. Used to catch dangling schema references before they reach
 * validators, Swagger UI, or code generators.
 */
function collectSchemaDanglingRefs(document: unknown): string[] {
  const schemas = new Set(
    Object.keys(
      (document as { components?: { schemas?: Record<string, unknown> } }).components?.schemas ??
        {},
    ),
  );
  const unresolved: string[] = [];

  function walk(value: unknown): void {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (key === '$ref' && typeof val === 'string' && val.startsWith('#/components/schemas/')) {
        const name = val.slice('#/components/schemas/'.length);
        if (!schemas.has(name)) {
          unresolved.push(val);
        }
      } else {
        walk(val);
      }
    }
  }

  walk(document);
  return unresolved;
}

describe('OpenAPI document', () => {
  test('documents optional bounded bulk-scan request correlation and its acceptance echo', () => {
    const operation = openApiDocument.paths['/api/v1/containers/scan-all'].post;
    const request = operation.requestBody.content['application/json'].schema;
    const response = operation.responses[202].content['application/json'].schema;
    expect(request.properties).toHaveProperty(
      'requestId',
      expect.objectContaining({
        type: 'string',
        pattern: '^[a-f0-9]{32}$',
        minLength: 32,
        maxLength: 32,
      }),
    );
    expect(response.properties).toHaveProperty(
      'requestId',
      expect.objectContaining({ type: 'string' }),
    );
    expect(response.required).not.toContain('requestId');
    expect(request.additionalProperties).toBe(false);
  });

  test('should expose the same OpenAPI document through the decomposed module entrypoint', () => {
    expect(openApiDocumentFromIndex).toBe(openApiDocument);
  });

  test('should declare OpenAPI 3.1 and include representative API paths', () => {
    expect(openApiDocument.openapi).toBe('3.1.0');
    expect(openApiDocument.info.version).toBe(appPackageJson.version);
    expect(openApiDocument.paths['/api/v1/openapi.json']?.get).toBeDefined();
    expect(openApiDocument.paths['/api/v1/debug/dump']?.get).toBeDefined();
    expect(openApiDocument.paths['/api/v1/containers/{id}/scan']?.post).toBeDefined();
    expect(openApiDocument.paths['/api/v1/containers/{id}/stats']?.get).toBeDefined();
    expect(openApiDocument.paths['/api/v1/webhook/watch']?.post).toBeDefined();
    expect(openApiDocument.paths['/auth/login']?.post).toBeDefined();
  });

  test('should report the base version when the build is a release candidate', async () => {
    vi.resetModules();
    vi.doMock('../configuration/index.js', () => ({ getVersion: () => '1.6.1-rc.15' }));
    try {
      const { openApiDocument: releaseCandidateDocument } = await import('./openapi/index.js');
      expect(releaseCandidateDocument.info.version).toBe('1.6.1');
    } finally {
      vi.doUnmock('../configuration/index.js');
      vi.resetModules();
    }
  });

  test('should document the app version and its build identity', () => {
    expect(openApiDocument.components.schemas.AppInfo).toStrictEqual({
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
    });
  });

  test('should define session, webhook, registry webhook, and metrics security schemes', () => {
    expect(openApiDocument.components.securitySchemes.sessionAuth).toMatchObject({
      type: 'apiKey',
      in: 'cookie',
      name: 'drydock.sid',
    });
    expect(openApiDocument.components.securitySchemes.webhookBearerAuth).toBeDefined();
    expect(openApiDocument.components.securitySchemes.registryWebhookSignature).toMatchObject({
      type: 'apiKey',
      in: 'header',
      name: 'x-drydock-signature',
    });
    expect(openApiDocument.components.securitySchemes.registryWebhookStaticSecret).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    });
    expect(openApiDocument.components.securitySchemes.metricsBearerAuth).toBeDefined();
    expect(openApiDocument.components.securitySchemes.metricsBearerAuth.type).toBe('http');
    expect(openApiDocument.components.securitySchemes.metricsBearerAuth.scheme).toBe('bearer');
  });

  test('should keep webhook endpoints protected by bearer auth in the spec', () => {
    expect(openApiDocument.paths['/api/v1/webhook/watch']?.post?.security).toStrictEqual([
      { webhookBearerAuth: [] },
    ]);
  });

  test('should declare /metrics with bearer token, session, and disabled-auth alternatives', () => {
    expect(openApiDocument.paths['/metrics']?.get?.security).toStrictEqual([
      { metricsBearerAuth: [] },
      { sessionAuth: [] },
      {},
    ]);
  });

  test('should not document the removed /api/auth/methods alias', () => {
    // Removed in v1.7.0 (see DEPRECATIONS.md); the route now falls through
    // to the unversioned /api/* 410 tombstone, so it has no OpenAPI entry.
    expect(openApiDocument.paths['/api/auth/methods']).toBeUndefined();
  });

  test('should not document the removed /auth/strategies alias', () => {
    // Removed in v1.8.0 (see DEPRECATIONS.md); unlike /api/auth/methods,
    // /auth/strategies is not behind the unversioned /api/* tombstone, so a
    // request to it now falls through to the UI's SPA catch-all instead of
    // any JSON error response. It has no OpenAPI entry either way.
    expect(openApiDocument.paths['/auth/strategies']).toBeUndefined();
  });

  test('should model auth status and logout response shapes', () => {
    expect(openApiDocument.paths['/api/v1/auth/status']?.get?.responses?.[200]).toEqual(
      jsonResponse('Authentication provider status', {
        $ref: '#/components/schemas/AuthStatusResponse',
      }),
    );
    expect(openApiDocument.components.schemas.LogoutResponse).toMatchObject({
      properties: {
        logoutUrl: { type: 'string' },
      },
    });
  });

  test('should model container summary update counters', () => {
    expect(openApiDocument.components.schemas.ContainerSummaryResponse).toMatchObject({
      properties: {
        containers: {
          properties: {
            updatesAvailable: { type: 'integer', minimum: 0 },
          },
          required: ['total', 'running', 'stopped', 'updatesAvailable'],
        },
        hotUpdates: { type: 'integer', minimum: 0 },
        matureUpdates: { type: 'integer', minimum: 0 },
      },
      required: ['containers', 'security', 'hotUpdates', 'matureUpdates'],
    });
  });

  test('should model action and webhook success payloads with a result envelope', () => {
    expect(openApiDocument.components.schemas.ContainerActionResponse).toMatchObject({
      type: 'object',
      properties: {
        message: { type: 'string' },
        result: { $ref: '#/components/schemas/ContainerResource' },
      },
    });
    expect(
      openApiDocument.components.schemas.ContainerActionResponse.properties.container,
    ).toBeUndefined();

    expect(openApiDocument.components.schemas.WebhookWatchAllResponse).toMatchObject({
      type: 'object',
      properties: {
        message: { type: 'string' },
        result: {
          type: 'object',
          properties: {
            watchers: { type: 'integer', minimum: 0 },
            coalesced: { type: 'boolean' },
          },
          required: ['watchers', 'coalesced'],
          additionalProperties: false,
        },
      },
      required: ['message', 'result'],
    });

    expect(openApiDocument.components.schemas.WebhookContainerActionResponse).toMatchObject({
      type: 'object',
      properties: {
        message: { type: 'string' },
        result: {
          type: 'object',
          properties: {
            container: { type: 'string' },
          },
          required: ['container'],
          additionalProperties: false,
        },
      },
      required: ['message', 'result'],
    });

    expect(openApiDocument.components.schemas.RegistryWebhookResponse).toMatchObject({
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
          required: ['provider', 'referencesMatched'],
        },
      },
      required: ['message', 'result'],
    });
  });

  test('should document accepted container updates with an operation id response', () => {
    expect(openApiDocument.components.schemas.ContainerUpdateAcceptedResponse).toMatchObject({
      type: 'object',
      properties: {
        message: { type: 'string' },
        operationId: { type: 'string' },
      },
      required: ['message', 'operationId'],
    });

    expect(openApiDocument.paths['/api/v1/containers/{id}/update']?.post?.responses?.[202]).toEqual(
      jsonResponse('Container update accepted', {
        $ref: '#/components/schemas/ContainerUpdateAcceptedResponse',
      }),
    );
  });

  test('should expose PATCH /api/v1/settings and keep PUT as deprecated compatibility alias', () => {
    expect(openApiDocument.paths['/api/v1/settings']?.patch).toBeDefined();
    expect(openApiDocument.paths['/api/v1/settings']?.put).toBeDefined();
    expect(openApiDocument.paths['/api/v1/settings']?.put?.deprecated).toBe(true);
    expect(openApiDocument.components.schemas.Settings).toMatchObject({
      properties: {
        internetlessMode: { type: 'boolean' },
        updateMode: { type: 'string', enum: ['notify', 'manual', 'auto'] },
      },
      required: ['internetlessMode', 'updateMode'],
    });
    expect(
      openApiDocument.paths['/api/v1/settings']?.patch?.requestBody?.content?.['application/json']
        ?.schema,
    ).toMatchObject({
      properties: {
        updateMode: { type: 'string', enum: ['notify', 'manual', 'auto'] },
      },
    });
  });

  test('should document the bulk container update endpoint', () => {
    expect(openApiDocument.components.schemas.ContainerBulkUpdateResponse).toMatchObject({
      type: 'object',
      properties: {
        message: { type: 'string' },
        accepted: { type: 'array' },
        rejected: { type: 'array' },
      },
      required: ['message', 'accepted', 'rejected'],
    });

    expect(openApiDocument.paths['/api/v1/containers/update']?.post?.responses?.[200]).toEqual(
      jsonResponse('Container update requests processed', {
        $ref: '#/components/schemas/ContainerBulkUpdateResponse',
      }),
    );
  });

  test('should document compose-specific preview metadata while keeping base preview fields', () => {
    const previewSchema = openApiDocument.components.schemas.PreviewResponse;

    expect(previewSchema).toMatchObject({
      type: 'object',
      properties: {
        containerName: { type: 'string' },
        currentImage: { type: 'string' },
        newImage: { type: 'string' },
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
            },
          },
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
    });
  });

  test('should document typed actionable update preview errors', () => {
    const previewPath = openApiDocument.paths['/api/v1/containers/{id}/preview'].post;

    expect(openApiDocument.components.schemas.PreviewErrorResponse).toMatchObject({
      type: 'object',
      required: ['code', 'message'],
      properties: {
        code: {
          enum: expect.arrayContaining([
            'no-trigger-configured',
            'registry-auth-failed',
            'registry-not-found',
            'manifest-fetch-failed',
            'registry-network-error',
          ]),
        },
        action: {
          required: ['code', 'href'],
          properties: {
            code: {
              enum: ['open-registry-settings', 'open-trigger-settings'],
            },
            href: { enum: ['/registries', '/triggers'] },
          },
        },
      },
    });
    expect(previewPath.responses[401].content['application/json'].schema).toEqual({
      oneOf: [
        { $ref: '#/components/schemas/ErrorResponse' },
        { $ref: '#/components/schemas/PreviewErrorResponse' },
      ],
    });
    expect(previewPath.responses[422].content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/PreviewErrorResponse',
    });
    expect(previewPath.responses[503].content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/PreviewErrorResponse',
    });
    expect(openApiDocument.paths['/api/v1/containers/{id}/rollback'].post.responses[409]).toEqual(
      errorResponse(
        'Rollback refused and nothing changed. For example, the only compatible update action is in dry-run mode, or the backup came from a Portainer action, which does not support manual rollback.',
      ),
    );
    expect(openApiDocument.paths['/api/v1/containers/{id}/rollback'].post.responses[403]).toEqual(
      errorResponse('Container actions feature disabled'),
    );
  });

  test('should keep agent-scoped component routes with agent as the final path segment', () => {
    expect(openApiDocument.paths['/api/v1/triggers/{type}/{name}/{agent}']?.get).toBeDefined();
    expect(openApiDocument.paths['/api/v1/triggers/{agent}/{type}/{name}']).toBeUndefined();
    expect(
      openApiDocument.paths[
        '/api/v1/containers/{id}/triggers/{triggerType}/{triggerName}/{triggerAgent}'
      ]?.post,
    ).toBeDefined();
    expect(
      openApiDocument.paths[
        '/api/v1/containers/{id}/triggers/{triggerAgent}/{triggerType}/{triggerName}'
      ],
    ).toBeUndefined();
    expect(openApiDocument.paths['/api/v1/watchers/{type}/{name}/{agent}']?.get).toBeDefined();
    expect(openApiDocument.paths['/api/v1/watchers/{agent}/{type}/{name}']).toBeUndefined();
    expect(openApiDocument.paths['/api/v1/registries/{type}/{name}/{agent}']?.get).toBeDefined();
    expect(openApiDocument.paths['/api/v1/registries/{agent}/{type}/{name}']).toBeUndefined();
    expect(
      openApiDocument.paths['/api/v1/authentications/{type}/{name}/{agent}']?.get,
    ).toBeDefined();
    expect(openApiDocument.paths['/api/v1/authentications/{agent}/{type}/{name}']).toBeUndefined();
  });

  test('should describe component collection endpoints with pagination and auth errors', () => {
    const componentCollections = [
      {
        path: '/api/v1/watchers',
        tag: 'Watchers',
        nounPlural: 'watchers',
        operationId: 'watcherList',
      },
      {
        path: '/api/v1/registries',
        tag: 'Registries',
        nounPlural: 'registries',
        operationId: 'registryList',
      },
      {
        path: '/api/v1/authentications',
        tag: 'Authentications',
        nounPlural: 'authentications',
        operationId: 'authenticationList',
      },
    ] as const;

    for (const { path, tag, nounPlural, operationId } of componentCollections) {
      expect(openApiDocument.paths[path]?.get).toStrictEqual({
        tags: [tag],
        summary: `List ${nounPlural}`,
        operationId,
        parameters: paginationQueryParams,
        responses: {
          200: jsonResponse(`List of ${nounPlural}`, {
            $ref: '#/components/schemas/PaginatedResult',
          }),
          401: errorResponse('Authentication required'),
        },
      });
    }
  });

  test('should avoid GenericObject for successful JSON responses', () => {
    const offenders: string[] = [];
    const methodNames = ['get', 'post', 'put', 'patch', 'delete'] as const;

    for (const [path, pathItem] of Object.entries(openApiDocument.paths)) {
      for (const method of methodNames) {
        const operation = (pathItem as Record<string, unknown>)[method] as
          | {
              responses?: Record<string, unknown>;
            }
          | undefined;
        if (!operation?.responses) {
          continue;
        }

        for (const [statusCode, response] of Object.entries(operation.responses)) {
          if (!statusCode.startsWith('2')) {
            continue;
          }

          const schema = (
            (response as { content?: Record<string, { schema?: unknown }> }).content?.[
              'application/json'
            ] || {}
          ).schema as { $ref?: string } | undefined;
          if (schema?.$ref === '#/components/schemas/GenericObject') {
            offenders.push(`${method.toUpperCase()} ${path} (${statusCode})`);
          }
        }
      }
    }

    expect(offenders).toStrictEqual([]);
  });

  test('should model non-paginated collection endpoints with CollectionResult envelopes', () => {
    const collectionPaths = [
      '/api/v1/containers/{id}/backups',
      '/api/v1/containers/{id}/update-operations',
      '/api/v1/notifications',
    ] as const;

    for (const path of collectionPaths) {
      const schema =
        openApiDocument.paths[path]?.get?.responses?.['200']?.content?.['application/json']?.schema;
      expect(schema).toEqual({ $ref: '#/components/schemas/CollectionResult' });
    }
  });

  test('documents the optional host metrics flag on listed agents', () => {
    const schema =
      openApiDocument.paths['/api/v1/agents']?.get?.responses?.['200']?.content?.[
        'application/json'
      ]?.schema;
    expect(schema).toMatchObject({
      properties: {
        data: { items: { properties: { hostMetricsUnavailable: { type: 'boolean' } } } },
      },
    });
  });

  // GET /containers/{id}/triggers uses a dedicated { data, total } envelope (same shape as
  // CollectionResult) instead of the generic CollectionResult ref, because its `data` items
  // need the specific ContainerAssociatedTrigger schema (id/type/name/configuration/agent plus
  // the action-policy resolvedState — spec-6.0.1-action-policy.md) rather than CollectionResult's
  // generic-object items.
  test('should model GET /containers/{id}/triggers with typed ContainerAssociatedTrigger items', () => {
    const schema = openApiDocument.paths['/api/v1/containers/{id}/triggers']?.get?.responses?.[
      '200'
    ]?.content?.['application/json']?.schema as
      | {
          type?: string;
          properties?: { data?: { items?: unknown }; total?: unknown };
          required?: string[];
        }
      | undefined;

    expect(schema?.type).toBe('object');
    expect(schema?.required).toStrictEqual(['data', 'total']);
    expect(schema?.properties?.data).toStrictEqual({
      type: 'array',
      items: { $ref: '#/components/schemas/ContainerAssociatedTrigger' },
    });
    expect(schema?.properties?.total).toStrictEqual({ type: 'integer', minimum: 0 });
  });

  test('should compose auth, container, and trigger paths from domain modules', async () => {
    const [{ authPaths }, { containerPaths }, { triggerPaths }, { openApiPaths }] =
      await Promise.all([
        import('./openapi/paths/auth.js'),
        import('./openapi/paths/containers.js'),
        import('./openapi/paths/triggers.js'),
        import('./openapi/paths/index.js'),
      ]);

    expect(openApiPaths['/auth/login']).toBe(authPaths['/auth/login']);
    expect(openApiPaths['/api/v1/containers']).toBe(containerPaths['/api/v1/containers']);
    expect(openApiPaths['/api/v1/triggers']).toBe(triggerPaths['/api/v1/triggers']);
  });

  test('should not contain the removed ghost path /api/containers/stats', () => {
    expect(
      (openApiDocument.paths as Record<string, unknown>)['/api/v1/containers/stats'],
    ).toBeUndefined();
  });

  test('should not define the removed ContainerStatsSummaryItem and ContainerStatsSummaryResponse schemas', () => {
    expect(
      (openApiDocument.components.schemas as Record<string, unknown>).ContainerStatsSummaryItem,
    ).toBeUndefined();
    expect(
      (openApiDocument.components.schemas as Record<string, unknown>).ContainerStatsSummaryResponse,
    ).toBeUndefined();
  });

  test('should define FleetStatsSummaryRow schema with all required numeric fields', () => {
    expect(openApiDocument.components.schemas.FleetStatsSummaryRow).toMatchObject({
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        cpuPercent: { type: 'number', minimum: 0 },
        memoryUsageBytes: { type: 'number', minimum: 0 },
        memoryLimitBytes: { type: 'number', minimum: 0 },
        memoryPercent: { type: 'number', minimum: 0 },
      },
      required: [
        'id',
        'name',
        'cpuPercent',
        'memoryUsageBytes',
        'memoryLimitBytes',
        'memoryPercent',
      ],
      additionalProperties: false,
    });
  });

  test('should define FleetStatsSummary schema with topCpu and topMemory arrays', () => {
    expect(openApiDocument.components.schemas.FleetStatsSummary).toMatchObject({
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
    });
  });

  test('should define UpdateOperation schema with status enum and required base fields', () => {
    expect(openApiDocument.components.schemas.UpdateOperation).toMatchObject({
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
        containerName: { type: 'string' },
        createdAt: { type: 'string', format: 'date-time' },
        updatedAt: { type: 'string', format: 'date-time' },
      },
      required: ['id', 'status', 'phase', 'containerName', 'createdAt', 'updatedAt'],
    });
  });

  test('documents the GPU paths and their response', () => {
    expect(openApiDocument.paths['/api/v1/gpus']?.get?.operationId).toBe('getGpus');
    expect(openApiDocument.paths['/api/v1/gpus/stream']?.get?.operationId).toBe('streamGpus');
    expect(openApiDocument.components.schemas.GpuResponse).toBeDefined();
  });

  test('should document /api/stats/summary and /api/stats/summary/stream paths', () => {
    expect(openApiDocument.paths['/api/v1/stats/summary']?.get).toBeDefined();
    expect(openApiDocument.paths['/api/v1/stats/summary']?.get?.operationId).toBe(
      'getFleetStatsSummary',
    );
    expect(openApiDocument.paths['/api/v1/stats/summary/stream']?.get).toBeDefined();
    expect(openApiDocument.paths['/api/v1/stats/summary/stream']?.get?.operationId).toBe(
      'streamFleetStatsSummary',
    );
  });

  test('should document /api/operations/{id}/cancel and /api/update-operations/{id} paths', () => {
    expect(openApiDocument.paths['/api/v1/operations/{id}/cancel']?.post).toBeDefined();
    expect(openApiDocument.paths['/api/v1/operations/{id}/cancel']?.post?.operationId).toBe(
      'cancelUpdateOperation',
    );
    expect(openApiDocument.paths['/api/v1/update-operations/{id}']?.get).toBeDefined();
    expect(openApiDocument.paths['/api/v1/update-operations/{id}']?.get?.operationId).toBe(
      'getUpdateOperationById',
    );
  });

  test('collectSchemaDanglingRefs helper: detects missing refs and ignores resolved ones', () => {
    const fakeDoc = {
      components: { schemas: { KnownSchema: {} } },
      paths: {
        '/test': {
          get: {
            responses: {
              200: { $ref: '#/components/schemas/KnownSchema' },
              500: { $ref: '#/components/schemas/MissingSchema' },
            },
          },
          tags: ['example'],
          extra: null,
        },
      },
    };
    const result = collectSchemaDanglingRefs(fakeDoc);
    expect(result).toStrictEqual(['#/components/schemas/MissingSchema']);
  });

  test('should have no dangling $ref pointers to #/components/schemas/* in the assembled document', () => {
    const unresolved = collectSchemaDanglingRefs(openApiDocument);
    expect(unresolved).toStrictEqual([]);
  });
});
