import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import { useOperationStore } from '@/stores/operations';
import type { Container } from '@/types/container';
import type {
  DashboardAgent,
  DashboardContainerSummary,
  RecentAuditStatus,
} from '@/views/dashboard/dashboardTypes';
import { useDashboardComputed } from '@/views/dashboard/useDashboardComputed';
import { getWatcherConfiguration } from '@/views/dashboard/watcherConfiguration';
import { seedOperation } from '../../helpers/operations';

vi.mock('@/views/dashboard/watcherConfiguration', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/views/dashboard/watcherConfiguration')>();
  return { getWatcherConfiguration: vi.fn(original.getWatcherConfiguration) };
});

let pinia: ReturnType<typeof createPinia>;

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
});

function makeContainer(overrides: Partial<Container> = {}): Container {
  const id = overrides.id ?? 'c-0';
  const name = overrides.name ?? id;
  return {
    id,
    identityKey: overrides.identityKey ?? `::local::${name}`,
    name,
    image: overrides.image ?? `image-${id}`,
    icon: 'docker',
    currentTag: '1.0.0',
    newTag: null,
    isDigestPinned: false,
    updateKind: null,
    bouncer: 'safe',
    registry: 'dockerhub',
    server: 'Local',
    status: 'running',
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  };
}

interface Overrides {
  agents?: DashboardAgent[];
  approvalPendingCount?: number;
  containerSummary?: DashboardContainerSummary | null;
  containers?: Container[];
  maintenanceCountdownNow?: number;
  recentStatusByContainer?: Record<string, RecentAuditStatus>;
  registries?: unknown[];
  triggers?: unknown[];
  watchers?: unknown[];
}

function createState(overrides: Overrides = {}) {
  return useDashboardComputed({
    agents: ref(overrides.agents ?? []),
    approvalPendingCount: ref(overrides.approvalPendingCount ?? 0),
    containerSummary: ref(overrides.containerSummary ?? null),
    containers: ref(overrides.containers ?? []),
    hidePinned: ref(false),
    maintenanceCountdownNow: ref(overrides.maintenanceCountdownNow ?? Date.now()),
    recentStatusByContainer: ref(overrides.recentStatusByContainer ?? {}),
    recentStatusByIdentity: ref({}),
    registries: ref(overrides.registries ?? []),
    serverInfo: ref(null),
    ...(overrides.triggers ? { triggers: ref(overrides.triggers) } : {}),
    watchers: ref(overrides.watchers ?? []),
  });
}

function statCard(state: ReturnType<typeof createState>, id: string) {
  const card = state.stats.value.find((candidate) => candidate.id === id);
  if (!card) {
    throw new Error(`missing stat card ${id}`);
  }
  return card;
}

function summaryOf(
  counts: Partial<{ critical: number; high: number; medium: number; low: number }>,
) {
  return { unknown: 0, low: 0, medium: 0, high: 0, critical: 0, ...counts };
}

describe('useDashboardComputed update breakdown figures', () => {
  it('builds one bucket per update kind with its label, colors, icon and count', () => {
    const state = createState({
      containers: [
        makeContainer({ id: 'a', updateKind: 'major' }),
        makeContainer({ id: 'b', updateKind: 'minor' }),
        makeContainer({ id: 'c', updateKind: 'minor' }),
        makeContainer({ id: 'd', updateKind: 'patch' }),
        makeContainer({ id: 'e', updateKind: 'patch' }),
        makeContainer({ id: 'f', updateKind: 'patch' }),
        makeContainer({ id: 'g', updateKind: 'digest' }),
        makeContainer({ id: 'h', updateKind: null }),
      ],
    });

    expect(state.updateBreakdownBuckets.value).toEqual([
      {
        kind: 'major',
        names: ['a'],
        label: 'Major',
        color: 'var(--dd-danger)',
        colorMuted: 'var(--dd-danger-muted)',
        icon: 'chevrons-up',
        count: 1,
      },
      {
        kind: 'minor',
        names: ['b', 'c'],
        label: 'Minor',
        color: 'var(--dd-warning)',
        colorMuted: 'var(--dd-warning-muted)',
        icon: 'chevron-up',
        count: 2,
      },
      {
        kind: 'patch',
        names: ['d', 'e', 'f'],
        label: 'Patch',
        color: 'var(--dd-primary)',
        colorMuted: 'var(--dd-primary-muted)',
        icon: 'hashtag',
        count: 3,
      },
      {
        kind: 'digest',
        names: ['g'],
        label: 'Image update',
        color: 'var(--dd-neutral)',
        colorMuted: 'var(--dd-neutral-muted)',
        icon: 'fingerprint',
        count: 1,
      },
    ]);
    expect(state.totalUpdates.value).toBe(7);
  });
});

