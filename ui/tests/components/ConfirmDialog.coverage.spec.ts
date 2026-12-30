import { mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import ConfirmDialog from '@/components/ConfirmDialog.vue';

const visible = ref(false);
const current = ref<any>(null);
const accept = vi.fn();
const reject = vi.fn();
const dismiss = vi.fn();

vi.mock('@/composables/useConfirmDialog', () => ({
  useConfirmDialog: () => ({
    visible,
    current,
    accept,
    reject,
    dismiss,
  }),
}));

function showDialog(overrides: Record<string, unknown> = {}) {
  visible.value = true;
  current.value = {
    header: 'Confirm action',
    message: 'Proceed?',
    ...overrides,
  };
}

function pressEnterOn(target: EventTarget) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
}

describe('ConfirmDialog coverage', () => {
  beforeEach(() => {
    visible.value = false;
    current.value = null;
    accept.mockClear();
    reject.mockClear();
    dismiss.mockClear();
  });

  it('ignores keys while the dialog is hidden or has no content', async () => {
    const wrapper = mount(ConfirmDialog);
    globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    visible.value = true;
    await nextTick();
    globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(dismiss).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('falls back to the translated default labels', async () => {
    const wrapper = mount(ConfirmDialog);
    showDialog();
    await nextTick();
    const labels = Array.from(document.body.querySelectorAll('[role="dialog"] button')).map(
      (button) => button.getAttribute('aria-label'),
    );
    expect(labels).toEqual(['Cancel', 'Confirm']);
    wrapper.unmount();
  });

  it('styles the accept button by severity', async () => {
    const wrapper = mount(ConfirmDialog);
    showDialog({ severity: 'danger' });
    await nextTick();
    const accepted = document.body.querySelectorAll<HTMLElement>('[role="dialog"] button')[1];
    expect(accepted.getAttribute('style')).toContain('--dd-danger');
    wrapper.unmount();
  });

  it('dismisses when the backdrop itself is pressed', async () => {
    const wrapper = mount(ConfirmDialog);
    showDialog();
    await nextTick();
    const backdrop = document.body.querySelector('.fixed.inset-0') as HTMLElement;
    backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(dismiss).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('does not accept on Enter inside a textarea or a text input', async () => {
    const wrapper = mount(ConfirmDialog);
    showDialog();
    await nextTick();
    const textarea = document.body.appendChild(document.createElement('textarea'));
    const text = document.body.appendChild(document.createElement('input'));
    pressEnterOn(textarea);
    pressEnterOn(text);
    expect(accept).not.toHaveBeenCalled();
    textarea.remove();
    text.remove();
    wrapper.unmount();
  });

  it('accepts on Enter from a div and the window, not from a checkbox', async () => {
    const wrapper = mount(ConfirmDialog);
    showDialog();
    await nextTick();
    const checkbox = document.body.appendChild(document.createElement('input'));
    checkbox.type = 'checkbox';
    const div = document.body.appendChild(document.createElement('div'));
    pressEnterOn(checkbox);
    pressEnterOn(div);
    globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(accept).toHaveBeenCalledTimes(2);
    checkbox.remove();
    div.remove();
    wrapper.unmount();
  });

  it('ignores other keys and modified Enter', async () => {
    const wrapper = mount(ConfirmDialog);
    showDialog();
    await nextTick();
    globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true }));
    expect(accept).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});
