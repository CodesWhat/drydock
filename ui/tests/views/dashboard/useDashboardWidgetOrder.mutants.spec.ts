import { mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, nextTick } from 'vue';
import { DEFAULTS } from '@/preferences/schema';
import { preferences } from '@/preferences/store';
import {
  DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS,
  DASHBOARD_WIDGET_IDS,
  type DashboardWidgetId,
} from '@/views/dashboard/dashboardTypes';
import { moveWidget, useDashboardWidgetOrder } from '@/views/dashboard/useDashboardWidgetOrder';

const mounted: VueWrapper[] = [];

async function mountState() {
  let state: ReturnType<typeof useDashboardWidgetOrder> | undefined;
  const wrapper = mount(
    defineComponent({
      setup() {
        state = useDashboardWidgetOrder();
        return () => h('div');
      },
    }),
  );
  mounted.push(wrapper);
  await nextTick();
  if (!state) {
    throw new Error('Dashboard widget order composable did not initialize');
  }
  return { state, wrapper };
}

/** Let the queueMicrotask that clears the internal syncing flag run. */
async function settle() {
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
}

const reversed = (): DashboardWidgetId[] => [...DASHBOARD_WIDGET_IDS].reverse();

function dragEvent(options: { data?: string; preventDefault?: () => void } = {}) {
  const transfer = {
    effectAllowed: 'none',
    dropEffect: 'none',
    getData: vi.fn((type: string) => (type === 'text/plain' ? (options.data ?? '') : 'wrong-type')),
    setData: vi.fn(),
  };
  const event = {
    preventDefault: options.preventDefault ?? vi.fn(),
    dataTransfer: transfer,
  } as unknown as DragEvent;
  return { event, transfer };
}

/** Marks the persisted layouts so a later stray write is visible. */
function plantLayoutSentinel() {
  preferences.dashboard.gridLayouts = {};
  preferences.dashboard.widgetOrder = ['sentinel'];
}

function sentinelIntact() {
  return (
    Object.keys(preferences.dashboard.gridLayouts).length === 0 &&
    preferences.dashboard.widgetOrder[0] === 'sentinel'
  );
}