describe('useDashboardComputed container and update cards', () => {
  it('shows the live running and stopped counts when no summary is loaded', () => {
    const state = createState({
      containers: [
        makeContainer({ id: 'a', status: 'running' }),
        makeContainer({ id: 'b', status: 'stopped' }),
        makeContainer({ id: 'c', status: 'stopped' }),
      ],
    });

    expect(statCard(state, 'stat-containers')).toEqual({
      id: 'stat-containers',
      label: 'Containers',
      value: '3',
      icon: 'containers',
      color: 'var(--dd-primary)',
      colorMuted: 'var(--dd-primary-muted)',
      route: '/containers',
      detail: '1 running · 2 stopped',
      expanded: ['33% running'],
    });
  });

  it('prefers the server summary over the loaded containers', () => {
    const state = createState({
      containers: [makeContainer({ id: 'a', status: 'running' })],
      containerSummary: {
        containers: { total: 10, running: 7, stopped: 3 },
        security: { issues: 0 },
      },
    });

    const card = statCard(state, 'stat-containers');

    expect(card.value).toBe('10');
    expect(card.detail).toBe('7 running · 3 stopped');
  });

  it('keeps zero running and stopped counts from the server summary', () => {
    const state = createState({
      containers: [makeContainer({ id: 'a', status: 'running' })],
      containerSummary: {
        containers: { total: 4, running: 0, stopped: 0 },
        security: { issues: 0 },
      },
    });

    expect(statCard(state, 'stat-containers').detail).toBe('0 running · 0 stopped');
  });

  it('labels and styles the updates, registries and approvals cards', () => {
    const state = createState({
      containers: [makeContainer({ id: 'a', updateKind: 'minor' })],
      registries: [{}, {}],
      approvalPendingCount: 3,
    });

    expect(statCard(state, 'stat-updates')).toMatchObject({
      label: 'Updates available',
      icon: 'updates',
      route: { path: '/containers', query: { filterKind: 'any' } },
    });
    expect(statCard(state, 'stat-registries')).toMatchObject({
      label: 'Registries',
      value: '2',
      icon: 'registries',
      color: 'var(--dd-primary)',
      colorMuted: 'var(--dd-primary-muted)',
      route: '/registries',
    });
    expect(statCard(state, 'stat-approvals')).toMatchObject({
      label: 'Waiting for approval',
      value: '3',
      icon: 'updates',
      color: 'var(--dd-warning)',
      colorMuted: 'var(--dd-warning-muted)',
    });
  });

  it('styles the idle approvals card with the neutral palette', () => {
    const card = statCard(createState(), 'stat-approvals');

    expect(card).toMatchObject({
      label: 'Waiting for approval',
      value: '0',
      icon: 'updates',
      color: 'var(--dd-neutral)',
      colorMuted: 'var(--dd-neutral-muted)',
    });
  });

  it('labels and styles the images and triggers cards', () => {
    const state = createState({
      containers: [makeContainer({ id: 'a', image: 'nginx', updateKind: 'patch' })],
      triggers: [{ type: 'slack' }],
    });

    expect(statCard(state, 'stat-images')).toMatchObject({
      label: 'Images',
      value: '1',
      icon: 'images',
      color: 'var(--dd-primary)',
      colorMuted: 'var(--dd-primary-muted)',
      route: '/images',
      detail: '1 with updates',
    });
    expect(statCard(state, 'stat-triggers')).toMatchObject({
      label: 'Triggers',
      value: '1',
      icon: 'triggers',
      color: 'var(--dd-primary)',
      colorMuted: 'var(--dd-primary-muted)',
      route: '/triggers',
      detail: '0 actions · 1 notifications',
    });
  });
});

