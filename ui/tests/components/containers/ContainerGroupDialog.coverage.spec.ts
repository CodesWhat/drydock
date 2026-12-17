import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import ContainerGroupDialog from '@/components/containers/ContainerGroupDialog.vue';

const container = { id: 'c1', name: 'nginx' } as never;

function factory(props: Record<string, unknown> = {}) {
  return mount(ContainerGroupDialog, {
    props: {
      container,
      initialGroup: 'web',
      hasManualOverride: false,
      suggestions: ['web', 'db'],
      ...props,
    },
    attachTo: document.body,
    global: {
      stubs: {
        Transition: { template: '<slot />' },
        AppButton: { template: '<button><slot /></button>' },
      },
    },
  });
}

function overlay(): HTMLElement {
  const el = document.body.querySelector<HTMLElement>('.fixed.inset-0');
  if (!el) throw new Error('dialog overlay missing');
  return el;
}

describe('ContainerGroupDialog coverage', () => {
  it('emits close on a pointerdown on the backdrop', async () => {
    const wrapper = factory();

    overlay().dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await nextTick();

    expect(wrapper.emitted('close')).toHaveLength(1);
    wrapper.unmount();
  });

  it('emits close when Escape is pressed inside the dialog', async () => {
    const wrapper = factory();

    overlay().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await nextTick();

    expect(wrapper.emitted('close')).toHaveLength(1);
    wrapper.unmount();
  });

  it('does not save a blank group name', async () => {
    const wrapper = factory({ initialGroup: '   ' });
    await wrapper.setProps({ container: null });
    await wrapper.setProps({ container });
    await nextTick();

    document.body.querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true }));
    await nextTick();

    expect(wrapper.emitted('save')).toBeUndefined();
    wrapper.unmount();
  });

  it('emits clear from the clear button when a manual override exists', async () => {
    const wrapper = factory({ hasManualOverride: true });

    document.body.querySelector<HTMLButtonElement>('[data-test="clear-container-group"]')?.click();
    await nextTick();

    expect(wrapper.emitted('clear')).toHaveLength(1);
    wrapper.unmount();
  });

  it('closes when the container is removed and refills the group name on reopen', async () => {
    const wrapper = factory();
    await wrapper.setProps({ container: null });
    await nextTick();
    expect(document.body.querySelector('#container-group-name')).toBeNull();

    await wrapper.setProps({ container });
    await nextTick();

    expect(document.body.querySelector<HTMLInputElement>('#container-group-name')?.value).toBe(
      'web',
    );
    wrapper.unmount();
  });
});
