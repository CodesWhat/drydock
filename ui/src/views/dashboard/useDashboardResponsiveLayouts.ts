import { computed, type Ref, ref } from 'vue';
import {
  DASHBOARD_LAYOUT_BREAKPOINTS,
  type DashboardLayoutBreakpoint,
  type PersistedLayoutItem,
  type PersistedResponsiveLayoutMap,
} from '../../preferences/schema';
import { preferences } from '../../preferences/store';
import { packDashboardLayout } from './dashboardGridLayout';
import {
  DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS,
  DASHBOARD_WIDGET_IDS,
  type DashboardWidgetId,
} from './dashboardTypes';
import {
  applyConstraints,
  arrangeCompactDashboardLayout,
  createDefaultLayoutForBreakpoint,
  GRID_COLS,
  isCompactDashboardBreakpoint,
  type WidgetLayoutItem,
} from './dashboardWidgetLayout';

export type ResponsiveWidgetLayouts = Partial<
  Record<DashboardLayoutBreakpoint, WidgetLayoutItem[]>
>;

const RESPONSIVE_BREAKPOINTS = DASHBOARD_LAYOUT_BREAKPOINTS as readonly DashboardLayoutBreakpoint[];
const DEFAULT_BREAKPOINT: DashboardLayoutBreakpoint = 'lg';

function isDashboardWidgetId(value: unknown): value is DashboardWidgetId {
  return typeof value === 'string' && (DASHBOARD_WIDGET_IDS as readonly string[]).includes(value);
}

function isDashboardLayoutBreakpoint(value: unknown): value is DashboardLayoutBreakpoint {
  return typeof value === 'string' && (RESPONSIVE_BREAKPOINTS as readonly string[]).includes(value);
}

function cloneLayoutItem(item: WidgetLayoutItem): WidgetLayoutItem {
  return {
    i: item.i,
    x: item.x,
    y: item.y,
    w: item.w,
    h: item.h,
    minW: item.minW,
    minH: item.minH,
    maxW: item.maxW,
    maxH: item.maxH,
  };
}

function cloneLayout(layout: readonly WidgetLayoutItem[]): WidgetLayoutItem[] {
  return layout.map(cloneLayoutItem);
}

function layoutItemsEqual(left: WidgetLayoutItem, right: WidgetLayoutItem): boolean {
  const idMatch = left.i === right.i;
  const positionMatch = left.x === right.x && left.y === right.y;
  const sizeMatch = left.w === right.w && left.h === right.h;
  const constraintsMatch =
    left.minW === right.minW &&
    left.minH === right.minH &&
    left.maxW === right.maxW &&
    left.maxH === right.maxH;
  return idMatch && positionMatch && sizeMatch && constraintsMatch;
}

function layoutsShallowEqual(
  left: readonly WidgetLayoutItem[] | undefined,
  right: readonly WidgetLayoutItem[] | undefined,
): boolean {
  if (!left || !right || left.length !== right.length) {
    return false;
  }
  return left.every((item, index) => layoutItemsEqual(item, right[index]!));
}

/** @internal Exported for testing only. */
export function createResponsiveLayoutsMemo() {
  let previousResult: ResponsiveWidgetLayouts = {};

  return (layouts: ResponsiveWidgetLayouts): ResponsiveWidgetLayouts => {
    let changed = false;
    const nextResult: ResponsiveWidgetLayouts = {};

    for (const breakpoint of RESPONSIVE_BREAKPOINTS) {
      const source = layouts[breakpoint];
      const previous = previousResult[breakpoint];

      if (!source?.length) {
        if (previous?.length) {
          changed = true;
        }
        continue;
      }

      if (layoutsShallowEqual(source, previous)) {
        nextResult[breakpoint] = previous;
        continue;
      }

      nextResult[breakpoint] = cloneLayout(source);
      changed = true;
    }

    if (!changed) {
      return previousResult;
    }

    previousResult = nextResult;
    return previousResult;
  };
}

function stripLayout(layout: readonly WidgetLayoutItem[]): PersistedLayoutItem[] {
  return layout.map((item) => ({
    i: item.i,
    x: item.x,
    y: item.y,
    w: item.w,
    h: item.h,
  }));
}