describe('useDashboardComputed security cards and percentages', () => {
  it.each([
    {
      name: 'issues present',
      containers: [makeContainer({ id: 'a', bouncer: 'blocked', securityScanState: 'scanned' })],
      color: 'var(--dd-danger)',
      colorMuted: 'var(--dd-danger-muted)',
      value: '1',
    },
    {
      name: 'scanned images without issues',
      containers: [
        makeContainer({
          id: 'a',
          securityScanState: 'scanned',
          securitySummary: summaryOf({}),
        }),
      ],
      color: 'var(--dd-success)',
      colorMuted: 'var(--dd-success-muted)',
      value: '0',
    },
    {
      name: 'nothing known',
      containers: [] as Container[],
      color: 'var(--dd-neutral)',
      colorMuted: 'var(--dd-neutral-muted)',
      value: '0',
    },
  ])('styles the security card for $name', ({ containers, color, colorMuted, value }) => {
    const card = statCard(createState({ containers }), 'stat-security');

    expect(card).toMatchObject({
      label: 'Security issues',
      value,
      icon: 'security',
      color,
      colorMuted,
      route: '/security',
    });
  });

  it('counts clean, issue and not-scanned images and turns them into percentages', () => {
    const state = createState({
      containers: [
        makeContainer({
          id: 'clean',
          image: 'clean-image',
          securityScanState: 'scanned',
          securitySummary: summaryOf({}),
        }),
        makeContainer({
          id: 'issue-a',
          image: 'issue-image-a',
          securityScanState: 'scanned',
          securitySummary: summaryOf({ critical: 1 }),
        }),
        makeContainer({
          id: 'issue-b',
          image: 'issue-image-b',
          bouncer: 'unsafe',
          securityScanState: 'scanned',
        }),
        makeContainer({
          id: 'unscanned',
          image: 'unscanned-image',
          securityScanState: 'not-scanned',
        }),
      ],
    });

    expect(state.securityCleanCount.value).toBe(1);
    expect(state.securityIssueCount.value).toBe(2);
    expect(state.securityNotScannedCount.value).toBe(1);
    expect(state.securityTotalCount.value).toBe(4);
    expect(state.securityCleanPercent.value).toBeCloseTo(25, 6);
    expect(state.securityIssuePercent.value).toBeCloseTo(50, 6);
    expect(state.securityNotScannedPercent.value).toBeCloseTo(25, 6);
  });

  it('adds up each severity across images', () => {
    const state = createState({
      containers: [
        makeContainer({
          id: 'a',
          image: 'image-a',
          securityScanState: 'scanned',
          securitySummary: summaryOf({ critical: 1, high: 2, medium: 3, low: 4 }),
        }),
        makeContainer({
          id: 'b',
          image: 'image-b',
          securityScanState: 'scanned',
          securitySummary: summaryOf({ critical: 10, high: 20, medium: 30, low: 40 }),
        }),
      ],
    });

    expect(state.securitySeverityTotals.value).toEqual({
      critical: 11,
      high: 22,
      medium: 33,
      low: 44,
    });
    expect(state.showSecuritySeverityBreakdown.value).toBe(true);
  });

  it.each(['critical', 'high', 'medium', 'low'] as const)(
    'shows the severity breakdown when only %s findings exist',
    (severity) => {
      const state = createState({
        containers: [
          makeContainer({
            id: 'a',
            securityScanState: 'scanned',
            securitySummary: summaryOf({ [severity]: 1 }),
          }),
        ],
      });

      expect(state.showSecuritySeverityBreakdown.value).toBe(true);
    },
  );

  it('hides the severity breakdown when no findings exist', () => {
    const state = createState({
      containers: [
        makeContainer({
          id: 'a',
          securityScanState: 'scanned',
          securitySummary: summaryOf({}),
        }),
      ],
    });

    expect(state.showSecuritySeverityBreakdown.value).toBe(false);
  });
});

