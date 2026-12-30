import type { DashboardWidgetId } from './dashboardTypes';
import type { WidgetGridBounds, WidgetLayoutItem } from './dashboardWidgetLayout';

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function itemsOverlap(left: WidgetLayoutItem, right: WidgetLayoutItem): boolean {
  return !(
    left.x + left.w <= right.x ||
    right.x + right.w <= left.x ||
    left.y + left.h <= right.y ||
    right.y + right.h <= left.y
  );
}

export function layoutsOverlap(layout: readonly WidgetLayoutItem[]): boolean {
  return layout.some((item, index) =>
    layout.slice(index + 1).some((candidate) => itemsOverlap(item, candidate)),
  );
}

export interface DashboardGridOptions {
  /** Widgets that are hidden: never part of collision or band checks, returned unchanged. */
  hiddenIds?: readonly DashboardWidgetId[];
  /** Widget placed after every other one, so it drops into the first free slot. */
  placeLastId?: DashboardWidgetId;
}

function normalizeColumns(columns: number): number {
  return Math.max(1, Math.floor(columns));
}

function splitHidden(
  layout: readonly WidgetLayoutItem[],
  options?: DashboardGridOptions,
): { visible: WidgetLayoutItem[]; hidden: WidgetLayoutItem[] } {
  const hiddenIds = new Set<DashboardWidgetId>(options?.hiddenIds ?? []);
  const visible: WidgetLayoutItem[] = [];
  const hidden: WidgetLayoutItem[] = [];
  for (const item of layout) {
    (hiddenIds.has(item.i) ? hidden : visible).push({ ...item });
  }
  return { visible, hidden };
}

function stackFullWidth(visible: readonly WidgetLayoutItem[]): WidgetLayoutItem[] {
  let nextY = 0;
  return visible.map((source) => {
    const item = { ...source, x: 0, y: nextY, w: 1, h: Math.max(1, Math.round(source.h)) };
    nextY += item.h;
    return item;
  });
}

function readingOrder(items: readonly WidgetLayoutItem[]): WidgetLayoutItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.y - b.item.y || a.item.x - b.item.x || a.index - b.index)
    .map(({ item }) => item);
}

function settle(
  visible: readonly WidgetLayoutItem[],
  columns: number,
  pinnedIds: readonly DashboardWidgetId[],
  placeLastId?: DashboardWidgetId,
): WidgetLayoutItem[] {
  const normalized = visible.map((source) => {
    const w = clamp(Math.round(source.w), 1, columns);
    return {
      ...source,
      w,
      h: Math.max(1, Math.round(source.h)),
      x: clamp(Math.round(source.x), 0, columns - w),
      y: Math.max(0, Math.round(source.y)),
    };
  });
  const byId = new Map(normalized.map((item) => [item.i, item]));
  const placed: WidgetLayoutItem[] = [];
  const placedIds = new Set<DashboardWidgetId>();

  for (const id of pinnedIds) {
    placed.push(byId.get(id)!);
    placedIds.add(id);
  }

  const rest = readingOrder(normalized.filter((item) => !placedIds.has(item.i)));
  const ordered = [
    ...rest.filter((item) => item.i !== placeLastId),
    ...rest.filter((item) => item.i === placeLastId),
  ];
  for (const item of ordered) {
    // A restored widget searches from the top so it can take a free slot above its saved row.
    if (item.i === placeLastId) item.y = 0;
    while (placed.some((existing) => itemsOverlap(existing, item))) {
      item.y += 1;
    }
    placed.push(item);
  }

  const occupied = new Set<number>();
  for (const item of placed) {
    for (let row = item.y; row < item.y + item.h; row += 1) {
      occupied.add(row);
    }
  }
  const emptyRowsBefore = (y: number) => {
    let count = 0;
    for (let row = 0; row < y; row += 1) {
      if (!occupied.has(row)) count += 1;
    }
    return count;
  };
  for (const item of placed) {
    item.y -= emptyRowsBefore(item.y);
  }

  return readingOrder(normalized);
}

export function packDashboardLayout(
  layout: readonly WidgetLayoutItem[],
  columns: number,
  options?: DashboardGridOptions,
): WidgetLayoutItem[] {
  const columnCount = normalizeColumns(columns);
  const { visible, hidden } = splitHidden(layout, options);
  if (columnCount === 1) {
    return [...stackFullWidth(readingOrder(visible)), ...hidden];
  }
  return [...settle(visible, columnCount, [], options?.placeLastId), ...hidden];
}

/** Close only rows reserved by an unavailable GPU, preserving all other saved spacing. */
export function collapseUnavailableGpuRows(
  layout: readonly WidgetLayoutItem[],
  hiddenIds: readonly DashboardWidgetId[],
): readonly WidgetLayoutItem[] {
  const { visible, hidden } = splitHidden(layout, { hiddenIds });
  const gpu = hidden.find(({ i }) => i === 'gpu');
  if (!gpu) return layout;

  const emptyRows: number[] = [];
  for (let y = gpu.y; y < gpu.y + gpu.h; y += 1) {
    if (!visible.some((item) => item.y <= y && item.y + item.h > y)) emptyRows.push(y);
  }
  if (emptyRows.length === 0) return layout;

  return layout.map((item) => {
    if (hiddenIds.includes(item.i)) return item;
    const shift = emptyRows.filter((row) => row < item.y).length;
    return shift === 0 ? item : { ...item, y: item.y - shift };
  });
}