function isValidLayoutItem(value: unknown): value is WidgetLayoutItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  const hasValidId = isDashboardWidgetId(item.i);
  const hasNumericCoords =
    typeof item.x === 'number' &&
    typeof item.y === 'number' &&
    typeof item.w === 'number' &&
    typeof item.h === 'number';
  return hasValidId && hasNumericCoords;
}

function isLegacySingleColumnLayout(rawLayout: unknown): boolean {
  return (
    Array.isArray(rawLayout) &&
    rawLayout.length > 0 &&
    rawLayout.every((item) => isValidLayoutItem(item) && item.x === 0 && item.w === 1)
  );
}

function createLayoutFromOrder(
  order: readonly DashboardWidgetId[],
  breakpoint: DashboardLayoutBreakpoint = DEFAULT_BREAKPOINT,
): WidgetLayoutItem[] {
  const defaults = createDefaultLayoutForBreakpoint(order, breakpoint);
  const packed = packDashboardLayout(defaults, GRID_COLS[breakpoint]!, {
    hiddenIds: DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS,
  });
  const byId = new Map(packed.map((item) => [item.i, item]));
  return defaults.map((item) => byId.get(item.i)!);
}

function getCurrentBreakpointLayout(
  layouts: ResponsiveWidgetLayouts,
  order: readonly DashboardWidgetId[],
  breakpoint: DashboardLayoutBreakpoint,
): WidgetLayoutItem[] {
  return cloneLayout(layouts[breakpoint] ?? createLayoutFromOrder(order, breakpoint));
}

function savedHiddenWidgets(): ReadonlySet<string> {
  const hidden = preferences.dashboard.hiddenWidgets;
  return new Set(Array.isArray(hidden) ? hidden : DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS);
}

function repairLayout(
  constrained: WidgetLayoutItem[],
  needsPlacement: (item: WidgetLayoutItem, index: number) => boolean,
): WidgetLayoutItem[] {
  const hidden = savedHiddenWidgets();
  const placed: WidgetLayoutItem[] = [];
  const displaced: WidgetLayoutItem[] = [];
  for (const [index, item] of constrained.entries()) {
    if (hidden.has(item.i)) continue;
    if (needsPlacement(item, index)) displaced.push(item);
    else placed.push(item);
  }

  const repaired = new Map<DashboardWidgetId, WidgetLayoutItem>();
  for (const item of displaced.sort(
    (left, right) =>
      Number(left.i === 'gpu') - Number(right.i === 'gpu') || left.y - right.y || left.x - right.x,
  )) {
    // Search from the saved row. All other cards keep their saved coordinates.
    let y = item.y;
    const blockers = placed
      .filter((other) => item.x < other.x + other.w && other.x < item.x + item.w)
      .sort((left, right) => left.y - right.y);
    for (const other of blockers) {
      if (y + item.h <= other.y) break;
      y = Math.max(y, other.y + other.h);
    }

    const next = { ...item, y };
    placed.push(next);
    repaired.set(next.i, next);
  }
  return constrained.map((item) => repaired.get(item.i) ?? item);
}

function hydrateLayout(
  order: readonly DashboardWidgetId[],
  breakpoint: DashboardLayoutBreakpoint,
  rawLayout: unknown,
): WidgetLayoutItem[] {
  const baseLayout = createLayoutFromOrder(order, breakpoint);
  if (!Array.isArray(rawLayout)) {
    return baseLayout;
  }

  const persisted = new Map<DashboardWidgetId, WidgetLayoutItem>();
  for (const item of rawLayout) {
    if (isValidLayoutItem(item)) {
      persisted.set(item.i, { i: item.i, x: item.x, y: item.y, w: item.w, h: item.h });
    }
  }

  const hydrated = baseLayout.map((item) => {
    const saved = persisted.get(item.i);
    return saved ? { ...item, ...saved } : item;
  });

  if (isCompactDashboardBreakpoint(breakpoint) && isLegacySingleColumnLayout(rawLayout)) {
    const savedOrder = [...persisted.values()].sort((left, right) => left.y - right.y);
    const newWidgets = hydrated.filter((item) => !persisted.has(item.i));
    const ordered = [...savedOrder, ...newWidgets];
    const hidden = savedHiddenWidgets();
    const visible = arrangeCompactDashboardLayout(
      ordered.filter((item) => !hidden.has(item.i)),
      breakpoint,
    );
    const byId = new Map(visible.map((item) => [item.i, item]));
    return applyConstraints(ordered, breakpoint).map((item) => byId.get(item.i) ?? item);
  }

  const constrained = applyConstraints(hydrated, breakpoint);
  // An older layout can already have a card in the GPU's default position.
  return repairLayout(
    constrained,
    (item, index) =>
      (item.i === 'gpu' && !persisted.has('gpu')) ||
      (breakpoint === 'md' && item.w > hydrated[index]!.w),
  );
}