describe('useDashboardComputed watcher and trigger cards', () => {
  it('reads the watcher detail text for healthy and degraded fleets', () => {
    const healthy = createState({ watchers: [{ name: 'local' }] });
    const degraded = createState({
      watchers: [
        { name: 'local' },
        { name: 'remote-a', agent: 'edge-a' },
        { name: 'remote-b', agent: 'edge-b' },
      ],
      agents: [
        { name: 'edge-a', connected: false },
        { name: 'edge-b', connected: true },
      ],
    });

    expect(statCard(healthy, 'stat-watchers')).toMatchObject({
      label: 'Watchers',
      value: '1',
      detail: 'All connected',
      color: 'var(--dd-success)',
      colorMuted: 'var(--dd-success-muted)',
    });
    expect(statCard(degraded, 'stat-watchers')).toMatchObject({
      value: '3',
      detail: '2 connected · 1 disconnected',
      color: 'var(--dd-danger)',
      colorMuted: 'var(--dd-danger-muted)',
    });
  });

  it('ignores watcher entries that are not objects when counting disconnected agents', () => {
    const state = createState({
      watchers: [null, 'agent-a', { name: 'remote', agent: 'edge-a' }],
      agents: [{ name: 'edge-a', connected: false }],
    });

    expect(statCard(state, 'stat-watchers').detail).toBe('2 connected · 1 disconnected');
  });

  it('counts action and notification triggers and ignores entries without a type', () => {
    const state = createState({
      triggers: [
        { type: 'docker' },
        { type: 'DockerCompose' },
        { type: 'command' },
        { type: 'portainer' },
        { type: 'slack' },
        { type: 5 },
        {},
        null,
        'docker',
      ],
    });

    const card = statCard(state, 'stat-triggers');

    expect(card.value).toBe('9');
    expect(card.detail).toBe('4 actions · 5 notifications');
  });
});

describe('useDashboardComputed maintenance countdown edge cases', () => {
  const now = Date.parse('2026-03-01T00:00:00.000Z');

  it('reports Opening soon when the next window starts exactly now', () => {
    const state = createState({
      watchers: [
        {
          name: 'docker-a',
          configuration: {
            maintenanceWindow: 'Sun 02:00-03:00 UTC',
            maintenanceNextWindow: new Date(now).toISOString(),
          },
        },
      ],
      maintenanceCountdownNow: now,
    });

    expect(state.maintenanceCountdownLabel.value).toBe('Opening soon');
  });

  it('ignores a next window that is not a string', () => {
    const state = createState({
      watchers: [
        {
          name: 'docker-a',
          configuration: { maintenanceWindow: 'Sun 02:00-03:00 UTC', maintenanceNextWindow: 2030 },
        },
      ],
      maintenanceCountdownNow: now,
    });

    expect(state.nextMaintenanceWindowByWatcher.value.size).toBe(0);
    expect(state.maintenanceCountdownLabel.value).toBe('Scheduled');
  });

  it('files watchers that are null or not plain objects under local', () => {
    const next = new Date(now + 40 * 60_000).toISOString();
    const state = createState({
      watchers: [{ name: 'docker-a' }],
      maintenanceCountdownNow: now,
    });
    const cached = state.maintenanceWindowWatchers.value;
    const namedFunction = function namedWatcher() {};
    cached.push(null as unknown as never, namedFunction as unknown as never);

    const mockedGetConfig = vi.mocked(getWatcherConfiguration);
    const originalImpl = mockedGetConfig.getMockImplementation()!;
    mockedGetConfig.mockImplementation((watcher: unknown) => {
      if (watcher === null || watcher === namedFunction) {
        return { maintenanceNextWindow: next } as ReturnType<typeof getWatcherConfiguration>;
      }
      return originalImpl(watcher);
    });

    try {
      const map = state.nextMaintenanceWindowByWatcher.value;

      expect([...map.keys()]).toEqual(['local']);
      expect(map.get('local')).toBe(Date.parse(next));
    } finally {
      mockedGetConfig.mockImplementation(originalImpl);
    }
  });
});

