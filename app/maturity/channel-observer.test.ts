import { type Container, validate } from '../model/container.js';
import { daysToMs, isMaturityGatePending } from '../model/maturity-policy.js';
import { buildImageReference } from '../registries/image-reference.js';
import * as channelHistory from '../store/channel-digest-history.js';
import type { Database } from '../store/db/driver.js';
import { createContainerFixture } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import Docker from '../triggers/providers/docker/Docker.js';
import { setAgentProcess } from '../util/agent-process.js';
import {
  applyChannelMaturity,
  getChannelKeyForContainer,
  isChannelLagEnabled,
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

    test('semver delay labels leave digest channel retention on the general minimum age', () => {
      observeChannelDigest(
        createChannelContainer({
          labels: { 'dd.updatePolicy.maturityMinAgeDaysMajor': '90' },
          image: { softwareVersion: '1.0.0' },
          result: { digest: 'sha256:new', softwareVersion: '2.0.0' },
          updatePolicy: { maturityMinAgeDays: 12, maturityReleaseFallbackDays: 0 },
          updatePolicySources: { maturityMinAgeDays: 'env' },
        }),
        T0,
      );
      expect(db.prepare('SELECT needs_days FROM channel_observers').get()?.needs_days).toBe(42);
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

  async function scan(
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
    await applyChannelMaturity(container, { nowMs: atMs });
    return container;
  }

  test('a burst of four same-day digests raises the count but not the head age, so the gate holds', async () => {
    await scan('sha256:d0', 'sha256:d0', T0);
    const detectedAt = T0 + DAY;
    await scan('sha256:d1', 'sha256:d0', detectedAt);
    await scan('sha256:d2', 'sha256:d0', detectedAt + 1000);
    await scan('sha256:d3', 'sha256:d0', detectedAt + 2000);
    const container = await scan('sha256:d4', 'sha256:d0', detectedAt + 3000, {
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

  test('a cold start holds, and the age fallback is the only way out', async () => {
    const container = await scan('sha256:d1', 'sha256:never-seen', T0);

    expect(container.result?.channelMaturity).toMatchObject({ coldStart: true, successors: 0 });
    expect(isMaturityGatePending(container, T0 + 9 * DAY)).toBe(true);
    expect(isMaturityGatePending(container, T0 + 10 * DAY)).toBe(false);
  });

  test('drops stale evidence a previous cycle or an agent left on a container that no longer needs it', async () => {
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

    await applyChannelMaturity(container, { nowMs: T0 });

    expect(container.result).not.toHaveProperty('channelMaturity');
  });

  test('does nothing for a container without a result', async () => {
    const container = { ...createChannelContainer(), result: undefined } as Container;

    expect(applyChannelMaturity(container, { nowMs: T0 })).toBeUndefined();
    expect(container.result).toBeUndefined();
  });

  test('judges an ingested container by the controller policy it is given', async () => {
    const container = createChannelContainer({ updatePolicy: { maturityMode: 'all' } });

    await applyChannelMaturity(container, {
      nowMs: T0,
      updatePolicy: { maturityMode: 'mature', maturitySkipReleases: 2 },
    });

    expect(container.result?.channelMaturity).toMatchObject({ source: 'channel' });
  });

  test('stamps the observation with the current time unless the caller gives one', async () => {
    const container = createChannelContainer();

    await applyChannelMaturity(container);

    expect(container.result?.channelMaturity).toMatchObject({ source: 'channel' });
    const seen = Date.parse(container.result?.channelMaturity?.targetFirstSeenAt ?? '');
    expect(Math.abs(Date.now() - seen)).toBeLessThan(5000);
  });

  test('sets nothing when the store is not wired to a database', async () => {
    channelHistory.clearCollectionForTesting();
    const container = createChannelContainer();

    await applyChannelMaturity(container, { nowMs: T0 });

    expect(container.result).not.toHaveProperty('channelMaturity');
  });
});

describe('maturity/channel-observer lag semantics', () => {
  const DAY = daysToMs(1);
  const LAG_LABELS = { 'dd.channel.lag': 'true' };

  async function scan(
    digest: string,
    anchor: string,
    atMs: number,
    overrides: Record<string, unknown> = {},
    options: Parameters<typeof applyChannelMaturity>[1] = {},
  ) {
    const container = createChannelContainer({
      labels: LAG_LABELS,
      image: { digest: { watch: true, repo: anchor, value: anchor } },
      result: { digest },
      updatePolicy: {
        maturitySkipReleases: 2,
        maturityMinAgeDays: 3,
        maturityReleaseFallbackDays: undefined,
      },
      ...overrides,
    });
    await applyChannelMaturity(container, { nowMs: atMs, ...options });
    return container;
  }

  /** The container runs d0. A new digest becomes head each day; the last scan is on day 6. */
  async function runWeek(overrides: Record<string, unknown> = {}, options = {}) {
    let container: Container | undefined;
    for (let day = 0; day <= 6; day += 1) {
      container = await scan(`sha256:d${day}`, 'sha256:d0', T0 + day * DAY, overrides, options);
    }
    return container as Container;
  }

  test('reads the opt-in from the dd.channel.lag label', () => {
    expect(isChannelLagEnabled(createChannelContainer({ labels: LAG_LABELS }))).toBe(true);
    expect(
      isChannelLagEnabled(createChannelContainer({ labels: { 'dd.channel.lag': ' TRUE ' } })),
    ).toBe(true);
    expect(
      isChannelLagEnabled(createChannelContainer({ labels: { 'dd.channel.lag': 'false' } })),
    ).toBe(false);
    expect(
      isChannelLagEnabled({ ...createChannelContainer(), labels: undefined } as Container),
    ).toBe(false);
  });

  test('moves the update candidate off the head onto the newest digest that is deep and old enough', async () => {
    const container = await runWeek();

    // d3 has d4, d5 and d6 after it and is 3 days old; d4 has only two after it and is 2 days old.
    expect(container.result).toMatchObject({
      digest: 'sha256:d3',
      publishedAt: new Date(T0 + 3 * DAY).toISOString(),
      publishedAtTrusted: true,
      channelMaturity: {
        lag: true,
        headDigest: 'sha256:d6',
        targetDigest: 'sha256:d3',
        successors: 3,
        anchorDigest: 'sha256:d0',
        coldStart: false,
      },
    });
    expect(container.updateKind).toMatchObject({ kind: 'digest', remoteValue: 'sha256:d3' });
    // The target satisfies both gates by construction, so the shared gate agrees.
    expect(isMaturityGatePending(container, T0 + 6 * DAY)).toBe(false);
  });

  test('the update action pulls the target by digest while the tag stays what the container follows', async () => {
    const container = await runWeek();
    const registry = {
      getImageFullName: (image: Container['image'], tagOrDigest: string) =>
        buildImageReference(image.registry.url, image.name, tagOrDigest),
    };

    expect(new Docker().getNewImageFullName(registry, container)).toBe(
      'registry-1.docker.io/tautulli/tautulli:beta@sha256:d3',
    );
    expect(container.image.tag.value).toBe('beta');
  });

  test('carries the target digest dates and drops what only described the head', async () => {
    const day = (n: number) => new Date(T0 + n * DAY).toISOString();
    await scan('sha256:d0', 'sha256:d0', T0);
    await scan('sha256:d1', 'sha256:d0', T0 + DAY, {
      result: {
        digest: 'sha256:d1',
        indexDigest: 'sha256:idx1',
        created: day(1),
        softwareVersion: '1.0.1',
      },
    });
    for (let n = 2; n <= 6; n += 1) {
      await scan(`sha256:d${n}`, 'sha256:d0', T0 + n * DAY);
    }
    const container = await scan(
      'sha256:d7',
      'sha256:d0',
      T0 + 7 * DAY,
      { result: { digest: 'sha256:d7', created: day(7), softwareVersion: '9.9.9' } },
      {},
    );

    // d4 is the newest with two digests after it and three days of age.
    expect(container.result?.digest).toBe('sha256:d4');
    expect(container.result).not.toHaveProperty('indexDigest');
    expect(container.result).not.toHaveProperty('created');
    expect(container.result).not.toHaveProperty('softwareVersion');
  });

  test('adopts a target only while the registry still serves its manifest', async () => {
    const probeManifest = vi.fn().mockResolvedValue(true);

    const container = await runWeek({}, { probeManifest });

    expect(probeManifest).toHaveBeenLastCalledWith('sha256:d3');
    expect(container.result?.digest).toBe('sha256:d3');
    expect(container.result?.channelMaturity).not.toHaveProperty('lagDegraded');
  });

  test.each([['a dropped manifest', () => vi.fn().mockResolvedValue(false)]])(
    '%s falls back to the head under the hold gates and never applies an unaged head',
    async (_label, makeProbe) => {
      const container = await runWeek(
        { updateDetectedAt: new Date(T0 + 6 * DAY).toISOString() },
        { probeManifest: makeProbe() },
      );

      expect(container.result?.digest).toBe('sha256:d6');
      expect(container.result?.channelMaturity).toMatchObject({
        lagDegraded: true,
        targetDigest: 'sha256:d6',
        successors: 6,
      });
      expect(container.result?.channelMaturity).not.toHaveProperty('lag');
      // d6 is under a day old against the 3 day gate, so the update stays held.
      expect(isMaturityGatePending(container, T0 + 6 * DAY)).toBe(true);
      expect(isMaturityGatePending(container, T0 + 9 * DAY)).toBe(false);
    },
  );

  test.each([
    ['a rate limit', new Error('Request failed with status code 429')],
    ['a network failure', new Error('ECONNRESET')],
  ])(
    'a probe that fails on %s holds the container on its own digest instead of offering the head',
    async (_label, error) => {
      // Days 0..6: the head is old enough for the hold gates by day 9, the target is not confirmed.
      const container = await runWeek({}, { probeManifest: vi.fn().mockRejectedValue(error) });

      expect(container.result?.digest).toBe('sha256:d0');
      expect(container.updateAvailable).toBe(false);
      expect(container.result?.noUpdateReason).toContain('could not be confirmed');
      expect(container.result?.channelMaturity).toMatchObject({ lag: true });
      expect(container.result?.channelMaturity).not.toHaveProperty('lagDegraded');
    },
  );

  test('a held container no longer reports the head created date, so no update shows through it', async () => {
    const day = (n: number) => new Date(T0 + n * DAY).toISOString();
    const image = {
      created: day(0),
      digest: { watch: true, repo: 'sha256:d0', value: 'sha256:d0' },
    };
    for (let n = 0; n <= 6; n += 1) {
      await scan(`sha256:d${n}`, 'sha256:d0', T0 + n * DAY, {
        image,
        result: { digest: `sha256:d${n}`, created: day(n) },
        updateDetectedAt: day(1),
      });
    }

    const unconfirmed = await scan(
      'sha256:d6',
      'sha256:d0',
      T0 + 12 * DAY,
      { image, result: { digest: 'sha256:d6', created: day(6) }, updateDetectedAt: day(1) },
      {
        probeManifest: vi.fn().mockRejectedValue(new Error('Request failed with status code 429')),
      },
    );

    expect(unconfirmed.result?.digest).toBe('sha256:d0');
    expect(unconfirmed.result?.created).toBe(day(0));
    expect(unconfirmed.result).not.toHaveProperty('publishedAt');
    expect(unconfirmed.updateAvailable).toBe(false);
    expect(
      new Docker().getNewImageFullName(
        {
          getImageFullName: (img: Container['image'], tagOrDigest: string) =>
            buildImageReference(img.registry.url, img.name, tagOrDigest),
        },
        unconfirmed,
      ),
    ).not.toContain('sha256:d6');
  });

  test('a container with nothing deep enough yet no longer reports the head created date', async () => {
    const day = (n: number) => new Date(T0 + n * DAY).toISOString();
    const image = {
      created: day(0),
      digest: { watch: true, repo: 'sha256:d0', value: 'sha256:d0' },
    };
    await scan('sha256:d0', 'sha256:d0', T0, {
      image,
      result: { digest: 'sha256:d0', created: day(0) },
    });
    const quiet = await scan('sha256:d2', 'sha256:d0', T0 + 4000, {
      image,
      result: { digest: 'sha256:d2', created: day(2) },
      updateDetectedAt: day(0),
    });

    expect(quiet.result?.digest).toBe('sha256:d0');
    expect(quiet.result?.created).toBe(day(0));
    expect(quiet.updateAvailable).toBe(false);
  });

  test('a held container takes the publish date its own digest was recorded with', async () => {
    const day = (n: number) => new Date(T0 + n * DAY).toISOString();
    await scan('sha256:d0', 'sha256:d0', T0, {
      result: { digest: 'sha256:d0', publishedAt: day(0), publishedAtTrusted: true },
    });
    const quiet = await scan('sha256:d2', 'sha256:d0', T0 + 4000, {
      result: { digest: 'sha256:d2', publishedAt: day(2), publishedAtTrusted: true },
    });

    expect(quiet.result?.digest).toBe('sha256:d0');
    expect(quiet.result).toMatchObject({ publishedAt: day(0), publishedAtTrusted: true });
  });

  test('a held container whose own digest has no recorded dates drops the head dates', async () => {
    const day = (n: number) => new Date(T0 + n * DAY).toISOString();
    await scan('sha256:d0', 'sha256:d0', T0);
    const quiet = await scan('sha256:d2', 'sha256:d0', T0 + 4000, {
      result: {
        digest: 'sha256:d2',
        created: day(2),
        indexDigest: 'sha256:idx2',
        softwareVersion: '2.0.0',
        publishedAt: day(2),
        publishedAtTrusted: true,
      },
    });

    expect(quiet.result?.digest).toBe('sha256:d0');
    expect(quiet.result).not.toHaveProperty('created');
    expect(quiet.result).not.toHaveProperty('indexDigest');
    expect(quiet.result).not.toHaveProperty('softwareVersion');
    expect(quiet.result).not.toHaveProperty('publishedAt');
    expect(quiet.result).not.toHaveProperty('publishedAtTrusted');
  });

  test('an unconfirmed probe for an own digest the history never saw still drops the head dates and holds', async () => {
    const day = (n: number) => new Date(T0 + n * DAY).toISOString();
    const policy = {
      maturitySkipReleases: 2,
      maturityMinAgeDays: 3,
      maturityReleaseFallbackDays: 5,
    };
    const image = {
      created: day(0),
      digest: { watch: true, repo: 'sha256:cold', value: 'sha256:cold' },
    };
    // The history only ever sees d1..d6, never the digest the container runs.
    for (let n = 1; n <= 6; n += 1) {
      await scan(`sha256:d${n}`, 'sha256:cold', T0 + n * DAY, {
        image,
        updatePolicy: policy,
        result: { digest: `sha256:d${n}`, created: day(n) },
        updateDetectedAt: day(1),
      });
    }

    const held = await scan(
      'sha256:d6',
      'sha256:cold',
      T0 + 9 * DAY,
      {
        image,
        updatePolicy: policy,
        result: {
          digest: 'sha256:d6',
          created: day(6),
          indexDigest: 'sha256:idx6',
          softwareVersion: '6.0.0',
          publishedAt: day(6),
          publishedAtTrusted: true,
        },
        updateDetectedAt: day(1),
      },
      {
        probeManifest: vi.fn().mockRejectedValue(new Error('Request failed with status code 429')),
      },
    );

    expect(held.result?.digest).toBe('sha256:cold');
    expect(held.result?.noUpdateReason).toContain('could not be confirmed');
    expect(held.result).not.toHaveProperty('created');
    expect(held.result).not.toHaveProperty('indexDigest');
    expect(held.result).not.toHaveProperty('softwareVersion');
    expect(held.result).not.toHaveProperty('publishedAt');
    expect(held.result).not.toHaveProperty('publishedAtTrusted');
    expect(held.updateAvailable).toBe(false);
    expect(
      new Docker().getNewImageFullName(
        {
          getImageFullName: (img: Container['image'], tagOrDigest: string) =>
            buildImageReference(img.registry.url, img.name, tagOrDigest),
        },
        held,
      ),
    ).not.toContain('sha256:d6');
  });

  test('a failed probe with no known own digest still falls back to the head under the hold gates', async () => {
    const noValueImage = { digest: { watch: true, repo: 'sha256:d0' } };
    const policy = {
      maturitySkipReleases: 2,
      maturityMinAgeDays: 3,
      maturityReleaseFallbackDays: 5,
    };
    for (let day = 0; day < 6; day += 1) {
      await scan(`sha256:d${day}`, 'sha256:d0', T0 + day * DAY, {
        image: noValueImage,
        updatePolicy: policy,
      });
    }
    const container = createChannelContainer({
      labels: LAG_LABELS,
      image: noValueImage,
      result: { digest: 'sha256:d5' },
      updatePolicy: policy,
    });
    await applyChannelMaturity(container, {
      nowMs: T0 + 9 * DAY,
      probeManifest: vi.fn().mockRejectedValue(new Error('ECONNRESET')),
    });

    expect(container.result?.digest).toBe('sha256:d5');
    expect(container.result?.channelMaturity).toMatchObject({ lagDegraded: true });
  });

  test('lag is a controller-local setting: a container reported by an agent follows the hold semantics', async () => {
    const container = await runWeek({ agent: 'edge1' });

    // The update runs from the agent's own record, which has no lag target, so the
    // controller must not select one: the candidate stays the head under the hold gates.
    expect(isChannelLagEnabled(container)).toBe(false);
    expect(container.result?.digest).toBe('sha256:d6');
    expect(container.result?.channelMaturity).toMatchObject({
      source: 'channel',
      targetDigest: 'sha256:d6',
      successors: 6,
    });
    expect(container.result?.channelMaturity).not.toHaveProperty('lag');
  });

  test('an agent process never rewrites the head it reports, so the controller records the real head', async () => {
    setAgentProcess(true);
    try {
      const container = await runWeek();

      expect(isChannelLagEnabled(container)).toBe(false);
      expect(container.result?.digest).toBe('sha256:d6');
      expect(container.result).not.toHaveProperty('noUpdateReason');
    } finally {
      setAgentProcess(false);
    }
  });

  test('offers nothing while no digest qualifies, and says why', async () => {
    await scan('sha256:d0', 'sha256:d0', T0);
    const quiet = await scan('sha256:d2', 'sha256:d0', T0 + 4000);

    expect(quiet.result?.digest).toBe('sha256:d0');
    expect(quiet.result?.noUpdateReason).toContain('2 digests behind its head');
    expect(quiet.updateAvailable).toBe(false);
  });

  test('a cold start keeps the head as the candidate, held by its evidence', async () => {
    const container = await scan('sha256:d1', 'sha256:unseen', T0);

    expect(container.result?.digest).toBe('sha256:d1');
    expect(container.result?.channelMaturity).toMatchObject({ lag: true, coldStart: true });
    expect(container.result).not.toHaveProperty('noUpdateReason');
  });

  test('the age fallback adopts an aged head without probing a manifest the tag still serves', async () => {
    const probeManifest = vi.fn().mockResolvedValue(true);
    const policy = {
      maturitySkipReleases: 2,
      maturityMinAgeDays: 3,
      maturityReleaseFallbackDays: 5,
    };
    await scan('sha256:d0', 'sha256:d0', T0);
    await scan('sha256:d1', 'sha256:d0', T0 + DAY, { updatePolicy: policy });
    const container = await scan(
      'sha256:d1',
      'sha256:d0',
      T0 + 10 * DAY,
      { updatePolicy: policy },
      { probeManifest },
    );

    expect(container.result?.digest).toBe('sha256:d1');
    expect(container.result?.channelMaturity).toMatchObject({
      lag: true,
      targetDigest: 'sha256:d1',
    });
    expect(probeManifest).not.toHaveBeenCalled();
  });

  test('lag evidence is dropped and the head restored when the label is removed', async () => {
    const container = await runWeek({ labels: {} });

    expect(container.result?.digest).toBe('sha256:d6');
    expect(container.result?.channelMaturity).not.toHaveProperty('lag');
  });
});