function loadPersistedLayouts(order: readonly DashboardWidgetId[]): ResponsiveWidgetLayouts {
  const layouts: ResponsiveWidgetLayouts = {};
  const rawResponsiveLayouts = preferences.dashboard.gridLayouts;

  if (rawResponsiveLayouts && typeof rawResponsiveLayouts === 'object') {
    for (const breakpoint of RESPONSIVE_BREAKPOINTS) {
      const candidate = (rawResponsiveLayouts as Record<string, unknown>)[breakpoint];
      if (Array.isArray(candidate)) {
        layouts[breakpoint] = hydrateLayout(order, breakpoint, candidate);
      }
    }
  }

  if (
    Object.keys(layouts).length === 0 &&
    Array.isArray(preferences.dashboard.gridLayout) &&
    preferences.dashboard.gridLayout.length > 0
  ) {
    const legacyBreakpoint = isLegacySingleColumnLayout(preferences.dashboard.gridLayout)
      ? 'sm'
      : 'lg';
    layouts[legacyBreakpoint] = hydrateLayout(
      order,
      legacyBreakpoint,
      preferences.dashboard.gridLayout,
    );
  }

  if (!layouts.lg) {
    layouts.lg = createLayoutFromOrder(order, 'lg');
  }

  return layouts;
}

function serializeResponsiveLayouts(
  layouts: ResponsiveWidgetLayouts,
): PersistedResponsiveLayoutMap {
  const result: PersistedResponsiveLayoutMap = {};
  for (const breakpoint of RESPONSIVE_BREAKPOINTS) {
    if (layouts[breakpoint]?.length) {
      result[breakpoint] = stripLayout(layouts[breakpoint]!);
    }
  }
  return result;
}

function rebuildLayoutsForOrder(
  order: readonly DashboardWidgetId[],
  layouts: ResponsiveWidgetLayouts,
): ResponsiveWidgetLayouts {
  const nextLayouts: ResponsiveWidgetLayouts = {};

  for (const breakpoint of RESPONSIVE_BREAKPOINTS) {
    if (layouts[breakpoint]?.length) {
      nextLayouts[breakpoint] = hydrateLayout(order, breakpoint, layouts[breakpoint]);
    }
  }

  if (!nextLayouts.lg) {
    nextLayouts.lg = createLayoutFromOrder(order, 'lg');
  }

  return nextLayouts;
}

export const _rebuildLayoutsForOrderForTests = rebuildLayoutsForOrder;

