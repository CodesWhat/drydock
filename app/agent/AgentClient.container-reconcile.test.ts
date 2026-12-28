/**
 * #831-follow-up regression coverage: every AgentClient container-reconcile entry point
 * used to call processAuthoritativeContainers() (insert/update) BEFORE pruneOldContainers()
 * (delete + stash) for the same batch. stashUpdatePolicyForReplacement() only runs from
 * inside deleteContainer({replacementExpected: true}), and insertContainer() consumes that
 * stash as its first action — so when a same-identity container arrives under a fresh id,
 * the insert ran before the stash existed, silently dropping the user's updatePolicy
 * (maturity mode/min-age) on every agent-owned recreate.
 *
 * This file deliberately does NOT mock ../store/container.js (unlike AgentClient.test.ts,
 * which mocks it wholesale and therefore cannot see this class of bug at all). It drives the
 * real store module against a real in-memory SQLite database (roadmap 7-STORE slice 8) so
 * the stash/restore contract in app/store/container.ts is actually exercised.
 */

import axios from 'axios';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Database } from '../store/db/driver.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';

vi.mock('axios');

const mockLogChild = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../log/index.js', () => ({
  default: { child: () => mockLogChild },
}));

// Real store/index.ts eagerly Joi-validates DD_STORE_* config and opens a real LokiJS
// database at import time. AgentClient.ts only reaches it lazily (via
// security/configured-sbom-storage.ts, itself only invoked when a container carries SBOM
// documents, which none of these fixtures do) but the import graph still loads the module,
// so it must be stubbed the same way AgentClient.test.ts stubs it.
vi.mock('../store/index.js', () => ({
  getConfiguration: vi.fn(() => ({ path: '/validated/store', file: 'dd.json' })),
}));

// One factory covering both AgentClient.ts's own event imports and the container
// lifecycle events the real store/container.js module emits on insert/update/delete.
vi.mock('../event/index.js', () => ({
  emitAgentConnected: vi.fn().mockResolvedValue(undefined),
  emitAgentDisconnected: vi.fn().mockResolvedValue(undefined),
  emitAgentStatsChanged: vi.fn().mockResolvedValue(undefined),
  emitBatchUpdateCompleted: vi.fn().mockResolvedValue(undefined),
  emitContainerReport: vi.fn().mockResolvedValue(undefined),
  emitContainerReports: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
  emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
  emitSecurityScanCycleComplete: vi.fn().mockResolvedValue(undefined),
  emitUpdateOperationChanged: vi.fn().mockResolvedValue(undefined),
  emitContainerAdded: vi.fn(),
  emitContainerUpdated: vi.fn(),
  emitContainerRemoved: vi.fn(),
  emitContainerHealthTransition: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../maturity/gate-watch.js', () => ({
  maybeEmitMaturityGateCleared: vi.fn().mockResolvedValue(false),
}));

const mockRegistryState = vi.hoisted(() => ({
  trigger: {},
  watcher: {} as Record<string, unknown>,
  registry: {} as Record<string, unknown>,
  authentication: {},
  agent: {},
}));
vi.mock('../registry/index.js', () => ({
  deregisterAgentComponents: vi.fn().mockResolvedValue(undefined),
  registerComponent: vi.fn().mockResolvedValue(undefined),
  getState: vi.fn(() => mockRegistryState),
}));

import * as storeContainer from '../store/container.js';
import { createContainerFixture } from '../test/helpers.js';
import { AgentClient } from './AgentClient.js';

const AGENT_NAME = 'agent1';
const WATCHER_NAME = 'docker';
const CONTAINER_NAME = 'nginx';
const MATURITY_POLICY = { maturityMode: 'mature', maturityMinAgeDays: 5 };

function seedOldContainerWithPolicy() {
  storeContainer.insertContainer(
    createContainerFixture({
      id: 'old-id',
      name: CONTAINER_NAME,
      watcher: WATCHER_NAME,
      agent: AGENT_NAME,
      updatePolicy: MATURITY_POLICY,
    }),
  );
}

