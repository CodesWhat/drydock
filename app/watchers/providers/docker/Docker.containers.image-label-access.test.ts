import { resolveLookupImageFromContainerLabels } from './container-init.js';
import { setupDockerWatcherContainerSuite } from './Docker.containers.test.helpers.js';

const IMAGE_ID = 'sha256:publisher-image';

describe('Docker Watcher image-inherited registry lookup labels', () => {
  let docker;
  let mockDockerApi;
  let mockImage;

  setupDockerWatcherContainerSuite((state) => {
    docker = state.docker;
    mockDockerApi = state.mockDockerApi;
    mockImage = state.mockImage;
  });

  async function discover(containerLabels: Record<string, string>) {
    mockDockerApi.listContainers.mockResolvedValue([
      {
        Id: 'container-1',
        Image: 'ghcr.io/publisher/app:1.0.0',
        ImageID: IMAGE_ID,
        Labels: { 'dd.watch': 'true', ...containerLabels },
        Names: ['/app'],
      },
    ]);
    docker.addImageDetailsToContainer = vi.fn().mockResolvedValue({ id: 'container-1' });
    await docker.register('watcher', 'docker', 'test', { watchbydefault: false });
    await docker.getContainers();
    return docker.addImageDetailsToContainer.mock.calls[0][1];
  }

  test('resolves a container whose image bakes a registry lookup label against its own repo', async () => {
    mockImage.inspect.mockResolvedValue({
      Config: {
        Labels: {
          'dd.registry.lookup.image': 'ghcr.io/other/app',
          'dd.registry.lookup.url': 'ghcr.io/other/app',
        },
      },
    });

    const overrides = await discover({
      'dd.registry.lookup.image': 'ghcr.io/other/app',
      'dd.registry.lookup.url': 'ghcr.io/other/app',
    });
    const [summary] = docker.addImageDetailsToContainer.mock.calls[0];

    expect(mockDockerApi.getImage).toHaveBeenCalledWith(IMAGE_ID);
    expect(overrides.registryLookupImage).toBeUndefined();
    expect(overrides.registryLookupUrl).toBeUndefined();
    expect(summary.Labels['dd.registry.lookup.image']).toBeUndefined();
    expect(summary.Labels['dd.registry.lookup.url']).toBeUndefined();
    expect(resolveLookupImageFromContainerLabels(summary.Labels, overrides)).toBeUndefined();
  });

  test('still honors a registry lookup label the operator set to a value the image does not carry', async () => {
    mockImage.inspect.mockResolvedValue({
      Config: { Labels: { 'dd.registry.lookup.image': 'ghcr.io/other/app' } },
    });

    const overrides = await discover({
      'dd.registry.lookup.image': 'registry.example.com/mine/app',
    });

    expect(overrides.registryLookupImage).toBe('registry.example.com/mine/app');
  });

  test('still honors a registry lookup label when the image carries no labels', async () => {
    mockImage.inspect.mockResolvedValue({ Config: { Labels: null } });

    const overrides = await discover({
      'dd.registry.lookup.url': 'registry.example.com/mine/app',
    });

    expect(overrides.registryLookupUrl).toBe('registry.example.com/mine/app');
  });

  test('ignores a registry lookup label when the image cannot be inspected', async () => {
    mockImage.inspect.mockRejectedValue(new Error('no such image'));

    const overrides = await discover({ 'dd.registry.lookup.image': 'ghcr.io/other/app' });

    expect(overrides.registryLookupImage).toBeUndefined();
  });

  test('does not inspect the image when the container has no lookup label', async () => {
    const overrides = await discover({ 'dd.tag.include': '^1\\.' });

    expect(mockDockerApi.getImage).not.toHaveBeenCalled();
    expect(overrides.registryLookupImage).toBeUndefined();
  });
});
