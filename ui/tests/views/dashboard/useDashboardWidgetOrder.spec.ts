import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mount } from '@vue/test-utils';
import { defineComponent, effectScope, h, nextTick, ref } from 'vue';
import { DEFAULTS } from '@/preferences/schema';
import { preferences } from '@/preferences/store';
import {
  DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS,
  DASHBOARD_WIDGET_IDS,
  type DashboardWidgetId,
} from '@/views/dashboard/dashboardTypes';
import { applyConstraints } from '@/views/dashboard/dashboardWidgetLayout';
import { useDashboardResponsiveLayouts } from '@/views/dashboard/useDashboardResponsiveLayouts';
import {
  _rebuildLayoutsForOrderForTests,
  createResponsiveLayoutsMemo,
  moveWidget,
  useDashboardWidgetOrder,
} from '@/views/dashboard/useDashboardWidgetOrder';

async function mountWidgetOrderComposable() {
  let state: ReturnType<typeof useDashboardWidgetOrder> | undefined;
  const Harness = defineComponent({
    setup() {
      state = useDashboardWidgetOrder();
      return () => h('div');
    },
  });

  const wrapper = mount(Harness);
  await nextTick();

  if (!state) {
    throw new Error('Dashboard widget order composable did not initialize');
  }

  return { state, wrapper };
}

async function mountResponsiveLayoutsComposable() {
  let state: ReturnType<typeof useDashboardResponsiveLayouts> | undefined;
  const Harness = defineComponent({
    setup() {
      const widgetOrder = ref([...DASHBOARD_WIDGET_IDS]);
      state = useDashboardResponsiveLayouts({ widgetOrder });
      return () => h('div');
    },
  });

  const wrapper = mount(Harness);
  await nextTick();

  if (!state) {
    throw new Error('Dashboard responsive layouts composable did not initialize');
  }

  return { state, wrapper };
}

describe('createResponsiveLayoutsMemo', () => {
  const item = (id: string, overrides: Record<string, unknown> = {}): any => ({
    i: id,
    x: 0,
    y: 0,
    w: 1,
    h: 1,
    minW: undefined,
    minH: undefined,
    maxW: undefined,
    maxH: undefined,
    ...overrides,
  });

  it('returns the same object when the same layout reference is passed twice', () => {
    const memo = createResponsiveLayoutsMemo();
    const layouts = { lg: [item('a')] };
    const first = memo(layouts);
    const second = memo(layouts);
    expect(second).toBe(first);
  });

  it('detects changes in each layout property independently', () => {
    const properties = ['y', 'w', 'h', 'minW', 'minH', 'maxW', 'maxH'] as const;
    for (const prop of properties) {
      const memo = createResponsiveLayoutsMemo();
      memo({ lg: [item('a')] });
      const changed = memo({ lg: [item('a', { [prop]: 999 })] });
      expect(changed.lg).toBeDefined();
    }
  });

  it('detects removal of a previously-present breakpoint', () => {
    const memo = createResponsiveLayoutsMemo();
    const withSm = memo({ lg: [item('a')], sm: [item('b')] });
    expect(withSm.sm).toBeDefined();

    const withoutSm = memo({ lg: [item('a')] });
    expect(withoutSm).not.toBe(withSm);
    expect(withoutSm.sm).toBeUndefined();
  });
});

