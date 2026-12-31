/**
 * Tests for the pending-approval API (spec-ca-2-approval-queue.md, slices 3 and 4).
 *
 * The store is doubled because its query semantics have their own tests; eligibility is
 * not, so the detail route's hold reasons are the real ones `computeUpdateEligibility`
 * produces for the fixture container. The dispatch module is real and only
 * `requestContainerUpdate` under it is doubled, so an approve's status code and body are
 * produced by the same code the container Update button runs rather than by a stub of it.
 */
import type { ApprovalRecord } from '../model/approval.js';
import type { Container } from '../model/container.js';
import { createMockResponse } from '../test/helpers.js';
import { openApiDocument } from './openapi.js';
import { validateOpenApiJsonResponse } from './openapi-contract.js';

const {
  mockRouter,
  mockListApprovals,
  mockCountApprovals,
  mockGetApprovalById,
  mockDecideApprovalIfPending,
  mockRestoreApproval,
  mockUpdateApproval,
  mockGetContainer,
  mockBuildEligibilityContext,
  mockAnnounceApprovalEvent,
  mockRecordAuditEvent,
  mockApplyContainerUpdatePolicyAction,
  mockRequestContainerUpdate,
  mockGetServerConfiguration,
  mockRegistryGetState,
  mockGetAgent,
} = vi.hoisted(() => ({
  mockRouter: { use: vi.fn(), get: vi.fn(), post: vi.fn() },
  mockListApprovals: vi.fn(),
  mockCountApprovals: vi.fn(),
  mockGetApprovalById: vi.fn(),
  mockDecideApprovalIfPending: vi.fn(),
  mockRestoreApproval: vi.fn(),
  mockUpdateApproval: vi.fn(),
  mockGetContainer: vi.fn(),
  mockBuildEligibilityContext: vi.fn(),
  mockAnnounceApprovalEvent: vi.fn(),
  mockRecordAuditEvent: vi.fn(),
  mockApplyContainerUpdatePolicyAction: vi.fn(),
  mockRequestContainerUpdate: vi.fn(),
  mockGetServerConfiguration: vi.fn(() => ({ feature: { containeractions: true } })),
  mockRegistryGetState: vi.fn(),
  mockGetAgent: vi.fn(),
}));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));
vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));
vi.mock('../store/approval.js', () => ({
  listApprovals: mockListApprovals,
  countApprovals: mockCountApprovals,
  getApprovalById: mockGetApprovalById,
  decideApprovalIfPending: mockDecideApprovalIfPending,
  restoreApproval: mockRestoreApproval,
  updateApproval: mockUpdateApproval,
}));
vi.mock('../approvals/events.js', () => ({
  announceApprovalEvent: mockAnnounceApprovalEvent,
}));
vi.mock('./audit-events.js', () => ({ recordAuditEvent: mockRecordAuditEvent }));
vi.mock('./container/update-policy-writer.js', () => ({
  applyContainerUpdatePolicyAction: mockApplyContainerUpdatePolicyAction,
}));
vi.mock('../configuration/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../configuration/index.js')>()),
  getServerConfiguration: mockGetServerConfiguration,
}));
vi.mock('../prometheus/container-actions.js', () => ({
  getContainerActionsCounter: vi.fn(() => undefined),
}));
vi.mock('../updates/request-update.js', () => ({
  requestContainerUpdate: mockRequestContainerUpdate,
  UpdateRequestError: class UpdateRequestError extends Error {
    statusCode: number;

    constructor(statusCode: number, message: string) {
      super(message);
      this.statusCode = statusCode;
    }
  },
}));
vi.mock('../store/container.js', () => ({ getContainer: mockGetContainer }));
vi.mock('../agent/manager.js', () => ({ getAgent: mockGetAgent }));
vi.mock('../registry/index.js', () => ({ getState: mockRegistryGetState }));
vi.mock('./sse-container-enrichment.js', () => ({
  buildEligibilityContext: mockBuildEligibilityContext,
}));
vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

import { UpdateRequestError } from '../updates/request-update.js';
import * as approvalsRouter from './approvals.js';

function createRecord(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    schemaVersion: 1,
    id: 'approval-1',
    containerId: 'container-1',
    containerIdentityKey: '::local::nginx',
    containerName: 'nginx',
    watcher: 'local',
    image: 'library/nginx',
    fromRef: '1.2.3',
    toRef: '1.2.4',
    candidateRef: '1.2.4',
    updateKind: 'tag',
    semverDiff: 'patch',
    createdAt: '2026-08-29T00:00:00.000Z',
    createdAtMs: Date.parse('2026-08-29T00:00:00.000Z'),
    decision: 'pending',
    ...overrides,
  };
}

function createContainer(overrides: Partial<Container> = {}): Container {
  return {
    id: 'container-1',
    name: 'nginx',
    watcher: 'local',
    image: {
      id: 'image-1',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'library/nginx',
      tag: { value: '1.2.3', semver: true },
      digest: { watch: false },
      architecture: 'amd64',
      os: 'linux',
    },
    result: { tag: '1.2.4' },
    updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '1.2.4', semverDiff: 'patch' },
    ...overrides,
  } as Container;
}

function getHandler(path: string) {
  approvalsRouter.init();
  return mockRouter.get.mock.calls.find((call) => call[0] === path)?.[1];
}

function getPostHandler(path: string) {
  approvalsRouter.init();
  return mockRouter.post.mock.calls.find((call) => call[0] === path)?.at(-1);
}

const DECISION_PATHS = ['/:id/approve', '/:id/reject', '/:id/defer'] as const;

async function callDecision(
  path: string,
  options: { id?: unknown; body?: unknown; user?: unknown } = {},
) {
  const res = createMockResponse();
  await getPostHandler(path)(
    { params: { id: options.id ?? 'approval-1' }, body: options.body, user: options.user },
    res,
  );
  return {
    res,
    status: vi.mocked(res.status).mock.calls[0]?.[0],
    body: vi.mocked(res.json).mock.calls[0]?.[0],
  };
}

/** The patch the router reserved the row with, as the store double received it. */
function getReservedPatch() {
  return mockDecideApprovalIfPending.mock.calls[0]?.[1];
}

function getAuditDetails() {
  return JSON.parse(mockRecordAuditEvent.mock.calls[0][0].details);
}

function callList(query: Record<string, unknown>) {
  const res = createMockResponse();
  getHandler('/')({ query }, res);
  return { res, body: vi.mocked(res.json).mock.calls[0][0] };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockListApprovals.mockReturnValue({ records: [createRecord()], total: 1 });
  mockCountApprovals.mockReturnValue({ pending: 2, deferred: 1, decidedToday: 3 });
  mockGetApprovalById.mockReturnValue(undefined);
  mockGetContainer.mockReturnValue(undefined);
  mockRegistryGetState.mockReturnValue({ trigger: {} });
  mockDecideApprovalIfPending.mockImplementation((_id: string, patch: Partial<ApprovalRecord>) => ({
    status: 'decided',
    record: { ...createRecord(), ...patch },
  }));
  mockApplyContainerUpdatePolicyAction.mockImplementation((container: Container) => ({
    container,
  }));
  mockRequestContainerUpdate.mockResolvedValue({ operationId: 'op-1' });
  mockGetServerConfiguration.mockReturnValue({ feature: { containeractions: true } });
  mockBuildEligibilityContext.mockReturnValue({
    triggers: {
      'docker.local': {
        type: 'docker',
        configuration: { auto: 'none' },
        getId: () => 'docker.local',
      },
    },
    getActiveOperation: () => undefined,
  });
});

describe('init', () => {
  test('registers the read routes with summary ahead of the id route', () => {
    const router = approvalsRouter.init();

    expect(router.use).toHaveBeenCalledWith('nocache-middleware');
    const paths = mockRouter.get.mock.calls.map(([path]) => path);
    expect(paths).toStrictEqual(['/', '/summary', '/:id']);
  });

  test('registers the three decision routes', () => {
    approvalsRouter.init();

    expect(mockRouter.post.mock.calls.map(([path]) => path)).toStrictEqual([
      '/bulk',
      ...DECISION_PATHS,
    ]);
  });

  test('puts the bulk confirmation guard ahead of the scoped bulk handler', () => {
    approvalsRouter.init();

    const bulkCall = mockRouter.post.mock.calls.find(([path]) => path === '/bulk');
    expect(bulkCall).toHaveLength(3);
  });
});

