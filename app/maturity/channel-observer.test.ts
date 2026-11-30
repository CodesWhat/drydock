import { type Container, validate } from '../model/container.js';
import { daysToMs, isMaturityGatePending } from '../model/maturity-policy.js';
import * as channelHistory from '../store/channel-digest-history.js';
import type { Database } from '../store/db/driver.js';
import { createContainerFixture } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import {
  applyChannelMaturity,
  getChannelKeyForContainer,
  needsChannelHistory,
  observeChannelDigest,
} from './channel-observer.js';

vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

const T0 = Date.parse('2026-11-01T00:00:00.000Z');
const CHANNEL_KEY = 'registry-1.docker.io/tautulli/tautulli:beta|linux/amd64';

function createChannelContainer(overrides: Record<string, unknown> = {}): Container {
  const { result, image, updatePolicy, ...rest } = overrides as {
    result?: Record<string, unknown>;
    image?: Record<string, unknown>;
    updatePolicy?: Record<string, unknown>;
  };
  return validate(
    createContainerFixture({
      id: 'tautulli-id',
      name: 'tautulli',
      watcher: 'local',
      image: {
        id: 'image-1',
        registry: { name: 'hub', url: 'https://registry-1.docker.io/v2' },
        name: 'tautulli/tautulli',
        tag: { value: 'beta', semver: false },
        digest: { watch: true, repo: 'sha256:aaa', value: 'sha256:aaa' },
        architecture: 'amd64',
        os: 'linux',
        ...image,
      },
      result: { tag: 'beta', digest: 'sha256:aaa', ...result },
      updatePolicy: {
        maturityMode: 'mature',
        maturityMinAgeDays: 3,
        maturitySkipReleases: 2,
        maturityReleaseFallbackDays: 10,
        ...updatePolicy,
      },
      ...rest,
    }),
  );
}

let db: Database;

beforeEach(() => {
  db = createMigratedMemoryDatabase();
  channelHistory.createCollections(db);
});

afterEach(() => {
  channelHistory.clearCollectionForTesting();
  db.close();
});

function headSeqs() {
  const history = channelHistory.getChannelHistory(CHANNEL_KEY);
  return {
    seqs: history?.entries.map((entry) => `${entry.digest}:${entry.seq}`),
    head: history?.headSeq,
  };
}

