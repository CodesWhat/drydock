import { flushPromises, mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';

const mockUpdateContainer = vi.fn();
const mockToast = {
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
};
const mockUpdateMode = ref<'notify' | 'manual' | 'auto'>('manual');

vi.mock('@/services/container-actions', () => ({
  updateContainer: (...args: any[]) => mockUpdateContainer(...args),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => mockToast,
}));

vi.mock('@/composables/useUpdateMode', () => ({
  useUpdateMode: () => ({ updateMode: mockUpdateMode }),
}));

import ContainerUpdateDialog from '@/components/containers/ContainerUpdateDialog.vue';

function factory(props: Record<string, any> = {}, global: Record<string, any> = {}) {
  return mount(ContainerUpdateDialog, {
    attachTo: document.body,
    global,
    props: { containerId: 'c1', ...props },
  });
}

function dialogRoot(): HTMLElement {
  return document.body.querySelector('.fixed.inset-0') as HTMLElement;
}

describe('ContainerUpdateDialog coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateMode.value = 'manual';
  });

  it('omits the kind suffix when a tag change has no update kind', () => {
    const wrapper = factory({
      containerName: 'web',
      currentTag: '1.0',
      newTag: '1.1',
      updateKind: null,
    });
    const text = document.body.querySelector('#container-update-dialog-desc')?.textContent ?? '';
    expect(text).toContain('web');
    expect(text).not.toContain('(');
    wrapper.unmount();
  });

  it('ignores a second Enter while an update is already running', async () => {
    let resolveUpdate: (() => void) | undefined;
    mockUpdateContainer.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveUpdate = resolve;
        }),
    );
    const wrapper = factory({ containerName: 'web' });
    const root = dialogRoot();
    root.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await nextTick();
    root.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await nextTick();
    expect(mockUpdateContainer).toHaveBeenCalledTimes(1);
    resolveUpdate?.();
    await flushPromises();
    expect(wrapper.emitted('updated')).toEqual([['c1']]);
    wrapper.unmount();
  });

  it('ignores keys that reach the backdrop after the dialog started closing', async () => {
    const wrapper = factory({ containerName: 'web' }, { stubs: { transition: false } });
    const root = dialogRoot();
    await wrapper.setProps({ containerId: null });
    root.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    root.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushPromises();
    expect(wrapper.emitted('update:containerId')).toBeUndefined();
    expect(mockUpdateContainer).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('warns about GPU access only for a GPU container', () => {
    const wrapper = factory({ gpuAssigned: true }, { stubs: { GpuUpdateWarning: true } });
    expect(document.body.querySelector('gpu-update-warning-stub')).not.toBeNull();
    wrapper.unmount();
  });
});