describe('GET /', () => {
  test('defaults to the pending queue and returns the standard envelope', () => {
    const { res, body } = callList({});

    expect(mockListApprovals).toHaveBeenCalledWith({ status: 'pending', offset: 0 });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(body).toStrictEqual({
      data: [createRecord()],
      total: 1,
      limit: 0,
      offset: 0,
      hasMore: false,
    });
  });

  test('flags rows whose container is on the security fast lane and leaves the rest alone', () => {
    const fastLane = { fixedIds: ['CVE-1'], fixedCount: 1, fixedCritical: 1, fixedHigh: 0 };
    mockListApprovals.mockReturnValue({
      records: [
        createRecord({ id: 'a', containerId: 'on-lane' }),
        createRecord({ id: 'b', containerId: 'off-lane' }),
        createRecord({ id: 'c', containerId: 'gone' }),
      ],
      total: 3,
    });
    mockGetContainer.mockImplementation((id: string) =>
      id === 'on-lane'
        ? createContainer({ securityFastLane: fastLane } as Partial<Container>)
        : id === 'off-lane'
          ? createContainer()
          : undefined,
    );

    const { body } = callList({});

    expect(body.data[0].securityFastLane).toStrictEqual(fastLane);
    expect(body.data[1]).not.toHaveProperty('securityFastLane');
    expect(body.data[2]).not.toHaveProperty('securityFastLane');
  });

  test('passes every filter through and paginates', () => {
    mockListApprovals.mockReturnValue({ records: [createRecord()], total: 9 });

    const { body } = callList({
      status: 'all',
      containerId: 'container-1',
      agent: 'edge-1',
      semverDiff: 'major',
      q: 'nginx',
      limit: '1',
      offset: '2',
    });

    expect(mockListApprovals).toHaveBeenCalledWith({
      status: 'all',
      containerId: 'container-1',
      agent: 'edge-1',
      semverDiff: 'major',
      q: 'nginx',
      limit: 1,
      offset: 2,
    });
    expect(body.hasMore).toBe(true);
    expect(body._links).toStrictEqual({
      self: '/api/v1/approvals?status=all&containerId=container-1&agent=edge-1&semverDiff=major&q=nginx&limit=1&offset=2',
      next: '/api/v1/approvals?status=all&containerId=container-1&agent=edge-1&semverDiff=major&q=nginx&limit=1&offset=3',
    });
  });

  test.each(['pending', 'deferred', 'decided', 'all'])('accepts status=%s', (status) => {
    callList({ status });

    expect(mockListApprovals).toHaveBeenCalledWith({ status, offset: 0 });
  });

  test.each(['major', 'minor', 'patch', 'prerelease', 'unknown'])(
    'accepts semverDiff=%s',
    (semverDiff) => {
      callList({ semverDiff });

      expect(mockListApprovals).toHaveBeenCalledWith({
        status: 'pending',
        semverDiff,
        offset: 0,
      });
    },
  );

  test('ignores a query value that parsed into an object', () => {
    callList({ q: { a: 'b' }, containerId: { a: 'b' } });

    expect(mockListApprovals).toHaveBeenCalledWith({ status: 'pending', offset: 0 });
  });

  test('accepts a search of exactly 200 characters', () => {
    callList({ q: 'x'.repeat(200) });

    expect(mockListApprovals).toHaveBeenCalledWith({
      status: 'pending',
      q: 'x'.repeat(200),
      offset: 0,
    });
  });

  test.each([
    ['first', '0', true],
    ['middle', '1', true],
    ['last', '2', false],
  ])('reports hasMore on the %s page', (_label, offset, hasMore) => {
    mockListApprovals.mockReturnValue({ records: [createRecord()], total: 3 });

    const { body } = callList({ limit: '1', offset });

    expect(body.hasMore).toBe(hasMore);
  });

  test('caps the page size at 200', () => {
    callList({ limit: '5000' });

    expect(mockListApprovals).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 200, offset: 0 }),
    );
  });

  test('treats an empty filter value as absent', () => {
    callList({ status: '', containerId: '', agent: '', semverDiff: '', q: '' });

    expect(mockListApprovals).toHaveBeenCalledWith({ status: 'pending', offset: 0 });
  });

  test('reads the first value of a repeated query parameter', () => {
    callList({ status: ['deferred', 'all'] });

    expect(mockListApprovals).toHaveBeenCalledWith({ status: 'deferred', offset: 0 });
  });

  test.each([
    ['status', { status: 'archived' }, 'Invalid status query parameter'],
    ['containerId', { containerId: 'a b' }, 'Invalid containerId query parameter'],
    ['agent', { agent: 'edge/1' }, 'Invalid agent query parameter'],
    ['semverDiff', { semverDiff: 'huge' }, 'Invalid semverDiff query parameter'],
    ['q', { q: 'x'.repeat(201) }, 'Invalid q query parameter'],
  ])('rejects an invalid %s with 400', (_label, query, message) => {
    const res = createMockResponse();

    getHandler('/')({ query }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(vi.mocked(res.json).mock.calls[0][0]).toStrictEqual({
      error: message,
      code: 'bad-request',
    });
    expect(mockListApprovals).not.toHaveBeenCalled();
  });
});

describe('GET /summary', () => {
  test('returns the badge counts', () => {
    const res = createMockResponse();

    getHandler('/summary')({}, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(vi.mocked(res.json).mock.calls[0][0]).toStrictEqual({
      pending: 2,
      deferred: 1,
      decidedToday: 3,
    });
  });
});

describe('GET /:id', () => {
  test('404s for an id no row carries', () => {
    const res = createMockResponse();

    getHandler('/:id')({ params: { id: 'missing' } }, res);

    expect(mockGetApprovalById).toHaveBeenCalledWith('missing');
    expect(res.status).toHaveBeenCalledWith(404);
    expect(vi.mocked(res.json).mock.calls[0][0]).toStrictEqual({
      error: 'Approval not found',
      code: 'not-found',
    });
  });

  test('returns the row with live eligibility and its soft blockers as hold reasons', () => {
    mockGetApprovalById.mockReturnValue(createRecord());
    mockGetContainer.mockReturnValue(
      createContainer({ updatePolicy: { snoozeUntil: '2999-01-01T00:00:00.000Z' } }),
    );
    const res = createMockResponse();

    getHandler('/:id')({ params: { id: 'approval-1' } }, res);

    const body = vi.mocked(res.json).mock.calls[0][0];
    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.approval).toStrictEqual(createRecord());
    expect(body.eligibility.eligible).toBe(false);
    expect(body.holdReasons).toStrictEqual([
      expect.objectContaining({ reason: 'snoozed', severity: 'soft' }),
    ]);
  });

  test('flags the row and carries the lifted holds when the candidate is a security fix', () => {
    const fastLane = { fixedIds: ['CVE-1'], fixedCount: 1, fixedCritical: 1, fixedHigh: 0 };
    mockGetApprovalById.mockReturnValue(createRecord());
    mockGetContainer.mockReturnValue(
      createContainer({
        securityFastLane: fastLane,
        updatePolicy: { snoozeUntil: '2999-01-01T00:00:00.000Z' },
      } as Partial<Container>),
    );
    const res = createMockResponse();

    getHandler('/:id')({ params: { id: 'approval-1' } }, res);

    const body = vi.mocked(res.json).mock.calls[0][0];
    expect(body.approval.securityFastLane).toStrictEqual(fastLane);
    expect(body.holdReasons).toStrictEqual([]);
    expect(body.eligibility.securityFastLane.bypassedHolds).toStrictEqual(['snoozed']);
  });

  test('keeps a hard blocker in eligibility rather than reporting it as a hold reason', () => {
    mockGetApprovalById.mockReturnValue(createRecord());
    mockGetContainer.mockReturnValue(createContainer());
    mockBuildEligibilityContext.mockReturnValue({
      triggers: {},
      getActiveOperation: () => undefined,
    });
    const res = createMockResponse();

    getHandler('/:id')({ params: { id: 'approval-1' } }, res);

    const body = vi.mocked(res.json).mock.calls[0][0];
    expect(body.holdReasons).toStrictEqual([]);
    expect(body.eligibility.blockers).toStrictEqual([
      expect.objectContaining({ reason: 'no-update-trigger-configured', severity: 'hard' }),
    ]);
  });

  test('reports no eligibility when the container the row points at is gone', () => {
    mockGetApprovalById.mockReturnValue(
      createRecord({ resolution: 'container-removed', resolvedAt: '2026-08-29T01:00:00.000Z' }),
    );
    const res = createMockResponse();

    getHandler('/:id')({ params: { id: 'approval-1' } }, res);

    const body = vi.mocked(res.json).mock.calls[0][0];
    expect(res.status).toHaveBeenCalledWith(200);
    expect(body.eligibility).toBeUndefined();
    expect(body.holdReasons).toStrictEqual([]);
    expect(mockBuildEligibilityContext).not.toHaveBeenCalled();
  });

  test('reads the first value of a repeated path parameter', () => {
    const res = createMockResponse();

    getHandler('/:id')({ params: { id: ['approval-1', 'approval-2'] } }, res);

    expect(mockGetApprovalById).toHaveBeenCalledWith('approval-1');
  });
});

