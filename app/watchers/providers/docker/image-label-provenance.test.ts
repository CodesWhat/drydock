import {
  getInspectableImageRef,
  getOperatorAccessLabels,
  hasOperatorOnlyLabels,
  resolveOperatorAccessLabels,
  withoutImageInheritedOperatorLabels,
} from './image-label-provenance.js';
import {
  ddActionExclude,
  ddNotificationInclude,
  ddRegistryLookupImage,
  ddRegistryLookupUrl,
  ddTagInclude,
} from './label.js';

describe('image label provenance for operator-only labels', () => {
  describe('hasOperatorOnlyLabels', () => {
    test('is true only when a registry lookup label is present', () => {
      expect(hasOperatorOnlyLabels({ [ddRegistryLookupImage]: 'ghcr.io/org/app' })).toBe(true);
      expect(hasOperatorOnlyLabels({ [ddRegistryLookupUrl]: 'ghcr.io/org/app' })).toBe(true);
      expect(hasOperatorOnlyLabels({ [ddActionExclude]: 'docker.local' })).toBe(false);
      expect(hasOperatorOnlyLabels({ [ddNotificationInclude]: 'slack.ops' })).toBe(false);
      expect(hasOperatorOnlyLabels({})).toBe(false);
    });
  });

  describe('withoutImageInheritedOperatorLabels', () => {
    test('drops an image-baked dd.registry.lookup.image', () => {
      const result = withoutImageInheritedOperatorLabels(
        { [ddRegistryLookupImage]: 'ghcr.io/other/app', other: 'x' },
        { [ddRegistryLookupImage]: 'ghcr.io/other/app' },
      );
      expect(result).toEqual({ other: 'x' });
    });

    test('drops an image-baked dd.registry.lookup.url alias the same way', () => {
      const result = withoutImageInheritedOperatorLabels(
        { [ddRegistryLookupUrl]: 'ghcr.io/other/app', other: 'x' },
        { [ddRegistryLookupUrl]: 'ghcr.io/other/app' },
      );
      expect(result).toEqual({ other: 'x' });
    });

    test('keeps a lookup label the operator set to a different value than the image', () => {
      const result = withoutImageInheritedOperatorLabels(
        { [ddRegistryLookupImage]: 'ghcr.io/mine/app', [ddRegistryLookupUrl]: 'ghcr.io/mine/app' },
        {
          [ddRegistryLookupImage]: 'ghcr.io/other/app',
          [ddRegistryLookupUrl]: 'ghcr.io/other/app',
        },
      );
      expect(result).toEqual({
        [ddRegistryLookupImage]: 'ghcr.io/mine/app',
        [ddRegistryLookupUrl]: 'ghcr.io/mine/app',
      });
    });

    test('keeps a lookup label the image does not carry', () => {
      const labels = { [ddRegistryLookupImage]: 'ghcr.io/mine/app' };
      expect(withoutImageInheritedOperatorLabels(labels, {})).toBe(labels);
    });

    test('drops a lookup label identical to the image value', () => {
      const result = withoutImageInheritedOperatorLabels(
        { [ddRegistryLookupImage]: 'ghcr.io/same/app' },
        { [ddRegistryLookupImage]: 'ghcr.io/same/app' },
      );
      expect(result).toEqual({});
    });

    test('drops every lookup label when the image labels are unknown', () => {
      const result = withoutImageInheritedOperatorLabels(
        { [ddRegistryLookupImage]: 'ghcr.io/x/app', [ddRegistryLookupUrl]: 'ghcr.io/x/app' },
        undefined,
      );
      expect(result).toEqual({});
    });

    test('never strips labels that only narrow behaviour', () => {
      const labels = { [ddTagInclude]: '^1\\.', [ddActionExclude]: 'docker.local' };
      expect(withoutImageInheritedOperatorLabels(labels, { ...labels })).toBe(labels);
    });

    test('returns the same object when nothing is dropped', () => {
      const labels = { 'dd.watch': 'true' };
      expect(withoutImageInheritedOperatorLabels(labels, {})).toBe(labels);
    });
  });

  describe('resolveOperatorAccessLabels', () => {
    const lookupLabels = {
      [ddRegistryLookupImage]: 'ghcr.io/other/app',
      [ddRegistryLookupUrl]: 'ghcr.io/other/app',
    };

    test('skips the image inspect when no lookup label is present', async () => {
      const getImage = vi.fn();
      const labels = { 'dd.watch': 'true' };
      const result = await resolveOperatorAccessLabels(labels, 'sha256:abc', {
        getImage,
        warn: vi.fn(),
      });
      expect(result).toBe(labels);
      expect(getImage).not.toHaveBeenCalled();
    });

    test('inspects the image by id and drops an image-baked registry lookup label', async () => {
      const getImage = vi.fn().mockReturnValue({
        inspect: vi.fn().mockResolvedValue({ Config: { Labels: { ...lookupLabels } } }),
      });
      const result = await resolveOperatorAccessLabels({ ...lookupLabels, a: 'b' }, 'sha256:abc', {
        getImage,
        warn: vi.fn(),
      });
      expect(getImage).toHaveBeenCalledWith('sha256:abc');
      expect(result).toEqual({ a: 'b' });
    });

    test('keeps a lookup label that differs from the one the image bakes in', async () => {
      const getImage = vi.fn().mockReturnValue({
        inspect: vi.fn().mockResolvedValue({ Config: { Labels: { ...lookupLabels } } }),
      });
      const result = await resolveOperatorAccessLabels(
        { [ddRegistryLookupImage]: 'registry.example.com/mine/app' },
        'sha256:abc',
        { getImage, warn: vi.fn() },
      );
      expect(result).toEqual({ [ddRegistryLookupImage]: 'registry.example.com/mine/app' });
    });

    test('fails closed and warns when the image cannot be inspected', async () => {
      const getImage = vi.fn().mockReturnValue({
        inspect: vi.fn().mockRejectedValue(new Error('no such image')),
      });
      const warn = vi.fn();
      const result = await resolveOperatorAccessLabels({ ...lookupLabels, a: 'b' }, 'sha256:abc', {
        getImage,
        warn,
      });
      expect(result).toEqual({ a: 'b' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('no such image'));
    });

    test('fails closed when the container has no image reference', async () => {
      const getImage = vi.fn();
      const result = await resolveOperatorAccessLabels({ ...lookupLabels }, undefined, {
        getImage,
        warn: vi.fn(),
      });
      expect(result).toEqual({});
      expect(getImage).not.toHaveBeenCalled();
    });

    test('treats an image with no labels as baking in nothing', async () => {
      const getImage = vi.fn().mockReturnValue({ inspect: vi.fn().mockResolvedValue({}) });
      const result = await resolveOperatorAccessLabels({ ...lookupLabels }, 'sha256:abc', {
        getImage,
        warn: vi.fn(),
      });
      expect(result).toEqual(lookupLabels);
    });
  });

  describe('getOperatorAccessLabels', () => {
    const lookupLabels = { [ddRegistryLookupImage]: 'ghcr.io/other/app' };

    function watcherFor(imageLabels: Record<string, string>) {
      const getImage = vi.fn().mockReturnValue({
        inspect: vi.fn().mockResolvedValue({ Config: { Labels: imageLabels } }),
      });
      return { getImage, watcher: { dockerApi: { getImage }, log: { warn: vi.fn() } } };
    }

    test('reads the image by ImageID when the summary has one', async () => {
      const { getImage, watcher } = watcherFor(lookupLabels);
      const result = await getOperatorAccessLabels(
        { Image: 'app:1', ImageID: 'sha256:abc', Labels: { ...lookupLabels } },
        watcher,
      );
      expect(getImage).toHaveBeenCalledWith('sha256:abc');
      expect(result).toEqual({});
    });

    test('falls back to the Image field when there is no ImageID', async () => {
      const { getImage, watcher } = watcherFor(lookupLabels);
      await getOperatorAccessLabels(
        { Image: 'app:1', ImageID: '', Labels: { ...lookupLabels } },
        watcher,
      );
      expect(getImage).toHaveBeenCalledWith('app:1');
    });

    test('tolerates a summary without labels', async () => {
      const { watcher } = watcherFor({});
      expect(await getOperatorAccessLabels({ Image: 'app:1' }, watcher)).toEqual({});
    });
  });
});

describe('getInspectableImageRef', () => {
  test('prefers the image ID and falls back to the image reference', () => {
    expect(getInspectableImageRef({ Image: 'nginx:latest', ImageID: 'sha256:abc' })).toBe(
      'sha256:abc',
    );
    expect(getInspectableImageRef({ Image: 'nginx:latest', ImageID: '' })).toBe('nginx:latest');
    expect(getInspectableImageRef({ Image: 'nginx:latest' })).toBe('nginx:latest');
  });
});
