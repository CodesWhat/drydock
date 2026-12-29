import { Readable } from 'node:stream';
import { describe, expect, test, vi } from 'vitest';
import { createLocalImageSourceResolver } from './local-image.js';
import { LocalImageUnsupportedError } from './local-image-source.js';

const imageId = ['sha256', 'c'.repeat(64)].join(':');

function localContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'container-1',
    name: 'app1',
    watcher: 'local',
    image: { id: imageId, isLocalImage: true },
    ...overrides,
  } as never;
}

describe('createLocalImageSourceResolver', () => {
  test('returns nothing for an image that has a registry copy', () => {
    const getWatchers = vi.fn(() => ({}));
    const resolve = createLocalImageSourceResolver({ getWatchers });

    expect(
      resolve(localContainer({ image: { id: imageId, isLocalImage: false } })),
    ).toBeUndefined();
    expect(getWatchers).not.toHaveBeenCalled();
  });

  test('exports a local image from the engine of the watcher that owns the container', async () => {
    const archive = Readable.from([Buffer.from('tar-bytes')]);
    const get = vi.fn(async () => archive);
    const getImage = vi.fn(() => ({ get }));
    const resolve = createLocalImageSourceResolver({
      getWatchers: () => ({ 'docker.local': { dockerApi: { getImage } } }),
    });

    const source = resolve(localContainer());

    expect(source?.imageId).toBe(imageId);
    expect(getImage).not.toHaveBeenCalled();
    await expect(source?.exportImage()).resolves.toBe(archive);
    expect(getImage).toHaveBeenCalledWith(imageId);
  });

  test('finds the watcher by its registry id, so a second watcher is not mixed up', async () => {
    const otherGet = vi.fn();
    const get = vi.fn(async () => Readable.from([]));
    const resolve = createLocalImageSourceResolver({
      getWatchers: () => ({
        'docker.local': { dockerApi: { getImage: () => ({ get: otherGet }) } },
        'docker.nas': { dockerApi: { getImage: () => ({ get }) } },
      }),
    });

    await resolve(localContainer({ watcher: 'nas' }))?.exportImage();

    expect(get).toHaveBeenCalledTimes(1);
    expect(otherGet).not.toHaveBeenCalled();
  });

  test('reports an agent-hosted image as unsupported instead of reaching for a registry', async () => {
    const getImage = vi.fn(() => ({ get: vi.fn() }));
    const resolve = createLocalImageSourceResolver({
      getWatchers: () => ({ 'edge.docker.local': { dockerApi: { getImage } } }),
    });

    const source = resolve(localContainer({ agent: 'edge' }));

    expect(source?.imageId).toBe(imageId);
    await expect(source?.exportImage()).rejects.toBeInstanceOf(LocalImageUnsupportedError);
    await expect(source?.exportImage()).rejects.toThrow(
      /locally built image.*agent "edge".*cannot export images from an agent.*not supported.*registry/s,
    );
    expect(getImage).not.toHaveBeenCalled();
  });

  test('reports a missing Docker engine with the container name', async () => {
    const resolve = createLocalImageSourceResolver({ getWatchers: () => ({}) });

    await expect(resolve(localContainer())?.exportImage()).rejects.toThrow(
      /Container app1.*Docker watcher "local".*no engine connection/s,
    );
  });

  test('reports an engine that cannot export images the same way', async () => {
    const resolve = createLocalImageSourceResolver({
      getWatchers: () => ({ 'docker.local': { dockerApi: {} } }),
    });

    const source = resolve(localContainer());

    await expect(source?.exportImage()).rejects.toBeInstanceOf(LocalImageUnsupportedError);
  });

  test('reports an engine that cannot read the image', async () => {
    const resolve = createLocalImageSourceResolver({
      getWatchers: () => ({
        'docker.local': {
          dockerApi: {
            getImage: () => ({
              get: async () => {
                throw new Error('no such image');
              },
            }),
          },
        },
      }),
    });

    await expect(resolve(localContainer())?.exportImage()).rejects.toThrow('no such image');
  });
});

test('the unsupported-image error identifies itself by name', () => {
  const error = new LocalImageUnsupportedError('no engine here');

  expect(String(error)).toBe('LocalImageUnsupportedError: no engine here');
});
