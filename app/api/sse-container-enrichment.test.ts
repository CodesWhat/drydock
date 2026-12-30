var {
  mockGetState,
  mockGetActiveOperationByContainerId,
  mockGetActiveOperationByContainerIdentity,
  mockGetAgent,
  mockGetUpdateMode,
} = vi.hoisted(() => {
  return {
    mockGetState: vi.fn(() => ({ trigger: {}, watcher: {} })),
    mockGetActiveOperationByContainerId: vi.fn(() => undefined),
    mockGetActiveOperationByContainerIdentity: vi.fn(() => undefined),
    mockGetAgent: vi.fn(() => undefined),
    mockGetUpdateMode: vi.fn(() => 'auto' as 'notify' | 'manual' | 'auto'),
  };
});

const { mockGetNotificationRule } = vi.hoisted(() => ({
  mockGetNotificationRule: vi.fn(() => ({ enabled: true })),
}));

vi.mock('../store/notification.js', () => ({
  getNotificationRule: mockGetNotificationRule,
}));

vi.mock('../store/settings.js', () => ({
  getUpdateMode: mockGetUpdateMode,
}));

vi.mock('../registry/index.js', () => ({
  getState: mockGetState,
}));

vi.mock('../agent/manager.js', () => ({
  getAgent: mockGetAgent,
}));

vi.mock('../store/update-operation.js', () => ({
  getActiveOperationByContainerId: mockGetActiveOperationByContainerId,
  getActiveOperationByContainerIdentity: mockGetActiveOperationByContainerIdentity,
}));

import { ddEnvVars } from '../configuration/index.js';
import { resetImagePreloads, setImagePreload } from '../updates/image-preload-state.js';
import { toApiContainer } from './container/shared.js';
import { enrichContainerLifecyclePayloadWithEligibility } from './sse-container-enrichment.js';

