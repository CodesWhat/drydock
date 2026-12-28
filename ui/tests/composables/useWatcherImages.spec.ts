import { flushPromises } from '@vue/test-utils';
import { effectScope } from 'vue';
import { useWatcherImages } from '@/composables/useWatcherImages';
import { getWatcherImages, saveWatcherImages } from '@/services/watcher-images';

vi.mock('@/services/watcher-images', async (original) => ({
  ...(await original<typeof import('@/services/watcher-images')>()),
  getWatcherImages: vi.fn(),
  saveWatcherImages: vi.fn(),
}));

const revision = 'a'.repeat(43);

function setup() {
  const scope = effectScope();
  const images = scope.run(() => useWatcherImages(() => 'files'));
  return { scope, images: images as NonNullable<typeof images> };
}

describe('image list editor guards', () => {
  beforeEach(() => {
    vi.mocked(getWatcherImages)
      .mockReset()
      .mockResolvedValue({
        watcher: 'files',
        path: '/config/images.yml',
        available: true,
        revision,
        writable: true,
        entries: [{ name: 'web', image: 'nginx:1', labels: {}, raw: 'nginx:1' }],
      });
    vi.mocked(saveWatcherImages).mockReset();
  });

  it('ignores every edit action until a writable list is loaded', async () => {
    const { scope, images } = setup();
    images.startAdd();
    images.startEdit('web');
    images.askRemove('web');
    await images.submitForm();
    await images.confirmRemove();
    expect(images.form.value).toBeUndefined();
    expect(images.pendingRemove.value).toBe('');
    expect(saveWatcherImages).not.toHaveBeenCalled();
    scope.stop();
  });

  it('ignores an edit of an entry that is not in the list and a submit with no form', async () => {
    const { scope, images } = setup();
    await images.open();
    images.startEdit('missing');
    expect(images.form.value).toBeUndefined();
    await images.submitForm();
    await images.confirmRemove();
    expect(saveWatcherImages).not.toHaveBeenCalled();
    scope.stop();
  });

  it('does not open again while a load is running', async () => {
    const { scope, images } = setup();
    const first = images.open();
    await images.open();
    await first;
    expect(getWatcherImages).toHaveBeenCalledTimes(1);
    scope.stop();
  });

  it('does not send a second save while one is running', async () => {
    const { scope, images } = setup();
    await images.open();
    images.askRemove('web');
    let finish: (value: never) => void = () => {};
    vi.mocked(saveWatcherImages).mockReturnValue(new Promise((done) => (finish = done as never)));
    const first = images.confirmRemove();
    await images.confirmRemove();
    expect(saveWatcherImages).toHaveBeenCalledTimes(1);
    finish({ status: 400, saved: false, applied: false, errors: [] } as never);
    await first;
    await flushPromises();
    scope.stop();
  });

  it('cancels its state when its scope is disposed', async () => {
    const { scope, images } = setup();
    await images.open();
    expect(images.active.value).toBe(true);
    scope.stop();
    expect(images.active.value).toBe(false);
    expect(images.entries.value).toEqual([]);
  });
});
