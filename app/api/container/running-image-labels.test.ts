import { createRunningImageLabelsReader } from './running-image-labels.js';

function buildContainer(overrides: Record<string, unknown> = {}) {
  return { id: 'web-id', name: 'web', watcher: 'local', ...overrides } as never;
}

function buildWatcher(options: {
  image?: string | undefined;
  labels?: unknown;
  inspectContainer?: () => Promise<unknown>;
  inspectImage?: () => Promise<unknown>;
}) {
  const getImage = vi.fn(() => ({
    inspect: options.inspectImage ?? (async () => ({ Config: { Labels: options.labels } })),
  }));
  const getContainer = vi.fn(() => ({
    inspect: options.inspectContainer ?? (async () => ({ Image: options.image })),
  }));
  return { dockerApi: { getContainer, getImage }, getContainer, getImage };
}

describe('createRunningImageLabelsReader', () => {
  test('inspects the container, then its image by id, and returns the labels', async () => {
    const watcher = buildWatcher({ image: 'sha256:abc', labels: { a: '1' } });
    const read = createRunningImageLabelsReader({
      getWatchers: () => ({ 'docker.local': watcher }),
    });

    await expect(read(buildContainer())).resolves.toEqual({ a: '1' });
    expect(watcher.getContainer).toHaveBeenCalledWith('web-id');
    expect(watcher.getImage).toHaveBeenCalledWith('sha256:abc');
  });

  test('is undefined when the image labels are not an object', async () => {
    const watcher = buildWatcher({ image: 'sha256:abc', labels: 'oops' });
    const read = createRunningImageLabelsReader({
      getWatchers: () => ({ 'docker.local': watcher }),
    });
    await expect(read(buildContainer())).resolves.toBeUndefined();
  });

  test('returns an empty object when the image has no labels', async () => {
    const watcher = buildWatcher({ image: 'sha256:abc', labels: null });
    const read = createRunningImageLabelsReader({
      getWatchers: () => ({ 'docker.local': watcher }),
    });
    await expect(read(buildContainer())).resolves.toEqual({});
  });

  test('is undefined when no local watcher exists, including for agent containers', async () => {
    const read = createRunningImageLabelsReader({ getWatchers: () => ({}) });
    await expect(read(buildContainer())).resolves.toBeUndefined();
    await expect(read(buildContainer({ agent: 'edge-1' }))).resolves.toBeUndefined();
  });

  test('is undefined when the container has no image id', async () => {
    const watcher = buildWatcher({ image: undefined });
    const read = createRunningImageLabelsReader({
      getWatchers: () => ({ 'docker.local': watcher }),
    });
    await expect(read(buildContainer())).resolves.toBeUndefined();
    expect(watcher.getImage).not.toHaveBeenCalled();
  });

  test.each([
    ['container inspect', { inspectContainer: async () => Promise.reject(new Error('gone')) }],
    [
      'image inspect',
      { image: 'sha256:abc', inspectImage: async () => Promise.reject(new Error('gone')) },
    ],
  ])('is undefined when %s fails', async (_name, options) => {
    const read = createRunningImageLabelsReader({
      getWatchers: () => ({ 'docker.local': buildWatcher(options) }),
    });
    await expect(read(buildContainer())).resolves.toBeUndefined();
  });
});