beforeEach(() => {
  localStorage.clear();
  preferences.dashboard.widgetOrder = [...DASHBOARD_WIDGET_IDS];
  preferences.dashboard.hiddenWidgets = [];
  preferences.dashboard.gridLayout = [];
  preferences.dashboard.gridLayouts = {};
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) {
    wrapper.unmount();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('saved widget order and hidden widgets', () => {
  it('drops unknown and non-string ids from the saved hidden list', async () => {
    preferences.dashboard.hiddenWidgets = [
      'host-status',
      'removed-widget',
      42 as unknown as string,
      'stat-images',
    ];

    const { state } = await mountState();

    expect(state.hiddenWidgets.value).toEqual(['host-status', 'stat-images']);
  });

  it('keeps an empty saved hidden list empty instead of using the defaults', async () => {
    preferences.dashboard.hiddenWidgets = [];

    const { state } = await mountState();

    expect(state.hiddenWidgets.value).toEqual([]);
  });

  it('appends widgets missing from the saved order in canonical order', async () => {
    preferences.dashboard.widgetOrder = ['host-status', 'recent-updates'];

    const { state } = await mountState();

    expect(state.widgetOrder.value).toEqual([
      'host-status',
      'recent-updates',
      ...DASHBOARD_WIDGET_IDS.filter((id) => id !== 'host-status' && id !== 'recent-updates'),
    ]);
  });
});

describe('moveWidget', () => {
  it('moves a widget to the first slot when the target is first', () => {
    const moved = moveWidget([...DASHBOARD_WIDGET_IDS], 'stat-updates', 'stat-containers');

    expect(moved.slice(0, 3)).toEqual(['stat-updates', 'stat-containers', 'stat-security']);
    expect(moved).toHaveLength(DASHBOARD_WIDGET_IDS.length);
  });

  it('moves the last widget to the first slot', () => {
    const moved = moveWidget([...DASHBOARD_WIDGET_IDS], 'recent-activity', 'stat-containers');

    expect(moved[0]).toBe('recent-activity');
    expect(moved[1]).toBe('stat-containers');
  });

  it('returns the very same array when source and target are the same widget', () => {
    const order = [...DASHBOARD_WIDGET_IDS];

    expect(moveWidget(order, 'host-status', 'host-status')).toBe(order);
  });

  it('returns the very same array when either widget is not in the order', () => {
    const order = [...DASHBOARD_WIDGET_IDS];

    expect(moveWidget(order, 'nope' as DashboardWidgetId, 'host-status')).toBe(order);
    expect(moveWidget(order, 'host-status', 'nope' as DashboardWidgetId)).toBe(order);
  });

  it('puts a widget moved forward just before the target and does not mutate the input', () => {
    const order = [...DASHBOARD_WIDGET_IDS];
    const moved = moveWidget(order, 'stat-updates', 'stat-registries');

    expect(moved.slice(0, 4)).toEqual([
      'stat-containers',
      'stat-security',
      'stat-updates',
      'stat-registries',
    ]);
    expect(order).toEqual([...DASHBOARD_WIDGET_IDS]);
  });
});

describe('drag and drop reorder', () => {
  it('reads the drag source from the text/plain payload when no drag started here', async () => {
    const { state } = await mountState();
    const preventDefault = vi.fn();
    const { event, transfer } = dragEvent({ data: 'update-breakdown', preventDefault });

    state.onWidgetDragOver('recent-updates', event);

    expect(transfer.getData).toHaveBeenCalledWith('text/plain');
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(transfer.dropEffect).toBe('move');
  });

  it('ignores a drag over from a payload that is not a widget id', async () => {
    const { state } = await mountState();
    const preventDefault = vi.fn();
    const { event } = dragEvent({ data: 'text from another page', preventDefault });

    state.onWidgetDragOver('recent-updates', event);

    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('drops using the payload when no drag started here, and bumps the grid key once', async () => {
    const { state } = await mountState();
    const { event } = dragEvent({ data: 'update-breakdown' });

    state.onWidgetDrop('recent-updates', event);
    await settle();

    expect(state.widgetOrder.value.indexOf('update-breakdown')).toBe(
      state.widgetOrder.value.indexOf('recent-updates') - 1,
    );
    expect(state.gridInstanceKey.value).toBe(1);
    expect(preferences.dashboard.widgetOrder).toEqual(state.widgetOrder.value);
  });

  it('prefers the widget being dragged here and works without a drop payload', async () => {
    const { state } = await mountState();
    const preventDefault = vi.fn();

    state.onWidgetDragStart('stat-registries', {} as DragEvent);
    state.onWidgetDrop('stat-containers', { preventDefault } as unknown as DragEvent);
    await settle();

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(state.widgetOrder.value[0]).toBe('stat-registries');
    expect(state.gridInstanceKey.value).toBe(1);
    expect(state.draggedWidgetId.value).toBeNull();
  });

  it('prefers the widget being dragged over a different payload', async () => {
    const { state } = await mountState();
    const { event: dragStart } = dragEvent();
    state.onWidgetDragStart('stat-registries', dragStart);
    const { event } = dragEvent({ data: 'host-status' });

    state.onWidgetDrop('stat-containers', event);
    await settle();

    expect(state.widgetOrder.value[0]).toBe('stat-registries');
    expect(state.widgetOrder.value.indexOf('host-status')).toBe(
      DASHBOARD_WIDGET_IDS.indexOf('host-status'),
    );
  });

  it('does nothing when a widget is dropped on itself, and clears the drag', async () => {
    const { state } = await mountState();
    const before = [...state.widgetOrder.value];
    plantLayoutSentinel();

    state.onWidgetDragStart('stat-updates', {} as DragEvent);
    state.onWidgetDrop('stat-updates', { preventDefault: vi.fn() } as unknown as DragEvent);
    await settle();

    expect(state.draggedWidgetId.value).toBeNull();
    expect(state.widgetOrder.value).toEqual(before);
    expect(state.gridInstanceKey.value).toBe(0);
    expect(sentinelIntact()).toBe(true);
  });

  it('does nothing when the drop has no source at all', async () => {
    const { state } = await mountState();
    plantLayoutSentinel();
    const { event } = dragEvent({ data: '' });

    state.onWidgetDrop('stat-updates', event);
    await settle();

    expect(state.gridInstanceKey.value).toBe(0);
    expect(sentinelIntact()).toBe(true);
  });

  it('does nothing when the dragged widget is no longer in the order', async () => {
    const { state } = await mountState();
    state.widgetOrder.value = DASHBOARD_WIDGET_IDS.filter((id) => id !== 'stat-security');
    await settle();
    const keyBefore = state.gridInstanceKey.value;
    const orderBefore = [...state.widgetOrder.value];
    plantLayoutSentinel();

    state.onWidgetDragStart('stat-security', {} as DragEvent);
    state.onWidgetDrop('stat-updates', { preventDefault: vi.fn() } as unknown as DragEvent);
    await settle();

    expect(state.draggedWidgetId.value).toBeNull();
    expect(state.widgetOrder.value).toEqual(orderBefore);
    expect(state.gridInstanceKey.value).toBe(keyBefore);
    expect(sentinelIntact()).toBe(true);
  });

  it('does nothing when the drop target is no longer in the order', async () => {
    const { state } = await mountState();
    state.widgetOrder.value = DASHBOARD_WIDGET_IDS.filter((id) => id !== 'stat-security');
    await settle();
    const keyBefore = state.gridInstanceKey.value;
    const orderBefore = [...state.widgetOrder.value];
    plantLayoutSentinel();

    state.onWidgetDragStart('stat-updates', {} as DragEvent);
    state.onWidgetDrop('stat-security', { preventDefault: vi.fn() } as unknown as DragEvent);
    await settle();

    expect(state.draggedWidgetId.value).toBeNull();
    expect(state.widgetOrder.value).toEqual(orderBefore);
    expect(state.gridInstanceKey.value).toBe(keyBefore);
    expect(sentinelIntact()).toBe(true);
  });

  it('does not accept a drag over a widget that is not in the order', async () => {
    const { state } = await mountState();
    state.widgetOrder.value = DASHBOARD_WIDGET_IDS.filter((id) => id !== 'stat-security');
    await settle();
    const preventDefault = vi.fn();

    state.onWidgetDragStart('stat-updates', {} as DragEvent);
    state.onWidgetDragOver('stat-security', { preventDefault } as unknown as DragEvent);
    state.onWidgetDragEnd();
    state.onWidgetDragStart('stat-security', {} as DragEvent);
    state.onWidgetDragOver('stat-updates', { preventDefault } as unknown as DragEvent);

    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('clears the dragged widget when the drag ends', async () => {
    const { state } = await mountState();

    state.onWidgetDragStart('stat-updates', {} as DragEvent);
    expect(state.draggedWidgetId.value).toBe('stat-updates');
    state.onWidgetDragEnd();

    expect(state.draggedWidgetId.value).toBeNull();
  });

  it('keeps accepting reorders after a drop settles', async () => {
    const { state } = await mountState();
    state.onWidgetDragStart('stat-updates', {} as DragEvent);
    state.onWidgetDrop('stat-containers', { preventDefault: vi.fn() } as unknown as DragEvent);
    await settle();
    expect(state.gridInstanceKey.value).toBe(1);

    state.widgetOrder.value = reversed();
    await settle();

    expect(state.gridInstanceKey.value).toBe(2);
    expect(state.layout.value.map((item) => item.i)).toEqual(reversed());
    expect(preferences.dashboard.widgetOrder).toEqual(reversed());
  });

  it('does not queue a second layout write for a drop', async () => {
    vi.useFakeTimers();
    const { state } = await mountState();
    state.onWidgetDragStart('stat-updates', {} as DragEvent);
    state.onWidgetDrop('stat-containers', { preventDefault: vi.fn() } as unknown as DragEvent);
    await settle();
    plantLayoutSentinel();

    vi.advanceTimersByTime(1000);

    expect(sentinelIntact()).toBe(true);
  });

  it('resets the order and bumps the grid key once', async () => {
    preferences.dashboard.widgetOrder = reversed();
    const { state } = await mountState();

    state.resetWidgetOrder();
    await settle();

    expect(state.widgetOrder.value).toEqual([...DASHBOARD_WIDGET_IDS]);
    expect(state.gridInstanceKey.value).toBe(1);
    expect(preferences.dashboard.widgetOrder).toEqual([...DASHBOARD_WIDGET_IDS]);
  });
});

describe('widget order watcher', () => {
  it('rebuilds and persists once for a direct order change and leaves no stray write queued', async () => {
    vi.useFakeTimers();
    const { state } = await mountState();

    state.widgetOrder.value = reversed();
    await settle();

    expect(state.gridInstanceKey.value).toBe(1);
    expect(state.layout.value.map((item) => item.i)).toEqual(reversed());
    expect(preferences.dashboard.widgetOrder).toEqual(reversed());

    plantLayoutSentinel();
    vi.advanceTimersByTime(1000);
    expect(sentinelIntact()).toBe(true);
  });

  it('reacts to an in-place change of the order array', async () => {
    const { state } = await mountState();

    state.widgetOrder.value.reverse();
    await settle();

    expect(state.layout.value.map((item) => item.i)).toEqual(reversed());
    expect(preferences.dashboard.widgetOrder).toEqual(reversed());
    expect(state.gridInstanceKey.value).toBe(1);
  });

  it('keeps reacting to order changes after the first one', async () => {
    const { state } = await mountState();

    state.widgetOrder.value = reversed();
    await settle();
    state.widgetOrder.value = [...DASHBOARD_WIDGET_IDS];
    await settle();

    expect(state.gridInstanceKey.value).toBe(2);
    expect(state.layout.value.map((item) => item.i)).toEqual([...DASHBOARD_WIDGET_IDS]);
  });
});

describe('layout watcher', () => {
  it('does not persist a position-only change until the debounce elapses', async () => {
    vi.useFakeTimers();
    const { state } = await mountState();
    plantLayoutSentinel();
    const updated = state.layout.value.map((item) => ({ ...item }));
    updated[0] = { ...updated[0]!, x: 7 };

    state.layout.value = updated;
    await nextTick();

    expect(sentinelIntact()).toBe(true);
    vi.advanceTimersByTime(299);
    expect(sentinelIntact()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(sentinelIntact()).toBe(false);
    expect(findLg(updated[0]!.i)).toMatchObject({ x: 7 });
    expect(state.gridInstanceKey.value).toBe(0);
  });

  it('persists an in-place edit of a layout item after the debounce', async () => {
    vi.useFakeTimers();
    const { state } = await mountState();
    plantLayoutSentinel();
    const id = state.layout.value[0]!.i;

    state.layout.value[0]!.x = 5;
    await nextTick();
    vi.advanceTimersByTime(300);

    expect(findLg(id)).toMatchObject({ x: 5 });
  });

  it('collapses rapid edits into one write of the latest layout', async () => {
    vi.useFakeTimers();
    const { state } = await mountState();
    plantLayoutSentinel();
    const id = state.layout.value[0]!.i;

    state.layout.value[0]!.x = 1;
    await nextTick();
    vi.advanceTimersByTime(200);
    state.layout.value[0]!.x = 2;
    await nextTick();
    vi.advanceTimersByTime(200);
    expect(sentinelIntact()).toBe(true);
    vi.advanceTimersByTime(100);

    expect(findLg(id)).toMatchObject({ x: 2 });
  });

  it('adopts a new order from the layout immediately and does not rebuild the grid', async () => {
    const { state } = await mountState();

    state.layout.value = [...state.layout.value].reverse();
    await settle();

    expect(state.widgetOrder.value).toEqual(reversed());
    expect(preferences.dashboard.widgetOrder).toEqual(reversed());
    expect(state.gridInstanceKey.value).toBe(0);
  });

  it('adopts a shorter order when the layout lost its last widget', async () => {
    const { state } = await mountState();
    const shorter = state.layout.value.slice(0, -1);

    state.layout.value = shorter;
    await settle();

    expect(state.widgetOrder.value).toEqual(shorter.map((item) => item.i));
    expect(state.widgetOrder.value).toHaveLength(DASHBOARD_WIDGET_IDS.length - 1);
    expect(preferences.dashboard.widgetOrder).toHaveLength(DASHBOARD_WIDGET_IDS.length - 1);
  });

  it('keeps reacting to order changes after a layout-driven reorder', async () => {
    const { state } = await mountState();
    state.layout.value = [...state.layout.value].reverse();
    await settle();

    state.widgetOrder.value = [...DASHBOARD_WIDGET_IDS];
    await settle();

    expect(state.gridInstanceKey.value).toBe(1);
    expect(state.layout.value.map((item) => item.i)).toEqual([...DASHBOARD_WIDGET_IDS]);
  });

  function findLg(id: string) {
    return (preferences.dashboard.gridLayouts.lg ?? []).find((item) => item.i === id);
  }
});

describe('pending layout flush', () => {
  async function withPendingEdit() {
    vi.useFakeTimers();
    const ctx = await mountState();
    plantLayoutSentinel();
    const updated = ctx.state.layout.value.map((item) => ({ ...item }));
    updated[0] = { ...updated[0]!, x: 6 };
    ctx.state.layout.value = updated;
    await nextTick();
    return { ...ctx, id: updated[0]!.i };
  }

  it('does not flush when the page is still visible', async () => {
    await withPendingEdit();

    document.dispatchEvent(new Event('visibilitychange'));

    expect(sentinelIntact()).toBe(true);
  });

  it('flushes when the page becomes hidden', async () => {
    const { id } = await withPendingEdit();
    const descriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    try {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    } finally {
      if (descriptor) {
        Object.defineProperty(document, 'visibilityState', descriptor);
      } else {
        Reflect.deleteProperty(document, 'visibilityState');
      }
    }

    expect(preferences.dashboard.gridLayouts.lg?.find((item) => item.i === id)).toMatchObject({
      x: 6,
    });
  });

  it('writes nothing on pagehide when no edit is pending', async () => {
    await mountState();
    plantLayoutSentinel();

    globalThis.dispatchEvent(new Event('pagehide'));

    expect(sentinelIntact()).toBe(true);
  });

  it('writes nothing on a hidden page when no edit is pending', async () => {
    await mountState();
    plantLayoutSentinel();
    const descriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    try {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    } finally {
      if (descriptor) {
        Object.defineProperty(document, 'visibilityState', descriptor);
      } else {
        Reflect.deleteProperty(document, 'visibilityState');
      }
    }

    expect(sentinelIntact()).toBe(true);
  });

  it('flushes a pending edit on pagehide and does not write again afterwards', async () => {
    const { id } = await withPendingEdit();

    globalThis.dispatchEvent(new Event('pagehide'));
    expect(preferences.dashboard.gridLayouts.lg?.find((item) => item.i === id)).toMatchObject({
      x: 6,
    });

    plantLayoutSentinel();
    vi.advanceTimersByTime(1000);
    expect(sentinelIntact()).toBe(true);
  });

  it('removes both page listeners when the composable is disposed', async () => {
    const documentRemove = vi.spyOn(document, 'removeEventListener');
    const globalRemove = vi.spyOn(globalThis, 'removeEventListener');
    const { wrapper } = await mountState();

    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);

    expect(documentRemove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(globalRemove).toHaveBeenCalledWith('pagehide', expect.any(Function));
  });

  it('registers both page listeners on setup', async () => {
    const documentAdd = vi.spyOn(document, 'addEventListener');
    const globalAdd = vi.spyOn(globalThis, 'addEventListener');

    await mountState();

    expect(documentAdd).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(globalAdd).toHaveBeenCalledWith('pagehide', expect.any(Function));
  });

  it('stops reacting to pagehide once disposed', async () => {
    const { wrapper } = await mountState();
    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);
    plantLayoutSentinel();

    globalThis.dispatchEvent(new Event('pagehide'));

    expect(sentinelIntact()).toBe(true);
  });
});

describe('visibility toggling', () => {
  it('shows a hidden widget without losing the saved custom order', async () => {
    const custom = reversed();
    preferences.dashboard.widgetOrder = custom;
    preferences.dashboard.hiddenWidgets = ['host-status'];
    const { state } = await mountState();

    state.toggleWidgetVisibility('host-status');
    await settle();

    expect(state.isWidgetVisible('host-status')).toBe(true);
    expect(state.widgetOrder.value).toEqual(custom);
    expect(preferences.dashboard.widgetOrder).toEqual(custom);
  });

  it('re-adds a shown widget that was missing from the order at the end', async () => {
    preferences.dashboard.hiddenWidgets = ['host-status'];
    const { state } = await mountState();
    state.widgetOrder.value = DASHBOARD_WIDGET_IDS.filter((id) => id !== 'host-status');
    await settle();

    state.toggleWidgetVisibility('host-status');
    await settle();

    expect(state.widgetOrder.value.at(-1)).toBe('host-status');
    expect(state.widgetOrder.value).toHaveLength(DASHBOARD_WIDGET_IDS.length);
  });

  it('rebuilds the grid exactly once when a widget is shown and not at all when hidden', async () => {
    preferences.dashboard.hiddenWidgets = ['host-status'];
    const { state } = await mountState();

    state.toggleWidgetVisibility('host-status');
    await settle();
    expect(state.gridInstanceKey.value).toBe(1);

    state.toggleWidgetVisibility('host-status');
    await settle();
    expect(state.gridInstanceKey.value).toBe(1);
    expect(state.isWidgetVisible('host-status')).toBe(false);
    expect(preferences.dashboard.hiddenWidgets).toContain('host-status');
  });

  it('keeps reacting to order changes after a widget is shown', async () => {
    preferences.dashboard.hiddenWidgets = ['host-status'];
    const { state } = await mountState();
    state.toggleWidgetVisibility('host-status');
    await settle();

    state.widgetOrder.value = reversed();
    await settle();

    expect(state.gridInstanceKey.value).toBe(2);
    expect(state.layout.value.map((item) => item.i)).toEqual(reversed());
  });

  it('persists in-place edits of the hidden list', async () => {
    const { state } = await mountState();

    state.hiddenWidgets.value.push('host-status');
    await settle();

    expect(preferences.dashboard.hiddenWidgets).toEqual(['host-status']);
  });

  it('writes the hidden list when the composable is disposed', async () => {
    const { state, wrapper } = await mountState();
    state.hiddenWidgets.value = ['stat-images'];
    preferences.dashboard.hiddenWidgets = ['sentinel'];

    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);

    expect(preferences.dashboard.hiddenWidgets).toEqual(['stat-images']);
  });
});

describe('resetAll', () => {
  it('restores order, hidden widgets and layouts and bumps the grid key once', async () => {
    preferences.dashboard.widgetOrder = reversed();
    preferences.dashboard.hiddenWidgets = ['host-status'];
    const { state } = await mountState();

    state.resetAll();
    await settle();

    expect(state.gridInstanceKey.value).toBe(1);
    expect(state.widgetOrder.value).toEqual(DEFAULTS.dashboard.widgetOrder);
    expect(state.hiddenWidgets.value).toEqual([...DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS]);
    expect(preferences.dashboard.hiddenWidgets).toEqual([...DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS]);
    expect(preferences.dashboard.widgetOrder).toEqual(DEFAULTS.dashboard.widgetOrder);
    expect(state.layout.value.map((item) => item.i)).toEqual(DEFAULTS.dashboard.widgetOrder);
  });

  it('keeps reacting to order changes afterwards', async () => {
    const { state } = await mountState();
    state.resetAll();
    await settle();

    state.widgetOrder.value = reversed();
    await settle();

    expect(state.gridInstanceKey.value).toBe(2);
    expect(state.layout.value.map((item) => item.i)).toEqual(reversed());
  });

  it('leaves no stray layout write queued', async () => {
    vi.useFakeTimers();
    const { state } = await mountState();
    state.resetAll();
    await settle();
    plantLayoutSentinel();

    vi.advanceTimersByTime(1000);

    expect(sentinelIntact()).toBe(true);
  });
});

describe('order index and style', () => {
  it('uses the position in the saved order, including the first slot', async () => {
    preferences.dashboard.widgetOrder = reversed();
    const { state } = await mountState();
    const first = reversed()[0]!;
    const last = reversed().at(-1)!;

    expect(state.widgetOrderIndex(first)).toBe(0);
    expect(state.widgetOrderStyle(first)).toEqual({ order: 0 });
    expect(state.widgetOrderIndex(last)).toBe(DASHBOARD_WIDGET_IDS.length - 1);
    expect(state.widgetOrderIndex('host-status')).toBe(reversed().indexOf('host-status'));
  });

  it('falls back to the canonical index for a widget missing from the order', async () => {
    const { state } = await mountState();
    state.widgetOrder.value = reversed().filter((id) => id !== 'host-status');
    await settle();

    expect(state.widgetOrderIndex('host-status')).toBe(DASHBOARD_WIDGET_IDS.indexOf('host-status'));
  });
});