describe('useDashboardComputed recent update rows', () => {
  function rowFor(container: Container, operation?: Parameters<typeof seedOperation>[2]) {
    if (operation) {
      seedOperation(pinia, container, operation);
    }
    const state = createState({ containers: [container] });
    return state.recentUpdates.value[0];
  }

  it('carries the update kind, running flag and blocked flag onto the row', () => {
    const running = rowFor(
      makeContainer({ id: 'r', newTag: '2.0.0', updateKind: 'major', status: 'running' }),
    );
    const stopped = rowFor(
      makeContainer({ id: 's', newTag: '2.0.0', updateKind: 'minor', status: 'stopped' }),
    );
    const blocked = rowFor(
      makeContainer({ id: 'b', newTag: '2.0.0', updateKind: 'patch', bouncer: 'blocked' }),
    );
    const unsafe = rowFor(
      makeContainer({ id: 'u', newTag: '2.0.0', updateKind: 'digest', bouncer: 'unsafe' }),
    );
    const noKind = rowFor(makeContainer({ id: 'n', newTag: '2.0.0', updateKind: undefined }));

    expect(running).toMatchObject({ updateKind: 'major', running: true, blocked: false });
    expect(stopped).toMatchObject({ updateKind: 'minor', running: false, blocked: false });
    expect(blocked).toMatchObject({ updateKind: 'patch', blocked: true });
    expect(unsafe).toMatchObject({ updateKind: 'digest', blocked: false });
    expect(noKind.updateKind).toBeNull();
  });

  it('adds queue details only when the batch, position and total are all present and in range', () => {
    // applyOperationChanged keeps each queue field as the event sent it, so incomplete and
    // out-of-range combinations reach the dashboard (seeding from the container list drops them).
    const queued = (
      id: string,
      fields: Partial<Parameters<typeof store.applyOperationChanged>[0]>,
    ) => {
      const container = makeContainer({ id, newTag: '2.0.0', updateKind: 'minor' });
      store.applyOperationChanged({
        operationId: `op-${id}`,
        containerId: id,
        containerName: container.name,
        status: 'queued',
        ...fields,
      });
      return createState({ containers: [container] }).recentUpdates.value[0];
    };
    const store = useOperationStore(pinia);

    const inRange = queued('q1', { batchId: 'batch-1', queuePosition: 1, queueTotal: 3 });
    const last = queued('q2', { batchId: 'batch-1', queuePosition: 3, queueTotal: 3 });
    const beyond = queued('q3', { batchId: 'batch-1', queuePosition: 4, queueTotal: 3 });
    const noBatch = queued('q4', { queuePosition: 1, queueTotal: 3 });
    const noTotal = queued('q5', { batchId: 'batch-1', queuePosition: 1 });
    const noPosition = queued('q6', { batchId: 'batch-1', queueTotal: 3 });
    const batchOnly = queued('q7', { batchId: 'batch-1' });
    const positionOnly = queued('q8', { queuePosition: 1 });
    const totalOnly = queued('q9', { queueTotal: 3 });

    expect(inRange).toMatchObject({ batchId: 'batch-1', queuePosition: 1, queueTotal: 3 });
    expect(last).toMatchObject({ batchId: 'batch-1', queuePosition: 3, queueTotal: 3 });
    for (const row of [beyond, noBatch, noTotal, noPosition, batchOnly, positionOnly, totalOnly]) {
      expect(Object.hasOwn(row, 'batchId')).toBe(false);
      expect(Object.hasOwn(row, 'queuePosition')).toBe(false);
      expect(Object.hasOwn(row, 'queueTotal')).toBe(false);
    }
  });

  it('rebuilds name counts only when the containers array changes', () => {
    // Count only the name reads made while tallying duplicate names, so reads from other
    // code paths (the operation store lookup) do not matter.
    const nameReads = { count: 0 };
    const idle = makeContainer({ id: 'idle', name: 'idle' });
    Object.defineProperty(idle, 'name', {
      configurable: true,
      enumerable: true,
      get() {
        if (new Error().stack?.includes('buildContainerNameCounts')) {
          nameReads.count += 1;
        }
        return 'idle';
      },
    });
    const containers = ref<Container[]>([
      idle,
      makeContainer({ id: 'pending', name: 'pending', newTag: '2.0.0', updateKind: 'minor' }),
    ]);
    const recentStatusByContainer = ref<Record<string, RecentAuditStatus>>({});
    const state = useDashboardComputed({
      agents: ref([]),
      approvalPendingCount: ref(0),
      containerSummary: ref(null),
      containers,
      hidePinned: ref(false),
      maintenanceCountdownNow: ref(0),
      recentStatusByContainer,
      recentStatusByIdentity: ref({}),
      registries: ref([]),
      serverInfo: ref(null),
      watchers: ref([]),
    });

    expect(state.recentUpdates.value).toHaveLength(1);
    const readsAfterFirstRun = nameReads.count;
    expect(readsAfterFirstRun).toBeGreaterThan(0);

    recentStatusByContainer.value = { pending: 'updated' };

    expect(state.recentUpdates.value[0].status).toBe('updated');
    expect(nameReads.count).toBe(readsAfterFirstRun);
  });
});