describe('maturity/channel-observer', () => {
  describe('which containers feed the history', () => {
    test('records a mature-mode container on a floating tag with a head digest', () => {
      expect(needsChannelHistory(createChannelContainer())).toBe(true);
      expect(observeChannelDigest(createChannelContainer(), T0)).toBe(CHANNEL_KEY);
      expect(headSeqs()).toEqual({ seqs: ['sha256:aaa:1'], head: 1 });
    });

    test.each([
      ['a container in all mode', { updatePolicy: { maturityMode: 'all' } }],
      ['a mature container with no release count', { updatePolicy: { maturitySkipReleases: 0 } }],
      ['a result without a digest', { result: { digest: undefined } }],
      ['a result for a different tag (a semver update was found)', { result: { tag: '2.0.0' } }],
      [
        'a tag with version-family evidence',
        { result: { releaseMaturity: { version: '2.1.0', family: '2', earlierReleases: 1 } } },
      ],
      ['a locally built image', { image: { isLocalImage: true } }],
    ])('writes nothing for %s', (_label, overrides) => {
      const container = createChannelContainer(overrides);

      expect(needsChannelHistory(container)).toBe(false);
      expect(observeChannelDigest(container, T0)).toBeUndefined();
      expect(channelHistory.getChannelHistory(CHANNEL_KEY)).toBeUndefined();
    });

    test('writes nothing for a digest-pinned reference, which has no channel', () => {
      const container = createChannelContainer({
        image: { tag: { value: 'sha256:pinned', semver: false } },
        result: { tag: 'sha256:pinned' },
      });

      expect(observeChannelDigest(container, T0)).toBeUndefined();
    });
  });

  describe('channel key', () => {
    test('is built from the raw tag and the platform the container runs', () => {
      expect(getChannelKeyForContainer(createChannelContainer())).toBe(CHANNEL_KEY);
      expect(
        getChannelKeyForContainer(createChannelContainer({ image: { architecture: 'arm64' } })),
      ).toBe('registry-1.docker.io/tautulli/tautulli:beta|linux/arm64');
    });

    test('follows a registry lookup image rather than the deploy image', () => {
      const container = createChannelContainer({
        image: {
          registry: {
            name: 'private',
            url: 'https://harbor.example.com/v2',
            lookupImage: 'tautulli/tautulli',
          },
          name: 'mirror/tautulli',
        },
      });

      expect(getChannelKeyForContainer(container)).toBe(CHANNEL_KEY);
    });

    test('is undefined for a container with no registry or tag to key on', () => {
      const container = createChannelContainer();
      expect(
        getChannelKeyForContainer({
          ...container,
          image: { ...container.image, registry: undefined },
        } as never),
      ).toBeUndefined();
      expect(
        getChannelKeyForContainer({
          ...container,
          image: { ...container.image, tag: undefined },
        } as never),
      ).toBeUndefined();
      const blankRegistry = {
        ...container,
        image: { ...container.image, registry: { ...container.image.registry, url: '' } },
      } as Container;
      expect(observeChannelDigest(blankRegistry, T0)).toBeUndefined();
    });
  });

  describe('scan sequences', () => {
    test('new, same, rollback and burst digests produce the expected seq and headSeq', () => {
      const scan = (digest: string, offsetMs: number) =>
        observeChannelDigest(createChannelContainer({ result: { digest } }), T0 + offsetMs);

      scan('sha256:d1', 0);
      scan('sha256:d1', 1000);
      expect(headSeqs()).toEqual({ seqs: ['sha256:d1:1'], head: 1 });

      scan('sha256:d2', 2000);
      scan('sha256:d1', 3000);
      expect(headSeqs()).toEqual({ seqs: ['sha256:d1:1', 'sha256:d2:2'], head: 1 });

      scan('sha256:d3', 4000);
      scan('sha256:d4', 5000);
      scan('sha256:d5', 6000);
      scan('sha256:d6', 7000);
      expect(headSeqs()).toEqual({
        seqs: ['d1:1', 'd2:2', 'd3:3', 'd4:4', 'd5:5', 'd6:6'].map((entry) => `sha256:${entry}`),
        head: 6,
      });
    });

    test('two containers on one channel produce one history', () => {
      const first = createChannelContainer({ id: 'a', name: 'tautulli-a' });
      const second = createChannelContainer({ id: 'b', name: 'tautulli-b' });

      observeChannelDigest(first, T0);
      observeChannelDigest(second, T0 + 1000);

      expect(headSeqs()).toEqual({ seqs: ['sha256:aaa:1'], head: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM channel_observers').get()?.n).toBe(2);
    });

    test('records the anchor the container runs and what its policy needs kept', () => {
      observeChannelDigest(
        createChannelContainer({
          image: { digest: { watch: true, repo: 'sha256:old', value: 'sha256:old' } },
          result: { digest: 'sha256:new' },
        }),
        T0,
      );

      expect(
        db
          .prepare(
            'SELECT observer_key, anchor_digest, needs_entries, needs_days FROM channel_observers',
          )
          .get(),
      ).toEqual({
        observer_key: '::local::tautulli',
        anchor_digest: 'sha256:old',
        needs_entries: 8,
        needs_days: 40,
      });
    });

    test('falls back to the container id when no identity key can be derived', () => {
      const container = { ...createChannelContainer(), watcher: '' } as Container;

      observeChannelDigest(container, T0);

      expect(db.prepare('SELECT observer_key FROM channel_observers').get()?.observer_key).toBe(
        'tautulli-id',
      );
    });

    test('keeps the publish date and software version the scan found', () => {
      observeChannelDigest(
        createChannelContainer({
          result: {
            publishedAt: '2026-10-31T12:00:00.000Z',
            publishedAtTrusted: true,
            indexDigest: 'sha256:index',
            created: '2026-10-31T11:00:00.000Z',
            softwareVersion: '2.15.0',
          },
        }),
        T0,
      );

      expect(channelHistory.getChannelHistory(CHANNEL_KEY)?.entries[0]).toMatchObject({
        publishedAt: '2026-10-31T12:00:00.000Z',
        publishedAtTrusted: true,
        indexDigest: 'sha256:index',
        created: '2026-10-31T11:00:00.000Z',
        softwareVersion: '2.15.0',
      });
    });

    test('defaults the clock to now', () => {
      observeChannelDigest(createChannelContainer());

      const seen = Date.parse(
        channelHistory.getChannelHistory(CHANNEL_KEY)?.entries[0].firstSeenAt ?? '',
      );
      expect(Math.abs(Date.now() - seen)).toBeLessThan(5000);
    });

    test('a container without a fallback or age override uses the policy defaults for retention', () => {
      observeChannelDigest(
        createChannelContainer({
          updatePolicy: {
            maturityMinAgeDays: undefined,
            maturityReleaseFallbackDays: undefined,
            maturitySkipReleases: 1,
          },
        }),
        T0,
      );

      expect(db.prepare('SELECT needs_entries, needs_days FROM channel_observers').get()).toEqual({
        needs_entries: 6,
        needs_days: 37,
      });
    });
  });
});

describe('maturity/channel-observer applyChannelMaturity', () => {
  const DAY = daysToMs(1);

  function scan(
    digest: string,
    anchor: string,
    atMs: number,
    overrides: Record<string, unknown> = {},
  ) {
    const container = createChannelContainer({
      image: { digest: { watch: true, repo: anchor, value: anchor } },
      result: { digest },
      updateDetectedAt: new Date(atMs).toISOString(),
      ...overrides,
    });
    applyChannelMaturity(container, { nowMs: atMs });
    return container;
  }

  test('a burst of four same-day digests raises the count but not the head age, so the gate holds', () => {
    scan('sha256:d0', 'sha256:d0', T0);
    const detectedAt = T0 + DAY;
    scan('sha256:d1', 'sha256:d0', detectedAt);
    scan('sha256:d2', 'sha256:d0', detectedAt + 1000);
    scan('sha256:d3', 'sha256:d0', detectedAt + 2000);
    const container = scan('sha256:d4', 'sha256:d0', detectedAt + 3000, {
      updateDetectedAt: new Date(detectedAt + 3000).toISOString(),
    });

    expect(container.result?.channelMaturity).toMatchObject({
      source: 'channel',
      channel: CHANNEL_KEY,
      anchorDigest: 'sha256:d0',
      successors: 4,
      coldStart: false,
      targetDigest: 'sha256:d4',
    });
    // 4 successors satisfy the count of 2, but the head is hours old against a 3 day gate.
    expect(isMaturityGatePending(container, detectedAt + 4000)).toBe(true);
    expect(isMaturityGatePending(container, detectedAt + 3 * DAY + 4000)).toBe(false);
  });

  test('a cold start holds, and the age fallback is the only way out', () => {
    const container = scan('sha256:d1', 'sha256:never-seen', T0);

    expect(container.result?.channelMaturity).toMatchObject({ coldStart: true, successors: 0 });
    expect(isMaturityGatePending(container, T0 + 9 * DAY)).toBe(true);
    expect(isMaturityGatePending(container, T0 + 10 * DAY)).toBe(false);
  });

  test('drops stale evidence a previous cycle or an agent left on a container that no longer needs it', () => {
    const container = createChannelContainer({
      result: {
        channelMaturity: {
          source: 'channel',
          channel: 'stale',
          successors: 9,
          coldStart: false,
          targetDigest: 'sha256:x',
          targetFirstSeenAt: '2026-11-01T00:00:00.000Z',
        },
      },
      updatePolicy: { maturityMode: 'all' },
    });

    applyChannelMaturity(container, { nowMs: T0 });

    expect(container.result).not.toHaveProperty('channelMaturity');
  });

  test('does nothing for a container without a result', () => {
    const container = { ...createChannelContainer(), result: undefined } as Container;

    expect(() => applyChannelMaturity(container, { nowMs: T0 })).not.toThrow();
    expect(container.result).toBeUndefined();
  });

  test('judges an ingested container by the controller policy it is given', () => {
    const container = createChannelContainer({ updatePolicy: { maturityMode: 'all' } });

    applyChannelMaturity(container, {
      nowMs: T0,
      updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 },
    });

    expect(container.result?.channelMaturity).toMatchObject({ source: 'channel' });
  });

  test('sets nothing when the store is not wired to a database', () => {
    channelHistory.clearCollectionForTesting();
    const container = createChannelContainer();

    applyChannelMaturity(container, { nowMs: T0 });

    expect(container.result).not.toHaveProperty('channelMaturity');
  });
});
