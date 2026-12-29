import type { DashboardLayoutBreakpoint } from '../../preferences/schema';
import type { DashboardWidgetId } from './dashboardTypes';

type Breakpoints = Record<string, number>;

export interface WidgetLayoutItem {
  i: DashboardWidgetId;
  x: number;
  y: number;
  w: number;
  h: number;
  minW?: number;
  minH?: number;
  maxW?: number;
  maxH?: number;
}

/**
 * Responsive breakpoints for the dashboard grid (pixel widths).
 * Measured against the grid container width (not the viewport).
 *
 * Phones pair summary cards and give other widgets the full width.
 */
export const GRID_BREAKPOINTS: Breakpoints = {
  xxs: 0,
  xs: 480,
  sm: 639,
  md: 640,
  lg: 1024,
};

/** Column counts per responsive breakpoint. */
export const GRID_COLS: Breakpoints = {
  xxs: 2,
  xs: 2,
  sm: 2,
  md: 12,
  lg: 12,
};

interface WidgetLayoutConstraints {
  minW: number;
  minH: number;
  maxW: number;
  maxH: number;
  defaultW: number;
  defaultH: number;
}

export interface WidgetGridBounds {
  minW: number;
  minH: number;
  maxW: number;
  maxH: number;
}

export const WIDGET_CONSTRAINTS: Record<DashboardWidgetId, WidgetLayoutConstraints> = {
  'stat-containers': { minW: 2, minH: 3, maxW: 6, maxH: 6, defaultW: 3, defaultH: 3 },
  'stat-updates': { minW: 2, minH: 3, maxW: 6, maxH: 6, defaultW: 3, defaultH: 3 },
  'stat-security': { minW: 2, minH: 3, maxW: 6, maxH: 6, defaultW: 3, defaultH: 3 },
  'stat-registries': { minW: 2, minH: 3, maxW: 6, maxH: 6, defaultW: 3, defaultH: 3 },
  'stat-approvals': { minW: 2, minH: 3, maxW: 6, maxH: 6, defaultW: 3, defaultH: 3 },
  'recent-updates': { minW: 4, minH: 3, maxW: 12, maxH: 16, defaultW: 8, defaultH: 10 },
  gpu: { minW: 4, minH: 6, maxW: 12, maxH: 20, defaultW: 8, defaultH: 12 },
  'security-overview': { minW: 3, minH: 3, maxW: 6, maxH: 16, defaultW: 4, defaultH: 10 },
  // The widget shows only whole CPU/Memory rows, so short sizes collapse to the totals.
  'resource-usage': { minW: 3, minH: 7, maxW: 12, maxH: 20, defaultW: 4, defaultH: 14 },
  'host-status': { minW: 3, minH: 3, maxW: 12, maxH: 20, defaultW: 4, defaultH: 6 },
  'update-breakdown': { minW: 3, minH: 3, maxW: 12, maxH: 8, defaultW: 4, defaultH: 6 },
  'stat-images': { minW: 2, minH: 3, maxW: 6, maxH: 6, defaultW: 3, defaultH: 3 },
  'stat-triggers': { minW: 2, minH: 3, maxW: 6, maxH: 6, defaultW: 3, defaultH: 3 },
  'stat-watchers': { minW: 2, minH: 3, maxW: 6, maxH: 6, defaultW: 3, defaultH: 3 },
  'recent-activity': { minW: 4, minH: 4, maxW: 12, maxH: 16, defaultW: 12, defaultH: 10 },
  'operations-history': { minW: 4, minH: 4, maxW: 12, maxH: 16, defaultW: 12, defaultH: 8 },
};

const DEFAULT_LAYOUT: WidgetLayoutItem[] = [
  { i: 'stat-approvals', x: 0, y: 0, w: 3, h: 3 },
  { i: 'stat-updates', x: 3, y: 0, w: 3, h: 3 },
  { i: 'stat-containers', x: 6, y: 0, w: 3, h: 3 },
  { i: 'stat-security', x: 9, y: 0, w: 3, h: 3 },
  { i: 'recent-updates', x: 0, y: 3, w: 8, h: 10 },
  { i: 'security-overview', x: 8, y: 3, w: 4, h: 10 },
  { i: 'resource-usage', x: 0, y: 13, w: 4, h: 12 },
  { i: 'update-breakdown', x: 4, y: 13, w: 4, h: 8 },
  { i: 'host-status', x: 8, y: 13, w: 4, h: 9 },
  { i: 'stat-registries', x: 4, y: 21, w: 4, h: 4 },
  { i: 'stat-images', x: 8, y: 22, w: 4, h: 3 },
  { i: 'operations-history', x: 0, y: 25, w: 12, h: 8 },
  { i: 'stat-triggers', x: 0, y: 45, w: 3, h: 3 },
  { i: 'stat-watchers', x: 3, y: 45, w: 3, h: 3 },
  { i: 'gpu', x: 0, y: 33, w: 8, h: 12 },
  { i: 'recent-activity', x: 0, y: 48, w: 12, h: 10 },
];

