import type Dockerode from 'dockerode';
import { checkBase, collectBases } from './bases.js';
import { inspectImage } from './docker-api.js';
import { parseDockerfile } from './dockerfile.js';
import type { RegistryComponent } from './registry-access.js';
import type { BuildBase } from './types.js';

vi.mock('./docker-api.js', () => ({ inspectImage: vi.fn() }));

const DIGEST = `sha256:${'a'.repeat(64)}`;
const OTHER = `sha256:${'b'.repeat(64)}`;
const docker = {} as Dockerode;

beforeEach(() => {
  vi.mocked(inspectImage).mockReset();
});

describe('collecting base images', () => {
  test('takes BuildKit digests and falls back to the local image', async () => {
    vi.mocked(inspectImage).mockImplementation(async (_docker, name) =>
      name === 'docker.io/library/busybox:1'
        ? { Id: 'x', RepoDigests: [`other@${OTHER}`, `busybox@${OTHER}`] }
        : undefined,
    );

    await expect(
      collectBases(
        docker,
        'buildkit',
        [
          { reference: 'docker.io/library/alpine:3', digest: DIGEST },
          { reference: 'busybox:1', digest: null },
          { reference: 'ghcr.io/a/b:1', digest: null },
          { reference: `ghcr.io/a/b@${DIGEST}`, digest: null },
          { reference: 'NOT VALID', digest: DIGEST },
        ],
        { instructions: [], buildArgs: {} },
      ),
    ).resolves.toEqual([
      {
        reference: 'docker.io/library/alpine:3',
        digest: DIGEST,
        current: null,
        changed: null,
        checkedAt: null,
      },
      expect.objectContaining({ reference: 'docker.io/library/busybox:1', digest: OTHER }),
      expect.objectContaining({ reference: 'ghcr.io/a/b:1', digest: null }),
      {
        reference: `ghcr.io/a/b@${DIGEST}`,
        digest: DIGEST,
        current: DIGEST,
        changed: false,
        checkedAt: null,
      },
    ]);
  });

  test('parses the Dockerfile for the classic builder', async () => {
    vi.mocked(inspectImage)
      .mockResolvedValueOnce({ Id: 'x', RepoDigests: ['alpine@sha256:short'] })
      .mockRejectedValueOnce(new Error('down'));

    const bases = await collectBases(
      docker,
      'classic',
      [{ reference: 'ignored', digest: DIGEST }],
      {
        instructions: parseDockerfile('ARG V\nFROM alpine:${V}\nCOPY --from=nginx /a /a'),
        buildArgs: { V: '3' },
      },
    );

    expect(bases.map((base) => [base.reference, base.digest])).toEqual([
      ['docker.io/library/alpine:3', null],
      ['docker.io/library/nginx:latest', null],
    ]);
  });
});

function component(
  overrides: Partial<RegistryComponent> & { type?: string } = {},
): RegistryComponent {
  return {
    type: 'hub',
    name: 'public',
    configuration: '',
    getId: () => 'hub.public',
    normalizeImage: (image) => ({ ...image, normalized: true }),
    getImageManifestDigest: vi.fn(async () => ({ digest: OTHER, indexDigest: DIGEST })),
    ...overrides,
  };
}

const base: BuildBase = {
  reference: 'docker.io/library/alpine:3',
  digest: DIGEST,
  current: null,
  changed: null,
  checkedAt: null,
};
const platform = { architecture: 'amd64', os: 'linux' };

describe('checking a base image', () => {
  test('compares the recorded digest with the list and platform digests', async () => {
    const hub = component();

    await expect(checkBase(base, [hub], platform)).resolves.toMatchObject({
      current: DIGEST,
      changed: false,
      checkedAt: expect.any(String),
    });
    expect(hub.getImageManifestDigest).toHaveBeenCalledWith({
      name: 'library/alpine',
      registry: { url: 'docker.io' },
      tag: { value: '3' },
      architecture: 'amd64',
      os: 'linux',
      normalized: true,
    });
    await expect(checkBase({ ...base, digest: OTHER }, [hub], platform)).resolves.toMatchObject({
      changed: false,
    });
    await expect(
      checkBase({ ...base, digest: `sha256:${'c'.repeat(64)}` }, [hub], platform),
    ).resolves.toMatchObject({ current: DIGEST, changed: true });
  });

  test('prefers the configured login and skips agents and path scopes', async () => {
    const anonymous = component();
    const login = component({ configuration: { password: 'p' } });
    const agent = component({ agent: 'edge', configuration: { password: 'p' } });

    await checkBase(base, [agent, anonymous, login], platform);

    expect(login.getImageManifestDigest).toHaveBeenCalled();
    expect(anonymous.getImageManifestDigest).not.toHaveBeenCalled();
    expect(agent.getImageManifestDigest).not.toHaveBeenCalled();

    const scoped = component({
      type: 'custom',
      configuration: { url: 'https://r.test/team' },
    });
    await expect(
      checkBase({ ...base, reference: 'r.test/team/a:1' }, [scoped], platform),
    ).resolves.toMatchObject({ changed: null, current: null });
    expect(scoped.getImageManifestDigest).not.toHaveBeenCalled();
  });

  test('leaves what it cannot know unknown', async () => {
    const failing = component({
      getImageManifestDigest: async () => {
        throw new Error('rate limited');
      },
    });
    const unverified = component({
      getImageManifestDigest: async () => ({ digest: OTHER, indexUnverified: true }),
    });
    const empty = component({ getImageManifestDigest: async () => ({}) });

    for (const registry of [failing, unverified, empty]) {
      await expect(checkBase(base, [registry], platform)).resolves.toMatchObject({
        current: null,
        changed: null,
      });
    }
    await expect(
      checkBase({ ...base, digest: null }, [component()], platform),
    ).resolves.toMatchObject({ current: DIGEST, changed: null });
    await expect(
      checkBase(base, [component({ getImageManifestDigest: undefined })], platform),
    ).resolves.toMatchObject({ changed: null });
    await expect(checkBase(base, [], platform)).resolves.toMatchObject({ changed: null });
  });

  test('never looks up a digest reference', async () => {
    const pinned = { ...base, reference: `docker.io/library/alpine@${DIGEST}` };

    await expect(checkBase(pinned, [component()], platform)).resolves.toBe(pinned);
    await expect(checkBase({ ...base, reference: 'BAD' }, [], platform)).resolves.toMatchObject({
      reference: 'BAD',
    });
  });
});
