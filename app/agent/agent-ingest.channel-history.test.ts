/**
 * COMM-558-HISTORY S2 on agent ingest. An agent reports the head digest its scan saw;
 * the controller owns the channel history and its policy, so ingest feeds the same
 * writer the local scan does, judged by the controller's stored policy.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Container } from '../model/container.js';
import { applyUpdatePolicyOverrides } from '../model/update-policy.js';
import * as channelHistory from '../store/channel-digest-history.js';
import type { Database } from '../store/db/driver.js';
import { createContainerFixture } from '../test/helpers.js';
import { createMemoryDatabase, createMigratedMemoryDatabase } from '../test/sqlite-db.js';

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

vi.mock('../store/index.js', () => ({
  getConfiguration: vi.fn(() => ({ path: '/validated/store', file: 'dd.json' })),
}));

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

vi.mock('../registry/index.js', () => ({
  deregisterAgentComponents: vi.fn().mockResolvedValue(undefined),
  registerComponent: vi.fn().mockResolvedValue(undefined),
  getState: vi.fn(() => ({
    trigger: {},
    watcher: {},
    registry: {},
    authentication: {},
    agent: {},
  })),
}));

import * as storeContainer from '../store/container.js';
import { AgentClient } from './AgentClient.js';

const AGENT_NAME = 'edge1';
const CHANNEL_KEY = 'hub/organization/image:version|os/arch';

function reported(headDigest: string): Container {
  return createContainerFixture({
    id: 'edge-tautulli',
    name: 'tautulli',
    watcher: 'local',
    image: {
      id: 'image-1',
      registry: { name: 'registry', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: 'version', semver: false },
      digest: { watch: true, repo: 'sha256:running', value: 'sha256:running' },
      architecture: 'arch',
      os: 'os',
    },
    result: { tag: 'version', digest: headDigest },
  }) as unknown as Container;
}

function setMaturePolicy() {
  const current = storeContainer.getContainerRaw('edge-tautulli') as Container;
  applyUpdatePolicyOverrides(current, {
    maturityMode: 'mature',
    maturityMinAgeDays: 3,
    maturitySkipReleases: 2,
  });
  storeContainer.updateContainer(current, { authoritativeEmptyOverrides: true });
}

let db: Database;

beforeEach(() => {
  vi.clearAllMocks();
  storeContainer._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  storeContainer.createCollections(db);
  channelHistory.createCollections(db);
});

afterEach(() => {
  channelHistory.clearCollectionForTesting();
  db.close();
});

describe('AgentClient ingest channel history', () => {
  let client: AgentClient;

  beforeEach(() => {
    vi.useFakeTimers();
    client = new AgentClient(AGENT_NAME, { host: 'localhost', port: 3001, secret: '' });
  });

  afterEach(() => {
    client.stop();
    vi.useRealTimers();
  });

  test('records the agent-reported head digest once the stored policy needs history', async () => {
    await client.processContainer(reported('sha256:head1'));
    expect(channelHistory.getChannelHistory(CHANNEL_KEY)).toBeUndefined();

    setMaturePolicy();
    await client.processContainer(reported('sha256:head1'));
    await client.processContainer(reported('sha256:head2'));

    expect(channelHistory.getChannelHistory(CHANNEL_KEY)).toMatchObject({
      headDigest: 'sha256:head2',
      headSeq: 2,
    });
    // The running digest was never a head this install saw: a cold start, not a guess.
    expect(storeContainer.getContainer('edge-tautulli')?.result?.channelMaturity).toMatchObject({
      source: 'channel',
      channel: CHANNEL_KEY,
      coldStart: true,
      successors: 0,
      targetDigest: 'sha256:head2',
    });
    expect(db.prepare('SELECT observer_key, anchor_digest FROM channel_observers').get()).toEqual({
      observer_key: `${AGENT_NAME}::local::tautulli`,
      anchor_digest: 'sha256:running',
    });
  });

  test('evidence an agent computed against its own store never survives ingest', async () => {
    await client.processContainer(reported('sha256:head1'));
    const withAgentEvidence = reported('sha256:head1');
    withAgentEvidence.result = {
      ...withAgentEvidence.result,
      channelMaturity: {
        source: 'channel',
        channel: 'agent-local',
        successors: 50,
        coldStart: false,
        targetDigest: 'sha256:head1',
        targetFirstSeenAt: '2026-11-01T00:00:00.000Z',
      },
    };

    await client.processContainer(withAgentEvidence);

    expect(storeContainer.getContainer('edge-tautulli')?.result).not.toHaveProperty(
      'channelMaturity',
    );
  });

  test('a report from a failed agent scan records nothing and drops the evidence it carried', async () => {
    await client.processContainer(reported('sha256:head1'));
    setMaturePolicy();
    const failed = {
      ...reported('sha256:head2'),
      error: { message: 'registry down' },
    } as Container;
    failed.result = {
      ...failed.result,
      channelMaturity: {
        source: 'channel',
        channel: 'agent-local',
        successors: 50,
        coldStart: false,
        targetDigest: 'sha256:head2',
        targetFirstSeenAt: '2026-11-01T00:00:00.000Z',
      },
    };

    await client.processContainer(failed);

    expect(channelHistory.getChannelHistory(CHANNEL_KEY)).toBeUndefined();
    expect(storeContainer.getContainer('edge-tautulli')?.result).not.toHaveProperty(
      'channelMaturity',
    );
  });

  test('a lag label on an agent container is ignored: the controller keeps the real head and counts it', async () => {
    const lagReport = (headDigest: string) =>
      ({
        ...reported(headDigest),
        labels: { 'dd.channel.lag': 'true' },
      }) as Container;
    await client.processContainer(lagReport('sha256:head1'));
    setMaturePolicy();
    await client.processContainer(lagReport('sha256:head1'));
    await client.processContainer(lagReport('sha256:head2'));
    await client.processContainer(lagReport('sha256:head3'));

    // The update runs from the agent's own record, which holds no lag target, so the controller
    // offers the head under the hold gates and the history keeps growing with it.
    expect(channelHistory.getChannelHistory(CHANNEL_KEY)).toMatchObject({
      headDigest: 'sha256:head3',
      headSeq: 3,
    });
    const stored = storeContainer.getContainer('edge-tautulli');
    expect(stored?.result?.digest).toBe('sha256:head3');
    expect(stored?.result?.channelMaturity).toMatchObject({ source: 'channel' });
    expect(stored?.result?.channelMaturity).not.toHaveProperty('lag');
  });

  test('a failed agent scan that reported no result at all is ingested untouched', async () => {
    const failed = {
      ...reported('sha256:head1'),
      error: { message: 'registry down' },
    } as Container;
    delete failed.result;

    await expect(client.processContainer(failed)).resolves.toBeDefined();

    expect(channelHistory.getChannelHistory(CHANNEL_KEY)).toBeUndefined();
  });

  test('a history write that fails never fails the ingest', async () => {
    await client.processContainer(reported('sha256:head1'));
    setMaturePolicy();
    const broken = createMemoryDatabase();
    broken.close();
    channelHistory.createCollections(broken);

    await expect(client.processContainer(reported('sha256:head1'))).resolves.toBeDefined();

    expect(mockLogChild.warn).toHaveBeenCalledWith(
      expect.stringContaining('Unable to record channel digest history for tautulli'),
    );
  });

  test('a new container is judged by the policy its report carries', async () => {
    const report = {
      ...reported('sha256:head1'),
      updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 1 },
    } as Container;

    await client.processContainer(report);

    expect(channelHistory.getChannelHistory(CHANNEL_KEY)).toMatchObject({ headSeq: 1 });
  });
});
