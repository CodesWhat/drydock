import { beforeEach, describe, expect, test, vi } from 'vitest';

// End-to-end guard for the registry host lookalike leak: an image reference
// naming `evilghcr.io` must not route to the credentialed ghcr provider, and no
// request must leave for that host at all.

const { mockGetState, mockAxios } = vi.hoisted(() => ({
  mockGetState: vi.fn(),
  mockAxios: vi.fn(),
}));

vi.mock('axios', () => ({
  default: Object.assign(mockAxios, { isAxiosError: () => false }),
}));

vi.mock('../../../registry/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../registry/index.js')>();
  return {
    ...actual,
    getState: mockGetState,
  };
});

vi.mock('../../../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

import Acr from '../../../registries/providers/acr/Acr.js';
import Ghcr from '../../../registries/providers/ghcr/Ghcr.js';
import Hub from '../../../registries/providers/hub/Hub.js';
import { findNewVersion, normalizeContainer, probeManifestDigest } from './image-comparison.js';

const OPERATOR_CREDENTIAL = 'ghp_operator_personal_access_credential';

function createContainer(registryOverrides: Record<string, unknown>) {
  return {
    id: 'c1',
    name: 'victim',
    watcher: 'docker',
    image: {
      id: 'sha256:abc',
      registry: { name: 'ghcr', ...registryOverrides },
      name: 'victim-org/private',
      tag: { value: '1', semver: true },
      digest: { watch: false },
      architecture: 'amd64',
      os: 'linux',
    },
  };
}

function createContainerLogger() {
  return { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
}

describe('registry lookalike routing', () => {
  let ghcr: Ghcr;

  beforeEach(async () => {
    vi.clearAllMocks();
    ghcr = new Ghcr();
    await ghcr.register('registry', 'ghcr', 'private', {
      username: 'operator',
      token: OPERATOR_CREDENTIAL,
    });
    mockGetState.mockReturnValue({ registry: { 'registry.ghcr.private': ghcr } });
  });

  test.each([
    ['no label, image pulled straight from the lookalike host', { url: 'evilghcr.io' }],
    [
      'dd.registry.lookup.image label naming the lookalike host',
      { url: 'ghcr.io', lookupImage: 'evilghcr.io/victim-org/private' },
    ],
  ])('routes to unknown and sends nothing: %s', async (_case, registryOverrides) => {
    const container = createContainer(registryOverrides);

    const normalized = normalizeContainer(container as never);

    expect(normalized.image.registry.name).toBe('unknown');

    const logContainer = createContainerLogger();
    await findNewVersion(normalized, logContainer);

    expect(logContainer.error).toHaveBeenCalledWith('Unsupported registry (unknown)');
    expect(mockAxios).not.toHaveBeenCalled();
  });

  test('still routes a genuine ghcr.io image to the credentialed provider', () => {
    const normalized = normalizeContainer(createContainer({ url: 'ghcr.io' }) as never);

    expect(normalized.image.registry.name).toBe('ghcr.private');
    expect(normalized.image.registry.url).toBe('https://ghcr.io/v2');
  });
});

// A container stored with a resolved tag keeps the registry provider it was bound
// to earlier. When the lookup label now points somewhere else (a classification
// change between versions, or a label edit), the provider that supplies
// credentials must be the one matched against the URL actually requested.
describe('stored provider binding versus the current lookup label', () => {
  const ACR_SECRET = 'acr-client-secret-value';
  const ACR_CLIENT_ID = 'acr-client-id-value';
  const ACR_BASIC = Buffer.from(`${ACR_CLIENT_ID}:${ACR_SECRET}`).toString('base64');
  let acr: Acr;
  let hub: Hub;

  function createBoundContainer(lookupImage?: string) {
    return {
      id: 'c2',
      name: 'bound',
      watcher: 'docker',
      image: {
        id: 'sha256:def',
        registry: {
          name: 'acr.private',
          url: 'https://myacr.azurecr.io/v2',
          ...(lookupImage ? { lookupImage } : {}),
        },
        name: 'team/app',
        tag: { value: '1.0.0', semver: true },
        digest: { watch: false },
        architecture: 'amd64',
        os: 'linux',
      },
    };
  }

  function expectNoAcrCredentialsSent() {
    const serialized = JSON.stringify(mockAxios.mock.calls);
    expect(serialized).not.toContain(ACR_SECRET);
    expect(serialized).not.toContain(ACR_BASIC);
    expect(serialized).not.toContain('azurecr.io');
    const urls = mockAxios.mock.calls.map(([request]) => String(request.url));
    expect(urls.some((url) => new URL(url).hostname === 'registry-1.docker.io')).toBe(true);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mockAxios.mockResolvedValue({ data: { tags: ['1.0.0'], token: 'anon' }, headers: {} });
    acr = new Acr();
    await acr.register('registry', 'acr', 'private', {
      clientid: ACR_CLIENT_ID,
      clientsecret: ACR_SECRET,
    });
    hub = new Hub();
    await hub.register('registry', 'hub', 'public', {});
  });

  describe('lookup now resolves to Docker Hub', () => {
    test('findNewVersion sends no ACR credentials', async () => {
      mockGetState.mockReturnValue({ registry: { 'acr.private': acr, 'hub.public': hub } });

      await findNewVersion(createBoundContainer('redis:7') as never, createContainerLogger());

      expect(mockAxios).toHaveBeenCalled();
      expectNoAcrCredentialsSent();
    });

    test('probeManifestDigest sends no ACR credentials', async () => {
      mockGetState.mockReturnValue({ registry: { 'acr.private': acr, 'hub.public': hub } });

      // The mocked transport serves no manifest, so the probe rejects. Only the requests matter.
      await probeManifestDigest(
        createBoundContainer('redis:7') as never,
        `sha256:${'ab'.repeat(32)}`,
      ).catch(() => undefined);

      expect(mockAxios).toHaveBeenCalled();
      expectNoAcrCredentialsSent();
    });
  });

  describe('lookup resolves to Docker Hub but no Hub provider matches', () => {
    test('findNewVersion sends zero requests and reports the lookup error', async () => {
      mockGetState.mockReturnValue({ registry: { 'acr.private': acr } });
      const logContainer = createContainerLogger();

      const result = await findNewVersion(createBoundContainer('redis:7') as never, logContainer);

      expect(mockAxios).not.toHaveBeenCalled();
      expect(logContainer.error).toHaveBeenCalledWith('Unsupported registry (acr.private)');
      expect(result.lookupError).toBe('no configured registry matches https://myacr.azurecr.io/v2');
    });

    test('probeManifestDigest sends zero requests and reports the manifest as gone', async () => {
      mockGetState.mockReturnValue({ registry: { 'acr.private': acr } });

      const present = await probeManifestDigest(
        createBoundContainer('redis:7') as never,
        `sha256:${'ab'.repeat(32)}`,
      );

      expect(present).toBe(false);
      expect(mockAxios).not.toHaveBeenCalled();
    });
  });

  describe('an untagged ACR hostname lookup', () => {
    test('findNewVersion still uses ACR', async () => {
      mockGetState.mockReturnValue({ registry: { 'acr.private': acr, 'hub.public': hub } });

      await findNewVersion(
        createBoundContainer('mirror.azurecr.io') as never,
        createContainerLogger(),
      );

      expect(mockAxios).toHaveBeenCalled();
      const urls = mockAxios.mock.calls.map(([request]) => String(request.url));
      expect(urls.every((url) => new URL(url).hostname === 'mirror.azurecr.io')).toBe(true);
    });

    test('probeManifestDigest still uses ACR', async () => {
      mockGetState.mockReturnValue({ registry: { 'acr.private': acr, 'hub.public': hub } });

      await probeManifestDigest(
        createBoundContainer('mirror.azurecr.io') as never,
        `sha256:${'ab'.repeat(32)}`,
      ).catch(() => undefined);

      expect(mockAxios).toHaveBeenCalled();
      const urls = mockAxios.mock.calls.map(([request]) => String(request.url));
      expect(urls.every((url) => new URL(url).hostname === 'mirror.azurecr.io')).toBe(true);
    });
  });
});