/** A layout edited while the GPU was unavailable may now use the GPU's saved space. */
export function restoreGpuSpace(
  layout: readonly WidgetLayoutItem[],
  columns: number,
  hiddenIds: readonly DashboardWidgetId[],
): readonly WidgetLayoutItem[] {
  const { visible, hidden } = splitHidden(layout, { hiddenIds });
  const gpu = visible.find(({ i }) => i === 'gpu');
  if (!gpu || !visible.some((item) => item !== gpu && itemsOverlap(item, gpu))) return layout;
  return [...settle(visible, columns, [gpu.i]), ...hidden];
}

/** The default board gives the GPUs a full row. A saved board only makes room for the card. */
export function placeGpuAfterUpdates(
  layout: readonly WidgetLayoutItem[],
  columns: number,
  hiddenIds: readonly DashboardWidgetId[],
  fullRow: boolean,
): readonly WidgetLayoutItem[] {
  const gpu = layout.find(({ i }) => i === 'gpu');
  const updates = layout.find(({ i }) => i === 'recent-updates');
  if (!gpu || !updates || hiddenIds.includes(gpu.i) || hiddenIds.includes(updates.i)) {
    return layout;
  }

  if (columns === 1) {
    const { visible, hidden } = splitHidden(layout, { hiddenIds });
    const ordered = readingOrder(visible).filter(({ i }) => i !== gpu.i);
    const afterUpdates = ordered.findIndex(({ i }) => i === updates.i) + 1;
    ordered.splice(afterUpdates, 0, gpu);
    return [...stackFullWidth(ordered), ...hidden];
  }

  const y = updates.y + updates.h;
  const placed = fullRow ? { ...gpu, x: 0, y, w: columns } : { ...gpu, x: updates.x, y };
  return packDashboardLayout(
    layout.map((item) => {
      if (item.i === gpu.i) return placed;
      const acrossGpu = item.x < placed.x + placed.w && item.x + item.w > placed.x;
      if (!acrossGpu || item.y < y || hiddenIds.includes(item.i)) return item;

      // Images shares a two-column row with the four-row Registries card.
      const h = fullRow && columns === 2 && item.i === 'stat-images' ? 4 : item.h;
      return { ...item, y: item.y + gpu.h, h };
    }),
    columns,
    { hiddenIds },
  );
}

export function reorderDashboardLayout(
  layout: readonly WidgetLayoutItem[],
  sourceId: DashboardWidgetId,
  targetId: DashboardWidgetId,
  columns: number,
  options?: DashboardGridOptions,
): WidgetLayoutItem[] {
  const columnCount = normalizeColumns(columns);
  const split = splitHidden(layout, options);
  const { hidden } = split;
  // Hydrated layouts come back in global widget order, so a single column reads the saved rows first.
  const visible = columnCount === 1 ? readingOrder(split.visible) : split.visible;
  const sourceIndex = visible.findIndex((item) => item.i === sourceId);
  const targetIndex = visible.findIndex((item) => item.i === targetId);
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) {
    return layout.map((item) => ({ ...item }));
  }

  if (columnCount === 1) {
    const [source] = visible.splice(sourceIndex, 1);
    visible.splice(targetIndex, 0, source!);
    return [...stackFullWidth(visible), ...hidden];
  }

  const source = visible[sourceIndex]!;
  const target = visible[targetIndex]!;
  const sourceW = clamp(Math.round(source.w), 1, columnCount);
  const targetW = clamp(Math.round(target.w), 1, columnCount);
  const movedSource = { ...source, x: clamp(target.x, 0, columnCount - sourceW), y: target.y };
  const swappedTarget = { ...target, x: clamp(source.x, 0, columnCount - targetW), y: source.y };
  const swapFits =
    !itemsOverlap(movedSource, swappedTarget) &&
    visible.every(
      (item) =>
        item === source ||
        item === target ||
        (!itemsOverlap(item, swappedTarget) && !itemsOverlap(item, movedSource)),
    );

  const next = visible.map((item) => {
    if (item === source) return movedSource;
    if (item === target && swapFits) return swappedTarget;
    return item;
  });
  const pinned = swapFits ? [sourceId, targetId] : [sourceId];
  return [...settle(next, columnCount, pinned), ...hidden];
}

export function resizeDashboardLayout(
  layout: readonly WidgetLayoutItem[],
  widgetId: DashboardWidgetId,
  width: number,
  height: number,
  columns: number,
  bounds: WidgetGridBounds,
  options?: DashboardGridOptions,
): WidgetLayoutItem[] {
  const columnCount = normalizeColumns(columns);
  const { visible, hidden } = splitHidden(layout, options);
  const index = visible.findIndex((item) => item.i === widgetId);
  if (index < 0) {
    return layout.map((item) => ({ ...item }));
  }

  const item = visible[index]!;
  let w = clamp(Math.round(width), bounds.minW, Math.min(bounds.maxW, columnCount));
  if (item.x + w > columnCount) {
    w = Math.max(bounds.minW, columnCount - item.x);
  }
  visible[index] = {
    ...item,
    x: Math.min(item.x, columnCount - w),
    w,
    h: clamp(Math.round(height), bounds.minH, bounds.maxH),
  };

  if (columnCount === 1) {
    return [...stackFullWidth(readingOrder(visible)), ...hidden];
  }
  return [...settle(visible, columnCount, [widgetId]), ...hidden];
}