function buildIncomingContainer(overrides: Record<string, unknown> = {}) {
  return createContainerFixture({
    id: 'new-id',
    name: CONTAINER_NAME,
    watcher: WATCHER_NAME,
    ...overrides,
  });
}

describe('AgentClient container-reconcile ordering (real store/container.js)', () => {
  let client: AgentClient;
  let db: Database;

  beforeEach(() => {
    vi.clearAllMocks();
    for (const watcherId of Object.keys(mockRegistryState.watcher)) {
      delete mockRegistryState.watcher[watcherId];
    }
    db = createMigratedMemoryDatabase();
    storeContainer.createCollections(db);
    storeContainer._resetContainerStoreStateForTests();
    vi.useFakeTimers();
    client = new AgentClient(AGENT_NAME, { host: 'localhost', port: 3001, secret: '' });
  });

  afterEach(() => {
    client.stop();
    vi.useRealTimers();
    db.close();
  });

  describe('_doHandshake() via handshake()', () => {
    test('retains updatePolicy when a same-identity container arrives under a new id', async () => {
      seedOldContainerWithPolicy();
      vi.mocked(axios.get)
        .mockResolvedValueOnce({ data: [buildIncomingContainer()] }) // /api/containers
        .mockResolvedValueOnce({ data: [] }) // /api/watchers
        .mockResolvedValueOnce({ data: [] }); // /api/triggers

      await client.handshake();

      expect(storeContainer.getContainer('old-id')).toBeUndefined();
      expect(storeContainer.getContainer('new-id')?.updatePolicy).toEqual(MATURITY_POLICY);
    });
  });

  describe('watch()', () => {
    test('requests release evidence only for controller-owned enabled policies without sending policy values', async () => {
      seedOldContainerWithPolicy();
      storeContainer.insertContainer(
        buildIncomingContainer({
          id: 'enabled',
          agent: AGENT_NAME,
          updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 },
        }),
      );
      storeContainer.insertContainer(
        buildIncomingContainer({
          id: 'disabled',
          name: 'disabled',
          agent: AGENT_NAME,
          updatePolicy: { maturityMode: 'all', maturitySkipReleases: 2 },
        }),
      );
      storeContainer.insertContainer(
        buildIncomingContainer({
          id: 'foreign',
          name: 'foreign',
          agent: 'another',
          updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 },
        }),
      );
      vi.mocked(axios.post).mockResolvedValue({ data: [] });
      await client.watch(WATCHER_NAME, WATCHER_NAME);
      expect(axios.post).toHaveBeenCalledWith(
        expect.any(String),
        { collectReleaseMaturityFor: ['enabled'] },
        expect.any(Object),
      );
    });

    test('requests evidence for a single enabled container without sending its policy', async () => {
      const container = buildIncomingContainer({
        agent: AGENT_NAME,
        updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 },
      });
      vi.mocked(axios.post).mockResolvedValue({ data: { container } });
      await client.watchContainer(WATCHER_NAME, WATCHER_NAME, container);
      expect(axios.post).toHaveBeenCalledWith(
        expect.any(String),
        { collectReleaseMaturity: true },
        expect.any(Object),
      );
    });

    test('retains updatePolicy when a same-identity container arrives under a new id', async () => {
      seedOldContainerWithPolicy();
      vi.mocked(axios.post).mockResolvedValueOnce({
        data: [{ container: buildIncomingContainer(), changed: true }],
      });

      await client.watch(WATCHER_NAME, WATCHER_NAME);

      expect(storeContainer.getContainer('old-id')).toBeUndefined();
      expect(storeContainer.getContainer('new-id')?.updatePolicy).toEqual(MATURITY_POLICY);
    });

    test('does not prune when the agent reports zero containers', async () => {
      // Prime hasConnectedOnce via a clean (zero-container) handshake, matching how
      // _doHandshake's own equivalent guard is exercised.
      vi.mocked(axios.get)
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      await client.handshake();

      seedOldContainerWithPolicy();
      vi.mocked(axios.post).mockResolvedValueOnce({ data: [] });

      await client.watch(WATCHER_NAME, WATCHER_NAME);

      expect(storeContainer.getContainer('old-id')).toBeDefined();
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('Watch returned 0 containers'),
      );
    });
  });

  describe('handleContainerSync()', () => {
    test('retains updatePolicy when a same-identity container arrives under a new id', async () => {
      seedOldContainerWithPolicy();

      await client.handleContainerSync([buildIncomingContainer()]);

      expect(storeContainer.getContainer('old-id')).toBeUndefined();
      expect(storeContainer.getContainer('new-id')?.updatePolicy).toEqual(MATURITY_POLICY);
    });

    // DR-115: a container genuinely missing from the report (no name match, so
    // pruneOldContainers does not flag it as a same-identity replacement) can still be the
    // same physical container moving to another agent, or back to the controller's own
    // watcher. That hand-off keeps the Docker id and changes everything else, so only
    // identityChangeExpected's id-keyed stash can carry the update policy across it.
    test('stashes the update policy of a genuinely removed container under its Docker id for the next identity that reports it', async () => {
      storeContainer.insertContainer(
        createContainerFixture({
          id: 'stale-id',
          name: 'redis',
          watcher: WATCHER_NAME,
          agent: AGENT_NAME,
          updatePolicy: MATURITY_POLICY,
        }),
      );

      await client.handleContainerSync([buildIncomingContainer()]);

      expect(storeContainer.getContainer('stale-id')).toBeUndefined();

      // Reappears under the same Docker id but a different identity: a different agent,
      // a different watcher name.
      const reingested = storeContainer.insertContainer(
        createContainerFixture({
          id: 'stale-id',
          name: 'redis',
          watcher: 'docker.other',
          agent: 'other-agent',
        }),
      );

      expect(reingested.updatePolicy).toEqual(MATURITY_POLICY);
    });
  });

  describe('handleWatcherSnapshotEvent() via handleEvent', () => {
    test('retains updatePolicy when a same-identity container arrives under a new id', async () => {
      seedOldContainerWithPolicy();

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: WATCHER_NAME, name: WATCHER_NAME },
        containers: [buildIncomingContainer()],
      });

      expect(storeContainer.getContainer('old-id')).toBeUndefined();
      expect(storeContainer.getContainer('new-id')?.updatePolicy).toEqual(MATURITY_POLICY);
    });

    test('does not prune when the agent reports zero containers', async () => {
      // Prime hasConnectedOnce via a clean (zero-container) handshake, matching how
      // _doHandshake's own equivalent guard is exercised.
      vi.mocked(axios.get)
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({ data: [] });
      await client.handshake();

      seedOldContainerWithPolicy();

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: WATCHER_NAME, name: WATCHER_NAME },
        containers: [],
      });

      expect(storeContainer.getContainer('old-id')).toBeDefined();
      expect(storeContainer.getContainer('old-id')?.updatePolicy).toEqual(MATURITY_POLICY);
      expect(mockLogChild.warn).toHaveBeenCalledWith(
        expect.stringContaining('Watcher snapshot returned 0 containers'),
      );
    });

    test('retains updatePolicy when the snapshot drops the old id before the replacement is reported (#1280)', async () => {
      seedOldContainerWithPolicy();
      storeContainer.insertContainer(
        createContainerFixture({
          id: 'bystander-id',
          name: 'bystander',
          watcher: WATCHER_NAME,
          agent: AGENT_NAME,
        }),
      );

      // The agent's discovery-settling delay can hide the recreated container from the
      // snapshot that already dropped its predecessor.
      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: WATCHER_NAME, name: WATCHER_NAME },
        containers: [buildIncomingContainer({ id: 'bystander-id', name: 'bystander' })],
      });
      expect(storeContainer.getContainer('old-id')).toBeUndefined();

      await client.handleEvent('dd:container-added', buildIncomingContainer());

      expect(storeContainer.getContainer('new-id')?.updatePolicy).toEqual(MATURITY_POLICY);
    });

    // #1280: the replacement reached the controller first and inherited the policy from its
    // still-stored predecessor. A snapshot that then lists it flags the predecessor's prune
    // as a replacement, but must not leave a stash for the next recreate to pick up.
    test('a snapshot listing an already-stored replacement leaves no stash behind (#1280)', async () => {
      seedOldContainerWithPolicy();
      await client.handleEvent('dd:container-added', buildIncomingContainer());
      expect(storeContainer.getContainer('new-id')?.updatePolicy).toEqual(MATURITY_POLICY);

      await client.handleEvent('dd:watcher-snapshot', {
        watcher: { type: WATCHER_NAME, name: WATCHER_NAME },
        containers: [buildIncomingContainer()],
      });

      expect(storeContainer.getContainer('old-id')).toBeUndefined();
      expect(storeContainer.getContainer('new-id')?.updatePolicy).toEqual(MATURITY_POLICY);
      expect(storeContainer._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
    });
  });

  // #1280: per-container SSE events. The agent forwards dd:container-removed as
  // `{ id }` only, and nothing orders it against the dd:container-added of the
  // container that replaces it.
  describe('dd:container-removed / dd:container-added via handleEvent (#1280)', () => {
    test('retains updatePolicy when the removal arrives before the replacement', async () => {
      seedOldContainerWithPolicy();

      await client.handleEvent('dd:container-removed', { id: 'old-id' });
      expect(storeContainer.getContainer('old-id')).toBeUndefined();
      await client.handleEvent('dd:container-added', buildIncomingContainer());

      expect(storeContainer.getContainer('new-id')?.updatePolicy).toEqual(MATURITY_POLICY);
      expect(storeContainer._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
    });

    test('retains updatePolicy when the replacement arrives as dd:container-updated for an unknown id', async () => {
      seedOldContainerWithPolicy();

      await client.handleEvent('dd:container-removed', { id: 'old-id' });
      await client.handleEvent('dd:container-updated', buildIncomingContainer());

      expect(storeContainer.getContainer('new-id')?.updatePolicy).toEqual(MATURITY_POLICY);
    });

    test('a cleared override stays cleared after a pruned container returns and leaves again', async () => {
      seedOldContainerWithPolicy();
      storeContainer.insertContainer(
        createContainerFixture({
          id: 'bystander-id',
          name: 'bystander',
          watcher: WATCHER_NAME,
          agent: AGENT_NAME,
        }),
      );
      const snapshotWithout = (...ids: string[]) =>
        client.handleEvent('dd:watcher-snapshot', {
          watcher: { type: WATCHER_NAME, name: WATCHER_NAME },
          containers: ids.map((id) =>
            buildIncomingContainer({ id, name: id === 'old-id' ? CONTAINER_NAME : 'bystander' }),
          ),
        });

      // Pruned by a snapshot that omits it: stashed under both identity and id keys.
      await snapshotWithout('bystander-id');
      expect(storeContainer._getUpdatePolicyRetentionCacheForTests().size).toBe(2);

      // Returns under the same id: policy restored, and neither stash key may survive.
      await client.handleEvent('dd:container-added', buildIncomingContainer({ id: 'old-id' }));
      expect(storeContainer.getContainer('old-id')?.updatePolicy).toEqual(MATURITY_POLICY);
      expect(storeContainer._getUpdatePolicyRetentionCacheForTests().size).toBe(0);

      // The user clears the override.
      const stored = storeContainer.getContainerRaw('old-id');
      storeContainer.updateContainer(
        { ...stored, updatePolicy: undefined, updatePolicyOverrides: {} },
        { authoritativeEmptyOverrides: true } as never,
      );
      expect(storeContainer.getContainer('old-id')?.updatePolicy).toBeUndefined();

      // Leaves and returns again: the cleared override must not be resurrected.
      await snapshotWithout('bystander-id');
      await client.handleEvent('dd:container-added', buildIncomingContainer({ id: 'old-id' }));
      expect(storeContainer.getContainer('old-id')?.updatePolicy).toBeUndefined();
    });

    test('retains updatePolicy when the replacement arrives before the removal', async () => {
      seedOldContainerWithPolicy();

      await client.handleEvent('dd:container-added', buildIncomingContainer());
      expect(storeContainer.getContainer('new-id')?.updatePolicy).toEqual(MATURITY_POLICY);
      await client.handleEvent('dd:container-removed', { id: 'old-id' });

      expect(storeContainer.getContainer('old-id')).toBeUndefined();
      expect(storeContainer.getContainer('new-id')?.updatePolicy).toEqual(MATURITY_POLICY);
      // The replacement already inherited it, so nothing is left behind to attach to a
      // later container of the same name.
      expect(storeContainer._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
    });

    test('retains updatePolicy when the predecessor row carries the rollback name (older agent snapshot)', async () => {
      storeContainer.insertContainer(
        createContainerFixture({
          id: 'old-id',
          name: `${CONTAINER_NAME}-old-1752019200000`,
          watcher: WATCHER_NAME,
          agent: AGENT_NAME,
          updatePolicy: MATURITY_POLICY,
        }),
      );

      await client.handleEvent('dd:container-added', buildIncomingContainer());

      expect(storeContainer.getContainer('new-id')?.updatePolicy).toEqual(MATURITY_POLICY);
    });

    test('does not hand the policy to a container with a different name', async () => {
      seedOldContainerWithPolicy();

      await client.handleEvent('dd:container-removed', { id: 'old-id' });
      await client.handleEvent(
        'dd:container-added',
        buildIncomingContainer({ id: 'other-id', name: 'redis' }),
      );

      expect(storeContainer.getContainer('other-id')?.updatePolicy).toBeUndefined();
    });

    test('does not hand a live container’s policy to a differently named container', async () => {
      seedOldContainerWithPolicy();

      await client.handleEvent(
        'dd:container-added',
        buildIncomingContainer({ id: 'other-id', name: 'redis' }),
      );

      expect(storeContainer.getContainer('other-id')?.updatePolicy).toBeUndefined();
      expect(storeContainer.getContainer('old-id')?.updatePolicy).toEqual(MATURITY_POLICY);
    });

    test('does not spread a policy between replicas of one compose service', async () => {
      const composeLabels = {
        'com.docker.compose.project': 'stack',
        'com.docker.compose.service': 'web',
      };
      storeContainer.insertContainer(
        createContainerFixture({
          id: 'replica-1',
          name: 'stack-web-1',
          watcher: WATCHER_NAME,
          agent: AGENT_NAME,
          labels: composeLabels,
          updatePolicy: MATURITY_POLICY,
        }),
      );

      await client.handleEvent(
        'dd:container-added',
        buildIncomingContainer({ id: 'replica-2', name: 'stack-web-2', labels: composeLabels }),
      );

      expect(storeContainer.getContainer('replica-2')?.updatePolicy).toBeUndefined();
    });

    test('does not hand the policy to a same-named container on another agent', async () => {
      seedOldContainerWithPolicy();
      const otherClient = new AgentClient('agent2', { host: 'localhost', port: 3002, secret: '' });

      try {
        // Live predecessor on agent1, same watcher and name reported by agent2.
        await otherClient.handleEvent('dd:container-added', buildIncomingContainer());
        expect(storeContainer.getContainer('new-id')?.updatePolicy).toBeUndefined();

        // Same again once agent1's container is gone and its policy is stashed.
        await client.handleEvent('dd:container-removed', { id: 'old-id' });
        await otherClient.handleEvent(
          'dd:container-added',
          buildIncomingContainer({ id: 'new-id-2' }),
        );
        expect(storeContainer.getContainer('new-id-2')?.updatePolicy).toBeUndefined();
      } finally {
        otherClient.stop();
      }
    });

    test('does not resurrect overrides the user cleared on the replacement', async () => {
      seedOldContainerWithPolicy();

      await client.handleEvent('dd:container-added', buildIncomingContainer());
      const replacement = storeContainer.getContainerRaw('new-id');
      storeContainer.updateContainer(
        { ...replacement, updatePolicy: undefined },
        { authoritativeEmptyOverrides: true },
      );
      await client.handleEvent('dd:container-removed', { id: 'old-id' });

      expect(storeContainer.getContainer('new-id')?.updatePolicy).toBeUndefined();
      expect(storeContainer._getUpdatePolicyRetentionCacheForTests().size).toBe(0);
    });
  });
});

