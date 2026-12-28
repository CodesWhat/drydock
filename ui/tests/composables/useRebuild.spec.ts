import { mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { useRebuild } from '@/composables/useRebuild';
import { BuildApiError, rebuildBuild } from '@/services/builds';
import { makeBuild } from '../helpers/builds';

vi.mock('@/services/builds', async (original) => ({
  ...(await original<typeof import('@/services/builds')>()),
  rebuildBuild: vi.fn(),
}));

function setup() {
  const hooks = { started: vi.fn(), needsValues: vi.fn() };
  let api!: ReturnType<typeof useRebuild>;
  mount(
    defineComponent({
      setup() {
        api = useRebuild(hooks);
        return () => null;
      },
    }),
  );
  return { api, hooks, dialog: useConfirmDialog() };
}

describe('useRebuild', () => {
  beforeEach(() => {
    vi.mocked(rebuildBuild)
      .mockReset()
      .mockResolvedValue(makeBuild({ id: 'n' }));
  });

  it('reports the new build', async () => {
    const { api, hooks } = setup();
    await api.rebuild('b1', 'a:1');
    expect(hooks.started).toHaveBeenCalledWith(expect.objectContaining({ id: 'n' }));
  });

  it.each([
    [[{ name: 'web' }], 'web'],
    [undefined, 'No container'],
  ])('asks before moving a tag (%s)', async (containers, text) => {
    vi.mocked(rebuildBuild).mockRejectedValueOnce(
      new BuildApiError('taken', 409, 'image-tag-exists', { imageId: 'sha256:x', containers }),
    );
    const { api, dialog } = setup();
    await api.rebuild('b1', 'a:1');
    expect(dialog.current.value?.message).toContain(text);
    await dialog.accept();
    expect(rebuildBuild).toHaveBeenLastCalledWith('b1', { replace: { imageId: 'sha256:x' } });
  });

  it('hands over when values have to be typed again', async () => {
    vi.mocked(rebuildBuild).mockRejectedValue(
      new BuildApiError('x', 422, 'image-build-args-required', {}),
    );
    const { api, hooks } = setup();
    await api.rebuild('b1', 'a:1');
    expect(hooks.needsValues).toHaveBeenCalledWith('b1');
  });

  it('keeps any other failure', async () => {
    vi.mocked(rebuildBuild).mockRejectedValue(new Error('busy'));
    const { api } = setup();
    await api.rebuild('b1', 'a:1');
    expect(api.error.value).toBe('busy');
  });
});
