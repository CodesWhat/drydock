import {
  layoutsOverlap,
  packDashboardLayout,
  reorderDashboardLayout,
  resizeDashboardLayout,
} from '@/views/dashboard/dashboardGridLayout';
import type { WidgetLayoutItem } from '@/views/dashboard/dashboardWidgetLayout';

const bounds = { minW: 1, minH: 1, maxW: 12, maxH: 20 };

function tile(i: WidgetLayoutItem['i'], x: number, y: number, w: number, h: number) {
  return { i, x, y, w, h } as WidgetLayoutItem;
}

function boxes(layout: WidgetLayoutItem[]) {
  return layout.map(({ i, x, y, w, h }) => ({ i, x, y, w, h }));
}

describe('dashboardGridLayout mutation kills', () => {
  describe('layoutsOverlap', () => {
    it('is false for empty, single and merely touching layouts', () => {
      expect(layoutsOverlap([])).toBe(false);
      expect(layoutsOverlap([tile('stat-containers', 0, 0, 3, 3)])).toBe(false);
      expect(
        layoutsOverlap([
          tile('stat-containers', 0, 0, 3, 3),
          tile('stat-security', 3, 0, 3, 3),
          tile('stat-registries', 0, 3, 3, 3),
        ]),
      ).toBe(false);
    });

    it('finds an overlap between the first and last item only', () => {
      expect(
        layoutsOverlap([
          tile('stat-containers', 0, 0, 4, 2),
          tile('stat-security', 4, 0, 4, 2),
          tile('stat-registries', 0, 1, 2, 2),
        ]),
      ).toBe(true);
    });

    it('finds an overlap between the last two items only', () => {
      expect(
        layoutsOverlap([
          tile('stat-containers', 0, 0, 2, 2),
          tile('stat-security', 4, 0, 4, 2),
          tile('stat-registries', 5, 1, 2, 2),
        ]),
      ).toBe(true);
    });
  });

  describe('packDashboardLayout', () => {
    it('keeps input order for items sharing the same position', () => {
      const packed = packDashboardLayout(
        [
          tile('stat-containers', 0, 0, 3, 1),
          tile('stat-security', 0, 0, 3, 1),
          tile('stat-registries', 0, 0, 3, 1),
          tile('stat-updates', 0, 0, 3, 1),
        ],
        1,
      );
      expect(boxes(packed)).toEqual([
        { i: 'stat-containers', x: 0, y: 0, w: 1, h: 1 },
        { i: 'stat-security', x: 0, y: 1, w: 1, h: 1 },
        { i: 'stat-registries', x: 0, y: 2, w: 1, h: 1 },
        { i: 'stat-updates', x: 0, y: 3, w: 1, h: 1 },
      ]);
    });

    it('keeps input order across a long run of items sharing one position', () => {
      const many = Array.from({ length: 120 }, (_, n) => tile('stat-containers', 0, 0, 1, n + 1));
      const packed = packDashboardLayout(many, 1);
      expect(packed.map((item) => item.h)).toEqual(many.map((item) => item.h));
    });

    it('pulls a widget that overhangs the right edge back inside the grid', () => {
      const packed = packDashboardLayout([tile('stat-containers', 11, 0, 3, 2)], 12);
      expect(boxes(packed)).toEqual([{ i: 'stat-containers', x: 9, y: 0, w: 3, h: 2 }]);
    });

    it('stacks a single column full width, rounding heights and leaving hidden widgets alone', () => {
      const packed = packDashboardLayout(
        [
          tile('stat-security', 5, 7, 4, 2.4),
          tile('stat-containers', 2, 0, 3, 3),
          tile('stat-registries', 8, 3, 2, 0.2),
        ],
        1,
        { hiddenIds: ['stat-registries'] },
      );
      expect(boxes(packed)).toEqual([
        { i: 'stat-containers', x: 0, y: 0, w: 1, h: 3 },
        { i: 'stat-security', x: 0, y: 3, w: 1, h: 2 },
        { i: 'stat-registries', x: 8, y: 3, w: 2, h: 0.2 },
      ]);
    });

    it('stacks a single column in saved order and ignores the restore slot search', () => {
      const packed = packDashboardLayout(
        [
          tile('stat-containers', 0, 0, 3, 1),
          tile('stat-security', 0, 2, 3, 1),
          tile('stat-registries', 0, 9, 3, 1),
        ],
        1,
        { placeLastId: 'stat-registries' },
      );
      expect(boxes(packed)).toEqual([
        { i: 'stat-containers', x: 0, y: 0, w: 1, h: 1 },
        { i: 'stat-security', x: 0, y: 1, w: 1, h: 1 },
        { i: 'stat-registries', x: 0, y: 2, w: 1, h: 1 },
      ]);
    });
  });

  describe('reorderDashboardLayout', () => {
    const layout = [
      tile('stat-containers', 0, 0, 3, 2),
      tile('stat-security', 3, 0, 3, 2),
      tile('stat-registries', 6, 0, 3, 2),
    ];

    it.each([1, 12])('returns an untouched copy for an unknown source (%i columns)', (columns) => {
      const result = reorderDashboardLayout(layout, 'stat-updates', 'stat-security', columns);
      expect(result).toEqual(layout);
      expect(result[0]).not.toBe(layout[0]);
    });

    it.each([1, 12])('returns an untouched copy for an unknown target (%i columns)', (columns) => {
      const result = reorderDashboardLayout(layout, 'stat-security', 'stat-updates', columns);
      expect(result).toEqual(layout);
      expect(result[0]).not.toBe(layout[0]);
    });

    it.each([1, 12])(
      'returns an untouched copy when source equals target (%i columns)',
      (columns) => {
        const result = reorderDashboardLayout(layout, 'stat-security', 'stat-security', columns);
        expect(result).toEqual(layout);
        expect(result[0]).not.toBe(layout[0]);
      },
    );

    it('settles bystanders that round onto the same cell in the order they were given', () => {
      const result = reorderDashboardLayout(
        [
          tile('stat-registries', 0.4, 0, 2, 2),
          tile('stat-updates', 0, 0, 2, 2),
          tile('stat-containers', 6, 0, 3, 2),
          tile('stat-security', 9, 0, 3, 2),
        ],
        'stat-containers',
        'stat-security',
        12,
      );
      expect(boxes(result)).toEqual([
        { i: 'stat-registries', x: 0, y: 0, w: 2, h: 2 },
        { i: 'stat-security', x: 6, y: 0, w: 3, h: 2 },
        { i: 'stat-containers', x: 9, y: 0, w: 3, h: 2 },
        { i: 'stat-updates', x: 0, y: 2, w: 2, h: 2 },
      ]);
    });

    it('holds the swapped slots against bystanders that get pushed down onto them', () => {
      const result = reorderDashboardLayout(
        [
          tile('stat-registries', 0, 0, 3, 4),
          tile('stat-updates', 0, 0, 3, 4),
          tile('stat-containers', 0, 4, 3, 2),
          tile('stat-security', 6, 4, 3, 2),
        ],
        'stat-containers',
        'stat-security',
        12,
      );
      expect(boxes(result)).toEqual([
        { i: 'stat-registries', x: 0, y: 0, w: 3, h: 4 },
        { i: 'stat-security', x: 0, y: 4, w: 3, h: 2 },
        { i: 'stat-containers', x: 6, y: 4, w: 3, h: 2 },
        { i: 'stat-updates', x: 0, y: 6, w: 3, h: 4 },
      ]);
    });

    it('does not swap when a bystander sits where the target would land', () => {
      const result = reorderDashboardLayout(
        [
          tile('stat-security', 6, 0, 3, 4),
          tile('stat-containers', 0, 0, 3, 2),
          tile('stat-registries', 0, 2, 3, 2),
        ],
        'stat-containers',
        'stat-security',
        12,
      );
      expect(boxes(result)).toEqual([
        { i: 'stat-containers', x: 6, y: 0, w: 3, h: 2 },
        { i: 'stat-registries', x: 0, y: 2, w: 3, h: 2 },
        { i: 'stat-security', x: 6, y: 2, w: 3, h: 4 },
      ]);
    });

    it('does not swap when a bystander sits where the source would land', () => {
      const result = reorderDashboardLayout(
        [
          tile('stat-security', 6, 0, 3, 2),
          tile('stat-containers', 0, 0, 3, 4),
          tile('stat-registries', 6, 2, 3, 2),
        ],
        'stat-containers',
        'stat-security',
        12,
      );
      expect(boxes(result)).toEqual([
        { i: 'stat-containers', x: 6, y: 0, w: 3, h: 4 },
        { i: 'stat-security', x: 6, y: 4, w: 3, h: 2 },
        { i: 'stat-registries', x: 6, y: 6, w: 3, h: 2 },
      ]);
    });
  });

  describe('resizeDashboardLayout', () => {
    it('keeps the resized widget in place and pushes an earlier neighbour down', () => {
      const result = resizeDashboardLayout(
        [tile('stat-security', 6, 0, 3, 4), tile('stat-containers', 0, 2, 3, 2)],
        'stat-containers',
        8,
        2,
        12,
        bounds,
      );
      expect(boxes(result)).toEqual([
        { i: 'stat-containers', x: 0, y: 0, w: 8, h: 2 },
        { i: 'stat-security', x: 6, y: 2, w: 3, h: 4 },
      ]);
    });

    it('restacks a single column from the saved rows, not around the resized widget', () => {
      const result = resizeDashboardLayout(
        [tile('stat-containers', 0, 0, 1, 4), tile('stat-security', 0, 2, 1, 2)],
        'stat-security',
        1,
        2,
        1,
        bounds,
      );
      expect(boxes(result)).toEqual([
        { i: 'stat-containers', x: 0, y: 0, w: 1, h: 4 },
        { i: 'stat-security', x: 0, y: 4, w: 1, h: 2 },
      ]);
    });
  });
});