describe('useDashboardComputed vulnerability ordering', () => {
  it('orders by the sum of all four severities', () => {
    const withSummary = (id: string, counts: Parameters<typeof summaryOf>[0]) =>
      makeContainer({ id, name: id, bouncer: 'unsafe', securitySummary: summaryOf(counts) });
    const state = createState({
      containers: [
        withSummary('critical-one', { critical: 1 }),
        withSummary('high-two', { high: 2 }),
        withSummary('medium-three', { medium: 3 }),
        withSummary('low-five', { low: 5 }),
      ],
    });

    expect(state.vulnerabilities.value.map((row) => row.id)).toEqual([
      'low-five',
      'medium-three',
      'high-two',
      'critical-one',
    ]);
  });

  it.each([
    ['critical first in the input', ['crit', 'high']],
    ['critical last in the input', ['high', 'crit']],
  ])('breaks equal totals by critical count when %s', (_label, order) => {
    const byId: Record<string, Container> = {
      crit: makeContainer({
        id: 'crit',
        name: 'crit',
        bouncer: 'unsafe',
        securitySummary: summaryOf({ critical: 2, low: 1 }),
      }),
      high: makeContainer({
        id: 'high',
        name: 'high',
        bouncer: 'unsafe',
        securitySummary: summaryOf({ high: 2, medium: 1 }),
      }),
    };
    const state = createState({ containers: order.map((id) => byId[id]) });

    expect(state.vulnerabilities.value.map((row) => row.id)).toEqual(['crit', 'high']);
  });

  it('breaks equal totals between containers that both have critical findings', () => {
    const state = createState({
      containers: [
        makeContainer({
          id: 'two-critical',
          name: 'two-critical',
          bouncer: 'unsafe',
          securitySummary: summaryOf({ critical: 2, low: 1 }),
        }),
        makeContainer({
          id: 'one-critical',
          name: 'one-critical',
          bouncer: 'unsafe',
          securitySummary: summaryOf({ critical: 1, high: 1, low: 1 }),
        }),
      ],
    });

    expect(state.vulnerabilities.value.map((row) => row.id)).toEqual([
      'two-critical',
      'one-critical',
    ]);
  });

  it('maps blocked containers to critical rows and unsafe ones to high rows', () => {
    const state = createState({
      containers: [
        makeContainer({ id: 'b', name: 'blocked-one', image: 'img-b', bouncer: 'blocked' }),
        makeContainer({ id: 'u', name: 'unsafe-one', image: 'img-u', bouncer: 'unsafe' }),
      ],
    });

    expect(state.vulnerabilities.value).toEqual([
      { id: 'blocked-one', severity: 'CRITICAL', package: 'img-b', image: 'blocked-one' },
      { id: 'unsafe-one', severity: 'HIGH', package: 'img-u', image: 'unsafe-one' },
    ]);
  });
});

