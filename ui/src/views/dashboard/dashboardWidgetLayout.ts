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
 * Widget default widths (w:3 stat cards, w:4 big widgets) only tile cleanly
 * into 12 columns (3*4=12, 4*3=12). Any other column count (6, 8, etc.)
 * creates gaps in the established layouts. So we keep 12 columns down to phone
 * width, then drop to 1 column where everything stacks full-width.
 */
export const GRID_BREAKPOINTS: Breakpoints = {
  xxs: 0,
  xs: 480,
  sm: 639,
  md: 640,
  lg: 1024,
};

/** Column counts per responsive breakpoint. */
// Accepted duplication (DR-94): the dashboard keeps one column-count variant per breakpoint here and
// widgets still carry their own compact/stat-size variants (see DashboardUpdateBreakdownWidget's
// full/medium/compact modes). Folding them into one scheme is a dashboard layout rewrite, not part
// of the #242 touch-target pass, and is deferred.
export const GRID_COLS: Breakpoints = {
  xxs: 1,
  xs: 1,
  sm: 1,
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
  'security-overview': { minW: 3, minH: 3, maxW: 6, maxH: 16, defaultW: 4, defaultH: 10 },
  // minH: 7 → 46*7-16 = 306px, keeping the per-container CPU/Memory lists visible (threshold: 180px)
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
  { i: 'stat-containers', x: 0, y: 0, w: 3, h: 3 },
  { i: 'stat-security', x: 3, y: 0, w: 3, h: 3 },
  { i: 'stat-registries', x: 6, y: 0, w: 3, h: 3 },
  { i: 'stat-updates', x: 9, y: 0, w: 3, h: 3 },
  // stat-approvals wraps to its own row: the first 4 stats already fill all
  // 12 columns of row 0 (4*3=12), so a 5th stat card can't share it. Every
  // other row shifts down by 3 to make room, keeping recent-updates the
  // bottommost item.
  { i: 'stat-approvals', x: 0, y: 3, w: 3, h: 3 },
  { i: 'resource-usage', x: 0, y: 6, w: 4, h: 12 },
  { i: 'security-overview', x: 4, y: 6, w: 4, h: 12 },
  { i: 'host-status', x: 8, y: 6, w: 4, h: 6 },
  { i: 'update-breakdown', x: 8, y: 12, w: 4, h: 6 },
  { i: 'recent-updates', x: 0, y: 18, w: 12, h: 10 },
  // Opt-in widgets ship hidden (DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS) and sit
  // below the default grid so showing one never reflows the established layout.
  { i: 'stat-images', x: 0, y: 28, w: 3, h: 3 },
  { i: 'stat-triggers', x: 3, y: 28, w: 3, h: 3 },
  { i: 'stat-watchers', x: 6, y: 28, w: 3, h: 3 },
  { i: 'recent-activity', x: 0, y: 31, w: 12, h: 10 },
  { i: 'operations-history', x: 0, y: 41, w: 12, h: 8 },
];

const DEFAULT_LAYOUT_BY_ID = new Map(DEFAULT_LAYOUT.map((item) => [item.i, item] as const));

function getDefaultLayoutItem(widgetId: string): WidgetLayoutItem | null {
  const item = DEFAULT_LAYOUT_BY_ID.get(widgetId as DashboardWidgetId);
  return item ? { ...item } : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function isSingleColumnBreakpoint(breakpoint: DashboardLayoutBreakpoint): boolean {
  return GRID_COLS[breakpoint] === 1;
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

  if (isSingleColumnBreakpoint(breakpoint)) {
    return {
      minW: 1,
      minH: constraints.minH,
      maxW: 1,
      maxH: constraints.maxH,
    };
  }

  const maxCols = GRID_COLS[breakpoint];
  return {
    minW: Math.min(constraints.minW, maxCols),
    minH: constraints.minH,
    maxW: Math.min(constraints.maxW, maxCols),
    maxH: constraints.maxH,
  };
}

export function applyConstraints(
  layout: WidgetLayoutItem[],
  breakpoint: DashboardLayoutBreakpoint = 'lg',
): WidgetLayoutItem[] {
  const singleColumn = isSingleColumnBreakpoint(breakpoint);

  return layout.map((item) => {
    const constraints = WIDGET_CONSTRAINTS[item.i];
    if (!constraints) {
      return item;
    }

    const bounds = getWidgetBoundsForBreakpoint(item.i, breakpoint);
    const width = singleColumn ? 1 : clamp(item.w, bounds.minW, bounds.maxW);
    return {
      ...item,
      x: singleColumn ? 0 : item.x,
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
  if (!isSingleColumnBreakpoint(breakpoint)) {
    return applyConstraints(
      order
        .map((id) => getDefaultLayoutItem(id))
        .filter((item): item is WidgetLayoutItem => item !== null),
      breakpoint,
    );
  }

  let nextY = 0;
  return applyConstraints(
    order
      .map((id) => {
        const fallback = getDefaultLayoutItem(id);
        if (!fallback) {
          return null;
        }
        const item: WidgetLayoutItem = { i: id, x: 0, y: nextY, w: 1, h: fallback.h };
        nextY += item.h;
        return item;
      })
      .filter((item): item is WidgetLayoutItem => item !== null),
    breakpoint,
  );
}
