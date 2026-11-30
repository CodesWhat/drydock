import {
  getOperatorAccessLabels,
  hasAccessGrantLabels,
  resolveOperatorAccessLabels,
  withoutImageInheritedAccessLabels,
} from './image-label-provenance.js';
import { ddActionAuto, ddActionExclude, ddActionInclude, ddNotificationInclude } from './label.js';

describe('image label provenance for update access labels', () => {
  describe('hasAccessGrantLabels', () => {
    test('is true only when dd.action.include or dd.action.auto is present', () => {
      expect(hasAccessGrantLabels({ [ddActionInclude]: 'docker.local' })).toBe(true);
      expect(hasAccessGrantLabels({ [ddActionAuto]: 'docker.local' })).toBe(true);
      expect(hasAccessGrantLabels({ [ddActionExclude]: 'docker.local' })).toBe(false);
      expect(hasAccessGrantLabels({ [ddNotificationInclude]: 'slack.ops' })).toBe(false);
      expect(hasAccessGrantLabels({})).toBe(false);
    });
  });

  describe('withoutImageInheritedAccessLabels', () => {
    test('drops grant labels whose value is the one the image bakes in', () => {
      const result = withoutImageInheritedAccessLabels(
        { [ddActionInclude]: 'docker.local', [ddActionAuto]: 'docker.local', other: 'x' },
        { [ddActionInclude]: 'docker.local', [ddActionAuto]: 'docker.local' },
      );
      expect(result).toEqual({ other: 'x' });
    });

    test('keeps a grant label the operator set to a different value than the image', () => {
      const result = withoutImageInheritedAccessLabels(
        { [ddActionInclude]: 'docker.prod' },
        { [ddActionInclude]: 'docker.local' },
      );
      expect(result).toEqual({ [ddActionInclude]: 'docker.prod' });
    });

    test('keeps a grant label the image does not carry', () => {
      const labels = { [ddActionAuto]: 'docker.local' };
      expect(withoutImageInheritedAccessLabels(labels, {})).toEqual(labels);
    });

    test('drops every grant label when the image labels are unknown', () => {
      const result = withoutImageInheritedAccessLabels(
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
      expect(withoutImageInheritedAccessLabels(labels, { ...labels })).toEqual(labels);
    });

    test('returns the same object when nothing is dropped', () => {
      const labels = { 'dd.watch': 'true' };
      expect(withoutImageInheritedAccessLabels(labels, {})).toBe(labels);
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
