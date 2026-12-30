import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { defineComponent, ref } from 'vue';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { useFocusTrap } from '@/composables/useFocusTrap';

enableAutoUnmount(afterEach);

const confirm = useConfirmDialog();
const accept = vi.fn();
const reject = vi.fn();

function addButton(id: string): HTMLButtonElement {
  const button = document.body.appendChild(document.createElement('button'));
  button.id = id;
  return button;
}

async function open(overrides: Record<string, unknown> = {}) {
  confirm.require({ header: 'Delete', message: 'Sure?', accept, reject, ...overrides });
  await flushPromises();
}

const dialog = () => document.body.querySelector('[role="dialog"][aria-modal]') as HTMLElement;
const buttons = () => Array.from(dialog().querySelectorAll('button'));
const link = () => dialog().querySelector('a') as HTMLAnchorElement;

function press(key: string, init: KeyboardEventInit = {}, target = document.activeElement) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  (target ?? document.body).dispatchEvent(event);
  return event;
}

describe('ConfirmDialog focus and keys', () => {
  let opener: HTMLButtonElement;

  beforeEach(() => {
    accept.mockReset();
    reject.mockReset();
    confirm.dismiss();
    document.body.innerHTML = '';
    opener = addButton('opener');
    opener.focus();
    mount(ConfirmDialog, { attachTo: document.body });
  });

  it('focuses the dialog container on open', async () => {
    await open();
    expect(dialog().getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(dialog());
  });

  it('accepts on Enter from the container and returns focus', async () => {
    await open();
    const event = press('Enter');
    await flushPromises();
    expect(event.defaultPrevented).toBe(true);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
  });

  it('leaves Enter on Cancel to the button, which rejects without accepting', async () => {
    await open();
    const cancel = buttons()[0];
    cancel.focus();
    const event = press('Enter');
    expect(event.defaultPrevented).toBe(false);
    cancel.click();
    await flushPromises();
    expect(reject).toHaveBeenCalledTimes(1);
    expect(accept).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
  });

  it('leaves Enter on the link to the link', async () => {
    await open({ link: { href: '#docs', label: 'Docs' } });
    link().focus();
    const event = press('Enter');
    expect(event.defaultPrevented).toBe(false);
    expect(accept).not.toHaveBeenCalled();
    expect(dialog()).toBeTruthy();
  });

  it('accepts once, through the click, on Enter on the confirm button', async () => {
    await open();
    const confirmButton = buttons()[1];
    confirmButton.focus();
    expect(press('Enter').defaultPrevented).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it.each(['container', 'cancel'])('ignores a held Enter on the %s', async (where) => {
    await open();
    if (where === 'cancel') buttons()[0].focus();
    const event = press('Enter', { repeat: true });
    expect(event.defaultPrevented).toBe(true);
    expect(accept).not.toHaveBeenCalled();
  });

  it('does not accept the keypress that opened the dialog', () => {
    opener.addEventListener('keydown', () =>
      confirm.require({ header: 'a', message: 'b', accept }),
    );
    press('Enter', {}, opener);
    press('Enter', {}, document.body);
    expect(accept).not.toHaveBeenCalled();
  });

  it('ignores an Enter something else already handled', async () => {
    await open();
    const child = dialog().appendChild(document.createElement('div'));
    child.addEventListener('keydown', (event) => event.preventDefault());
    press('Enter', {}, child);
    expect(accept).not.toHaveBeenCalled();
  });

  it('wraps Tab and Shift+Tab inside the dialog', async () => {
    await open({ link: { href: '#docs', label: 'Docs' } });
    const confirmButton = buttons()[1];
    expect(press('Tab', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(confirmButton);
    press('Tab');
    expect(document.activeElement).toBe(link());
    press('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(confirmButton);
  });

  it('dismisses once on Escape without reaching listeners underneath', async () => {
    const below = vi.fn();
    globalThis.addEventListener('keydown', below);
    await open();
    const event = press('Escape');
    await flushPromises();
    globalThis.removeEventListener('keydown', below);
    expect(event.defaultPrevented).toBe(true);
    expect(below).not.toHaveBeenCalled();
    expect(confirm.visible.value).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('keeps focus where the accept callback put it', async () => {
    const elsewhere = addButton('elsewhere');
    accept.mockImplementation(() => elsewhere.focus());
    await open();
    press('Enter');
    await flushPromises();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('refocuses the container when accept opens a second confirm', async () => {
    accept.mockImplementation(() => confirm.require({ header: 'Again', message: 'Really?' }));
    await open();
    buttons()[1].click();
    await flushPromises();
    expect(document.activeElement).toBe(dialog());
  });

  it('keeps focus in the dialog when pressing the backdrop is cancelled', async () => {
    await open();
    const event = new MouseEvent('pointerdown', { bubbles: true, cancelable: true });
    (dialog().parentElement as HTMLElement).dispatchEvent(event);
    await flushPromises();
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(opener);
  });

  it('works over another focus trap and hands focus back to it', async () => {
    const Panel = defineComponent({
      setup() {
        const panel = ref<HTMLElement | null>(null);
        useFocusTrap(panel, ref(true));
        return { panel };
      },
      template: '<div ref="panel" tabindex="-1"><button id="inner">x</button></div>',
    });
    mount(Panel, { attachTo: document.body });
    await flushPromises();
    const inner = document.getElementById('inner') as HTMLButtonElement;
    inner.focus();
    await open();
    press('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(buttons()[1]);
    press('Tab');
    expect(document.activeElement).toBe(buttons()[0]);
    press('Escape');
    await flushPromises();
    expect(document.activeElement).toBe(inner);
  });
});

describe('ConfirmDialog opener disabled by the action', () => {
  it('gets focus back once the action finishes', async () => {
    confirm.dismiss();
    document.body.innerHTML = '';
    const opener = addButton('opener');
    opener.focus();
    mount(ConfirmDialog, { attachTo: document.body });
    await open({
      accept: () => {
        opener.disabled = true;
      },
    });
    buttons()[1].click();
    await flushPromises();
    expect(document.activeElement).not.toBe(opener);
    opener.disabled = false;
    await flushPromises();
    expect(document.activeElement).toBe(opener);
  });
});