const DEFAULT_LAYOUT_BY_ID = new Map(DEFAULT_LAYOUT.map((item) => [item.i, item] as const));

function getDefaultLayoutItem(widgetId: string): WidgetLayoutItem | null {
  const item = DEFAULT_LAYOUT_BY_ID.get(widgetId as DashboardWidgetId);
  return item ? { ...item } : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function isCompactDashboardBreakpoint(breakpoint: DashboardLayoutBreakpoint): boolean {
  return GRID_COLS[breakpoint] === 2;
}

export function getWidgetBoundsForBreakpoint(
  widgetId: DashboardWidgetId,
  breakpoint: DashboardLayoutBreakpoint,
): WidgetGridBounds {
  const constraints = WIDGET_CONSTRAINTS[widgetId];
  if (!constraints) {
    return {
      minW: 1,
      minH: 1,
      maxW: GRID_COLS[breakpoint],
      maxH: Number.POSITIVE_INFINITY,
    };
  }

  if (isCompactDashboardBreakpoint(breakpoint)) {
    const stat = widgetId.startsWith('stat-');
    return {
      minW: stat ? 1 : 2,
      minH: constraints.minH,
      maxW: 2,
      maxH: constraints.maxH,
    };
  }

  const maxCols = GRID_COLS[breakpoint];
  const minW = breakpoint === 'md' && widgetId.startsWith('stat-') ? 3 : constraints.minW;
  return {
    minW: Math.min(minW, maxCols),
    minH: constraints.minH,
    maxW: Math.min(constraints.maxW, maxCols),
    maxH: constraints.maxH,
  };
}

export function applyConstraints(
  layout: readonly WidgetLayoutItem[],
  breakpoint: DashboardLayoutBreakpoint = 'lg',
): WidgetLayoutItem[] {
  const compact = isCompactDashboardBreakpoint(breakpoint);

  return layout.map((item) => {
    const constraints = WIDGET_CONSTRAINTS[item.i];
    if (!constraints) {
      return item;
    }

    const bounds = getWidgetBoundsForBreakpoint(item.i, breakpoint);
    const width = clamp(item.w, bounds.minW, bounds.maxW);
    return {
      ...item,
      x:
        compact || (breakpoint === 'md' && width > item.w)
          ? clamp(item.x, 0, GRID_COLS[breakpoint] - width)
          : item.x,
      w: width,
      h: clamp(item.h, bounds.minH, bounds.maxH),
      minW: bounds.minW,
      minH: bounds.minH,
      maxW: bounds.maxW,
      maxH: bounds.maxH,
    };
  });
}

export function createDefaultLayout(): WidgetLayoutItem[] {
  return applyConstraints(DEFAULT_LAYOUT.map((item) => ({ ...item })));
}

export function createDefaultLayoutForBreakpoint(
  order: readonly DashboardWidgetId[],
  breakpoint: DashboardLayoutBreakpoint,
): WidgetLayoutItem[] {
  const defaults = order
    .map((id) => getDefaultLayoutItem(id))
    .filter((item): item is WidgetLayoutItem => item !== null);
  if (!isCompactDashboardBreakpoint(breakpoint)) {
    return applyConstraints(defaults, breakpoint);
  }
  return arrangeCompactDashboardLayout(defaults, breakpoint);
}

export function arrangeCompactDashboardLayout(
  order: readonly WidgetLayoutItem[],
  breakpoint: DashboardLayoutBreakpoint,
): WidgetLayoutItem[] {
  let y = 0;
  let firstCardHeight = 0;
  const sized = applyConstraints(order, breakpoint);
  const arranged = sized.map((item) => {
    if (!item.i.startsWith('stat-')) {
      y += firstCardHeight;
      firstCardHeight = 0;
      const placed = { ...item, x: 0, y, w: 2 };
      y += item.h;
      return placed;
    }

    const placed = { ...item, x: firstCardHeight > 0 ? 1 : 0, y, w: 1 };
    if (firstCardHeight > 0) {
      y += Math.max(item.h, firstCardHeight);
      firstCardHeight = 0;
    } else {
      firstCardHeight = item.h;
    }
    return placed;
  });
  return applyConstraints(arranged, breakpoint);
}