describe('decision preconditions', () => {
  beforeEach(() => {
    mockGetApprovalById.mockReturnValue(createRecord());
    mockGetContainer.mockReturnValue(createContainer());
  });

  test.each(DECISION_PATHS)('%s 404s for an id no row carries', async (path) => {
    mockGetApprovalById.mockReturnValue(undefined);

    const { status, body } = await callDecision(path);

    expect(status).toBe(404);
    expect(body).toStrictEqual({ error: 'Approval not found', code: 'not-found' });
    expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
    expect(mockAnnounceApprovalEvent).not.toHaveBeenCalled();
  });

  test.each(DECISION_PATHS)(
    '%s 404s when the row is gone by the time it is reserved',
    async (path) => {
      mockDecideApprovalIfPending.mockReturnValue({ status: 'not-found' });

      const { status, body } = await callDecision(path);

      expect(status).toBe(404);
      expect(body).toStrictEqual({ error: 'Approval not found', code: 'not-found' });
      expect(mockRecordAuditEvent).not.toHaveBeenCalled();
    },
  );

  test.each(DECISION_PATHS)('%s 409s when somebody already decided the row', async (path) => {
    mockDecideApprovalIfPending.mockReturnValue({
      status: 'already-decided',
      record: createRecord({ decision: 'approved' }),
    });

    const { status, body } = await callDecision(path);

    expect(status).toBe(409);
    expect(body).toStrictEqual({ error: 'Approval already decided', code: 'conflict' });
    expect(mockRestoreApproval).not.toHaveBeenCalled();
  });

  test.each(DECISION_PATHS)('%s rejects a note that is not a string', async (path) => {
    const { status, body } = await callDecision(path, { body: { note: 12 } });

    expect(status).toBe(400);
    expect(body).toStrictEqual({
      error: 'Invalid note; expected a string of at most 500 characters',
      code: 'bad-request',
    });
    expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
  });

  test.each(DECISION_PATHS)('%s rejects a note past 500 characters', async (path) => {
    const { status } = await callDecision(path, { body: { note: 'x'.repeat(501) } });

    expect(status).toBe(400);
    expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
  });

  test.each(DECISION_PATHS)('%s rejects a null note', async (path) => {
    const { status, body } = await callDecision(path, { body: { note: null } });

    expect(status).toBe(400);
    expect(body).toStrictEqual({
      error: 'Invalid note; expected a string of at most 500 characters',
      code: 'bad-request',
    });
    expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
  });

  test.each(DECISION_PATHS)('%s treats a blank note as no note at all', async (path) => {
    await callDecision(path, { body: { note: '   ' } });

    expect(getReservedPatch()).not.toHaveProperty('decisionNote');
  });

  test.each(DECISION_PATHS)('%s decides with no body at all', async (path) => {
    const { status } = await callDecision(path, { body: undefined });

    expect(status).not.toBe(400);
    expect(mockDecideApprovalIfPending).toHaveBeenCalled();
  });

  // Express's JSON parser is strict, so a literal `null` payload never reaches a handler;
  // an absent body does, and the schema marks the whole body optional.
  test.each(DECISION_PATHS)('%s reads a null body as an absent one', async (path) => {
    const { status } = await callDecision(path, { body: null });

    expect(status).not.toBe(400);
  });

  test.each([
    ['/:id/approve', 'not-json'],
    ['/:id/approve', 42],
    ['/:id/approve', []],
    ['/:id/reject', 'not-json'],
    ['/:id/defer', 'not-json'],
    ['/:id/defer', []],
  ])('%s rejects a body that is not an object: %o', async (path, body) => {
    const { status, body: responseBody } = await callDecision(path, { body });

    expect(status).toBe(400);
    expect(responseBody).toStrictEqual({
      error: 'Invalid request body; expected a JSON object',
      code: 'bad-request',
    });
    expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
  });

  test.each([
    ['/:id/approve', { until: '2999-01-01T00:00:00.000Z' }, 'note'],
    ['/:id/approve', { days: 3 }, 'note'],
    ['/:id/reject', { snoozeUntil: '2999-01-01T00:00:00.000Z' }, 'note, scope'],
    ['/:id/defer', { snoozeUntil: '2999-01-01T00:00:00.000Z' }, 'until, days, note'],
    ['/:id/defer', { ids: ['approval-2'] }, 'until, days, note'],
  ])('%s rejects %o as a property it does not take', async (path, body, allowed) => {
    const { status, body: responseBody } = await callDecision(path, { body });

    expect(status).toBe(400);
    expect(responseBody).toStrictEqual({
      error: `Invalid request body; the allowed properties are ${allowed}`,
      code: 'bad-request',
    });
    expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
  });

  test.each(DECISION_PATHS)('%s reads the first value of a repeated id', async (path) => {
    await callDecision(path, { id: ['approval-1', 'approval-2'] });

    expect(mockDecideApprovalIfPending.mock.calls[0][0]).toBe('approval-1');
  });

  test.each(DECISION_PATHS)(
    '%s records the authenticated username against the decision',
    async (path) => {
      await callDecision(path, { user: { username: '  scott  ' }, body: { note: ' hold ' } });

      expect(getReservedPatch()).toMatchObject({ decidedBy: 'scott', decisionNote: 'hold' });
    },
  );

  test.each(DECISION_PATHS)('%s accepts a note of exactly 500 characters', async (path) => {
    mockGetApprovalById.mockReturnValue(createRecord());
    mockGetContainer.mockReturnValue(createContainer());

    await callDecision(path, { body: { note: 'x'.repeat(500) } });

    expect(getReservedPatch()).toMatchObject({ decisionNote: 'x'.repeat(500) });
  });

  test.each(DECISION_PATHS)(
    '%s records a session user without a username as anonymous',
    async (path) => {
      mockGetApprovalById.mockReturnValue(createRecord());
      mockGetContainer.mockReturnValue(createContainer());

      await callDecision(path, { user: {} });

      expect(getReservedPatch()).toMatchObject({ decidedBy: 'anonymous' });
    },
  );

  test.each(DECISION_PATHS)('%s falls back to anonymous with no session user', async (path) => {
    await callDecision(path);

    expect(getReservedPatch()).toMatchObject({ decidedBy: 'anonymous' });
  });

  test.each(DECISION_PATHS)(
    '%s 404s without reserving anything when the container is gone',
    async (path) => {
      mockGetContainer.mockReturnValue(undefined);

      const { status, body } = await callDecision(path);

      expect(status).toBe(404);
      expect(body).toStrictEqual({ error: 'Container not found', code: 'not-found' });
      expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
      expect(mockRecordAuditEvent).not.toHaveBeenCalled();
    },
  );

  // The row names one candidate. Deciding it against a container that has moved on would
  // dispatch, skip or snooze a version the row and the audit entry do not name, so the
  // decision is refused and the reconciler supersedes the row on the next report.
  test.each(DECISION_PATHS)(
    '%s 409s without reserving anything when a newer candidate replaced the one on the row',
    async (path) => {
      mockGetContainer.mockReturnValue(
        createContainer({
          result: { tag: '1.2.5' },
          updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '1.2.5' },
        } as Partial<Container>),
      );

      const { status, body } = await callDecision(path);

      expect(status).toBe(409);
      expect(body).toStrictEqual({ error: 'Approval candidate superseded', code: 'conflict' });
      expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
      expect(mockRequestContainerUpdate).not.toHaveBeenCalled();
      expect(mockApplyContainerUpdatePolicyAction).not.toHaveBeenCalled();
    },
  );

  test.each(DECISION_PATHS)('%s 409s when the candidate has been withdrawn', async (path) => {
    mockGetContainer.mockReturnValue(createContainer({ result: undefined } as Partial<Container>));

    const { status, body } = await callDecision(path);

    expect(status).toBe(409);
    expect(body).toStrictEqual({ error: 'Approval candidate superseded', code: 'conflict' });
    expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
  });

  // Digest before tag, the same identity `getApprovalCandidateRef` mints a row with — so a
  // digest-watched container binds on its digest even though its tag is unchanged.
  test.each(DECISION_PATHS)('%s binds on the digest when the candidate has one', async (path) => {
    mockGetApprovalById.mockReturnValue(createRecord({ candidateRef: 'sha256:abc' }));
    mockDecideApprovalIfPending.mockImplementation(
      (_id: string, patch: Partial<ApprovalRecord>) => ({
        status: 'decided',
        record: { ...createRecord({ candidateRef: 'sha256:abc' }), ...patch },
      }),
    );
    mockGetContainer.mockReturnValue(
      createContainer({ result: { tag: '1.2.4', digest: 'sha256:abc' } } as Partial<Container>),
    );

    const { status } = await callDecision(path);

    expect(status).not.toBe(409);
    expect(mockDecideApprovalIfPending).toHaveBeenCalled();
  });

  describe('a ref that flipped between tag and digest', () => {
    const live = (result: Record<string, string> | undefined, remote = '1.2.4') =>
      createContainer({
        result,
        updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: remote },
      } as Partial<Container>);

    beforeEach(() => {
      mockDecideApprovalIfPending.mockImplementation(
        (_id: string, patch: Partial<ApprovalRecord>) => ({
          status: 'decided',
          record: { ...createRecord(), ...patch },
        }),
      );
    });

    test.each(DECISION_PATHS)(
      '%s decides a tag-only row once the same tag carries a digest',
      async (path) => {
        mockGetContainer.mockReturnValue(live({ tag: '1.2.4', digest: 'sha256:abc' }));

        const { status } = await callDecision(path);

        expect(status).not.toBe(409);
        expect(mockDecideApprovalIfPending).toHaveBeenCalled();
      },
    );

    test.each(DECISION_PATHS)(
      '%s 409s a tag-only row when the tag changed, with no side effects',
      async (path) => {
        mockGetContainer.mockReturnValue(live({ tag: '1.2.5', digest: 'sha256:abc' }, '1.2.5'));

        const { status } = await callDecision(path);

        expect(status).toBe(409);
        expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
        expect(mockRequestContainerUpdate).not.toHaveBeenCalled();
        expect(mockApplyContainerUpdatePolicyAction).not.toHaveBeenCalled();
      },
    );

    test.each(DECISION_PATHS)(
      '%s 409s a digest-backed row when the live digest changed',
      async (path) => {
        mockGetApprovalById.mockReturnValue(createRecord({ candidateRef: 'sha256:abc' }));
        mockGetContainer.mockReturnValue(live({ tag: '1.2.4', digest: 'sha256:def' }));

        const { status } = await callDecision(path);

        expect(status).toBe(409);
        expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
      },
    );

    test.each(DECISION_PATHS)(
      '%s refuses a digest-backed row while the digest is missing, and decides once it returns',
      async (path) => {
        mockGetApprovalById.mockReturnValue(createRecord({ candidateRef: 'sha256:abc' }));
        mockGetContainer.mockReturnValue(live({ tag: '1.2.4' }));

        expect((await callDecision(path)).status).toBe(409);
        expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();

        mockGetContainer.mockReturnValue(live({ tag: '1.2.4', digest: 'sha256:abc' }));

        expect((await callDecision(path)).status).not.toBe(409);
        expect(mockDecideApprovalIfPending).toHaveBeenCalled();
      },
    );
  });
});