describe('useDashboardWidgetOrder', () => {
  beforeEach(() => {
    localStorage.clear();
    preferences.dashboard.widgetOrder = [...DASHBOARD_WIDGET_IDS];
    preferences.dashboard.hiddenWidgets = [];
    preferences.dashboard.gridLayout = [];
    preferences.dashboard.gridLayouts = {
      xxs: undefined,
      xs: undefined,
      sm: undefined,
      md: undefined,
      lg: undefined,
    };
  });

  it('hydrates from preferences and falls back to defaults for non-array values', async () => {
    preferences.dashboard.widgetOrder = 'invalid-order' as unknown as string[];

    const { state } = await mountWidgetOrderComposable();

    expect(state.widgetOrder.value).toEqual(DASHBOARD_WIDGET_IDS);
  });

  it('sanitizes duplicates and invalid ids while preserving known order', async () => {
    preferences.dashboard.widgetOrder = [
      'recent-updates',
      'invalid-widget-id',
      'stat-containers',
      'recent-updates',
    ];

    const { state } = await mountWidgetOrderComposable();

    expect(state.widgetOrder.value).toEqual([
      'recent-updates',
      'stat-containers',
      ...DASHBOARD_WIDGET_IDS.filter((id) => id !== 'recent-updates' && id !== 'stat-containers'),
    ]);
  });

  it('sanitizes invalid hidden widget values', async () => {
    preferences.dashboard.hiddenWidgets = 'invalid-hidden' as unknown as string[];

    const { state } = await mountWidgetOrderComposable();

    expect(state.hiddenWidgets.value).toEqual([...DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS]);
  });

  it('falls back to default layout when gridLayout is not an array', async () => {
    preferences.dashboard.gridLayout =
      'not-an-array' as unknown as typeof preferences.dashboard.gridLayout;

    const { state } = await mountWidgetOrderComposable();

    expect(state.layout.value).toHaveLength(DASHBOARD_WIDGET_IDS.length);
    expect(state.layout.value.map((item) => item.i)).toEqual(DASHBOARD_WIDGET_IDS);
  });

  it('hydrates persisted grid layouts and skips invalid entries', async () => {
    preferences.dashboard.gridLayout = [
      { i: 'host-status', x: 10, y: 11, w: 4, h: 6 },
      null,
      'not-a-layout-item',
      { i: 'recent-updates', x: 1, y: 2, w: 6, h: 5 },
    ] as unknown as typeof preferences.dashboard.gridLayout;

    const { state } = await mountWidgetOrderComposable();

    expect(state.layout.value).toHaveLength(DASHBOARD_WIDGET_IDS.length);
    expect(state.layout.value.map((item) => item.i)).toEqual(DASHBOARD_WIDGET_IDS);
    expect(state.layout.value.find((item) => item.i === 'host-status')).toMatchObject({
      x: 10,
      y: 11,
      w: 4,
      h: 6,
    });
    expect(state.layout.value.find((item) => item.i === 'recent-updates')).toMatchObject({
      x: 1,
      y: 2,
      w: 6,
      h: 5,
    });
  });

  it('falls back to the default layout when persisted gridLayouts is null', async () => {
    preferences.dashboard.gridLayouts = null as unknown as typeof preferences.dashboard.gridLayouts;

    const { state } = await mountWidgetOrderComposable();

    expect(state.layout.value.map((item) => item.i)).toEqual(DASHBOARD_WIDGET_IDS);
  });

  it('preserves saved positions for full-width and half-width mobile widgets', async () => {
    preferences.dashboard.gridLayouts.sm = [
      { i: 'stat-approvals', x: 1, y: 0, w: 1, h: 3 },
      { i: 'recent-updates', x: 0, y: 4, w: 2, h: 10 },
    ];

    const { state } = await mountWidgetOrderComposable();
    state.onBreakpointChanged('sm');
    await nextTick();

    expect(state.currentBreakpoint.value).toBe('sm');
    expect(state.layout.value.find(({ i }) => i === 'stat-approvals')).toMatchObject({
      x: 1,
      y: 0,
      w: 1,
    });
    expect(state.layout.value.find(({ i }) => i === 'recent-updates')).toMatchObject({
      x: 0,
      y: 4,
      w: 2,
    });
  });

  it('re-syncs the active layout when crossing between mobile and desktop breakpoints', async () => {
    const { state } = await mountWidgetOrderComposable();

    state.onBreakpointChanged('sm');
    await nextTick();

    expect(state.currentBreakpoint.value).toBe('sm');
    expect(state.layout.value.some((item) => item.x === 1 && item.w === 1)).toBe(true);
    expect(state.layout.value.every((item) => item.x + item.w <= 2)).toBe(true);

    state.onBreakpointChanged('lg');
    await nextTick();

    expect(state.currentBreakpoint.value).toBe('lg');
    expect(state.layout.value.some((item) => item.w > 1)).toBe(true);
    expect(state.layout.value.some((item) => item.x > 0)).toBe(true);
  });

  it('hydrates legacy single-column gridLayout into the mobile responsive breakpoint', async () => {
    preferences.dashboard.gridLayout = DASHBOARD_WIDGET_IDS.map((id, index) => ({
      i: id,
      x: 0,
      y: index,
      w: 1,
      h: 1,
    })) as typeof preferences.dashboard.gridLayout;

    const { state, wrapper } = await mountResponsiveLayoutsComposable();

    expect(state.responsiveLayouts.value.sm?.some((item) => item.x === 1 && item.w === 1)).toBe(
      true,
    );
    expect(state.responsiveLayouts.value.sm?.every((item) => item.x + item.w <= 2)).toBe(true);
    expect(state.responsiveLayouts.value.sm?.map((item) => item.i)).toEqual(DASHBOARD_WIDGET_IDS);

    wrapper.unmount();
  });

  it('syncs a missing breakpoint back to the default layout when no persisted layout exists', async () => {
    const { state, wrapper } = await mountResponsiveLayoutsComposable();

    state.currentBreakpoint.value = 'md';
    state.syncCurrentLayoutFromResponsiveLayouts();

    expect(state.layout.value.map((item) => item.i)).toEqual(DASHBOARD_WIDGET_IDS);

    wrapper.unmount();
  });

  it('returns explicit style ordering and uses canonical fallback index for missing ids', async () => {
    const { state } = await mountWidgetOrderComposable();
    state.widgetOrder.value = DASHBOARD_WIDGET_IDS.filter((id) => id !== 'host-status');
    await nextTick();

    expect(state.widgetOrderIndex('host-status')).toBe(DASHBOARD_WIDGET_IDS.indexOf('host-status'));
    expect(state.widgetOrderStyle('stat-containers')).toEqual({ order: 0 });
  });

  it('moves widgets via drag events and persists the new order', async () => {
    const { state } = await mountWidgetOrderComposable();

    const transfer = {
      effectAllowed: 'none',
      dropEffect: 'none',
      getData: vi.fn(() => 'update-breakdown'),
      setData: vi.fn(),
    };

    state.onWidgetDragStart('update-breakdown', { dataTransfer: transfer } as unknown as DragEvent);
    expect(state.draggedWidgetId.value).toBe('update-breakdown');
    expect(transfer.effectAllowed).toBe('move');
    expect(transfer.setData).toHaveBeenCalledWith('text/plain', 'update-breakdown');

    const preventDefault = vi.fn();
    state.onWidgetDragOver('recent-updates', {
      preventDefault,
      dataTransfer: transfer,
    } as unknown as DragEvent);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(transfer.dropEffect).toBe('move');

    state.onWidgetDrop('recent-updates', {
      preventDefault,
      dataTransfer: transfer,
    } as unknown as DragEvent);
    await nextTick();

    expect(state.widgetOrder.value).toEqual([
      'stat-containers',
      'stat-updates',
      'stat-security',
      'stat-registries',
      'stat-approvals',
      'update-breakdown',
      'recent-updates',
      'gpu',
      'security-overview',
      'resource-usage',
      'host-status',
      'stat-images',
      'stat-triggers',
      'stat-watchers',
      'recent-activity',
      'operations-history',
    ]);
    expect(state.draggedWidgetId.value).toBeNull();
    expect(preferences.dashboard.widgetOrder).toEqual(state.widgetOrder.value);
  });

  it('handles drag/drop no-op branches and supports reset', async () => {
    const { state } = await mountWidgetOrderComposable();
    const preventDefault = vi.fn();

    state.onWidgetDragOver('stat-containers', {
      preventDefault,
    } as unknown as DragEvent);
    expect(preventDefault).not.toHaveBeenCalled();

    state.onWidgetDragStart('stat-updates', {} as DragEvent);
    state.onWidgetDragOver('stat-updates', {
      preventDefault,
    } as unknown as DragEvent);
    expect(preventDefault).not.toHaveBeenCalled();

    state.onWidgetDragOver(
      'not-a-dashboard-widget' as any,
      {
        preventDefault,
      } as unknown as DragEvent,
    );
    expect(preventDefault).not.toHaveBeenCalled();

    state.onWidgetDragOver('recent-updates', {
      preventDefault,
    } as unknown as DragEvent);
    expect(preventDefault).toHaveBeenCalledTimes(1);

    state.widgetOrder.value = DASHBOARD_WIDGET_IDS.filter((id) => id !== 'stat-security');
    await nextTick();
    state.onWidgetDrop('stat-security', {
      preventDefault,
      dataTransfer: {
        getData: () => 'stat-updates',
      },
    } as unknown as DragEvent);
    expect(state.widgetOrder.value).not.toContain('stat-security');

    state.onWidgetDrop('stat-updates', {
      preventDefault,
      dataTransfer: {
        getData: () => 'stat-updates',
      },
    } as unknown as DragEvent);

    state.onWidgetDrop(
      'not-a-dashboard-widget' as any,
      {
        preventDefault,
        dataTransfer: {
          getData: () => 'stat-updates',
        },
      } as unknown as DragEvent,
    );

    state.onWidgetDrop('stat-updates', {
      preventDefault,
      dataTransfer: {
        getData: () => 'not-a-dashboard-widget',
      },
    } as unknown as DragEvent);
    expect(state.draggedWidgetId.value).toBeNull();

    state.onWidgetDragEnd();
    expect(state.draggedWidgetId.value).toBeNull();

    state.resetWidgetOrder();
    expect(state.widgetOrder.value).toEqual(DASHBOARD_WIDGET_IDS);
  });

  it('keeps layout, visibility, edit mode, and reset state in sync', async () => {
    const { state } = await mountWidgetOrderComposable();

    expect(state.isWidgetVisible('host-status')).toBe(true);
    state.toggleWidgetVisibility('host-status');
    await nextTick();
    expect(state.hiddenWidgets.value).toContain('host-status');
    expect(state.isWidgetVisible('host-status')).toBe(false);
    expect(preferences.dashboard.hiddenWidgets).toContain('host-status');

    state.hiddenWidgets.value = ['host-status'];
    state.layout.value = state.layout.value.filter((item) => item.i !== 'host-status');
    await nextTick();
    state.toggleWidgetVisibility('host-status');
    await nextTick();
    expect(state.isWidgetVisible('host-status')).toBe(true);
    expect(state.layout.value.some((item) => item.i === 'host-status')).toBe(true);

    state.hiddenWidgets.value = ['host-status'];
    const layoutBeforeRestore = [...state.layout.value];
    await nextTick();
    state.toggleWidgetVisibility('host-status');
    await nextTick();
    expect(state.isWidgetVisible('host-status')).toBe(true);
    expect(state.layout.value).toEqual(layoutBeforeRestore);

    const reversed: DashboardWidgetId[] = [...DASHBOARD_WIDGET_IDS].reverse();
    state.widgetOrder.value = [...reversed];
    await nextTick();
    expect(state.layout.value.map((item) => item.i)).toEqual(reversed);
    expect(preferences.dashboard.widgetOrder).toEqual(reversed);

    state.layout.value = [...state.layout.value].reverse();
    await nextTick();
    expect(state.widgetOrder.value).toEqual([...DASHBOARD_WIDGET_IDS]);

    state.toggleEditMode();
    expect(state.editMode.value).toBe(true);

    state.resetAll();
    await nextTick();
    expect(state.hiddenWidgets.value).toEqual([...DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS]);
    expect(state.widgetOrder.value).toEqual(DEFAULTS.dashboard.widgetOrder);
    expect(state.editMode.value).toBe(true);
  });

  it('ignores invalid breakpoints and falls back to default layouts for invalid breakpoint payloads', async () => {
    const { state } = await mountWidgetOrderComposable();

    state.onBreakpointChanged('invalid-breakpoint' as any);
    expect(state.currentBreakpoint.value).toBe('lg');

    state.onBreakpointChanged('md', 'invalid-layout' as any);
    await nextTick();

    expect(state.currentBreakpoint.value).toBe('md');
    expect(state.responsiveLayouts.value.md?.map((item) => item.i)).toEqual(DASHBOARD_WIDGET_IDS);
  });

  it('rebuilds a missing breakpoint layout when onBreakpointChanged is called without a payload', async () => {
    const { state } = await mountWidgetOrderComposable();

    state.onBreakpointChanged('md');
    await nextTick();

    expect(state.currentBreakpoint.value).toBe('md');
    expect(state.responsiveLayouts.value.md?.map((item) => item.i)).toEqual(DASHBOARD_WIDGET_IDS);
  });

  it('preserves manual spacing through preview and cancel, and commits only on save', async () => {
    preferences.dashboard.gridLayouts = {
      lg: [{ i: 'operations-history', x: 0, y: 76, w: 12, h: 9 }],
    };
    preferences.dashboard.hiddenWidgets = [...DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS];
    const { state } = await mountWidgetOrderComposable();
    const history = () => state.layout.value.find((item) => item.i === 'operations-history')!;
    expect(history().y).toBe(76);
    state.toggleEditMode();
    state.compactLayout();
    await nextTick();
    expect(history().y).toBeLessThan(76);
    state.choosePreset('security');
    await nextTick();
    expect(state.isWidgetVisible('operations-history')).toBe(false);
    expect(preferences.dashboard.gridLayouts.lg?.[0]?.y).toBe(76);
    expect(preferences.dashboard.hiddenWidgets).not.toContain('operations-history');
    state.cancelEdit();
    await nextTick();
    expect(history()).toMatchObject({ y: 76, h: 9 });
    state.toggleEditMode();
    state.choosePreset('updates');
    await nextTick();
    state.toggleEditMode();
    await nextTick();
    expect(preferences.dashboard.hiddenWidgets).toContain('security-overview');
    const again = await mountWidgetOrderComposable();
    expect(again.state.isWidgetVisible('security-overview')).toBe(false);
    expect(again.state.isWidgetVisible('operations-history')).toBe(true);
  });

  it('restores the default widgets and order when the default preset is chosen', async () => {
    const { state } = await mountWidgetOrderComposable();
    state.choosePreset('security');
    await nextTick();

    state.choosePreset('default');
    await nextTick();

    expect(state.widgetOrder.value).toEqual(DEFAULTS.dashboard.widgetOrder);
    expect(state.hiddenWidgets.value).toEqual([...DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS]);
  });

  it('resetAll rebuilds the current non-desktop breakpoint layout', async () => {
    const mobileLayout = DASHBOARD_WIDGET_IDS.map((id, index) => ({
      i: id,
      x: 0,
      y: index * 2,
      w: 1,
      h: 2,
    }));
    const { state } = await mountWidgetOrderComposable();

    state.onBreakpointChanged('sm', mobileLayout as any);
    state.layout.value = mobileLayout as any;
    await nextTick();

    state.resetAll();
    await nextTick();

    expect(state.currentBreakpoint.value).toBe('sm');
    expect(state.responsiveLayouts.value.sm?.every((item) => item.x + item.w <= 2)).toBe(true);
  });

  it('resetAll populates all breakpoints so the grid cannot derive stale layouts (#280)', async () => {
    const { state } = await mountWidgetOrderComposable();

    // Simulate being on a mobile breakpoint with a custom layout
    const customLayout = DASHBOARD_WIDGET_IDS.map((id, index) => ({
      i: id,
      x: 0,
      y: index * 5,
      w: 1,
      h: 5,
    }));
    state.onBreakpointChanged('xxs', customLayout as any);
    state.layout.value = customLayout as any;
    await nextTick();

    state.resetAll();
    await nextTick();

    // Every responsive breakpoint must have a default layout so the dashboard grid
    // never falls back to deriving from lg (which produces wrong positions).
    const breakpoints = ['xxs', 'xs', 'sm', 'md', 'lg'] as const;
    for (const bp of breakpoints) {
      expect(state.responsiveLayouts.value[bp]).toBeDefined();
      expect(state.responsiveLayouts.value[bp]!.map((item) => item.i)).toEqual(
        DEFAULTS.dashboard.widgetOrder,
      );
    }
  });

  it('loads the breakpoint without saving the default layout as a customization', async () => {
    vi.useFakeTimers();
    const { state, wrapper } = await mountWidgetOrderComposable();
    try {
      state.onBreakpointChanged('sm');
      await nextTick();
      vi.advanceTimersByTime(300);
      expect(state.currentBreakpoint.value).toBe('sm');
      expect(preferences.dashboard.gridLayouts.sm).toBeUndefined();
      expect(preferences.dashboard.gridLayout).toEqual([]);
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

  it('saves an outstanding layout edit for the old breakpoint before resizing', async () => {
    vi.useFakeTimers();
    const { state, wrapper } = await mountWidgetOrderComposable();
    try {
      state.layout.value = state.layout.value.map((item, index) =>
        index === 0 ? { ...item, x: 1 } : item,
      );
      await nextTick();
      state.onBreakpointChanged('sm');
      await nextTick();
      vi.advanceTimersByTime(300);
      expect(preferences.dashboard.gridLayouts.lg?.[0]?.x).toBe(1);
      expect(preferences.dashboard.gridLayouts.sm).toBeUndefined();
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

  it('debounces position/size persistence when layout changes without order change', async () => {
    vi.useFakeTimers();
    const { state } = await mountWidgetOrderComposable();

    // Mutate a position without changing order
    const updated = state.layout.value.map((item) => ({ ...item }));
    updated[0] = { ...updated[0], x: 99 };
    state.layout.value = updated;
    await nextTick();

    // Before debounce fires, gridLayout should not yet be updated
    vi.advanceTimersByTime(300);
    expect(preferences.dashboard.gridLayouts.lg).toEqual(
      expect.arrayContaining([expect.objectContaining({ i: updated[0].i, x: 99 })]),
    );
    expect(preferences.dashboard.gridLayout).toEqual(
      expect.arrayContaining([expect.objectContaining({ i: updated[0].i, x: 99 })]),
    );

    vi.useRealTimers();
  });

  it('flushes a pending layout save before changing widget visibility', async () => {
    vi.useFakeTimers();
    preferences.dashboard.hiddenWidgets = ['host-status'];
    const { state } = await mountWidgetOrderComposable();

    const updated = state.layout.value.map((item) => ({ ...item }));
    updated[0] = { ...updated[0], x: 99 };
    state.layout.value = updated;
    await nextTick();

    const hiddenId = 'host-status' as const;
    state.toggleWidgetVisibility(hiddenId);
    vi.advanceTimersByTime(300);
    await nextTick();

    expect(state.isWidgetVisible(hiddenId)).toBe(true);
    const geometry = (
      items: readonly { i: string; x: number; y: number; w: number; h: number }[],
    ) =>
      items.map(({ i, x, y, w, h }) => ({ i, x, y, w, h })).sort((a, b) => a.i.localeCompare(b.i));
    expect(geometry(preferences.dashboard.gridLayouts.lg ?? [])).toEqual(
      geometry(state.layout.value),
    );

    vi.useRealTimers();
  });

  it('reuses unchanged breakpoint layouts in responsiveLayouts when persisting current breakpoint changes', async () => {
    vi.useFakeTimers();
    const mobileLayout = DASHBOARD_WIDGET_IDS.map((id, index) => ({
      i: id,
      x: 0,
      y: index,
      w: 1,
      h: 1,
    }));
    preferences.dashboard.gridLayouts.sm = mobileLayout;

    const { state } = await mountWidgetOrderComposable();
    const beforeSm = state.responsiveLayouts.value.sm;
    const beforeLg = state.responsiveLayouts.value.lg;

    const updated = state.layout.value.map((item) => ({ ...item }));
    updated[0] = { ...updated[0], x: 99 };
    state.layout.value = updated;
    await nextTick();

    vi.advanceTimersByTime(300);
    await nextTick();

    expect(state.responsiveLayouts.value.sm).toBe(beforeSm);
    expect(state.responsiveLayouts.value.lg).not.toBe(beforeLg);
    expect(state.responsiveLayouts.value.lg?.[0].x).toBe(99);

    vi.useRealTimers();
  });

  it('flushes pending layout persistence when the composable is disposed before debounce fires', async () => {
    vi.useFakeTimers();
    const { state, wrapper } = await mountWidgetOrderComposable();

    const updated = state.layout.value.map((item) => ({ ...item }));
    updated[0] = { ...updated[0], x: 99 };
    state.layout.value = updated;
    await nextTick();

    wrapper.unmount();

    expect(preferences.dashboard.gridLayouts.lg).toEqual(
      expect.arrayContaining([expect.objectContaining({ i: updated[0].i, x: 99 })]),
    );

    vi.useRealTimers();
  });

  it('flushes pending layout persistence when the page becomes hidden before debounce fires', async () => {
    vi.useFakeTimers();
    const { state } = await mountWidgetOrderComposable();
    const originalVisibilityState = Object.getOwnPropertyDescriptor(document, 'visibilityState');

    try {
      const updated = state.layout.value.map((item) => ({ ...item }));
      updated[0] = { ...updated[0], x: 99 };
      state.layout.value = updated;
      await nextTick();

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));

      expect(preferences.dashboard.gridLayouts.lg).toEqual(
        expect.arrayContaining([expect.objectContaining({ i: updated[0].i, x: 99 })]),
      );
    } finally {
      if (originalVisibilityState) {
        Object.defineProperty(document, 'visibilityState', originalVisibilityState);
      } else {
        Reflect.deleteProperty(document, 'visibilityState');
      }
      vi.useRealTimers();
    }
  });

  it('flushes pending layout persistence on pagehide before debounce fires', async () => {
    vi.useFakeTimers();
    const { state } = await mountWidgetOrderComposable();

    try {
      const updated = state.layout.value.map((item) => ({ ...item }));
      updated[0] = { ...updated[0], x: 99 };
      state.layout.value = updated;
      await nextTick();

      globalThis.dispatchEvent(new Event('pagehide'));

      expect(preferences.dashboard.gridLayouts.lg).toEqual(
        expect.arrayContaining([expect.objectContaining({ i: updated[0].i, x: 99 })]),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips global listener registration and cleanup when document APIs are unavailable', () => {
    const originalDocument = globalThis.document;
    const originalAddEventListener = globalThis.addEventListener;
    const originalRemoveEventListener = globalThis.removeEventListener;

    try {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: undefined,
      });
      Object.defineProperty(globalThis, 'addEventListener', {
        configurable: true,
        value: undefined,
      });
      Object.defineProperty(globalThis, 'removeEventListener', {
        configurable: true,
        value: undefined,
      });

      const scope = effectScope();
      expect(() => {
        scope.run(() => useDashboardWidgetOrder());
      }).not.toThrow();
      expect(() => {
        scope.stop();
      }).not.toThrow();
    } finally {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: originalDocument,
      });
      Object.defineProperty(globalThis, 'addEventListener', {
        configurable: true,
        value: originalAddEventListener,
      });
      Object.defineProperty(globalThis, 'removeEventListener', {
        configurable: true,
        value: originalRemoveEventListener,
      });
    }
  });

  it('returns the original order when asked to move invalid or no-op widget pairs', () => {
    const original = [...DASHBOARD_WIDGET_IDS];
    expect(moveWidget(original, 'stat-containers', 'stat-containers')).toEqual(original);
    expect(moveWidget(original, 'missing-widget' as DashboardWidgetId, 'stat-containers')).toEqual(
      original,
    );
    expect(moveWidget(original, 'stat-containers', 'missing-widget' as DashboardWidgetId)).toEqual(
      original,
    );
  });

  it('moves widgets from an earlier slot ahead of later targets', () => {
    const moved = moveWidget([...DASHBOARD_WIDGET_IDS], 'stat-containers', 'resource-usage');

    expect(moved).toEqual([
      'stat-updates',
      'stat-security',
      'stat-registries',
      'stat-approvals',
      'recent-updates',
      'gpu',
      'security-overview',
      'stat-containers',
      'resource-usage',
      'host-status',
      'update-breakdown',
      'stat-images',
      'stat-triggers',
      'stat-watchers',
      'recent-activity',
      'operations-history',
    ]);
  });

  it('loads a layout saved before the opt-in widgets existed and lets them be shown', async () => {
    const legacyIds = DASHBOARD_WIDGET_IDS.filter(
      (id) => !(DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS as readonly string[]).includes(id),
    );
    const legacyLayout = legacyIds.map((id, index) => ({ i: id, x: 0, y: index * 4, w: 12, h: 4 }));
    preferences.dashboard.widgetOrder = [...legacyIds];
    preferences.dashboard.hiddenWidgets = ['host-status', ...DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS];
    preferences.dashboard.gridLayouts = { lg: legacyLayout };
    preferences.dashboard.gridLayout = legacyLayout;

    const { state } = await mountWidgetOrderComposable();

    expect(state.widgetOrder.value).toEqual([...legacyIds, ...DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS]);
    expect(state.layout.value.map((item) => item.i).sort()).toEqual(
      [...DASHBOARD_WIDGET_IDS].sort(),
    );
    const saved = state.layout.value.find((item) => item.i === 'stat-containers');
    expect(saved).toMatchObject({ x: 0, y: 0, w: 6 });

    state.toggleWidgetVisibility('recent-activity');
    await nextTick();
    expect(state.isWidgetVisible('recent-activity')).toBe(true);
    expect(state.layout.value.find((item) => item.i === 'recent-activity')).toMatchObject({
      w: 12,
      h: 10,
    });
  });

  it('closes the band a hidden widget leaves and drops a shown widget into the first free row', async () => {
    const { state } = await mountWidgetOrderComposable();
    const before = new Map(state.layout.value.map((item) => [item.i, { ...item }]));
    const hostStatus = before.get('host-status')!;
    const below = state.layout.value.filter(
      (item) => item.i !== 'host-status' && item.y >= hostStatus.y + hostStatus.h,
    );

    state.toggleWidgetVisibility('recent-updates');
    await nextTick();
    const afterHide = new Map(state.layout.value.map((item) => [item.i, item]));
    const recent = before.get('recent-updates')!;
    expect(afterHide.get('recent-updates')).toMatchObject({ x: recent.x, y: recent.y });
    expect(afterHide.get('stat-approvals')).toMatchObject({ x: 0, y: 0 });
    expect(below.length).toBeGreaterThan(0);

    state.toggleWidgetVisibility('recent-updates');
    await nextTick();
    const visible = state.layout.value.filter((item) => state.isWidgetVisible(item.i));
    const overlaps = visible.some((a, index) =>
      visible
        .slice(index + 1)
        .some(
          (b) => !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y),
        ),
    );
    expect(overlaps).toBe(false);
    expect(state.layout.value.find((item) => item.i === 'stat-approvals')).toMatchObject({
      x: 0,
      y: 0,
    });
  });

  describe('hide and show across breakpoints', () => {
    const rect = (item: { x: number; y: number; w: number; h: number }) => item;
    const overlap = (
      a: { x: number; y: number; w: number; h: number },
      b: { x: number; y: number; w: number; h: number },
    ) => !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
    const visibleOverlap = (
      state: Awaited<ReturnType<typeof mountWidgetOrderComposable>>['state'],
    ) => {
      const visible = state.layout.value.filter((item) => state.isWidgetVisible(item.i));
      return visible.some((a, index) =>
        visible.slice(index + 1).some((b) => overlap(rect(a), rect(b))),
      );
    };
    const at = (
      state: Awaited<ReturnType<typeof mountWidgetOrderComposable>>['state'],
      id: DashboardWidgetId,
    ) => state.layout.value.find((item) => item.i === id)!;

    beforeEach(() => {
      preferences.dashboard.hiddenWidgets = [...DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS];
    });

    it('closes the band a hidden widget leaves and keeps the others where they were', async () => {
      const { state } = await mountWidgetOrderComposable();
      state.toggleWidgetVisibility('recent-activity');
      await nextTick();
      const recentActivityY = at(state, 'recent-activity').y;
      const recentUpdates = at(state, 'operations-history');
      expect(recentActivityY).toBeGreaterThanOrEqual(recentUpdates.y + recentUpdates.h);
      const above = state.layout.value
        .filter((item) => item.i !== 'operations-history' && item.y < recentUpdates.y)
        .map((item) => ({ ...item }));

      state.toggleWidgetVisibility('operations-history');
      await nextTick();

      expect(at(state, 'recent-activity').y).toBe(recentActivityY - recentUpdates.h);
      for (const item of above) {
        expect(at(state, item.i)).toMatchObject({ x: item.x, y: item.y });
      }
      expect(visibleOverlap(state)).toBe(false);
    });

    it('drops a shown widget in without moving the others', async () => {
      const { state } = await mountWidgetOrderComposable();
      const before = new Map(
        state.layout.value
          .filter((item) => state.isWidgetVisible(item.i))
          .map((item) => [item.i, { ...item }]),
      );

      state.toggleWidgetVisibility('stat-images');
      await nextTick();

      expect(visibleOverlap(state)).toBe(false);
      for (const [id, item] of before) {
        expect(at(state, id)).toMatchObject({ x: item.x, y: item.y });
      }
    });

    it('does not overlap at lg after a widget is shown at md', async () => {
      const { state } = await mountWidgetOrderComposable();
      state.layout.value = state.layout.value.map((item) =>
        item.i === 'recent-updates' ? { ...item, y: item.y + 6 } : item,
      );
      await new Promise((resolve) => setTimeout(resolve, 350));
      state.onBreakpointChanged('md');
      await nextTick();
      state.toggleWidgetVisibility('stat-images');
      await nextTick();
      state.onBreakpointChanged('lg');
      await nextTick();

      expect(visibleOverlap(state)).toBe(false);
    });

    it('does not overlap at sm after widgets are shown at sm and lg', async () => {
      const { state } = await mountWidgetOrderComposable();
      state.onBreakpointChanged('sm');
      await nextTick();
      state.toggleWidgetVisibility('recent-activity');
      await nextTick();
      state.onBreakpointChanged('lg');
      await nextTick();
      state.toggleWidgetVisibility('stat-images');
      await nextTick();
      state.onBreakpointChanged('sm');
      await nextTick();

      expect(visibleOverlap(state)).toBe(false);
      const visible = state.layout.value.filter((item) => state.isWidgetVisible(item.i));
      expect(visible.every((item) => item.x + item.w <= 2)).toBe(true);
    });

    it('closes the band at lg after a hide at md', async () => {
      const { state } = await mountWidgetOrderComposable();
      state.toggleWidgetVisibility('recent-activity');
      await nextTick();
      const stackedBelow = (id: DashboardWidgetId) => at(state, id).y;
      const approvalsY = stackedBelow('operations-history');
      const resourceY = stackedBelow('recent-activity');
      expect(resourceY).toBeGreaterThan(approvalsY);

      state.onBreakpointChanged('md');
      await nextTick();
      state.toggleWidgetVisibility('operations-history');
      await nextTick();
      state.onBreakpointChanged('lg');
      await nextTick();

      expect(at(state, 'recent-activity').y).toBe(resourceY - at(state, 'operations-history').h);
      expect(visibleOverlap(state)).toBe(false);
    });
  });

  it('preserves custom positions when widget order changes (#223)', async () => {
    const customLayout = DASHBOARD_WIDGET_IDS.map((id, index) => ({
      i: id,
      x: index * 2,
      y: index * 3,
      w: 4,
      h: 5,
    }));
    preferences.dashboard.gridLayout = customLayout;

    const { state } = await mountWidgetOrderComposable();

    // Verify custom positions loaded
    const hostBefore = state.layout.value.find((item) => item.i === 'host-status');
    expect(hostBefore?.x).toBe(customLayout.find((l) => l.i === 'host-status')!.x);

    // Reorder via drag-drop
    const reversed: DashboardWidgetId[] = [...DASHBOARD_WIDGET_IDS].reverse();
    state.widgetOrder.value = [...reversed];
    await nextTick();

    // Custom positions should be preserved for each widget
    for (const id of DASHBOARD_WIDGET_IDS) {
      const layoutItem = state.layout.value.find((item) => item.i === id);
      const original = customLayout.find((item) => item.i === id)!;
      expect(layoutItem?.x).toBe(original.x);
      expect(layoutItem?.y).toBe(original.y);
    }
  });

  it('leaves unknown layout items untouched when applying constraints', () => {
    const item = { i: 'unknown-widget', x: 1, y: 2, w: 3, h: 4 } as never;
    expect(applyConstraints([item])).toEqual([item]);
  });

  it('rebuilds a desktop layout when responsive layouts omit the lg breakpoint', () => {
    const mobileLayout = DASHBOARD_WIDGET_IDS.map((id, index) => ({
      i: id,
      x: 0,
      y: index,
      w: 1,
      h: 1,
    }));

    const rebuilt = _rebuildLayoutsForOrderForTests(DASHBOARD_WIDGET_IDS, {
      sm: mobileLayout,
    });

    expect(rebuilt.lg?.map((item) => item.i)).toEqual(DASHBOARD_WIDGET_IDS);
  });

  it('delegates responsive layout state to useDashboardResponsiveLayouts', async () => {
    const specDir = dirname(fileURLToPath(import.meta.url));
    const source = await readFile(
      resolve(specDir, '../../../src/views/dashboard/useDashboardWidgetOrder.ts'),
      'utf8',
    );

    expect(source).toContain("from './useDashboardResponsiveLayouts'");
  });
});