describe('useDashboardComputed server rows', () => {
  it('counts a stopped first container as not running', () => {
    const state = createState({
      watchers: [{ name: 'local' }],
      containers: [
        makeContainer({ id: 'a', status: 'stopped' }),
        makeContainer({ id: 'b', status: 'running' }),
        makeContainer({ id: 'c', server: 'edge', status: 'stopped' }),
      ],
      agents: [{ name: 'edge', connected: true }],
    });

    expect(state.servers.value.map((row) => [row.name, row.containers])).toEqual([
      ['Local', { running: 1, total: 2 }],
      ['edge', { running: 0, total: 1 }],
    ]);
  });

  it('leaves the agent host undefined when the host is missing or not a string', () => {
    const state = createState({
      agents: [
        { name: 'no-host', connected: true },
        { name: 'numeric-host', connected: true, host: 12 as unknown as string },
      ],
    });

    expect(state.servers.value.map((row) => row.host)).toEqual([undefined, undefined]);
  });

  it.each([
    ['not a number', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
  ])('keeps the bare agent host when the port is %s', (_label, port) => {
    const state = createState({
      agents: [{ name: 'edge', connected: true, host: 'edge.local', port }],
    });

    expect(state.servers.value[0].host).toBe('edge.local');
  });

  it('names a watcher without a string name Local', () => {
    const state = createState({ watchers: [{ name: 5 }, { configuration: {} }] });

    expect(state.servers.value.map((row) => row.name)).toEqual(['Local', 'Local']);
  });

  it('capitalises other watcher names', () => {
    const state = createState({ watchers: [{ name: 'remote' }] });

    expect(state.servers.value[0].name).toBe('Remote');
  });

  it('builds the watcher host from the socket, or else the host, port and protocol', () => {
    const configs: Record<string, Record<string, unknown>> = {
      socket: { socket: '/run/docker.sock' },
      emptySocket: { socket: '', host: 'empty-socket.local' },
      numericSocket: { socket: 5, host: 'numeric-socket.local' },
      withPort: { host: 'plain.local', port: 2375 },
      withProtocol: { host: 'secure.local', port: 2376, protocol: 'https' },
      stringPort: { host: 'string-port.local', port: '2375' },
      badProtocol: { host: 'bad-protocol.local', port: 2375, protocol: 5 },
      bareHost: { host: 'bare.local' },
      numericHost: { host: 5 },
      nothing: {},
    };
    const mockedGetConfig = vi.mocked(getWatcherConfiguration);
    const originalImpl = mockedGetConfig.getMockImplementation()!;
    mockedGetConfig.mockImplementation((watcher: unknown) => {
      const key = (watcher as { name?: string } | null)?.name;
      if (key && key in configs) {
        return configs[key] as ReturnType<typeof getWatcherConfiguration>;
      }
      return originalImpl(watcher);
    });

    try {
      const state = createState({
        watchers: Object.keys(configs).map((name) => ({ name })),
      });

      expect(state.servers.value.map((row) => row.host)).toEqual([
        'unix:///run/docker.sock',
        'empty-socket.local',
        'numeric-socket.local',
        'http://plain.local:2375',
        'https://secure.local:2376',
        'string-port.local',
        'http://bad-protocol.local:2375',
        'bare.local',
        'unix:///var/run/docker.sock',
        'unix:///var/run/docker.sock',
      ]);
    } finally {
      mockedGetConfig.mockImplementation(originalImpl);
    }
  });

  it('names agents without a usable name unknown-agent', () => {
    const state = createState({
      agents: [
        { name: '', connected: true },
        { name: undefined as unknown as string, connected: false },
      ],
    });

    expect(state.servers.value.map((row) => row.name)).toEqual(['unknown-agent', 'unknown-agent']);
  });
});
