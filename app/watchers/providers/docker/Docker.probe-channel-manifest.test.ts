import { createContainerFixture } from '../../../test/helpers.js';

const registryMocks = vi.hoisted(() => ({ getState: vi.fn() }));

vi.mock('../../../store/container.js', () => ({ getContainer: vi.fn() }));
vi.mock('../../../registry/index.js', () => registryMocks);

import Docker from './Docker.js';

describe('Docker.probeChannelManifest', () => {
  test('asks the container registry whether it still serves a digest', async () => {
    const getImageManifestDigest = vi.fn().mockResolvedValue({ digest: 'sha256:old' });
    registryMocks.getState.mockReturnValue({
      registry: {
        registry: {
          match: () => true,
          normalizeImage: (image: unknown) => image,
          getImageManifestDigest,
        },
      },
    });
    const container = createContainerFixture({
      image: { ...createContainerFixture().image, registry: { name: 'registry', url: 'hub' } },
    });

    await expect(new Docker().probeChannelManifest(container as never, 'sha256:old')).resolves.toBe(
      true,
    );

    expect(getImageManifestDigest).toHaveBeenCalledWith(expect.anything(), 'sha256:old', {});
  });
});
