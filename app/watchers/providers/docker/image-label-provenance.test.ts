import {
  getOperatorAccessLabels,
  hasOperatorOnlyLabels,
  resolveOperatorAccessLabels,
  withoutImageInheritedOperatorLabels,
} from './image-label-provenance.js';
import {
  ddActionAuto,
  ddActionExclude,
  ddActionInclude,
  ddNotificationInclude,
  ddRegistryLookupImage,
  ddRegistryLookupUrl,
  ddTagInclude,
} from './label.js';

describe('image label provenance for operator-only labels', () => {
  describe('hasOperatorOnlyLabels', () => {
    test('is true only when an access grant or a registry lookup label is present', () => {
      expect(hasOperatorOnlyLabels({ [ddActionInclude]: 'docker.local' })).toBe(true);
      expect(hasOperatorOnlyLabels({ [ddActionAuto]: 'docker.local' })).toBe(true);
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

    test('drops grant labels whose value is the one the image bakes in', () => {
      const result = withoutImageInheritedOperatorLabels(
        { [ddActionInclude]: 'docker.local', [ddActionAuto]: 'docker.local', other: 'x' },
        { [ddActionInclude]: 'docker.local', [ddActionAuto]: 'docker.local' },
      );
      expect(result).toEqual({ other: 'x' });
    });

    test('keeps a grant label the operator set to a different value than the image', () => {
      const result = withoutImageInheritedOperatorLabels(
        { [ddActionInclude]: 'docker.prod' },
        { [ddActionInclude]: 'docker.local' },
      );
      expect(result).toEqual({ [ddActionInclude]: 'docker.prod' });
    });

    test('keeps a grant label the image does not carry', () => {
      const labels = { [ddActionAuto]: 'docker.local' };
      expect(withoutImageInheritedOperatorLabels(labels, {})).toEqual(labels);
    });

    test('drops every grant label when the image labels are unknown', () => {
      const result = withoutImageInheritedOperatorLabels(
        { [ddActionInclude]: 'docker.local', [ddActionAuto]: 'docker.local', keep: 'y' },
        undefined,
      );
      expect(result).toEqual({ keep: 'y' });
    });

    test('never strips exclusions, notification routing or unrelated labels', () => {
      const labels = {
        [ddActionExclude]: 'docker.local',
        [ddNotificationInclude]: 'slack.ops',
        'dd.watch': 'true',
      };
      expect(withoutImageInheritedOperatorLabels(labels, { ...labels })).toEqual(labels);
    });

    test('returns the same object when nothing is dropped', () => {
      const labels = { 'dd.watch': 'true' };
      expect(withoutImageInheritedOperatorLabels(labels, {})).toBe(labels);
    });
  });

  describe('resolveOperatorAccessLabels', () => {
    const grantLabels = { [ddActionInclude]: 'docker.local', [ddActionAuto]: 'docker.local' };

    test('skips the image inspect when no grant label is present', async () => {
      const getImage = vi.fn();
      const labels = { 'dd.watch': 'true' };
      const result = await resolveOperatorAccessLabels(labels, 'sha256:abc', {
        getImage,
        warn: vi.fn(),
      });
      expect(result).toBe(labels);
      expect(getImage).not.toHaveBeenCalled();
    });

    test('inspects the image by id and drops image-baked grants', async () => {
      const inspect = vi.fn().mockResolvedValue({ Config: { Labels: { ...grantLabels } } });
      const getImage = vi.fn().mockReturnValue({ inspect });
      const result = await resolveOperatorAccessLabels({ ...grantLabels, a: 'b' }, 'sha256:abc', {
        getImage,
        warn: vi.fn(),
      });
      expect(getImage).toHaveBeenCalledWith('sha256:abc');
      expect(result).toEqual({ a: 'b' });
    });

    test('fails closed and warns when the image cannot be inspected', async () => {
      const getImage = vi.fn().mockReturnValue({
        inspect: vi.fn().mockRejectedValue(new Error('no such image')),
      });
      const warn = vi.fn();
      const result = await resolveOperatorAccessLabels({ ...grantLabels, a: 'b' }, 'sha256:abc', {
        getImage,
        warn,
      });
      expect(result).toEqual({ a: 'b' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('no such image'));
    });

    test('fails closed when the container has no image reference', async () => {
      const getImage = vi.fn();
      const result = await resolveOperatorAccessLabels({ ...grantLabels }, undefined, {
        getImage,
        warn: vi.fn(),
      });
      expect(result).toEqual({});
      expect(getImage).not.toHaveBeenCalled();
    });

    test('inspects the image and drops an image-baked registry lookup label', async () => {
      const lookupLabels = {
        [ddRegistryLookupImage]: 'ghcr.io/other/app',
        [ddRegistryLookupUrl]: 'ghcr.io/other/app',
      };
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

    test('drops a registry lookup label when the image cannot be inspected', async () => {
      const getImage = vi.fn().mockReturnValue({
        inspect: vi.fn().mockRejectedValue(new Error('no such image')),
      });
      const result = await resolveOperatorAccessLabels(
        { [ddRegistryLookupImage]: 'ghcr.io/other/app', a: 'b' },
        'sha256:abc',
        { getImage, warn: vi.fn() },
      );
      expect(result).toEqual({ a: 'b' });
    });

    test('treats an image with no labels as baking in nothing', async () => {
      const getImage = vi.fn().mockReturnValue({ inspect: vi.fn().mockResolvedValue({}) });
      const result = await resolveOperatorAccessLabels({ ...grantLabels }, 'sha256:abc', {
        getImage,
        warn: vi.fn(),
      });
      expect(result).toEqual(grantLabels);
    });
  });

  describe('getOperatorAccessLabels', () => {
    const grantLabels = { [ddActionInclude]: 'docker.local' };

    function watcherFor(imageLabels: Record<string, string>) {
      const getImage = vi.fn().mockReturnValue({
        inspect: vi.fn().mockResolvedValue({ Config: { Labels: imageLabels } }),
      });
      return { getImage, watcher: { dockerApi: { getImage }, log: { warn: vi.fn() } } };
    }

    test('reads the image by ImageID when the summary has one', async () => {
      const { getImage, watcher } = watcherFor(grantLabels);
      const result = await getOperatorAccessLabels(
        { Image: 'app:1', ImageID: 'sha256:abc', Labels: { ...grantLabels } },
        watcher,
      );
      expect(getImage).toHaveBeenCalledWith('sha256:abc');
      expect(result).toEqual({});
    });

    test('falls back to the Image field when there is no ImageID', async () => {
      const { getImage, watcher } = watcherFor(grantLabels);
      await getOperatorAccessLabels(
        { Image: 'app:1', ImageID: '', Labels: { ...grantLabels } },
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
  test('prefers the image ID and falls back to the image reference', async () => {
    const { getInspectableImageRef } = await import('./image-label-provenance.js');
    expect(getInspectableImageRef({ Image: 'nginx:latest', ImageID: 'sha256:abc' })).toBe(
      'sha256:abc',
    );
    expect(getInspectableImageRef({ Image: 'nginx:latest', ImageID: '' })).toBe('nginx:latest');
    expect(getInspectableImageRef({ Image: 'nginx:latest' })).toBe('nginx:latest');
  });
});
