/**
 * Mutation-killing tests for `approval.ts`. Each case pins a branch the behavioural suite in
 * `approval.test.ts` left unobserved.
 */
import type { ActionPolicyTrigger } from './action-policy.js';
import {
  type ApprovalRecord,
  chooseApprovalCandidate,
  isApprovalDeferred,
  isAutoDispatchable,
} from './approval.js';
import type { Container } from './container.js';

vi.mock('../agent/manager.js', () => ({
  getAgent: vi.fn(() => undefined),
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

function createDockerTrigger(id: string, auto: 'all' | 'none'): ActionPolicyTrigger {
  return {
    type: 'docker',
    configuration: { auto },
    getId: () => id,
  } as unknown as ActionPolicyTrigger;
}

function createContainer(overrides: Partial<Container> = {}): Container {
  return {
    id: 'container-1',
    name: 'nginx',
    displayName: 'nginx',
    displayIcon: 'icon',
    status: 'running',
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
    updateAvailable: true,
    updateKind: {
      kind: 'tag',
      localValue: '1.2.3',
      remoteValue: '1.2.4',
      semverDiff: 'patch',
    },
    ...overrides,
  } as Container;
}

describe('isAutoDispatchable', () => {
  test('looks past a manual-resolving trigger to a later auto one', () => {
    const triggers = {
      'docker.manual': createDockerTrigger('docker.manual', 'none'),
      'docker.auto': createDockerTrigger('docker.auto', 'all'),
    };

    expect(isAutoDispatchable(createContainer(), triggers, 'auto')).toBe(true);
  });
});

describe('chooseApprovalCandidate', () => {
  test('returns a container without per-type candidates untouched, without resolving a trigger', () => {
    const container = createContainer({ result: { tag: '1.2.4' } });
    const ownKeys = vi.fn(() => [] as string[]);
    const triggers = new Proxy({}, { ownKeys }) as Record<string, ActionPolicyTrigger>;

    expect(chooseApprovalCandidate(container, triggers)).toBe(container);
    expect(ownKeys).not.toHaveBeenCalled();
  });

  test('returns a container with no result untouched', () => {
    const container = createContainer({ result: undefined });

    expect(chooseApprovalCandidate(container, undefined)).toBe(container);
  });

  test('resolves the trigger when per-type candidates exist', () => {
    const container = createContainer({
      result: { tag: '1.2.4', updateCandidates: { minor: { tag: '1.3.0' } } },
    } as Partial<Container>);
    const ownKeys = vi.fn(() => [] as string[]);
    const triggers = new Proxy({}, { ownKeys }) as Record<string, ActionPolicyTrigger>;

    expect(chooseApprovalCandidate(container, triggers)).toBe(container);
    expect(ownKeys).toHaveBeenCalled();
  });

  test('tolerates per-type candidates with no resolvable trigger', () => {
    const container = createContainer({
      result: { tag: '1.2.4', updateCandidates: { minor: { tag: '1.3.0' } } },
    } as Partial<Container>);

    expect(chooseApprovalCandidate(container, undefined)).toBe(container);
    expect(chooseApprovalCandidate(container, {})).toBe(container);
  });
});

describe('isApprovalDeferred', () => {
  const nowMs = Date.parse('2026-01-01T00:00:00.000Z');

  test('a pending record is never deferred, whatever its deferredUntil says', () => {
    const record = {
      decision: 'pending',
      deferredUntil: '2999-01-01T00:00:00.000Z',
    } as unknown as ApprovalRecord;

    expect(isApprovalDeferred(record, nowMs)).toBe(false);
  });

  test('a deferral expiring exactly now has expired', () => {
    const record = {
      decision: 'deferred',
      deferredUntil: new Date(nowMs).toISOString(),
    } as unknown as ApprovalRecord;

    expect(isApprovalDeferred(record, nowMs)).toBe(false);
    expect(isApprovalDeferred(record, nowMs - 1)).toBe(true);
  });
});
