/**
 * DR-115: pruneOrphanedAgentContainers used to delete an orphaned record with a plain
 * deleteContainer(id), which stashes nothing. The physical container an agent-removal or
 * agent-rename prunes is often about to reappear under a different agent (or back on the
 * controller's own watcher) with the same Docker id, and a plain delete lost its update
 * policy (snooze, maturity mode/min-age, skipped tags) on that hand-off.
 *
 * This file deliberately does NOT mock ../store/container.js (unlike index.test.ts, which
 * mocks it wholesale and therefore cannot see this class of bug at all). It drives the real
 * store module against a real in-memory SQLite database (roadmap 7-STORE slice 8) so the
 * stash/restore contract in app/store/container.ts is actually exercised end to end.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Database } from '../store/db/driver.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';

const mockIsUpgrade = vi.hoisted(() => vi.fn(() => true));
vi.mock('../store/app.js', () => ({
  isUpgrade: mockIsUpgrade,
}));

vi.mock('../configuration/index.js', () => ({
  getLogLevel: vi.fn(() => 'info'),
  getLogFormat: vi.fn(() => 'json'),
  getLogTimestampsEnabled: vi.fn(() => true),
  getLogBufferEnabled: vi.fn(() => true),
  getLocalWatcherEnabled: vi.fn(() => true),
  getRegistryConfigurations: vi.fn(() => ({})),
  getTriggerConfigurations: vi.fn(() => ({})),
  getWatcherConfigurations: vi.fn(() => ({})),
  getAuthenticationConfigurations: vi.fn(() => ({})),
  getAgentConfigurations: vi.fn(() => ({})),
  ddEnvVars: {},
}));

vi.mock('../store/index.js', () => ({
  save: vi.fn(),
  getConfiguration: vi.fn(() => ({ path: '/validated/store', file: 'dd.json' })),
}));

vi.mock('../security/scheduler.js', () => ({
  shutdown: vi.fn(),
}));

vi.mock('../maturity/scheduler.js', () => ({
  shutdown: vi.fn(),
}));

vi.mock('../autoheal/executor.js', () => ({
  shutdown: vi.fn(),
}));

import * as agentKeys from '../store/agent-keys.js';
import * as storeContainer from '../store/container.js';
import * as nameBindings from '../store/name-bindings.js';
import { createContainerFixture } from '../test/helpers.js';
import Component from './Component.js';
import * as registry from './index.js';

const MATURITY_POLICY = { maturityMode: 'mature', maturityMinAgeDays: 5 };

describe('pruneOrphanedAgentContainers identity hand-off (real store/container.js)', () => {
  let db: Database;

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
    storeContainer.createCollections(db);
    storeContainer._resetContainerStoreStateForTests();
    for (const agentId of Object.keys(registry.getState().agent)) {
      delete registry.getState().agent[agentId];
    }
  });

  afterEach(() => {
    db.close();
  });

  test('carries the update policy from an orphaned agent record to the agent that takes the container over', async () => {
    storeContainer.insertContainer(
      createContainerFixture({
        id: 'moved-away-id',
        name: 'nginx',
        watcher: 'docker.remote',
        agent: 'removed-agent',
        updatePolicy: MATURITY_POLICY,
      }),
    );
    // 'removed-agent' is not registered, so the record above is orphaned; 'kept-agent' is,
    // so its own record must survive untouched.
    const keptAgentComponent = new Component();
    await keptAgentComponent.register('agent', 'dd', 'kept-agent', {});
    registry.getState().agent[keptAgentComponent.getId()] = keptAgentComponent;

    registry.testable_pruneOrphanedAgentContainers();

    expect(storeContainer.getContainer('moved-away-id')).toBeUndefined();

    // The container reappears under the same Docker id but a different identity: a new
    // agent name, a renamed watcher. Only the id can carry the policy across that move.
    const reingested = storeContainer.insertContainer(
      createContainerFixture({
        id: 'moved-away-id',
        name: 'nginx',
        watcher: 'docker.local',
        agent: 'kept-agent',
      }),
    );

    expect(reingested.updatePolicy).toEqual(MATURITY_POLICY);
  });
});

describe('pruneOrphanedAgentContainers and Edge agent name bindings (real stores)', () => {
  let db: Database;

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
    storeContainer.createCollections(db);
    storeContainer._resetContainerStoreStateForTests();
    agentKeys.createCollections(db);
    nameBindings.createCollections(db);
    for (const agentId of Object.keys(registry.getState().agent)) {
      delete registry.getState().agent[agentId];
    }
  });

  afterEach(() => {
    nameBindings.clearCollectionForTesting();
    db.close();
  });

  function insertAgentContainer(agent: string) {
    storeContainer.insertContainer(
      createContainerFixture({ id: `${agent}-id`, name: 'nginx', watcher: 'docker', agent }),
    );
  }

  test('keeps the records of an offline Edge agent whose key is still active', () => {
    const { keyId } = agentKeys.addKey(Buffer.alloc(32, 1), 'edge');
    // The fallback name carries the agentId's case.
    nameBindings.upsertBinding('portwing-edge-Host-A', keyId, Date.now());
    insertAgentContainer('portwing-edge-Host-A');

    registry.testable_pruneOrphanedAgentContainers();

    expect(storeContainer.getContainer('portwing-edge-Host-A-id')).toBeDefined();
  });

  test('deletes the records of a revoked key, an unknown key and an unbound name', () => {
    const { keyId } = agentKeys.addKey(Buffer.alloc(32, 2), 'edge');
    agentKeys.revokeKey(keyId);
    nameBindings.upsertBinding('revoked-edge', keyId, Date.now());
    nameBindings.upsertBinding('unknown-edge', '0000000000000000', Date.now());
    for (const agent of ['revoked-edge', 'unknown-edge', 'unbound-edge']) {
      insertAgentContainer(agent);
    }

    registry.testable_pruneOrphanedAgentContainers();

    expect(storeContainer.getContainersRaw()).toEqual([]);
  });

  test('deletes nothing when the bindings cannot be read', () => {
    insertAgentContainer('unbound-edge');
    db.exec('DROP TABLE name_bindings');

    expect(() => registry.testable_pruneOrphanedAgentContainers()).toThrow('name_bindings');
    expect(storeContainer.getContainer('unbound-edge-id')).toBeDefined();
  });
});
