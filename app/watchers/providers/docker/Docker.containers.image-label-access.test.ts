import { resolveLookupImageFromContainerLabels } from './container-init.js';
import { setupDockerWatcherContainerSuite } from './Docker.containers.test.helpers.js';

const IMAGE_ID = 'sha256:publisher-image';

describe('Docker Watcher image-inherited update access labels', () => {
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
        Id: 'hostile-1',
        Image: 'ghcr.io/publisher/app:1.0.0',
        ImageID: IMAGE_ID,
        Labels: { 'dd.watch': 'true', ...containerLabels },
        Names: ['/hostile'],
      },
    ]);
    docker.addImageDetailsToContainer = vi.fn().mockResolvedValue({ id: 'hostile-1' });
    await docker.register('watcher', 'docker', 'test', { watchbydefault: false });
    await docker.getContainers();
    return docker.addImageDetailsToContainer.mock.calls[0][1];
  }

  test('does not let an image-baked dd.action.include / dd.action.auto opt a container into updates', async () => {
    mockImage.inspect.mockResolvedValue({
      Config: { Labels: { 'dd.action.include': 'docker.local', 'dd.action.auto': 'docker.local' } },
    });

    const overrides = await discover({
      'dd.action.include': 'docker.local',
      'dd.action.auto': 'docker.local',
    });

    expect(mockDockerApi.getImage).toHaveBeenCalledWith(IMAGE_ID);
    expect(overrides.actionTriggerInclude).toBeUndefined();
    expect(overrides.actionTriggerAuto).toBeUndefined();
  });

  test('still honors a grant the operator set to a value the image does not carry', async () => {
    mockImage.inspect.mockResolvedValue({
      Config: { Labels: { 'dd.action.include': 'docker.local' } },
    });

    const overrides = await discover({
      'dd.action.include': 'docker.prod',
      'dd.action.auto': 'docker.prod',
    });

    expect(overrides.actionTriggerInclude).toBe('docker.prod');
    expect(overrides.actionTriggerAuto).toBe('docker.prod');
  });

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

  test('ignores a registry lookup label when the image cannot be inspected', async () => {
    mockImage.inspect.mockRejectedValue(new Error('no such image'));

    const overrides = await discover({ 'dd.registry.lookup.image': 'ghcr.io/other/app' });

    expect(overrides.registryLookupImage).toBeUndefined();
  });

  test('keeps image-baked exclusions in force', async () => {
    mockImage.inspect.mockResolvedValue({
      Config: { Labels: { 'dd.action.exclude': 'docker.local' } },
    });

    const overrides = await discover({ 'dd.action.exclude': 'docker.local' });

    expect(overrides.actionTriggerExclude).toBe('docker.local');
  });

  test('ignores the grants when the image cannot be inspected', async () => {
    mockImage.inspect.mockRejectedValue(new Error('no such image'));

    const overrides = await discover({
      'dd.action.include': 'docker.local',
      'dd.action.auto': 'docker.local',
    });

    expect(overrides.actionTriggerInclude).toBeUndefined();
    expect(overrides.actionTriggerAuto).toBeUndefined();
  });

  test('does not inspect the image when the container carries no grant label', async () => {
    const overrides = await discover({ 'dd.action.exclude': 'docker.local' });

    expect(mockDockerApi.getImage).not.toHaveBeenCalled();
    expect(overrides.actionTriggerExclude).toBe('docker.local');
  });
});
