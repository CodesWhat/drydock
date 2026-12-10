import { effectScope, nextTick, ref, triggerRef } from 'vue';
import { useFocusTrap } from '@/composables/useFocusTrap';

function createContainer(innerHtml = ''): HTMLElement {
  const container = document.createElement('div');
  container.tabIndex = -1;
  container.innerHTML = innerHtml;
  document.body.appendChild(container);
  return container;
}

function pressTab(shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  document.dispatchEvent(event);
  return event;
}

const THREE_BUTTONS = '<button id="a">A</button><button id="b">B</button><button id="c">C</button>';

describe('useFocusTrap mutation guards', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('leaves Shift+Tab alone when focus is not on the first element', async () => {
    const container = createContainer(THREE_BUTTONS);
    const active = ref(true);
    const scope = effectScope();
    scope.run(() => useFocusTrap(ref<HTMLElement | null>(container), active));
    await nextTick();

    const middle = container.querySelector<HTMLElement>('#b');
    middle?.focus();
    const fromMiddle = pressTab(true);
    expect(fromMiddle.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(middle);

    const last = container.querySelector<HTMLElement>('#c');
    last?.focus();
    const fromLast = pressTab(true);
    expect(fromLast.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(last);
    scope.stop();
  });

  it('wraps Shift+Tab from the first element to the last', async () => {
    const container = createContainer(THREE_BUTTONS);
    const active = ref(true);
    const scope = effectScope();
    scope.run(() => useFocusTrap(ref<HTMLElement | null>(container), active));
    await nextTick();

    container.querySelector<HTMLElement>('#a')?.focus();
    const event = pressTab(true);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(container.querySelector('#c'));
    scope.stop();
  });

  it('stays engaged when the effect re-runs while still active', async () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    const container = createContainer(THREE_BUTTONS);
    const active = ref(true);
    const scope = effectScope();
    scope.run(() => useFocusTrap(ref<HTMLElement | null>(container), active));
    await nextTick();
    expect(document.activeElement).toBe(container);

    triggerRef(active);
    await nextTick();

    expect(document.activeElement).toBe(container);
    container.querySelector<HTMLElement>('#c')?.focus();
    const event = pressTab();
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(container.querySelector('#a'));
    scope.stop();
  });

  it('does nothing when the effect runs while inactive and never engaged', async () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    const container = createContainer(THREE_BUTTONS);
    const active = ref(false);
    const scope = effectScope();
    scope.run(() => useFocusTrap(ref<HTMLElement | null>(container), active));
    await nextTick();

    triggerRef(active);
    await nextTick();

    expect(document.activeElement).toBe(trigger);
    const event = pressTab();
    expect(event.defaultPrevented).toBe(false);
    scope.stop();
  });

  it('re-engages on a second activation after a deactivation', async () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    const container = createContainer(THREE_BUTTONS);
    const active = ref(false);
    const scope = effectScope();
    scope.run(() => useFocusTrap(ref<HTMLElement | null>(container), active));

    active.value = true;
    await nextTick();
    expect(document.activeElement).toBe(container);

    active.value = false;
    await nextTick();
    expect(document.activeElement).toBe(trigger);

    active.value = true;
    await nextTick();
    expect(document.activeElement).toBe(container);

    container.querySelector<HTMLElement>('#c')?.focus();
    expect(pressTab().defaultPrevented).toBe(true);
    scope.stop();
  });

  it('waits for the container ref to be bound before the first activation', async () => {
    const containerRef = ref<HTMLElement | null>(null);
    const active = ref(true);
    const scope = effectScope();
    scope.run(() => useFocusTrap(containerRef, active));

    const container = createContainer(THREE_BUTTONS);
    containerRef.value = container;
    await nextTick();

    expect(document.activeElement).toBe(container);
    scope.stop();
  });
});
