import { openApiSchemas } from './schemas.js';

test('documents release maturity settings, sources and the soft release blocker', () => {
  for (const schema of [
    openApiSchemas.ContainerDeclarativeUpdatePolicy,
    openApiSchemas.ContainerUpdatePolicy,
  ]) {
    expect(schema.properties).toMatchObject({
      maturitySkipReleases: { type: 'integer', minimum: 0, maximum: 100 },
      maturityReleaseFallbackDays: { type: 'integer', minimum: 0, maximum: 365 },
    });
  }
  expect(openApiSchemas.ContainerUpdatePolicySources.properties.maturitySkipReleases).toEqual({
    type: 'string',
    enum: ['env', 'group', 'label', 'override'],
  });
  expect(openApiSchemas.UpdateBlocker.properties.reason.enum).toContain(
    'maturity-releases-not-reached',
  );
});

describe('scanner runtime OpenAPI schemas', () => {
  test('documents each runtime provider with its tool status, provider, and role', () => {
    expect(openApiSchemas.SecurityRuntimeProviderStatus).toStrictEqual({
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
    });

    expect(openApiSchemas.SecurityRuntimeStatusResponse.properties.providers).toStrictEqual({
      type: 'array',
      items: { $ref: '#/components/schemas/SecurityRuntimeProviderStatus' },
    });
  });

  test('documents scanner selection and every scanner asset lifecycle field', () => {
    expect(
      openApiSchemas.SecurityRuntimeStatusResponse.properties.scanner.allOf[1].properties.scanner,
    ).toStrictEqual({ type: 'string', enum: ['', 'trivy', 'grype', 'both'] });

    expect(openApiSchemas.ScannerAssetStatus).toStrictEqual({
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['trivy', 'grype', 'syft', 'cosign'] },
        backend: { type: 'string', enum: ['command', 'docker', 'remote'] },
        configuredImage: { type: 'string' },
        resolvedDigest: { type: 'string' },
        version: { type: 'string' },
        state: {
          type: 'string',
          enum: ['missing', 'pulling', 'warming', 'ready', 'error'],
        },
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
    });
  });
});

describe('container list page OpenAPI schema', () => {
  test('types each item as a ContainerResource so a generated client can read it', () => {
    expect(openApiSchemas.ContainerPage.properties.data).toStrictEqual({
      type: 'array',
      items: { $ref: '#/components/schemas/ContainerResource' },
    });
  });

  test('keeps the pagination envelope of PaginatedResult', () => {
    const { data: _pageData, ...pageEnvelope } = openApiSchemas.ContainerPage.properties;
    const { data: _resultData, ...resultEnvelope } = openApiSchemas.PaginatedResult.properties;

    expect(pageEnvelope).toStrictEqual(resultEnvelope);
    expect(openApiSchemas.ContainerPage.required).toStrictEqual(
      openApiSchemas.PaginatedResult.required,
    );
  });
});

describe('per-type update candidates OpenAPI schema', () => {
  test('documents result.updateCandidates on ContainerResource', () => {
    const { result } = openApiSchemas.ContainerResource.properties;
    expect(result.properties.updateCandidates).toStrictEqual({
      $ref: '#/components/schemas/UpdateCandidates',
    });
    expect(Object.keys(openApiSchemas.UpdateCandidates.properties)).toStrictEqual([
      'patch',
      'minor',
      'major',
    ]);
    expect(openApiSchemas.UpdateCandidate).toMatchObject({
      required: ['tag', 'semverDiff'],
      properties: { semverDiff: { enum: ['patch', 'minor', 'major'] } },
    });
  });
});

describe('container update-eligibility OpenAPI schemas', () => {
  test('documents the eligibility verdict, blockers, and maturity clock details', () => {
    expect(openApiSchemas.ContainerResource.properties).toMatchObject({
      tagPinGated: { type: 'boolean' },
      updateEligibility: { $ref: '#/components/schemas/UpdateEligibility' },
    });
    expect(openApiSchemas.UpdateEligibility).toMatchObject({
      type: 'object',
      required: ['eligible', 'blockers', 'evaluatedAt'],
      properties: {
        eligible: { type: 'boolean' },
        blockers: {
          type: 'array',
          items: { $ref: '#/components/schemas/UpdateBlocker' },
        },
        evaluatedAt: { type: 'string', format: 'date-time' },
      },
    });
    expect(openApiSchemas.UpdateBlocker.properties.details).toMatchObject({
      properties: {
        clockSource: { type: 'string', enum: ['publishedAt', 'detectedAt'] },
        clockStartAt: { type: 'string', format: 'date-time' },
        remainingMs: { type: 'number', minimum: 0 },
      },
    });
  });
});