describe('POST /:id/approve', () => {
  beforeEach(() => {
    mockGetApprovalById.mockReturnValue(createRecord());
    mockGetContainer.mockReturnValue(createContainer());
  });

  test('dispatches the update and answers exactly what the Update button answers', async () => {
    const container = createContainer();
    mockGetContainer.mockReturnValue(container);

    const { status, body } = await callDecision('/:id/approve', { body: { note: 'ship it' } });

    expect(mockRequestContainerUpdate).toHaveBeenCalledWith(container);
    expect(status).toBe(202);
    expect(body).toStrictEqual({ message: 'Container update accepted', operationId: 'op-1' });
  });

  describe('digest-backed approvals', () => {
    const DIGEST = `sha256:${'a'.repeat(64)}`;
    const INDEX_DIGEST = `sha256:${'c'.repeat(64)}`;

    test('binds the approved digest to the dispatched update', async () => {
      mockGetApprovalById.mockReturnValue(createRecord({ candidateRef: DIGEST }));
      mockGetContainer.mockReturnValue(
        createContainer({ result: { tag: '1.2.4', digest: DIGEST } } as Partial<Container>),
      );

      await callDecision('/:id/approve');

      expect(mockRequestContainerUpdate).toHaveBeenCalledTimes(1);
      expect(mockRequestContainerUpdate.mock.calls[0][0]).toMatchObject({
        id: 'container-1',
        approvedDigest: { digest: DIGEST },
      });
    });

    test('carries the manifest list digest of a multi-arch candidate', async () => {
      mockGetApprovalById.mockReturnValue(createRecord({ candidateRef: DIGEST }));
      mockGetContainer.mockReturnValue(
        createContainer({
          result: { tag: '1.2.4', digest: DIGEST, indexDigest: INDEX_DIGEST },
        } as Partial<Container>),
      );

      await callDecision('/:id/approve');

      expect(mockRequestContainerUpdate.mock.calls[0][0].approvedDigest).toStrictEqual({
        digest: DIGEST,
        indexDigest: INDEX_DIGEST,
      });
    });

    describe('digest-bound approval on a remote agent', () => {
      const agentContainer = () =>
        createContainer({
          agent: 'edge-1',
          result: { tag: '1.2.4', digest: DIGEST, indexDigest: INDEX_DIGEST },
        } as Partial<Container>);

      test('dispatches with the digest when the agent advertises dd:update-digest', async () => {
        mockGetApprovalById.mockReturnValue(createRecord({ candidateRef: DIGEST }));
        mockGetContainer.mockReturnValue(agentContainer());
        mockGetAgent.mockReturnValue({ isConnected: true, supportsUpdateDigest: true });

        const { status } = await callDecision('/:id/approve');

        expect(status).toBe(202);
        expect(mockGetAgent).toHaveBeenCalledWith('edge-1');
        expect(mockRequestContainerUpdate.mock.calls[0][0].approvedDigest).toStrictEqual({
          digest: DIGEST,
          indexDigest: INDEX_DIGEST,
        });
        expect(mockRestoreApproval).not.toHaveBeenCalled();
      });

      test('dispatches on a controller-owned Docker watcher without the capability', async () => {
        mockGetApprovalById.mockReturnValue(createRecord({ candidateRef: DIGEST }));
        mockGetContainer.mockReturnValue(agentContainer());
        const hasControllerDockerTransport = vi.fn().mockReturnValue(true);
        mockGetAgent.mockReturnValue({
          isConnected: true,
          supportsUpdateDigest: false,
          hasControllerDockerTransport,
        });

        const { status } = await callDecision('/:id/approve');

        expect(status).toBe(202);
        expect(hasControllerDockerTransport).toHaveBeenCalledWith('local');
        expect(mockRequestContainerUpdate.mock.calls[0][0].approvedDigest).toStrictEqual({
          digest: DIGEST,
          indexDigest: INDEX_DIGEST,
        });
      });

      test('409s on a watcher without controller transport and without the capability', async () => {
        mockGetApprovalById.mockReturnValue(createRecord({ candidateRef: DIGEST }));
        mockGetContainer.mockReturnValue(agentContainer());
        mockGetAgent.mockReturnValue({
          isConnected: true,
          supportsUpdateDigest: false,
          hasControllerDockerTransport: vi.fn().mockReturnValue(false),
        });

        const { status } = await callDecision('/:id/approve');

        expect(status).toBe(409);
        expect(mockRequestContainerUpdate).not.toHaveBeenCalled();
      });

      test('409s for a disconnected agent even with controller transport', async () => {
        mockGetApprovalById.mockReturnValue(createRecord({ candidateRef: DIGEST }));
        mockGetContainer.mockReturnValue(agentContainer());
        mockGetAgent.mockReturnValue({
          isConnected: false,
          supportsUpdateDigest: false,
          hasControllerDockerTransport: vi.fn().mockReturnValue(true),
        });

        const { status } = await callDecision('/:id/approve');

        expect(status).toBe(409);
      });

      test.each([
        [
          'an agent without the capability',
          {
            isConnected: true,
            supportsUpdateDigest: false,
            hasControllerDockerTransport: () => false,
          },
        ],
        ['a disconnected agent', { isConnected: false, supportsUpdateDigest: true }],
        ['an unknown agent', undefined],
      ])('409s for %s, puts the row back and sends nothing', async (_label, agent) => {
        const record = createRecord({ candidateRef: DIGEST });
        mockGetApprovalById.mockReturnValue(record);
        mockGetContainer.mockReturnValue(agentContainer());
        mockGetAgent.mockReturnValue(agent);

        const { status, body } = await callDecision('/:id/approve');

        expect(status).toBe(409);
        expect(body.error).toMatch(/does not support digest-bound updates/);
        expect(body.error).toMatch(/Upgrade the agent/);
        expect(mockRequestContainerUpdate).not.toHaveBeenCalled();
        expect(mockRestoreApproval).toHaveBeenCalledWith(record);
      });
    });

    test('still dispatches a tag-only approval for a container on a remote agent', async () => {
      mockGetApprovalById.mockReturnValue(createRecord());
      mockGetContainer.mockReturnValue(
        createContainer({
          agent: 'edge-1',
          result: { tag: '1.2.4', digest: DIGEST },
        } as Partial<Container>),
      );

      const { status } = await callDecision('/:id/approve');

      expect(status).toBe(202);
      expect(mockRequestContainerUpdate).toHaveBeenCalledTimes(1);
    });

    test('does not bind a tag-only row, which approved a tag and no digest', async () => {
      mockGetApprovalById.mockReturnValue(createRecord());
      mockGetContainer.mockReturnValue(
        createContainer({ result: { tag: '1.2.4', digest: DIGEST } } as Partial<Container>),
      );

      await callDecision('/:id/approve');

      expect(mockRequestContainerUpdate.mock.calls[0][0]).not.toHaveProperty('approvedDigest');
    });

    test('does not bind a row whose digest is only a tag standing in for one', async () => {
      mockGetApprovalById.mockReturnValue(createRecord({ candidateRef: 'sha256:abc' }));
      mockGetContainer.mockReturnValue(
        createContainer({ result: { tag: '1.2.4', digest: 'sha256:abc' } } as Partial<Container>),
      );

      await callDecision('/:id/approve');

      expect(mockRequestContainerUpdate.mock.calls[0][0]).not.toHaveProperty('approvedDigest');
    });
  });

  test('reserves the row before it dispatches anything', async () => {
    let reservedBeforeDispatch = false;
    mockRequestContainerUpdate.mockImplementation(() => {
      reservedBeforeDispatch = mockDecideApprovalIfPending.mock.calls.length === 1;
      return Promise.resolve({ operationId: 'op-1' });
    });

    await callDecision('/:id/approve');

    expect(reservedBeforeDispatch).toBe(true);
    expect(getReservedPatch()).toMatchObject({ decision: 'approved' });
  });

  test('links the row to the operation and records the decision', async () => {
    await callDecision('/:id/approve', { user: { username: 'scott' }, body: { note: 'ship it' } });

    expect(mockUpdateApproval).toHaveBeenCalledWith('approval-1', { operationId: 'op-1' });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update-approved',
        status: 'success',
        fromVersion: '1.2.3',
        toVersion: '1.2.4',
      }),
    );
    expect(getAuditDetails()).toStrictEqual({
      approvalId: 'approval-1',
      containerId: 'container-1',
      decision: 'approved',
      decidedBy: 'scott',
      note: 'ship it',
      operationId: 'op-1',
    });
    expect(mockAnnounceApprovalEvent).toHaveBeenCalledWith(
      'decided',
      expect.objectContaining({ decision: 'approved', operationId: 'op-1' }),
    );
  });

  test('refuses before reserving anything when container actions are disabled', async () => {
    mockGetServerConfiguration.mockReturnValue({ feature: { containeractions: false } });

    const { status, body } = await callDecision('/:id/approve');

    expect(status).toBe(403);
    expect(body).toStrictEqual({ error: 'Container actions are disabled', code: 'forbidden' });
    expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
  });

  // Edge cases 3, 11, 13 and 15: every one of these is the admission path's own rejection,
  // re-evaluated at decision time. The queue never invents an admission it could not
  // already perform, and never softens one it could not.
  test.each([
    [409, 'Update mode is notify; Drydock will not apply updates'],
    [
      409,
      'Last update attempt rolled back. The same target image is blocked until a newer image is available.',
    ],
    [409, 'Container update already in progress'],
    [400, 'No update available for this container'],
    [404, 'Container is managed by agent edge-1'],
    [409, 'Self-update is not available for this container'],
  ])('passes a %s admission rejection through unchanged', async (statusCode, message) => {
    mockRequestContainerUpdate.mockRejectedValue(new UpdateRequestError(statusCode, message));

    const { status, body } = await callDecision('/:id/approve');

    expect(status).toBe(statusCode);
    expect(body).toStrictEqual({
      error: message,
      code: { 400: 'bad-request', 404: 'not-found', 409: 'conflict' }[statusCode],
    });
    expect(mockRestoreApproval).toHaveBeenCalledWith(createRecord());
    expect(mockUpdateApproval).not.toHaveBeenCalled();
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
    expect(mockAnnounceApprovalEvent).not.toHaveBeenCalled();
  });

  // A reserved row is not always a pending one: an expired deferral is semantically
  // pending, so it can be reserved, and a rollback that reset it to `pending` would erase
  // who deferred it, why, and until when.
  test('puts an expired deferral back exactly as it was', async () => {
    const expired = createRecord({
      decision: 'deferred',
      decidedAt: '2026-08-29T00:10:00.000Z',
      decidedBy: 'scott',
      decisionNote: 'after the freeze',
      deferredUntil: '2026-08-30T00:00:00.000Z',
    });
    mockGetApprovalById.mockReturnValue(expired);
    mockRequestContainerUpdate.mockRejectedValue(
      new UpdateRequestError(409, 'Update mode is notify; Drydock will not apply updates'),
    );

    const { status } = await callDecision('/:id/approve');

    expect(status).toBe(409);
    expect(mockRestoreApproval).toHaveBeenCalledWith(expired);
  });

  test('reports an unexpected dispatch failure as the same 500 the Update button reports', async () => {
    mockRequestContainerUpdate.mockRejectedValue(new Error('accept blew up'));

    const { status, body } = await callDecision('/:id/approve');

    expect(status).toBe(500);
    expect(body).toStrictEqual({
      error: 'Unable to accept container update',
      code: 'internal-error',
    });
    expect(mockRestoreApproval).toHaveBeenCalledWith(createRecord());
  });

  // Edge case 5. The reservation is written before anything is awaited, so the second
  // caller cannot pass the compare even though both entered before either dispatched.
  test('two concurrent approves produce one operation and one 409', async () => {
    let pending = true;
    mockDecideApprovalIfPending.mockImplementation(
      (_id: string, patch: Partial<ApprovalRecord>) => {
        if (!pending) {
          return { status: 'already-decided', record: createRecord({ decision: 'approved' }) };
        }
        pending = false;
        return { status: 'decided', record: { ...createRecord(), ...patch } };
      },
    );
    const handler = getPostHandler('/:id/approve');
    const first = createMockResponse();
    const second = createMockResponse();

    await Promise.all([
      handler({ params: { id: 'approval-1' }, body: {} }, first),
      handler({ params: { id: 'approval-1' }, body: {} }, second),
    ]);

    expect(mockRequestContainerUpdate).toHaveBeenCalledTimes(1);
    const statuses = [first, second].map((res) => vi.mocked(res.status).mock.calls[0][0]).sort();
    expect(statuses).toStrictEqual([202, 409]);
  });
});

