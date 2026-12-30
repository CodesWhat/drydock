import {
  collapseUnavailableGpuRows,
  layoutsOverlap,
  packDashboardLayout,
  placeGpuAfterUpdates,
  reorderDashboardLayout,
  resizeDashboardLayout,
  restoreGpuSpace,
} from '@/views/dashboard/dashboardGridLayout';
import type { DashboardWidgetId } from '@/views/dashboard/dashboardTypes';
import { DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS } from '@/views/dashboard/dashboardTypes';
import type { WidgetLayoutItem } from '@/views/dashboard/dashboardWidgetLayout';
import { createDefaultLayout } from '@/views/dashboard/dashboardWidgetLayout';

const row: WidgetLayoutItem[] = [
  { i: 'stat-containers', x: 0, y: 0, w: 3, h: 3 },
  { i: 'stat-security', x: 3, y: 0, w: 3, h: 3 },
  { i: 'stat-registries', x: 6, y: 0, w: 3, h: 3 },
  { i: 'stat-updates', x: 9, y: 0, w: 3, h: 3 },
];

describe('dashboardGridLayout', () => {
  it('closes only empty rows occupied by the unavailable GPU', () => {
    const layout: WidgetLayoutItem[] = [
      { i: 'gpu', x: 0, y: 13, w: 8, h: 12 },
      { i: 'host-status', x: 8, y: 13, w: 4, h: 3 },
      { i: 'security-overview', x: 0, y: 28, w: 12, h: 6 },
      { i: 'recent-activity', x: 0, y: 40, w: 12, h: 6 },
    ];
    expect(collapseUnavailableGpuRows(layout, ['gpu', 'recent-activity'])).toEqual([
      layout[0],
      layout[1],
      { ...layout[2], y: 19 },
      layout[3],
    ]);
    expect(collapseUnavailableGpuRows(layout, [])).toBe(layout);
    expect(collapseUnavailableGpuRows([layout[0], { ...layout[1], h: 12 }], ['gpu'])).toEqual([
      layout[0],
      { ...layout[1], h: 12 },
    ]);
  });

  it.each([1, 2, 12])(
    'restores the saved GPU without overlapping other widgets (%i columns)',
    (columns) => {
      const layout: WidgetLayoutItem[] = [
        { i: 'recent-updates', x: 0, y: 0, w: columns, h: 10 },
        { i: 'gpu', x: 0, y: 10, w: columns, h: 6 },
        { i: 'security-overview', x: 0, y: 10, w: columns, h: 6 },
        { i: 'recent-activity', x: 0, y: 10, w: columns, h: 6 },
      ];
      const visible = layout.filter(({ i }) => i !== 'recent-activity');
      expect(restoreGpuSpace(layout, columns, ['recent-activity'])).toEqual([
        layout[0],
        layout[1],
        { ...layout[2], y: 16 },
        layout[3],
      ]);
      expect(restoreGpuSpace(visible, columns, ['gpu'])).toBe(visible);
      expect(restoreGpuSpace(visible.slice(0, 2), columns, [])).toEqual(visible.slice(0, 2));
    },
  );

  it('packs items deterministically without collisions', () => {
    const packed = packDashboardLayout(
      [
        row[0],
        { i: 'recent-updates', x: 0, y: 0, w: 8, h: 10 },
        { i: 'security-overview', x: 0, y: 0, w: 4, h: 10 },
      ],
      12,
    );

    expect(packed.map(({ i, x, y }) => ({ i, x, y }))).toEqual([
      { i: 'stat-containers', x: 0, y: 0 },
      { i: 'recent-updates', x: 0, y: 3 },
      { i: 'security-overview', x: 0, y: 13 },
    ]);
    expect(layoutsOverlap(packed)).toBe(false);
  });

  it('reorders widgets across the same row instead of snapping back (#281)', () => {
    const reordered = reorderDashboardLayout(row, 'stat-containers', 'stat-registries', 12);

    expect(reordered.map((item) => item.i)).toEqual([
      'stat-registries',
      'stat-security',
      'stat-containers',
      'stat-updates',
    ]);
    expect(reordered.map((item) => item.x)).toEqual([0, 3, 6, 9]);
    expect(layoutsOverlap(reordered)).toBe(false);
  });

  it('returns an isolated copy when a reorder target is invalid or unchanged', () => {
    const unchanged = reorderDashboardLayout(row, 'stat-containers', 'stat-containers', 12);
    const invalid = reorderDashboardLayout(row, 'stat-containers', 'recent-updates', 12);

    expect(unchanged).toEqual(row);
    expect(unchanged).not.toBe(row);
    expect(invalid).toEqual(row);
  });

  it('clamps resize dimensions and repacks displaced widgets', () => {
    const resized = resizeDashboardLayout(row, 'stat-containers', 20, 1, 12, {
      minW: 2,
      minH: 3,
      maxW: 6,
      maxH: 6,
    });

    expect(resized[0]).toMatchObject({ w: 6, h: 3 });
    expect(layoutsOverlap(resized)).toBe(false);
  });

  it('places a new configured GPU widget after updates on desktop and on a phone', () => {
    const initial = createDefaultLayout();
    for (const columns of [1, 12]) {
      const placed = placeGpuAfterUpdates(
        initial,
        columns,
        DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS,
        true,
      );
      const visible = placed.filter(
        (item) =>
          !(DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS as readonly DashboardWidgetId[]).includes(item.i),
      );
      const updates = visible.find(({ i }) => i === 'recent-updates')!;
      const gpu = visible.find(({ i }) => i === 'gpu')!;
      expect(gpu).toMatchObject({ x: updates.x, y: updates.y + updates.h });
      expect(layoutsOverlap(visible)).toBe(false);
    }
    expect(placeGpuAfterUpdates(initial, 12, ['gpu'], true)).toBe(initial);
    expect(placeGpuAfterUpdates(initial, 12, ['recent-updates'], true)).toBe(initial);
    expect(placeGpuAfterUpdates(row, 12, [], true)).toBe(row);
  });

  describe('placement contract', () => {
    const hiddenIds = [...DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS] as DashboardWidgetId[];
    const defaults = () => createDefaultLayout();
    const byId = (layout: readonly WidgetLayoutItem[]) =>
      new Map(layout.map((item) => [item.i, item]));
    const visibleOf = (layout: readonly WidgetLayoutItem[]) =>
      layout.filter((item) => !hiddenIds.includes(item.i));
    const pos = (item: WidgetLayoutItem | undefined) => item && { x: item.x, y: item.y };

    it('leaves the default layout untouched and is idempotent', () => {
      const packed = packDashboardLayout(defaults(), 12, { hiddenIds });
      const before = byId(defaults());
      for (const item of packed) expect(item).toEqual(before.get(item.i));
      expect(packDashboardLayout(packed, 12, { hiddenIds })).toEqual(packed);
    });

    it('drops Security on Containers into an exact swap of the row', () => {
      const result = reorderDashboardLayout(defaults(), 'stat-security', 'stat-containers', 12, {
        hiddenIds,
      });
      const after = byId(result);
      const before = byId(defaults());
      expect(pos(after.get('stat-approvals'))).toEqual({ x: 0, y: 0 });
      expect(pos(after.get('stat-containers'))).toEqual({ x: 9, y: 0 });
      expect(pos(after.get('stat-security'))).toEqual({ x: 6, y: 0 });
      expect(pos(after.get('stat-updates'))).toEqual({ x: 3, y: 0 });
      for (const [id, item] of before) {
        if (!id.startsWith('stat-')) expect(after.get(id)).toEqual(item);
      }
      expect(pos(after.get('recent-updates'))).toEqual(pos(before.get('recent-updates')));
    });

    it('swaps every ordered pair of equal-size visible widgets exactly', () => {
      const visible = visibleOf(defaults());
      let checked = 0;
      for (const a of visible) {
        for (const b of visible) {
          if (a.i === b.i || a.w !== b.w || a.h !== b.h) continue;
          const result = byId(reorderDashboardLayout(defaults(), a.i, b.i, 12, { hiddenIds }));
          const before = byId(defaults());
          for (const [id, item] of before) {
            const expected = id === a.i ? pos(b) : id === b.i ? pos(a) : pos(item);
            expect(pos(result.get(id))).toEqual(expected);
          }
          checked += 1;
        }
      }
      expect(checked).toBeGreaterThan(0);
    });

    it('lands the source at the target position for every ordered pair without overlap', () => {
      const visible = visibleOf(defaults());
      for (const a of visible) {
        for (const b of visible) {
          if (a.i === b.i) continue;
          const result = reorderDashboardLayout(defaults(), a.i, b.i, 12, { hiddenIds });
          expect(layoutsOverlap(visibleOf(result))).toBe(false);
          const moved = byId(result).get(a.i)!;
          // Dropping can free a whole band (the source's old rows), which then closes.
          expect(moved.x).toBe(Math.min(b.x, 12 - a.w));
          expect(moved.y).toBeLessThanOrEqual(b.y);
          expect(moved.y).toBeGreaterThanOrEqual(b.y - a.h);
        }
      }
    });

    it('pushes only collided widgets down when a larger widget lands on a smaller one', () => {
      const layout: WidgetLayoutItem[] = [
        { i: 'stat-containers', x: 0, y: 0, w: 3, h: 3 },
        { i: 'stat-security', x: 3, y: 0, w: 3, h: 3 },
        { i: 'recent-updates', x: 0, y: 3, w: 6, h: 4 },
        { i: 'host-status', x: 6, y: 0, w: 6, h: 7 },
      ];
      const result = byId(reorderDashboardLayout(layout, 'recent-updates', 'stat-containers', 12));
      expect(pos(result.get('recent-updates'))).toEqual({ x: 0, y: 0 });
      expect(pos(result.get('host-status'))).toEqual({ x: 6, y: 0 });
      expect(result.get('stat-containers')!.y).toBe(4);
      expect(result.get('stat-security')!.y).toBe(4);
      expect(layoutsOverlap([...result.values()])).toBe(false);
    });

    it('closes a band left empty by hiding and leaves shared rows alone', () => {
      const layout: WidgetLayoutItem[] = [
        { i: 'stat-containers', x: 0, y: 0, w: 6, h: 3 },
        { i: 'stat-security', x: 6, y: 0, w: 6, h: 3 },
        { i: 'recent-updates', x: 0, y: 3, w: 12, h: 4 },
        { i: 'host-status', x: 0, y: 7, w: 12, h: 2 },
      ];
      const band = byId(packDashboardLayout(layout, 12, { hiddenIds: ['recent-updates'] }));
      expect(band.get('host-status')!.y).toBe(3);
      expect(band.get('recent-updates')).toEqual(layout[2]);
      const shared = packDashboardLayout(layout, 12, { hiddenIds: ['stat-security'] });
      expect(byId(shared).get('recent-updates')!.y).toBe(3);
      expect(byId(shared).get('stat-containers')).toEqual(layout[0]);
    });

    it('shows a hidden widget below a taken slot without moving others', () => {
      const layout: WidgetLayoutItem[] = [
        { i: 'stat-containers', x: 0, y: 0, w: 6, h: 3 },
        { i: 'recent-updates', x: 6, y: 0, w: 6, h: 3 },
        { i: 'host-status', x: 0, y: 0, w: 6, h: 2 },
      ];
      const result = byId(
        packDashboardLayout(layout, 12, { hiddenIds: [], placeLastId: 'host-status' }),
      );
      expect(pos(result.get('host-status'))).toEqual({ x: 0, y: 3 });
      expect(pos(result.get('stat-containers'))).toEqual({ x: 0, y: 0 });
      expect(pos(result.get('recent-updates'))).toEqual({ x: 6, y: 0 });
    });

    it('restores a hidden widget into a free slot above its saved row', () => {
      const layout: WidgetLayoutItem[] = [
        { i: 'stat-containers', x: 0, y: 0, w: 6, h: 3 },
        { i: 'recent-updates', x: 6, y: 0, w: 6, h: 6 },
        { i: 'host-status', x: 0, y: 6, w: 6, h: 3 },
      ];
      const result = byId(
        packDashboardLayout(layout, 12, { hiddenIds: [], placeLastId: 'host-status' }),
      );
      expect(pos(result.get('host-status'))).toEqual({ x: 0, y: 3 });
      expect(pos(result.get('stat-containers'))).toEqual({ x: 0, y: 0 });
      expect(pos(result.get('recent-updates'))).toEqual({ x: 6, y: 0 });
    });

    it('keeps the saved single-column order when another widget is hidden', () => {
      const layout: WidgetLayoutItem[] = [
        { i: 'stat-containers', x: 0, y: 3, w: 1, h: 3 },
        { i: 'stat-security', x: 0, y: 0, w: 1, h: 3 },
        { i: 'stat-updates', x: 0, y: 6, w: 1, h: 3 },
      ];
      const packed = packDashboardLayout(layout, 1, { hiddenIds: ['stat-updates'] });
      expect(packed.map(({ i, y }) => ({ i, y }))).toEqual([
        { i: 'stat-security', y: 0 },
        { i: 'stat-containers', y: 3 },
        { i: 'stat-updates', y: 6 },
      ]);
    });

    it('reorders a single column by the saved rows, not the incoming array order', () => {
      const layout: WidgetLayoutItem[] = [
        { i: 'stat-containers', x: 0, y: 3, w: 1, h: 3 },
        { i: 'stat-security', x: 0, y: 0, w: 1, h: 3 },
        { i: 'stat-updates', x: 0, y: 6, w: 1, h: 3 },
      ];
      const reordered = reorderDashboardLayout(layout, 'stat-updates', 'stat-security', 1);
      expect(reordered.map(({ i, y }) => ({ i, y }))).toEqual([
        { i: 'stat-updates', y: 0 },
        { i: 'stat-security', y: 3 },
        { i: 'stat-containers', y: 6 },
      ]);
    });

    it('keeps x and y on resize and never exceeds the column count', () => {
      const bounds = { minW: 2, minH: 2, maxW: 12, maxH: 12 };
      const result = byId(resizeDashboardLayout(row, 'stat-updates', 8, 4, 12, bounds));
      const resized = result.get('stat-updates')!;
      expect(resized).toMatchObject({ y: 0, h: 4 });
      expect(resized.x + resized.w).toBeLessThanOrEqual(12);
      expect(resized).toMatchObject({ x: 9, w: 3 });
      const mid = byId(resizeDashboardLayout(row, 'stat-security', 6, 3, 12, bounds));
      expect(pos(mid.get('stat-security'))).toEqual({ x: 3, y: 0 });
      expect(layoutsOverlap([...mid.values()])).toBe(false);
    });

    it('returns the layout unchanged when the resized widget is hidden', () => {
      const bounds = { minW: 2, minH: 2, maxW: 12, maxH: 12 };
      const result = resizeDashboardLayout(row, 'stat-security', 6, 6, 12, bounds, {
        hiddenIds: ['stat-security'],
      });
      expect(result).toEqual(row);
      expect(result).not.toBe(row);
    });

    it('resizes in one column by changing height and restacking', () => {
      const bounds = { minW: 1, minH: 2, maxW: 12, maxH: 12 };
      const stacked = packDashboardLayout(row, 1);
      const result = resizeDashboardLayout(stacked, 'stat-containers', 6, 5, 1, bounds);
      expect(result.map(({ i, x, y, w, h }) => ({ i, x, y, w, h }))).toEqual([
        { i: 'stat-containers', x: 0, y: 0, w: 1, h: 5 },
        { i: 'stat-security', x: 0, y: 5, w: 1, h: 3 },
        { i: 'stat-registries', x: 0, y: 8, w: 1, h: 3 },
        { i: 'stat-updates', x: 0, y: 11, w: 1, h: 3 },
      ]);
    });

    it('keeps splice semantics in one column', () => {
      const stacked = packDashboardLayout(row, 1);
      const forward = reorderDashboardLayout(stacked, 'stat-containers', 'stat-registries', 1);
      expect(forward.map((item) => item.i)).toEqual([
        'stat-security',
        'stat-registries',
        'stat-containers',
        'stat-updates',
      ]);
      const backward = reorderDashboardLayout(stacked, 'stat-registries', 'stat-containers', 1);
      expect(backward.map((item) => item.i)).toEqual([
        'stat-registries',
        'stat-containers',
        'stat-security',
        'stat-updates',
      ]);
      expect(backward.map((item) => item.y)).toEqual([0, 3, 6, 9]);
    });

    it('ignores hidden source or target on reorder', () => {
      const result = reorderDashboardLayout(defaults(), 'stat-security', 'stat-registries', 12, {
        hiddenIds: ['stat-registries'],
      });
      expect(result).toEqual(defaults());
    });
  });
});