describe('action-policy OpenAPI schemas (spec-6.0.1-action-policy.md)', () => {
  test('documents the actionPolicy field on UpdateEligibility', () => {
    expect(openApiSchemas.UpdateEligibility.properties.actionPolicy).toStrictEqual({
      $ref: '#/components/schemas/ActionPolicy',
    });
    expect(openApiSchemas.ActionPolicy).toMatchObject({
      type: 'object',
      required: ['state'],
      properties: {
        state: { type: 'string', enum: ['blocked', 'manual', 'auto'] },
        triggerId: { type: 'string' },
        reason: { type: 'string', enum: ['excluded', 'not-included'] },
      },
    });
  });

  test('documents resolvedState on the container-associated trigger item', () => {
    expect(openApiSchemas.ContainerAssociatedTrigger.allOf[0]).toStrictEqual({
      $ref: '#/components/schemas/ComponentItem',
    });
    expect(
      openApiSchemas.ContainerAssociatedTrigger.allOf[1].properties.resolvedState,
    ).toMatchObject({ type: 'string', enum: ['blocked', 'manual', 'auto'] });
  });

  test('documents the dd.action.auto label on ContainerResource', () => {
    expect(openApiSchemas.ContainerResource.properties.actionTriggerAuto).toMatchObject({
      type: ['string', 'null'],
    });
  });

  test('documents label override ownership on containers and the override dependency source', () => {
    expect(openApiSchemas.ContainerResource.properties.labelOwnedSources).toEqual({
      $ref: '#/components/schemas/LabelOwnedSources',
    });
    expect(Object.keys(openApiSchemas.LabelOwnedSources.properties)).toHaveLength(9);
    expect(openApiSchemas.LabelOwnedSources.properties.displayName.enum).toContain('override');
    expect(openApiSchemas.DependencyGraphEdge.properties.source.enum).toEqual([
      'label',
      'compose',
      'override',
    ]);
  });

  test('a label override patch allows at most nine changes and no extra properties', () => {
    expect(openApiSchemas.LabelOverridePatchRequest).toMatchObject({
      additionalProperties: false,
      required: ['revision', 'changes'],
      properties: { changes: { minItems: 1, maxItems: 9 } },
    });
    expect(openApiSchemas.LabelOverrideChangeResult.required).toContain('changed');
  });
});

describe('group policy OpenAPI schemas', () => {
  test('names the group layer as an update-policy source on every field', () => {
    for (const field of Object.values(openApiSchemas.ContainerUpdatePolicySources.properties)) {
      expect(field.enum).toStrictEqual(['env', 'group', 'label', 'override']);
    }
  });

  test('records the resolved group policy on a container', () => {
    expect(openApiSchemas.ContainerResource.properties.groupPolicy).toStrictEqual({
      $ref: '#/components/schemas/ContainerGroupPolicySnapshot',
    });
    expect(openApiSchemas.ContainerGroupPolicySnapshot.required).toStrictEqual([
      'id',
      'group',
      'revision',
      'updatePolicy',
      'actions',
    ]);
  });

  test('a policy with members extends the policy fields with the member roster', () => {
    expect(Object.keys(openApiSchemas.GroupPolicyWithMembers.properties)).toStrictEqual([
      ...Object.keys(openApiSchemas.GroupPolicy.properties),
      'members',
    ]);
    expect(openApiSchemas.GroupPolicyWithMembers.required).toStrictEqual([
      ...openApiSchemas.GroupPolicy.required,
      'members',
    ]);
  });
});

describe('group policy action rule OpenAPI schemas (spec 7.3 slice 2a)', () => {
  test('GroupPolicyActions accepts only restricting rules', () => {
    expect(openApiSchemas.GroupPolicyActions).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        updateMode: { type: 'string', enum: ['manual', 'notify'] },
        exclude: { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true },
      },
    });
    expect(openApiSchemas.GroupPolicyActions.properties.updateMode.enum).not.toContain('auto');
  });

  test('names the group-notify-only blocker', () => {
    expect(openApiSchemas.UpdateBlocker.properties.reason.enum).toContain('group-notify-only');
  });

  test('UpdateEligibility reflects the binding update mode and who set it', () => {
    expect(openApiSchemas.UpdateEligibility.properties.updateMode).toStrictEqual({
      $ref: '#/components/schemas/UpdateEligibilityUpdateMode',
    });
    expect(openApiSchemas.UpdateEligibility.required).not.toContain('updateMode');
    expect(openApiSchemas.UpdateEligibilityUpdateMode).toMatchObject({
      type: 'object',
      required: ['value', 'source'],
      additionalProperties: false,
      properties: {
        value: { type: 'string', enum: ['notify', 'manual', 'auto'] },
        source: { type: 'string', enum: ['global', 'group'] },
        group: { type: 'string' },
      },
    });
  });
});
