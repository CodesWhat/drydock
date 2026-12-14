import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import SecurityContainerChooser from '@/views/security/SecurityContainerChooser.vue';
import type { ContainerChoice } from '@/views/security/securityViewTypes';

const choices: ContainerChoice[] = [
  { id: 'web', name: 'web', host: 'docker.local', newTag: '1.2.3', blocked: false },
  { id: 'db', name: 'db', blocked: false },
];

function factory() {
  return mount(SecurityContainerChooser, {
    props: { choices },
    attachTo: document.body,
    global: { directives: { tooltip: {} } },
  });
}

function dialog() {
  return document.body.querySelector('[role="dialog"]') as HTMLElement;
}

function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  dialog().dispatchEvent(event);
  return event;
}

function dialogButtons() {
  return [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
}

describe('SecurityContainerChooser coverage', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('closes on Escape', async () => {
    const wrapper = factory();
    press('Escape');
    await nextTick();
    expect(wrapper.emitted('close')).toHaveLength(1);
    wrapper.unmount();
  });

  it('emits viewAll and openChoice from its buttons', async () => {
    const wrapper = factory();
    document.body
      .querySelector<HTMLButtonElement>('[data-test="security-chooser-view-all"]')
      ?.click();
    document.body.querySelector<HTMLButtonElement>('[data-test="security-chooser-item"]')?.click();
    await nextTick();
    expect(wrapper.emitted('viewAll')).toHaveLength(1);
    expect(wrapper.emitted('openChoice')?.[0]).toEqual([choices[0]]);
    wrapper.unmount();
  });

  it('focuses the first control after mount', async () => {
    const wrapper = factory();
    await nextTick();
    expect(document.activeElement).toBe(dialogButtons()[0]);
    wrapper.unmount();
  });

  it('skips the deferred focus when it unmounts before the next tick', async () => {
    const wrapper = factory();
    wrapper.unmount();
    await nextTick();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it('ignores keys other than Tab', async () => {
    const wrapper = factory();
    await nextTick();
    const event = press('a');
    expect(event.defaultPrevented).toBe(false);
    wrapper.unmount();
  });

  it('traps focus: Tab from the last control wraps to the first, Shift+Tab from the first wraps to the last', async () => {
    const wrapper = factory();
    await nextTick();
    const buttons = dialogButtons();
    const first = buttons[0];
    const last = buttons[buttons.length - 1];

    last.focus();
    expect(press('Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    expect(press('Tab', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);
    wrapper.unmount();
  });

  it('lets Tab move naturally from a middle control, forward and backward', async () => {
    const wrapper = factory();
    await nextTick();
    const buttons = dialogButtons();
    buttons[1].focus();
    expect(press('Tab').defaultPrevented).toBe(false);
    expect(press('Tab', { shiftKey: true }).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(buttons[1]);
    wrapper.unmount();
  });

  it('keeps focus on the dialog when nothing inside is focusable', async () => {
    const wrapper = factory();
    await nextTick();
    for (const button of dialogButtons()) button.disabled = true;
    expect(press('Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(dialog());
    wrapper.unmount();
  });

  it('restores focus to the opener on unmount when it is still in the page', async () => {
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const wrapper = factory();
    await nextTick();
    expect(document.activeElement).not.toBe(opener);
    wrapper.unmount();
    expect(document.activeElement).toBe(opener);
  });

  it('does not restore focus to an opener that left the page', async () => {
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const wrapper = factory();
    await nextTick();
    opener.remove();
    wrapper.unmount();
    expect(document.activeElement).not.toBe(opener);
  });

  it('has nothing to restore when the opener was not an HTML element', async () => {
    const svg = document.body.appendChild(
      document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
    );
    svg.setAttribute('tabindex', '0');
    svg.focus();
    expect(document.activeElement).toBe(svg);
    const wrapper = factory();
    await nextTick();
    wrapper.unmount();
    expect(document.activeElement).not.toBe(svg);
  });
});