export function useDashboardResponsiveLayouts(options: {
  widgetOrder: Ref<readonly DashboardWidgetId[]>;
  editing?: Ref<boolean>;
}) {
  const { widgetOrder } = options;
  const getResponsiveLayouts = createResponsiveLayoutsMemo();
  const currentBreakpoint = ref<DashboardLayoutBreakpoint>(DEFAULT_BREAKPOINT);
  const layoutsByBreakpoint = ref<ResponsiveWidgetLayouts>(loadPersistedLayouts(widgetOrder.value));
  const layout = ref<WidgetLayoutItem[]>(
    getCurrentBreakpointLayout(
      layoutsByBreakpoint.value,
      widgetOrder.value,
      currentBreakpoint.value,
    ),
  );
  const responsiveLayouts = computed(() => getResponsiveLayouts(layoutsByBreakpoint.value));

  function syncCurrentLayoutIntoResponsiveLayouts(nextLayout: readonly WidgetLayoutItem[]) {
    const normalized = hydrateLayout(widgetOrder.value, currentBreakpoint.value, nextLayout);
    layoutsByBreakpoint.value = {
      ...layoutsByBreakpoint.value,
      [currentBreakpoint.value]: cloneLayout(normalized),
    };
    return normalized;
  }

  function persistDashboardLayouts(nextLayout: readonly WidgetLayoutItem[] = layout.value) {
    const normalized = syncCurrentLayoutIntoResponsiveLayouts(nextLayout);
    if (options.editing?.value) return normalized;
    preferences.dashboard.widgetOrder = [...widgetOrder.value];
    preferences.dashboard.gridLayouts = serializeResponsiveLayouts(layoutsByBreakpoint.value);
    preferences.dashboard.gridLayout = [...preferences.dashboard.gridLayouts.lg];
    return normalized;
  }

  function syncCurrentLayoutFromResponsiveLayouts() {
    layout.value = getCurrentBreakpointLayout(
      layoutsByBreakpoint.value,
      widgetOrder.value,
      currentBreakpoint.value,
    );
  }

  function rebuildLayoutsForCurrentOrder() {
    layoutsByBreakpoint.value = rebuildLayoutsForOrder(
      widgetOrder.value,
      layoutsByBreakpoint.value,
    );
  }

  /**
   * Repack every breakpoint around the hidden set. Hidden widgets take no space in
   * any breakpoint, so a hide or show on one breakpoint has to close or reopen the
   * same space in the others, otherwise their stored positions go stale and a later
   * show lands on top of another widget.
   */
  function repackAllBreakpoints(
    hiddenIds: readonly DashboardWidgetId[],
    placeLastId?: DashboardWidgetId,
  ) {
    const nextLayouts: ResponsiveWidgetLayouts = {};
    for (const breakpoint of RESPONSIVE_BREAKPOINTS) {
      // hydrateLayout fills any widget the source is missing from the default layout.
      const source = hydrateLayout(
        widgetOrder.value,
        breakpoint,
        breakpoint === currentBreakpoint.value
          ? layout.value
          : layoutsByBreakpoint.value[breakpoint],
      );
      nextLayouts[breakpoint] = cloneLayout(
        packDashboardLayout(source, GRID_COLS[breakpoint]!, { hiddenIds, placeLastId }),
      );
    }
    layoutsByBreakpoint.value = nextLayouts;
    layout.value = cloneLayout(nextLayouts[currentBreakpoint.value]!);
  }

  function restoreSavedLayouts() {
    layoutsByBreakpoint.value = loadPersistedLayouts(widgetOrder.value);
    syncCurrentLayoutFromResponsiveLayouts();
  }

  function resetLayoutsToDefaults() {
    const nextLayouts: ResponsiveWidgetLayouts = {};
    for (const breakpoint of RESPONSIVE_BREAKPOINTS) {
      nextLayouts[breakpoint] = createLayoutFromOrder(widgetOrder.value, breakpoint);
    }
    layoutsByBreakpoint.value = nextLayouts;
    syncCurrentLayoutFromResponsiveLayouts();
  }

  function onBreakpointChanged(
    breakpoint: DashboardLayoutBreakpoint,
    nextLayout?: readonly WidgetLayoutItem[],
  ) {
    if (!isDashboardLayoutBreakpoint(breakpoint)) {
      return;
    }

    currentBreakpoint.value = breakpoint;
    const normalized = hydrateLayout(
      widgetOrder.value,
      breakpoint,
      nextLayout ?? layoutsByBreakpoint.value[breakpoint],
    );
    layoutsByBreakpoint.value = {
      ...layoutsByBreakpoint.value,
      [breakpoint]: cloneLayout(normalized),
    };
    // Re-sync the active layout to the new breakpoint's coordinates. Without
    // this, crossing into a single-column breakpoint leaves every widget at its
    // 12-column x/w, so the 1-column CSS grid fabricates auto-sized implicit
    // columns and the whole dashboard overflows horizontally on phones (#498).
    layout.value = cloneLayout(normalized);
  }

  return {
    currentBreakpoint,
    layout,
    onBreakpointChanged,
    persistDashboardLayouts,
    rebuildLayoutsForCurrentOrder,
    repackAllBreakpoints,
    resetLayoutsToDefaults,
    restoreSavedLayouts,
    responsiveLayouts,
    syncCurrentLayoutFromResponsiveLayouts,
  };
}