describe('enrichContainerLifecyclePayloadWithEligibility', () => {
  beforeEach(() => {
    mockGetState.mockClear();
    mockGetActiveOperationByContainerId.mockClear();
    mockGetActiveOperationByContainerIdentity.mockClear();
    mockGetAgent.mockClear();
    mockGetState.mockReturnValue({ trigger: {}, watcher: {} });
    mockGetActiveOperationByContainerId.mockReturnValue(undefined);
    mockGetActiveOperationByContainerIdentity.mockReturnValue(undefined);
    mockGetAgent.mockReturnValue(undefined);
    mockGetUpdateMode.mockReturnValue('auto');
    mockGetNotificationRule.mockReturnValue({ enabled: true });
  });

  describe('effective auto-rollback', () => {
    afterEach(() => {
      delete ddEnvVars.DD_ROLLBACK_AUTO;
    });

    test.each([
      ['no label, global on', {}, 'true', true],
      ['no label, global off', {}, 'false', false],
      ['label false beats global on', { 'dd.rollback.auto': 'false' }, 'true', false],
      ['label true beats global off', { 'dd.rollback.auto': 'true' }, 'false', true],
    ])('%s', (_name, labels, globalDefault, expected) => {
      ddEnvVars.DD_ROLLBACK_AUTO = globalDefault;
      const result = enrichContainerLifecyclePayloadWithEligibility({
        id: 'c1',
        name: 'mysql',
        labels,
      } as any) as any;
      expect(result.effectiveRollback.auto).toBe(expected);
    });

    test('resolves window and interval from labels, then the global defaults', () => {
      ddEnvVars.DD_ROLLBACK_WINDOW = '120000';
      ddEnvVars.DD_ROLLBACK_INTERVAL = '5000';
      const result = enrichContainerLifecyclePayloadWithEligibility({
        id: 'c1',
        name: 'mysql',
        labels: { 'dd.rollback.interval': '2000' },
      } as any) as any;
      delete ddEnvVars.DD_ROLLBACK_WINDOW;
      delete ddEnvVars.DD_ROLLBACK_INTERVAL;
      expect(result.effectiveRollback).toEqual({ auto: false, window: 120000, interval: 2000 });
    });
  });

  describe('update mode reflection', () => {
    const updatePayload = (overrides: Record<string, unknown> = {}) =>
      ({
        id: 'c1',
        name: 'mysql',
        image: { tag: { value: '9.6.0' } },
        result: { tag: '9.7.0' },
        ...overrides,
      }) as any;

    test('carries the global update mode on the eligibility', () => {
      mockGetUpdateMode.mockReturnValue('manual');
      const result = enrichContainerLifecyclePayloadWithEligibility(updatePayload()) as any;
      expect(result.updateEligibility.updateMode).toEqual({ value: 'manual', source: 'global' });
    });

    test('names the group when its policy is stricter than the global mode', () => {
      const result = enrichContainerLifecyclePayloadWithEligibility(
        updatePayload({
          groupPolicy: {
            id: 'policy-1',
            group: 'payments',
            revision: 1,
            updatePolicy: {},
            actions: { updateMode: 'manual' },
          },
        }),
      ) as any;
      expect(result.updateEligibility.updateMode).toEqual({
        value: 'manual',
        source: 'group',
        group: 'payments',
      });
    });
  });

  describe('update-available rule reflection', () => {
    const payload = {
      id: 'c1',
      name: 'mysql',
      watcher: 'local',
      image: { name: 'mysql', tag: { value: '9.6.0' } },
      result: { tag: '9.7.0' },
    } as any;
    const autoTrigger = {
      type: 'docker',
      agent: undefined,
      configuration: { threshold: 'all' },
      getId: () => 'docker.update',
    };

    test('notification preferences do not block automatic actions in SSE', () => {
      mockGetState.mockReturnValue({
        trigger: { 'docker.update': autoTrigger },
        watcher: {},
      } as any);
      mockGetNotificationRule.mockReturnValue({ enabled: false });

      const result = enrichContainerLifecyclePayloadWithEligibility(payload) as any;

      expect(result.updateEligibility.blockers).toEqual([]);
    });

    test('adds nothing while the rule is on', () => {
      mockGetState.mockReturnValue({
        trigger: { 'docker.update': autoTrigger },
        watcher: {},
      } as any);

      const result = enrichContainerLifecyclePayloadWithEligibility(payload) as any;

      expect(result.updateEligibility.blockers).toEqual([]);
    });
  });

  describe('malformed payload guard', () => {
    test('returns null unchanged', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(enrichContainerLifecyclePayloadWithEligibility(null as any)).toBeNull();
    });

    test('returns undefined unchanged', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(enrichContainerLifecyclePayloadWithEligibility(undefined as any)).toBeUndefined();
    });

    test('returns payload unchanged when id field is missing', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const payload = { name: 'my-container' } as any;
      expect(enrichContainerLifecyclePayloadWithEligibility(payload)).toBe(payload);
    });

    test('returns payload unchanged when id is not a string', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const payload = { id: 123, name: 'my-container' } as any;
      expect(enrichContainerLifecyclePayloadWithEligibility(payload)).toBe(payload);
    });
  });

  describe('happy path', () => {
    test('attaches updateEligibility with no-update-available when container has no raw update', () => {
      // A minimal container with id+name but no image/result — hasRawTagOrDigestUpdate returns
      // false, so computeUpdateEligibility short-circuits with no-update-available.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const payload = { id: 'c1', name: 'my-container' } as any;
      const result = enrichContainerLifecyclePayloadWithEligibility(payload);

      expect(result).not.toBe(payload);
      expect(result).toMatchObject({
        id: 'c1',
        name: 'my-container',
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const enriched = result as any;
      expect(enriched.updateEligibility).toBeDefined();
      expect(enriched.updateEligibility.eligible).toBe(false);
      expect(enriched.updateEligibility.blockers).toHaveLength(1);
      expect(enriched.updateEligibility.blockers[0].reason).toBe('no-update-available');
      expect(typeof enriched.updateEligibility.evaluatedAt).toBe('string');
    });

    test('preserves all original payload fields alongside updateEligibility', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const payload = { id: 'c2', name: 'redis', status: 'running', extra: 42 } as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility(payload) as any;

      expect(result.id).toBe('c2');
      expect(result.name).toBe('redis');
      expect(result.status).toBe('running');
      expect(result.extra).toBe(42);
      expect(result.updateEligibility).toBeDefined();
    });
  });

  describe('projected payload', () => {
    test('names the Drydock override in the eligibility message', () => {
      mockGetState.mockReturnValue({
        trigger: {
          'docker.update': {
            type: 'docker',
            configuration: { auto: 'oninclude', threshold: 'all' },
            getId: () => 'docker.update',
          },
        },
        watcher: {},
      } as never);
      const projected = toApiContainer({
        id: 'c1',
        name: 'web',
        watcher: 'local',
        image: {
          registry: { name: 'hub', url: 'docker.io' },
          name: 'library/nginx',
          tag: { value: '1.0.0', semver: true },
          digest: { watch: false },
        },
        result: { tag: '1.1.0' },
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0', semverDiff: 'minor' },
        actionTriggerInclude: 'other.trigger',
        labelOwned: {
          v: 1,
          declared: {},
          declaredSources: {},
          sources: { actionTriggerInclude: 'override' },
        },
      }) as any;

      const result = enrichContainerLifecyclePayloadWithEligibility(projected) as any;

      expect(
        result.updateEligibility.blockers.find((b: any) => b.reason === 'trigger-not-included')
          ?.message,
      ).toBe("Trigger not matched by the Drydock override of dd.action.include='other.trigger'.");
    });
  });

  describe('error resilience', () => {
    test('returns original payload when computeUpdateEligibility throws', async () => {
      // Force registry.getState to throw so buildEligibilityContext propagates an error
      mockGetState.mockImplementation(() => {
        throw new Error('registry exploded');
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const payload = { id: 'c3', name: 'broken' } as any;
      const result = enrichContainerLifecyclePayloadWithEligibility(payload);

      // Must return the original object, not throw
      expect(result).toBe(payload);
    });
  });

  describe('active operation lookup', () => {
    // Fixture with differing local/remote tags so hasRawTagOrDigestUpdate returns true,
    // allowing computeUpdateEligibility to proceed past the short-circuit and invoke
    // getActiveOperation.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updatePayload = (): any => ({
      id: 'c1',
      name: 'mysql',
      image: { tag: { value: '9.6.0' } },
      result: { tag: '9.7.0' },
    });

    test('reports a closed maintenance window from the owning watcher', () => {
      mockGetState.mockReturnValueOnce({
        trigger: {},
        watcher: {
          'docker.local': { isMaintenanceWindowOpen: vi.fn().mockReturnValue(false) },
        },
      });

      const result = enrichContainerLifecyclePayloadWithEligibility({
        ...updatePayload(),
        watcher: 'local',
      }) as any;

      expect(
        result.updateEligibility.blockers.some(
          (blocker: { reason: string }) => blocker.reason === 'maintenance-window-closed',
        ),
      ).toBe(true);
    });

    test('fails open when the watcher does not expose maintenance-window state', () => {
      mockGetState.mockReturnValueOnce({
        trigger: {},
        watcher: { 'docker.local': {} },
      });

      const result = enrichContainerLifecyclePayloadWithEligibility({
        ...updatePayload(),
        watcher: 'local',
      }) as any;

      expect(
        result.updateEligibility.blockers.some(
          (blocker: { reason: string }) => blocker.reason === 'maintenance-window-closed',
        ),
      ).toBe(false);
    });

    test('reports masked maintenance-window state from a remote agent watcher', () => {
      mockGetState.mockReturnValueOnce({
        trigger: {},
        watcher: {
          'edge.docker.local': { configuration: { maintenancewindowopen: false } },
        },
      });

      const result = enrichContainerLifecyclePayloadWithEligibility({
        ...updatePayload(),
        agent: 'edge',
        watcher: 'local',
      }) as any;

      expect(
        result.updateEligibility.blockers.some(
          (blocker: { reason: string }) => blocker.reason === 'maintenance-window-closed',
        ),
      ).toBe(true);
    });

    test('byId returns valid in-progress operation → active-operation blocker added', () => {
      mockGetActiveOperationByContainerId.mockReturnValueOnce({
        id: 'op-1',
        status: 'in-progress',
        updatedAt: '2026-04-26T00:00:00Z',
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility(updatePayload()) as any;

      expect(
        result.updateEligibility.blockers.some(
          (b: { reason: string }) => b.reason === 'active-operation',
        ),
      ).toBe(true);
      // byIdentity must NOT have been called because byId was truthy
      expect(mockGetActiveOperationByContainerIdentity).not.toHaveBeenCalled();
    });

    test('byId returns undefined, byIdentity returns valid queued operation → active-operation blocker added', () => {
      mockGetActiveOperationByContainerId.mockReturnValueOnce(undefined);
      mockGetActiveOperationByContainerIdentity.mockReturnValueOnce({
        id: 'op-2',
        status: 'queued',
        updatedAt: '2026-04-26T00:00:00Z',
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility(updatePayload()) as any;

      expect(
        result.updateEligibility.blockers.some(
          (b: { reason: string }) => b.reason === 'active-operation',
        ),
      ).toBe(true);
    });

    test('byIdentity operation with another container id is ignored', () => {
      mockGetActiveOperationByContainerId.mockReturnValueOnce(undefined);
      // The scoped call now returns undefined for cross-agent ops.
      mockGetActiveOperationByContainerIdentity.mockReturnValueOnce(undefined);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility(updatePayload()) as any;

      expect(
        result.updateEligibility.blockers.some(
          (b: { reason: string }) => b.reason === 'active-operation',
        ),
      ).toBe(false);
    });

    test('byIdentity operation from a different agent is not used for enrichment', () => {
      // The scoped getActiveOperationByContainerIdentity returns undefined because the
      // op belongs to agent-B while the payload container belongs to agent-A.
      // Use updatePayload() (no watcher) so isSelfUpdateAvailable does not throw.
      mockGetActiveOperationByContainerId.mockReturnValueOnce(undefined);
      mockGetActiveOperationByContainerIdentity.mockReturnValueOnce(undefined);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility(updatePayload()) as any;

      // No active-operation blocker because the scoped byIdentity call returned undefined.
      expect(result.updateEligibility).toBeDefined();
      expect(
        result.updateEligibility.blockers.some(
          (b: { reason: string }) => b.reason === 'active-operation',
        ),
      ).toBe(false);
    });

    test('both byId and byIdentity return undefined → no active-operation blocker', () => {
      mockGetActiveOperationByContainerId.mockReturnValueOnce(undefined);
      mockGetActiveOperationByContainerIdentity.mockReturnValueOnce(undefined);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility(updatePayload()) as any;

      expect(
        result.updateEligibility.blockers.some(
          (b: { reason: string }) => b.reason === 'active-operation',
        ),
      ).toBe(false);
    });

    test('byId returns a non-object (string) → falls through typeof guard → no active-operation blocker', () => {
      mockGetActiveOperationByContainerId.mockReturnValueOnce('not-an-object');

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility(updatePayload()) as any;

      expect(
        result.updateEligibility.blockers.some(
          (b: { reason: string }) => b.reason === 'active-operation',
        ),
      ).toBe(false);
    });

    test('operation has invalid id (not a string) → no active-operation blocker', () => {
      mockGetActiveOperationByContainerId.mockReturnValueOnce({ id: 42, status: 'queued' });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility(updatePayload()) as any;

      expect(
        result.updateEligibility.blockers.some(
          (b: { reason: string }) => b.reason === 'active-operation',
        ),
      ).toBe(false);
    });

    test('operation has invalid status (completed) → no active-operation blocker', () => {
      mockGetActiveOperationByContainerId.mockReturnValueOnce({
        id: 'op-3',
        status: 'completed',
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility(updatePayload()) as any;

      expect(
        result.updateEligibility.blockers.some(
          (b: { reason: string }) => b.reason === 'active-operation',
        ),
      ).toBe(false);
    });

    test('operation has no updatedAt → blocker still attached, updatedAt absent', () => {
      mockGetActiveOperationByContainerId.mockReturnValueOnce({
        id: 'op-4',
        status: 'in-progress',
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility(updatePayload()) as any;

      expect(
        result.updateEligibility.blockers.some(
          (b: { reason: string }) => b.reason === 'active-operation',
        ),
      ).toBe(true);
    });

    test('operation has non-string updatedAt (number) → blocker still attached, updatedAt falls through to undefined', () => {
      mockGetActiveOperationByContainerId.mockReturnValueOnce({
        id: 'op-5',
        status: 'in-progress',
        updatedAt: 123,
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility(updatePayload()) as any;

      expect(
        result.updateEligibility.blockers.some(
          (b: { reason: string }) => b.reason === 'active-operation',
        ),
      ).toBe(true);
    });
  });

  describe('agent-mismatch severity during registration window (#605)', () => {
    function mismatchedDockerTrigger() {
      return {
        type: 'docker',
        agent: 'agent-a',
        configuration: { threshold: 'all' },
        getId: () => 'docker.update',
        isTriggerIncluded: () => true,
        isTriggerExcluded: () => false,
      };
    }

    const updatePayload = (): any => ({
      id: 'c1',
      name: 'mysql',
      image: { tag: { value: '9.6.0' } },
      result: { tag: '9.7.0' },
    });

    test('downgrades to soft when the container agent is still completing registration', () => {
      mockGetState.mockReturnValueOnce({
        trigger: { 'docker.update': mismatchedDockerTrigger() },
        watcher: {},
      });
      mockGetAgent.mockReturnValueOnce({ isRegisteringComponents: true });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility({
        ...updatePayload(),
        agent: 'agent-b',
      }) as any;

      const blocker = result.updateEligibility.blockers.find(
        (b: { reason: string }) => b.reason === 'agent-mismatch',
      );
      expect(blocker).toBeDefined();
      expect(blocker.severity).toBe('soft');
      expect(mockGetAgent).toHaveBeenCalledWith('agent-b');
    });

    test('stays hard when the agent is not pending registration', () => {
      mockGetState.mockReturnValueOnce({
        trigger: { 'docker.update': mismatchedDockerTrigger() },
        watcher: {},
      });
      mockGetAgent.mockReturnValueOnce(undefined);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility({
        ...updatePayload(),
        agent: 'agent-b',
      }) as any;

      const blocker = result.updateEligibility.blockers.find(
        (b: { reason: string }) => b.reason === 'agent-mismatch',
      );
      expect(blocker).toBeDefined();
      expect(blocker.severity).toBe('hard');
    });

    test('falls back to an empty agent name when the container has no agent', () => {
      mockGetState.mockReturnValueOnce({
        trigger: { 'docker.update': mismatchedDockerTrigger() },
        watcher: {},
      });
      mockGetAgent.mockReturnValueOnce(undefined);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = enrichContainerLifecyclePayloadWithEligibility(updatePayload()) as any;

      const blocker = result.updateEligibility.blockers.find(
        (b: { reason: string }) => b.reason === 'agent-mismatch',
      );
      expect(blocker).toBeDefined();
      expect(mockGetAgent).toHaveBeenCalledWith('');
    });
  });

  describe('image preload', () => {
    afterEach(() => {
      resetImagePreloads();
    });

    test('carries the preload state of the current candidate', () => {
      const payload = {
        id: 'c1',
        name: 'mysql',
        image: { tag: { value: '9.6.0' } },
        result: { tag: '9.7.0', digest: 'sha256:a' },
      } as any;
      expect(enrichContainerLifecyclePayloadWithEligibility(payload)).not.toHaveProperty(
        'imagePreload',
      );
      setImagePreload(payload, {
        status: 'pending',
        image: 'mysql@sha256:a',
        digest: 'sha256:a',
        candidate: 'sha256:a',
        host: 'local.local',
      });
      const result = enrichContainerLifecyclePayloadWithEligibility(payload) as any;
      expect(result.imagePreload).toEqual({
        status: 'pending',
        image: 'mysql@sha256:a',
        digest: 'sha256:a',
        updatedAt: expect.any(String),
      });
    });
  });
});
