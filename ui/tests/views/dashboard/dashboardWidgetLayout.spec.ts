import { describe, expect, test } from 'vitest';
import {
  DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS,
  DASHBOARD_WIDGET_IDS,
} from '@/views/dashboard/dashboardTypes';
import {
  applyConstraints,
  createDefaultLayout,
  createDefaultLayoutForBreakpoint,
  GRID_BREAKPOINTS,
  GRID_COLS,
  getWidgetBoundsForBreakpoint,
  WIDGET_CONSTRAINTS,
} from '@/views/dashboard/dashboardWidgetLayout';

describe('dashboardWidgetLayout', () => {
  describe('createDefaultLayout', () => {
    const layout = createDefaultLayout();

    test('includes every widget exactly once', () => {
      const ids = layout.map((item) => item.i).sort();
      const expected = [...DASHBOARD_WIDGET_IDS].sort();
      expect(ids).toEqual(expected);
    });

    test('stat cards fill the first row as 4 equal columns', () => {
      const statCards = layout.filter(
        (item) =>
          item.i.startsWith('stat-') &&
          !DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS.includes(item.i as never),
      );
      expect(statCards).toHaveLength(6);
      for (const card of statCards.filter((card) => card.y === 0)) {
        expect(card.w).toBe(3);
        expect(card.h).toBe(3);
      }
      const firstRow = statCards.filter((c) => c.y === 0);
      const xPositions = firstRow.map((c) => c.x).sort((a, b) => a - b);
      expect(xPositions).toEqual([0, 3, 6, 9]);
    });

    test('stat-approvals leads the first row', () => {
      const approvals = layout.find((item) => item.i === 'stat-approvals');
      expect(approvals?.x).toBe(0);
      expect(approvals?.y).toBe(0);
      expect(approvals?.w).toBe(3);
      expect(approvals?.h).toBe(3);
    });

    test('recent-updates and security-overview have equal height', () => {
      const resource = layout.find((item) => item.i === 'recent-updates');
      const security = layout.find((item) => item.i === 'security-overview');
      expect(resource?.h).toBe(security?.h);
    });

    test('host-status and images stack in the right column', () => {
      const host = layout.find((item) => item.i === 'host-status');
      const breakdown = layout.find((item) => item.i === 'stat-images');
      expect(breakdown?.y).toBe(host!.y + host!.h);
      expect(host?.x).toBe(8);
      expect(breakdown?.x).toBe(8);
      expect(host?.w).toBe(4);
      expect(breakdown?.w).toBe(4);
    });

    test('places the full-width operations history above the optional GPU widget', () => {
      const updates = layout.find((item) => item.i === 'operations-history');
      expect(updates?.x).toBe(0);
      expect(updates?.w).toBe(12);
      const maxY = Math.max(
        ...layout
          .filter(
            (i) =>
              i.i !== 'operations-history' &&
              i.i !== 'gpu' &&
              !DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS.includes(i.i as never),
          )
          .map((i) => i.y + i.h),
      );
      expect(updates?.y).toBe(maxY);
    });

    test('opt-in widgets ship hidden and sit below the established layout', () => {
      expect([...DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS].sort()).toEqual([
        'recent-activity',
        'stat-triggers',
        'stat-watchers',
      ]);
      const established = layout.filter(
        (item) => !DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS.includes(item.i as never),
      );
      const establishedBottom = Math.max(...established.map((item) => item.y + item.h));
      for (const id of DASHBOARD_DEFAULT_HIDDEN_WIDGET_IDS) {
        const item = layout.find((candidate) => candidate.i === id);
        expect(item?.y).toBeGreaterThanOrEqual(establishedBottom);
      }
    });

    test('new stat cards match the existing stat card bounds and Recent Activity can stretch', () => {
      for (const id of ['stat-images', 'stat-triggers', 'stat-watchers'] as const) {
        expect(WIDGET_CONSTRAINTS[id]).toEqual(WIDGET_CONSTRAINTS['stat-containers']);
      }
      expect(getWidgetBoundsForBreakpoint('recent-activity', 'lg')).toEqual({
        minW: 4,
        minH: 4,
        maxW: 12,
        maxH: 16,
      });
      expect(getWidgetBoundsForBreakpoint('recent-activity', 'xs')).toMatchObject({
        minW: 2,
        maxW: 2,
      });
    });

    test('all items have constraints applied', () => {
      for (const item of layout) {
        const c = WIDGET_CONSTRAINTS[item.i];
        expect(item.w).toBeGreaterThanOrEqual(c.minW);
        expect(item.w).toBeLessThanOrEqual(c.maxW);
        expect(item.h).toBeGreaterThanOrEqual(c.minH);
        expect(item.h).toBeLessThanOrEqual(c.maxH);
        expect(item.minW).toBe(c.minW);
        expect(item.minH).toBe(c.minH);
        expect(item.maxW).toBe(c.maxW);
        expect(item.maxH).toBe(c.maxH);
      }
    });

    test('no items overlap', () => {
      for (let i = 0; i < layout.length; i++) {
        for (let j = i + 1; j < layout.length; j++) {
          const a = layout[i];
          const b = layout[j];
          const overlapsX = a.x < b.x + b.w && a.x + a.w > b.x;
          const overlapsY = a.y < b.y + b.h && a.y + a.h > b.y;
          expect(overlapsX && overlapsY, `${a.i} overlaps ${b.i}`).toBe(false);
        }
      }
    });
  });

  describe('responsive grid constants', () => {
    test('GRID_BREAKPOINTS and GRID_COLS have matching keys', () => {
      const bpKeys = Object.keys(GRID_BREAKPOINTS).sort();
      const colKeys = Object.keys(GRID_COLS).sort();
      expect(bpKeys).toEqual(colKeys);
      for (const key of bpKeys) {
        expect(typeof GRID_BREAKPOINTS[key]).toBe('number');
        expect(typeof GRID_COLS[key]).toBe('number');
        expect(GRID_COLS[key]).toBeGreaterThanOrEqual(1);
      }
    });

    test('breakpoints are ordered ascending', () => {
      const entries = Object.entries(GRID_BREAKPOINTS).sort(([, a], [, b]) => a - b);
      for (let i = 1; i < entries.length; i++) {
        expect(entries[i][1]).toBeGreaterThan(entries[i - 1][1]);
      }
    });

    test('smallest breakpoint uses two columns for summary cards', () => {
      const smallest = Object.entries(GRID_BREAKPOINTS).sort(([, a], [, b]) => a - b)[0][0];
      expect(GRID_COLS[smallest]).toBe(2);
    });

    test('desktop breakpoint (lg) uses 12 columns matching colNum', () => {
      expect(GRID_COLS.lg).toBe(12);
    });

    test('column counts increase with breakpoint size', () => {
      const entries = Object.entries(GRID_BREAKPOINTS).sort(([, a], [, b]) => a - b);
      for (let i = 1; i < entries.length; i++) {
        expect(GRID_COLS[entries[i][0]]).toBeGreaterThanOrEqual(GRID_COLS[entries[i - 1][0]]);
      }
    });
  });

  describe('applyConstraints', () => {
    test('clamps oversized items to max', () => {
      const result = applyConstraints([{ i: 'stat-containers', x: 0, y: 0, w: 20, h: 20 }]);
      const c = WIDGET_CONSTRAINTS['stat-containers'];
      expect(result[0].w).toBe(c.maxW);
      expect(result[0].h).toBe(c.maxH);
    });

    test('clamps undersized items to min', () => {
      const result = applyConstraints([{ i: 'resource-usage', x: 0, y: 0, w: 1, h: 1 }]);
      const c = WIDGET_CONSTRAINTS['resource-usage'];
      expect(result[0].w).toBe(c.minW);
      expect(result[0].h).toBe(c.minH);
    });

    test('gives stat cards a three-column minimum at medium widths', () => {
      expect(getWidgetBoundsForBreakpoint('stat-containers', 'md').minW).toBe(3);
      expect(getWidgetBoundsForBreakpoint('stat-containers', 'lg').minW).toBe(2);
      expect(getWidgetBoundsForBreakpoint('resource-usage', 'md').minW).toBe(3);
      const [card] = applyConstraints([{ i: 'stat-containers', x: 10, y: 4, w: 2, h: 3 }], 'md');
      expect(card).toMatchObject({ x: 9, y: 4, w: 3, h: 3 });
    });

    test('makes detail widgets full width on mobile', () => {
      const result = applyConstraints([{ i: 'resource-usage', x: 0, y: 4, w: 1, h: 8 }], 'sm');

      expect(result[0]).toMatchObject({ x: 0, y: 4, w: 2, h: 8, minW: 2, maxW: 2 });
    });

    test('returns generic bounds for unknown widgets', () => {
      expect(getWidgetBoundsForBreakpoint('unknown-widget' as any, 'md')).toEqual({
        minW: 1,
        minH: 1,
        maxW: GRID_COLS.md,
        maxH: Number.POSITIVE_INFINITY,
      });
    });

    test('resource-usage minH is at least 7 so per-container lists stay visible', () => {
      expect(WIDGET_CONSTRAINTS['resource-usage'].minH).toBeGreaterThanOrEqual(7);
    });

    test('applyConstraints clamps a too-short resource-usage item up to minH', () => {
      const result = applyConstraints([{ i: 'resource-usage', x: 0, y: 0, w: 4, h: 3 }]);
      const minH = WIDGET_CONSTRAINTS['resource-usage'].minH;
      expect(result[0].h).toBe(minH);
      expect(result[0].h).toBeGreaterThanOrEqual(7);
    });
  });

  describe('createDefaultLayoutForBreakpoint', () => {
    test('pairs summary cards and stacks detail widgets full-width on mobile', () => {
      const layout = createDefaultLayoutForBreakpoint(DASHBOARD_WIDGET_IDS, 'sm');

      expect(layout).toHaveLength(DASHBOARD_WIDGET_IDS.length);
      const cards = layout.filter(({ i }) => i.startsWith('stat-'));
      expect(cards.every(({ w }) => w === 1)).toBe(true);
      expect(cards[0]).toMatchObject({ x: 0, y: 0 });
      expect(cards[1]).toMatchObject({ x: 1, y: 0 });
      expect(
        layout.filter(({ i }) => !i.startsWith('stat-')).every(({ x, w }) => x === 0 && w === 2),
      ).toBe(true);
    });

    test('ignores unknown widget ids on multi-column breakpoints', () => {
      const layout = createDefaultLayoutForBreakpoint(
        [...DASHBOARD_WIDGET_IDS, 'unknown-widget' as any],
        'lg',
      );

      expect(layout).toHaveLength(DASHBOARD_WIDGET_IDS.length);
      expect(layout.map((item) => item.i)).toEqual(DASHBOARD_WIDGET_IDS);
    });

    test('ignores unknown widget ids on mobile', () => {
      const layout = createDefaultLayoutForBreakpoint(
        ['stat-containers', 'unknown-widget' as any, 'recent-updates'],
        'sm',
      );

      expect(layout.map((item) => item.i)).toEqual(['stat-containers', 'recent-updates']);
      expect(layout.map((item) => item.y)).toEqual([0, 3]);
      expect(layout.every((item) => item.x === 0)).toBe(true);
      expect(layout.map(({ w }) => w)).toEqual([1, 2]);
    });
  });
});