describe('POST /:id/reject', () => {
  beforeEach(() => {
    mockGetApprovalById.mockReturnValue(createRecord());
    mockGetContainer.mockReturnValue(createContainer());
  });

  // Edge case 16: rejecting is the container panel's Skip button, not a queue-local flag.
  test('writes the existing skip policy and records the rejection', async () => {
    const container = createContainer();
    mockGetContainer.mockReturnValue(container);

    const { status, body } = await callDecision('/:id/reject', { user: { username: 'scott' } });

    expect(mockApplyContainerUpdatePolicyAction).toHaveBeenCalledWith(
      container,
      'skip-current',
      {},
    );
    expect(status).toBe(200);
    expect(body.approval).toMatchObject({ decision: 'rejected', decidedBy: 'scott' });
    expect(getAuditDetails()).toStrictEqual({
      approvalId: 'approval-1',
      containerId: 'container-1',
      decision: 'rejected',
      decidedBy: 'scott',
    });
    expect(mockAnnounceApprovalEvent).toHaveBeenCalledWith(
      'decided',
      expect.objectContaining({ decision: 'rejected' }),
    );
  });

  test.each(['minor', 'major'] as const)(
    'skips the whole %s line when the scope says so and records it in the audit entry',
    async (scope) => {
      const container = createContainer();
      mockGetContainer.mockReturnValue(container);

      const { status } = await callDecision('/:id/reject', { body: { scope } });

      expect(status).toBe(200);
      expect(mockApplyContainerUpdatePolicyAction).toHaveBeenCalledWith(container, 'skip-current', {
        scope,
      });
      expect(getAuditDetails()).toMatchObject({ decision: 'rejected', scope });
    },
  );

  test('treats an explicit tag scope as the default exact skip', async () => {
    const container = createContainer();
    mockGetContainer.mockReturnValue(container);

    const { status } = await callDecision('/:id/reject', { body: { scope: 'tag' } });

    expect(status).toBe(200);
    expect(mockApplyContainerUpdatePolicyAction).toHaveBeenCalledWith(
      container,
      'skip-current',
      {},
    );
    expect(getAuditDetails()).not.toHaveProperty('scope');
  });

  test.each([['patch'], [3], [null]])('rejects scope %j with 400', async (scope) => {
    const { status, body } = await callDecision('/:id/reject', { body: { scope } });

    expect(status).toBe(400);
    expect(body).toStrictEqual({
      error: 'Invalid scope; expected tag, minor, or major',
      code: 'bad-request',
    });
    expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
  });

  test('puts the row back when a line scope is refused for a digest or non-semver update', async () => {
    mockApplyContainerUpdatePolicyAction.mockReturnValue({
      error: 'Only a tag update can be skipped by major line',
    });

    const { status, body } = await callDecision('/:id/reject', { body: { scope: 'major' } });

    expect(status).toBe(400);
    expect(body).toStrictEqual({
      error: 'Only a tag update can be skipped by major line',
      code: 'bad-request',
    });
    expect(mockRestoreApproval).toHaveBeenCalledWith(createRecord());
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  test('puts the row back when the policy layer refuses the skip', async () => {
    mockApplyContainerUpdatePolicyAction.mockReturnValue({
      error: 'No current update available to skip',
    });

    const { status, body } = await callDecision('/:id/reject');

    expect(status).toBe(400);
    expect(body).toStrictEqual({
      error: 'No current update available to skip',
      code: 'bad-request',
    });
    expect(mockRestoreApproval).toHaveBeenCalledWith(createRecord());
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });
});

describe('POST /:id/defer', () => {
  // Every expiry below is relative to a fixed now, so a bound that is real today (an
  // `until` in the future, an `until` inside the one-year ceiling) is still real in a year.
  const NOW = '2026-09-02T00:00:00.000Z';

  beforeEach(() => {
    mockGetApprovalById.mockReturnValue(createRecord());
    mockGetContainer.mockReturnValue(createContainer());
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Decision 4: one value, written to both, so the row and the `snoozed` soft blocker can
  // never disagree about when the hold ends.
  test('snoozes the container to the same instant the row is deferred to', async () => {
    const container = createContainer();
    mockGetContainer.mockReturnValue(container);

    const { status, body } = await callDecision('/:id/defer', {
      body: { until: '2026-09-09T00:00:00.000Z', note: 'after the freeze' },
    });

    expect(mockApplyContainerUpdatePolicyAction).toHaveBeenCalledWith(container, 'snooze', {
      snoozeUntil: '2026-09-09T00:00:00.000Z',
    });
    expect(status).toBe(200);
    expect(body.approval).toMatchObject({
      decision: 'deferred',
      deferredUntil: '2026-09-09T00:00:00.000Z',
    });
    expect(getAuditDetails()).toStrictEqual({
      approvalId: 'approval-1',
      containerId: 'container-1',
      decision: 'deferred',
      decidedBy: 'anonymous',
      note: 'after the freeze',
      deferredUntil: '2026-09-09T00:00:00.000Z',
    });
  });

  test('takes a day count', async () => {
    await callDecision('/:id/defer', { body: { days: 3 } });

    expect(getReservedPatch()).toMatchObject({ deferredUntil: '2026-09-05T00:00:00.000Z' });
  });

  test('defaults to seven days', async () => {
    await callDecision('/:id/defer', { body: {} });

    expect(getReservedPatch()).toMatchObject({ deferredUntil: '2026-09-09T00:00:00.000Z' });
  });

  // The row and the container hold one instant, so the offset is resolved here rather than
  // stored as written: `deferredUntil` and `snoozeUntil` have to compare equal as strings.
  test('normalizes an offset to UTC before writing either side', async () => {
    await callDecision('/:id/defer', { body: { until: '2026-09-09T02:00:00+02:00' } });

    expect(getReservedPatch()).toMatchObject({ deferredUntil: '2026-09-09T00:00:00.000Z' });
    expect(mockApplyContainerUpdatePolicyAction).toHaveBeenCalledWith(expect.anything(), 'snooze', {
      snoozeUntil: '2026-09-09T00:00:00.000Z',
    });
  });

  test('prefers until over days when both are given', async () => {
    await callDecision('/:id/defer', { body: { until: '2026-09-20T00:00:00.000Z', days: 3 } });

    expect(getReservedPatch()).toMatchObject({ deferredUntil: '2026-09-20T00:00:00.000Z' });
  });

  // The documented schema is a full RFC 3339 instant, and the handler used to take
  // anything `new Date()` would swallow: a bare date (midnight in whatever zone the server
  // runs in), a past instant (a deferral that expires before it is written), a fractional
  // day count, a numeric string. Each one is a defer that silently did something else.
  test.each([
    [{ until: '2026-09-09' }],
    [{ until: '2026-09-09T00:00:00' }],
    [{ until: 'not-a-date' }],
    [{ until: 12 }],
    [{ until: '2026-13-09T00:00:00.000Z' }],
    [{ until: '2026-09-01T23:59:59.000Z' }],
    [{ until: '2026-09-02T00:00:00.000Z' }],
    [{ until: '2027-09-03T00:00:00.000Z' }],
  ])('refuses %o as an until', async (body) => {
    const { status, body: responseBody } = await callDecision('/:id/defer', { body });

    expect(status).toBe(400);
    expect(responseBody).toStrictEqual({
      error:
        'Invalid until; expected an RFC 3339 date-time in the future, at most 365 days from now',
      code: 'bad-request',
    });
    expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
  });

  test.each([[{ days: 0 }], [{ days: 366 }], [{ days: 0.5 }], [{ days: '7' }], [{ days: null }]])(
    'refuses %o as a day count',
    async (body) => {
      const { status, body: responseBody } = await callDecision('/:id/defer', { body });

      expect(status).toBe(400);
      expect(responseBody).toStrictEqual({
        error: 'Invalid days; expected an integer between 1 and 365',
        code: 'bad-request',
      });
      expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
    },
  );

  test.each([[1], [365]])('takes %i as a day count', async (days) => {
    const { status } = await callDecision('/:id/defer', { body: { days } });

    expect(status).toBe(200);
  });

  test('takes an until one year out to the second', async () => {
    const { status } = await callDecision('/:id/defer', {
      body: { until: '2027-09-02T00:00:00.000Z' },
    });

    expect(status).toBe(200);
  });

  test('puts the row back when the policy layer refuses the snooze', async () => {
    mockApplyContainerUpdatePolicyAction.mockReturnValue({
      error: 'Failed to update container policy',
    });

    const { status, body } = await callDecision('/:id/defer', { body: { days: 1 } });

    expect(status).toBe(400);
    expect(body).toStrictEqual({ error: 'Failed to update container policy', code: 'bad-request' });
    expect(mockRestoreApproval).toHaveBeenCalledWith(createRecord());
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });
});

// Edge case 15. `notify` means Drydock will not apply updates, so the admission path 409s
// every approve and the queue does not pretend otherwise. Reject and defer are pure policy
// writes that touch no container, so both stay live.
describe('POST /bulk', () => {
  const NEXT_IDS = ['approval-1', 'approval-2'];

  function getGuard() {
    approvalsRouter.init();
    return mockRouter.post.mock.calls.find(([path]) => path === '/bulk')?.[1];
  }

  async function callBulk(body: unknown, user?: unknown) {
    const res = createMockResponse();
    await getPostHandler('/bulk')({ body, user }, res);
    return {
      res,
      status: vi.mocked(res.status).mock.calls[0]?.[0],
      body: vi.mocked(res.json).mock.calls[0]?.[0],
    };
  }

  beforeEach(() => {
    mockGetApprovalById.mockImplementation((id: string) =>
      id.startsWith('approval-') ? createRecord({ id, containerId: `container-${id}` }) : undefined,
    );
    mockGetContainer.mockImplementation((id: string) => createContainer({ id, name: id }));
    mockDecideApprovalIfPending.mockImplementation(
      (id: string, patch: Partial<ApprovalRecord>) => ({
        status: 'decided',
        record: { ...createRecord({ id, containerId: `container-${id}` }), ...patch },
      }),
    );
  });

  describe('confirmation guard', () => {
    function runGuard(body: unknown, header?: string) {
      const res = createMockResponse();
      const next = vi.fn();
      getGuard()(
        { body, headers: header === undefined ? {} : { 'x-dd-confirm-action': header } },
        res,
        next,
      );
      return { res, next };
    }

    test('demands the confirmation header for approve', () => {
      const { res, next } = runGuard({ action: 'approve', ids: ['a'] });

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(428);
      expect(vi.mocked(res.json).mock.calls[0][0]).toStrictEqual({
        error: 'Confirmation required: X-DD-Confirm-Action=approvals-bulk-approve',
        code: 'precondition-required',
      });
    });

    test('lets a confirmed approve through', () => {
      const { next } = runGuard({ action: 'approve' }, 'approvals-bulk-approve');

      expect(next).toHaveBeenCalledTimes(1);
    });

    test.each(['reject', 'defer', undefined])('does not demand it for %s', (action) => {
      const { next } = runGuard({ action });

      expect(next).toHaveBeenCalledTimes(1);
    });

    test('does not demand it when there is no body', () => {
      const { next } = runGuard(undefined);

      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  describe('digest-bound approvals on agents', () => {
    const DIGEST = `sha256:${'a'.repeat(64)}`;
    test('dispatches the capable agent and refuses the incapable one in the same batch', async () => {
      mockGetApprovalById.mockImplementation((id: string) =>
        createRecord({ id, containerId: `container-${id}`, candidateRef: DIGEST }),
      );
      mockGetContainer.mockImplementation((id: string) =>
        createContainer({
          id,
          name: id,
          agent: id === 'container-approval-1' ? 'new-agent' : 'old-agent',
          result: { tag: '1.2.4', digest: DIGEST },
        } as Partial<Container>),
      );
      mockGetAgent.mockImplementation((name: string) => ({
        isConnected: true,
        supportsUpdateDigest: name === 'new-agent',
        hasControllerDockerTransport: () => false,
      }));

      const { status, body } = await callBulk({
        ids: ['approval-1', 'approval-2'],
        action: 'approve',
      });

      expect(status).toBe(200);
      expect(body.accepted).toHaveLength(1);
      expect(mockRequestContainerUpdate).toHaveBeenCalledTimes(1);
      expect(mockRequestContainerUpdate.mock.calls[0][0].approvedDigest).toStrictEqual({
        digest: DIGEST,
      });
      expect(mockRestoreApproval).toHaveBeenCalledTimes(1);
    });
  });

  describe('reject scope', () => {
    test('passes the scope to every rejected row', async () => {
      const { status, body } = await callBulk({
        ids: ['approval-1', 'approval-2'],
        action: 'reject',
        scope: 'major',
      });

      expect(status).toBe(200);
      expect(body.accepted).toHaveLength(2);
      expect(mockApplyContainerUpdatePolicyAction).toHaveBeenCalledTimes(2);
      for (const call of mockApplyContainerUpdatePolicyAction.mock.calls) {
        expect(call.slice(1)).toStrictEqual(['skip-current', { scope: 'major' }]);
      }
    });

    test.each(['approve', 'defer'])('refuses a scope on %s', async (action) => {
      const { status, body } = await callBulk({ ids: ['approval-1'], action, scope: 'major' });

      expect(status).toBe(400);
      expect(body).toStrictEqual({
        error: 'Invalid request body; scope is only valid with action reject',
        code: 'bad-request',
      });
    });

    test('refuses an unknown scope', async () => {
      const { status, body } = await callBulk({
        ids: ['approval-1'],
        action: 'reject',
        scope: 'patch',
      });

      expect(status).toBe(400);
      expect(body).toStrictEqual({
        error: 'Invalid scope; expected tag, minor, or major',
        code: 'bad-request',
      });
    });
  });

  describe('validation', () => {
    test.each([
      ['no body', undefined],
      ['an array body', []],
      ['missing ids', { action: 'reject' }],
      ['ids not an array', { ids: 'approval-1', action: 'reject' }],
      ['empty ids', { ids: [], action: 'reject' }],
      ['a non-string id', { ids: ['approval-1', 7], action: 'reject' }],
      ['a blank id', { ids: ['  '], action: 'reject' }],
      [
        'more than 200 ids',
        { ids: Array.from({ length: 201 }, (_, i) => `a-${i}`), action: 'reject' },
      ],
    ])('400s on %s', async (_label, body) => {
      const { status } = await callBulk(body);

      expect(status).toBe(400);
      expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
    });

    test('names the id bounds in the message', async () => {
      const { body } = await callBulk({ ids: [], action: 'reject' });

      expect(body).toStrictEqual({
        error: 'Invalid ids; expected a non-empty array of at most 200 approval ids',
        code: 'bad-request',
      });
    });

    test('accepts exactly 200 ids', async () => {
      const ids = Array.from({ length: 200 }, (_, i) => `approval-${i}`);

      const { status, body } = await callBulk({ ids, action: 'reject' });

      expect(status).toBe(200);
      expect(body.accepted).toHaveLength(200);
    });

    test.each([undefined, 'delete', 4])('400s on action %s', async (action) => {
      const { status, body } = await callBulk({ ids: ['approval-1'], action });

      expect(status).toBe(400);
      expect(body).toStrictEqual({
        error: 'Invalid action; expected approve, reject, or defer',
        code: 'bad-request',
      });
    });

    test('400s on a property the route does not read', async () => {
      const { status } = await callBulk({ ids: ['approval-1'], action: 'reject', extra: 1 });

      expect(status).toBe(400);
    });

    test('400s on a bad note', async () => {
      const { status } = await callBulk({ ids: ['approval-1'], action: 'reject', note: 3 });

      expect(status).toBe(400);
    });

    test.each([{ until: '2999-01-01T00:00:00Z' }, { days: 3 }])(
      '400s on %j with an action other than defer',
      async (extra) => {
        const { status, body } = await callBulk({
          ids: ['approval-1'],
          action: 'reject',
          ...extra,
        });

        expect(status).toBe(400);
        expect(body.error).toContain('only valid with action defer');
      },
    );

    test('400s on a bad defer expiry before touching any row', async () => {
      const { status } = await callBulk({ ids: ['approval-1'], action: 'defer', days: 0 });

      expect(status).toBe(400);
      expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
    });

    test('403s an approve when container actions are disabled, before touching any row', async () => {
      mockGetServerConfiguration.mockReturnValue({ feature: { containeractions: false } });

      const { status } = await callBulk({ ids: ['approval-1'], action: 'approve' });

      expect(status).toBe(403);
      expect(mockDecideApprovalIfPending).not.toHaveBeenCalled();
    });

    test('lets reject and defer run when container actions are disabled, as the single routes do', async () => {
      mockGetServerConfiguration.mockReturnValue({ feature: { containeractions: false } });

      expect((await callBulk({ ids: ['approval-1'], action: 'reject' })).status).toBe(200);
      expect((await callBulk({ ids: ['approval-1'], action: 'defer' })).status).toBe(200);
    });
  });

  describe('approve', () => {
    test('dispatches every row and reports an operation per id', async () => {
      mockRequestContainerUpdate
        .mockResolvedValueOnce({ operationId: 'op-1' })
        .mockResolvedValueOnce({ operationId: 'op-2' });

      const { status, body } = await callBulk(
        { ids: NEXT_IDS, action: 'approve', note: 'batch' },
        { username: 'scott' },
      );

      expect(status).toBe(200);
      expect(body).toStrictEqual({
        message: 'Approval decisions processed',
        accepted: [
          {
            id: 'approval-1',
            containerId: 'container-approval-1',
            containerName: 'nginx',
            decision: 'approved',
            operationId: 'op-1',
          },
          {
            id: 'approval-2',
            containerId: 'container-approval-2',
            containerName: 'nginx',
            decision: 'approved',
            operationId: 'op-2',
          },
        ],
        rejected: [],
      });
      expect(mockRequestContainerUpdate).toHaveBeenCalledTimes(2);
    });

    test('records one audit entry and one event per decided row, attributed to the caller', async () => {
      await callBulk({ ids: NEXT_IDS, action: 'approve', note: 'batch' }, { username: 'scott' });

      expect(mockRecordAuditEvent).toHaveBeenCalledTimes(2);
      expect(mockRecordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'update-approved', status: 'success' }),
      );
      expect(getAuditDetails()).toMatchObject({ decidedBy: 'scott', note: 'batch' });
      expect(mockAnnounceApprovalEvent).toHaveBeenCalledTimes(2);
      expect(mockDecideApprovalIfPending).toHaveBeenCalledWith(
        'approval-1',
        expect.objectContaining({
          decision: 'approved',
          decidedBy: 'scott',
          decisionNote: 'batch',
        }),
      );
    });

    test('records anonymous when the request carries no user', async () => {
      await callBulk({ ids: ['approval-1'], action: 'approve' });

      expect(getReservedPatch()).toMatchObject({ decidedBy: 'anonymous' });
    });

    test("reports a per-id rejection with the admission path's own status and message", async () => {
      mockRequestContainerUpdate
        .mockRejectedValueOnce(new UpdateRequestError(409, 'Update mode is notify'))
        .mockResolvedValueOnce({ operationId: 'op-2' });

      const { status, body } = await callBulk({ ids: NEXT_IDS, action: 'approve' });

      expect(status).toBe(200);
      expect(body.rejected).toStrictEqual([
        { id: 'approval-1', statusCode: 409, message: 'Update mode is notify' },
      ]);
      expect(body.accepted).toHaveLength(1);
      expect(body.accepted[0]).toMatchObject({ id: 'approval-2', operationId: 'op-2' });
      expect(mockRestoreApproval).toHaveBeenCalledTimes(1);
      expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
    });

    test('rejects an unknown id, an already decided row and a superseded candidate individually', async () => {
      mockGetApprovalById.mockImplementation((id: string) =>
        id === 'gone'
          ? undefined
          : createRecord({ id, candidateRef: id === 'moved' ? 'old' : '1.2.4' }),
      );
      mockDecideApprovalIfPending.mockImplementation((id: string) =>
        id === 'taken'
          ? { status: 'already-decided', record: createRecord({ decision: 'approved' }) }
          : { status: 'decided', record: createRecord({ id, decision: 'approved' }) },
      );

      const { body } = await callBulk({
        ids: ['gone', 'taken', 'moved', 'approval-1'],
        action: 'approve',
      });

      expect(body.rejected).toStrictEqual([
        { id: 'gone', statusCode: 404, message: 'Approval not found' },
        { id: 'taken', statusCode: 409, message: 'Approval already decided' },
        { id: 'moved', statusCode: 409, message: 'Approval candidate superseded' },
      ]);
      expect(body.accepted.map((entry: { id: string }) => entry.id)).toStrictEqual(['approval-1']);
    });

    test('collapses duplicate ids so a row is decided once', async () => {
      const { body } = await callBulk({ ids: ['approval-1', 'approval-1'], action: 'approve' });

      expect(body.accepted).toHaveLength(1);
      expect(mockDecideApprovalIfPending).toHaveBeenCalledTimes(1);
    });
  });

  describe('reject', () => {
    test('writes the skip policy for each row and reports it', async () => {
      const { status, body } = await callBulk({ ids: NEXT_IDS, action: 'reject' });

      expect(status).toBe(200);
      expect(mockApplyContainerUpdatePolicyAction).toHaveBeenCalledTimes(2);
      expect(mockApplyContainerUpdatePolicyAction).toHaveBeenCalledWith(
        expect.anything(),
        'skip-current',
        {},
      );
      expect(body.accepted.map((entry: { decision: string }) => entry.decision)).toStrictEqual([
        'rejected',
        'rejected',
      ]);
      expect(mockRecordAuditEvent).toHaveBeenCalledTimes(2);
      expect(mockRecordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'update-rejected' }),
      );
    });

    test('rolls back and reports a row whose policy write is refused, without stopping the rest', async () => {
      mockApplyContainerUpdatePolicyAction
        .mockReturnValueOnce({ error: 'No current update available to skip' })
        .mockImplementation((container: Container) => ({ container }));

      const { body } = await callBulk({ ids: NEXT_IDS, action: 'reject' });

      expect(body.rejected).toStrictEqual([
        { id: 'approval-1', statusCode: 400, message: 'No current update available to skip' },
      ]);
      expect(body.accepted).toHaveLength(1);
      expect(mockRestoreApproval).toHaveBeenCalledTimes(1);
      expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
    });
  });

  describe('defer', () => {
    test('resolves one expiry and writes it to every row and container', async () => {
      const until = new Date(Date.now() + 3 * 86_400_000).toISOString();
      const { status, body } = await callBulk({ ids: NEXT_IDS, action: 'defer', until });

      expect(status).toBe(200);
      expect(body.accepted).toHaveLength(2);
      for (const entry of body.accepted) {
        expect(entry).toMatchObject({ decision: 'deferred', deferredUntil: until });
      }
      expect(mockApplyContainerUpdatePolicyAction).toHaveBeenCalledWith(
        expect.anything(),
        'snooze',
        { snoozeUntil: until },
      );
      expect(mockRecordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'update-deferred' }),
      );
    });

    test('defaults to seven days from now', async () => {
      const before = Date.now();
      const { body } = await callBulk({ ids: ['approval-1'], action: 'defer' });

      const deferred = Date.parse(body.accepted[0].deferredUntil);
      expect(deferred).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
      expect(deferred).toBeLessThan(Date.now() + 7 * 86_400_000 + 1);
    });
  });

  test('the response matches its documented schema', async () => {
    mockRequestContainerUpdate.mockResolvedValue({ operationId: 'op-1' });
    const { body } = await callBulk({ ids: ['approval-1', 'gone'], action: 'approve' });

    const validation = validateOpenApiJsonResponse({
      path: '/api/v1/approvals/bulk',
      method: 'post',
      statusCode: '200',
      payload: body,
    });
    expect(validation.errors).toStrictEqual([]);
    expect(validation.valid).toBe(true);
  });

  test('is documented with the confirmation header and a 428', () => {
    const post = openApiDocument.paths['/api/v1/approvals/bulk'].post;

    expect(post.operationId).toBe('bulkDecideApprovals');
    expect(post.parameters[0].name).toBe('X-DD-Confirm-Action');
    expect(post.responses[428]).toBeDefined();
  });
});

describe('under updateMode notify', () => {
  beforeEach(() => {
    mockGetApprovalById.mockReturnValue(createRecord());
    mockGetContainer.mockReturnValue(createContainer());
    mockRequestContainerUpdate.mockRejectedValue(
      new UpdateRequestError(409, 'Update mode is notify; Drydock will not apply updates'),
    );
  });

  test('approve returns the existing 409 and dispatches nothing durable', async () => {
    const { status, body } = await callDecision('/:id/approve');

    expect(status).toBe(409);
    expect(body).toStrictEqual({
      error: 'Update mode is notify; Drydock will not apply updates',
      code: 'conflict',
    });
    expect(mockUpdateApproval).not.toHaveBeenCalled();
  });

  test.each([
    ['/:id/reject', 'skip-current', {}],
    ['/:id/defer', 'snooze', { days: 1 }],
  ])('%s still writes policy and returns 200', async (path, action, body) => {
    const { status } = await callDecision(path, { body });

    expect(status).toBe(200);
    expect(mockApplyContainerUpdatePolicyAction).toHaveBeenCalledWith(
      expect.anything(),
      action,
      expect.anything(),
    );
  });
});

describe('OpenAPI contract', () => {
  function expectValid(path: string, payload: unknown) {
    const validation = validateOpenApiJsonResponse({
      path,
      method: 'get',
      statusCode: '200',
      payload,
    });
    expect(validation.errors).toStrictEqual([]);
    expect(validation.valid).toBe(true);
  }

  test('documents the three read routes', () => {
    const operationIds = [
      '/api/v1/approvals',
      '/api/v1/approvals/summary',
      '/api/v1/approvals/{id}',
    ].map((path) => openApiDocument.paths[path]?.get?.operationId);

    expect(operationIds).toStrictEqual(['listApprovals', 'getApprovalSummary', 'getApproval']);
  });

  test('documents the three decision routes', () => {
    const operationIds = ['approve', 'reject', 'defer'].map(
      (action) => openApiDocument.paths[`/api/v1/approvals/{id}/${action}`]?.post?.operationId,
    );

    expect(operationIds).toStrictEqual(['approveApproval', 'rejectApproval', 'deferApproval']);
  });

  test('approve answers with the same schema the container update endpoint answers with', () => {
    const approve = openApiDocument.paths['/api/v1/approvals/{id}/approve'].post;
    const containerUpdate = openApiDocument.paths['/api/v1/containers/{id}/update'].post;

    expect(approve.responses[202].content['application/json'].schema).toStrictEqual(
      containerUpdate.responses[202].content['application/json'].schema,
    );
  });

  test('the list response matches ApprovalListResult', () => {
    mockListApprovals.mockReturnValue({
      records: [
        createRecord({
          agent: 'edge-1',
          releaseNotesUrl: 'https://example.test/notes',
          scanCritical: 0,
          scanHigh: 2,
          scanMedium: 0,
          scanLow: 0,
          scanUnknown: 0,
          scanAt: '2026-08-29T00:00:00.000Z',
          decision: 'deferred',
          deferredUntil: '2026-09-05T00:00:00.000Z',
          decidedAt: '2026-08-29T00:30:00.000Z',
          decidedBy: 'scott',
          decisionNote: 'waiting on the upstream fix',
          operationId: 'op-1',
          outcome: 'applied',
          resolvedAt: '2026-08-29T01:00:00.000Z',
          resolution: 'superseded',
        }),
      ],
      total: 4,
    });

    expectValid('/api/v1/approvals', callList({ limit: '1' }).body);
  });

  test('the summary response matches ApprovalSummary', () => {
    const res = createMockResponse();
    getHandler('/summary')({}, res);

    expectValid('/api/v1/approvals/summary', vi.mocked(res.json).mock.calls[0][0]);
  });

  test.each([
    ['approve', 202],
    ['reject', 200],
    ['defer', 200],
  ])('the %s response matches its documented schema', async (action, statusCode) => {
    mockGetApprovalById.mockReturnValue(createRecord());
    mockGetContainer.mockReturnValue(createContainer());
    const { body } = await callDecision(`/:id/${action}`, {});

    const validation = validateOpenApiJsonResponse({
      path: `/api/v1/approvals/{id}/${action}`,
      method: 'post',
      statusCode: String(statusCode),
      payload: body,
    });
    expect(validation.errors).toStrictEqual([]);
    expect(validation.valid).toBe(true);
  });

  test('the detail response matches ApprovalDetail', () => {
    mockGetApprovalById.mockReturnValue(createRecord());
    mockGetContainer.mockReturnValue(
      createContainer({ updatePolicy: { snoozeUntil: '2999-01-01T00:00:00.000Z' } }),
    );
    const res = createMockResponse();

    getHandler('/:id')({ params: { id: 'approval-1' } }, res);

    expectValid('/api/v1/approvals/{id}', vi.mocked(res.json).mock.calls[0][0]);
  });
});

describe('a trigger that separates update types', () => {
  const separateTriggers = {
    trigger: {
      'docker.local': {
        type: 'docker',
        configuration: { auto: 'none', threshold: 'minor', separateupdatetypes: true },
        getId: () => 'docker.local',
      },
    },
  };

  function createMajorContainer() {
    return createContainer({
      updateAvailable: true,
      result: {
        tag: '3.0.0',
        updateCandidates: { minor: { tag: '1.5.0', semverDiff: 'minor' } },
      },
      updateKind: { kind: 'tag', localValue: '1.2.3', remoteValue: '3.0.0', semverDiff: 'major' },
    });
  }

  beforeEach(() => {
    mockRegistryGetState.mockReturnValue(separateTriggers);
    mockGetApprovalById.mockReturnValue(createRecord({ candidateRef: '1.5.0', toRef: '1.5.0' }));
    mockGetContainer.mockReturnValue(createMajorContainer());
  });

  test('approving dispatches the candidate the row names', async () => {
    const { status } = await callDecision('/:id/approve');

    expect(status).toBe(202);
    const dispatched = mockRequestContainerUpdate.mock.calls[0][0];
    expect(dispatched.result.tag).toBe('1.5.0');
    expect(dispatched.updateKind.remoteValue).toBe('1.5.0');
  });

  test.each([
    [8, 202],
    [1, 409],
  ])(
    'checks a patch aged %s days at approval while the major is held',
    async (days, expectedStatus) => {
      const trigger = separateTriggers.trigger['docker.local'];
      mockRegistryGetState.mockReturnValue({
        trigger: {
          'docker.local': {
            ...trigger,
            configuration: { ...trigger.configuration, threshold: 'patch' },
          },
        },
      });
      const base = createMajorContainer();
      mockGetContainer.mockReturnValue({
        ...base,
        updateAvailable: false,
        updateDetectedAt: new Date(Date.now() - 8 * 86_400_000).toISOString(),
        updatePolicy: { maturityMode: 'mature' },
        labels: {
          'dd.updatePolicy.maturityMinAgeDaysMajor': '30',
          'dd.updatePolicy.maturityMinAgeDaysPatch': '2',
        },
        result: {
          ...base.result,
          updateCandidates: {
            patch: {
              tag: '1.2.9',
              semverDiff: 'patch',
              firstSeenAt: new Date(Date.now() - days * 86_400_000).toISOString(),
            },
          },
        },
      });
      mockGetApprovalById.mockReturnValue(createRecord({ candidateRef: '1.2.9', toRef: '1.2.9' }));

      const { status } = await callDecision('/:id/approve');
      expect(status).toBe(expectedStatus);
      if (expectedStatus === 202) {
        expect(mockRequestContainerUpdate.mock.calls[0][0].result.tag).toBe('1.2.9');
      } else {
        expect(mockRequestContainerUpdate).not.toHaveBeenCalled();
      }
    },
  );

  test('a row naming the primary is superseded once the trigger chooses another candidate', async () => {
    mockGetApprovalById.mockReturnValue(createRecord({ candidateRef: '3.0.0', toRef: '3.0.0' }));

    const { status } = await callDecision('/:id/approve');

    expect(status).toBe(409);
    expect(mockRequestContainerUpdate).not.toHaveBeenCalled();
  });

  test('the detail view evaluates eligibility against the chosen candidate', () => {
    const res = createMockResponse();

    getHandler('/:id')({ params: { id: 'approval-1' } }, res);

    expect(mockBuildEligibilityContext.mock.calls[0][0].result.tag).toBe('1.5.0');
  });
});