describe('AgentClient takes over containers from a former Edge agent name (real store)', () => {
  let client: AgentClient;
  let db: Database;

  beforeEach(() => {
    vi.clearAllMocks();
    for (const watcherId of Object.keys(mockRegistryState.watcher)) {
      delete mockRegistryState.watcher[watcherId];
    }
    db = createMigratedMemoryDatabase();
    storeContainer.createCollections(db);
    storeContainer._resetContainerStoreStateForTests();
    client = new AgentClient('new-name', { host: 'localhost', port: 3000, secret: '' });
  });

  afterEach(() => {
    client.stop();
    db.close();
  });

  function seed(id: string, agent?: string, extra: Record<string, unknown> = {}) {
    storeContainer.insertContainer(
      createContainerFixture({ id, name: id, watcher: WATCHER_NAME, agent, ...extra }),
    );
  }

  function report(id: string) {
    return buildIncomingContainer({ id, name: id });
  }

  function takeoverLogs() {
    return mockLogChild.info.mock.calls.filter(([message]) =>
      String(message).includes('former agent name'),
    );
  }

  test('moves every record of the former name, keeping update settings by container id', async () => {
    seed('kept-a', 'old-name', { updatePolicy: MATURITY_POLICY });
    seed('kept-b', 'old-name');
    seed('gone', 'old-name');
    client.isFormerName = (name) => name === 'old-name';

    await client.handleContainerSync([report('kept-a'), report('kept-b')]);

    expect(storeContainer.getContainer('kept-a')).toMatchObject({
      agent: 'new-name',
      updatePolicy: MATURITY_POLICY,
    });
    expect(storeContainer.getContainer('kept-b')?.agent).toBe('new-name');
    expect(storeContainer.getContainer('gone')).toBeUndefined();
    expect(takeoverLogs()).toHaveLength(1);
  });

  test.each([
    ['there is no predicate', undefined],
    ['the predicate rejects the owner', () => false],
  ])('refuses another agent record when %s', async (_case, isFormerName) => {
    seed('theirs', 'old-name');
    client.isFormerName = isFormerName;

    await client.handleContainerSync([report('theirs')]);

    expect(storeContainer.getContainer('theirs')?.agent).toBe('old-name');
    expect(mockLogChild.warn).toHaveBeenCalledWith(
      expect.stringContaining('container is owned by old-name'),
    );
  });

  test("leaves the controller's own record refused", async () => {
    seed('local');
    const isFormerName = vi.fn(() => true);
    client.isFormerName = isFormerName;

    await client.handleContainerSync([report('local')]);

    expect(storeContainer.getContainer('local')?.agent).toBeUndefined();
    expect(isFormerName).not.toHaveBeenCalled();
  });

  test('never treats its own name as a former one, and skips reports without an id', async () => {
    seed('mine', 'new-name', { updatePolicy: MATURITY_POLICY });
    client.isFormerName = () => true;

    await client.handleContainerSync([report('mine'), report('')]);
    await client.handleContainerSync([buildIncomingContainer({ id: undefined }), report('mine')]);

    expect(storeContainer.getContainer('mine')).toMatchObject({
      agent: 'new-name',
      updatePolicy: MATURITY_POLICY,
    });
    expect(takeoverLogs()).toHaveLength(0);
  });
});
