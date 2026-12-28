import { ref } from 'vue';
import { preferences } from '@/preferences/store';
import { layoutsOverlap } from '@/views/dashboard/dashboardGridLayout';
import { DASHBOARD_WIDGET_IDS, type DashboardWidgetId } from '@/views/dashboard/dashboardTypes';
import {
  _rebuildLayoutsForOrderForTests,
  createResponsiveLayoutsMemo,
  useDashboardResponsiveLayouts,
} from '@/views/dashboard/useDashboardResponsiveLayouts';

const BREAKPOINTS = ['xxs', 'xs', 'sm', 'md', 'lg'] as const;

function createState() {
  return useDashboardResponsiveLayouts({
    widgetOrder: ref<readonly DashboardWidgetId[]>([...DASHBOARD_WIDGET_IDS]),
  });
}

function findItem(
  layout: readonly { i: string }[] | undefined,
  id: DashboardWidgetId,
): Record<string, unknown> {
  return (layout?.find((item) => item.i === id) ?? {}) as Record<string, unknown>;
}

// The canonical lg position of host-status in the default layout.
const HOST_STATUS_LG_DEFAULT = { x: 8, y: 13, w: 4, h: 9 };

beforeEach(() => {
  preferences.dashboard.widgetOrder = [...DASHBOARD_WIDGET_IDS];
  preferences.dashboard.hiddenWidgets = [];
  preferences.dashboard.gridLayout = [];
  preferences.dashboard.gridLayouts = {};
});

describe('createResponsiveLayoutsMemo change detection', () => {
  const base = () => ({
    i: 'stat-containers' as DashboardWidgetId,
    x: 1,
    y: 2,
    w: 3,
    h: 4,
    minW: 5,
    minH: 6,
    maxW: 7,
    maxH: 8,
  });

  it.each([
    ['i', 'stat-updates'],
    ['x', 90],
    ['y', 91],
    ['w', 92],
    ['h', 93],
    ['minW', 94],
    ['minH', 95],
    ['maxW', 96],
    ['maxH', 97],
  ] as const)('treats a change to only %s as a changed layout', (prop, value) => {
    const memo = createResponsiveLayoutsMemo();
    const first = memo({ lg: [base()] });

    const second = memo({ lg: [{ ...base(), [prop]: value }] });

    expect(second).not.toBe(first);
    expect(second.lg).not.toBe(first.lg);
    expect((second.lg![0] as unknown as Record<string, unknown>)[prop]).toBe(value);
  });

  it('keeps the previous result and array when a new reference holds identical content', () => {
    const memo = createResponsiveLayoutsMemo();
    const first = memo({ lg: [base()], sm: [base()] });

    const second = memo({ lg: [base()], sm: [base()] });

    expect(second).toBe(first);
    expect(second.lg).toBe(first.lg);
  });

  it('only replaces the breakpoint arrays that changed', () => {
    const memo = createResponsiveLayoutsMemo();
    const first = memo({ lg: [base()], sm: [base()] });

    const second = memo({ lg: [{ ...base(), x: 40 }], sm: [base()] });

    expect(second.sm).toBe(first.sm);
    expect(second.lg).not.toBe(first.lg);
  });

  it('notices a layout that lost its trailing item', () => {
    const memo = createResponsiveLayoutsMemo();
    const a = base();
    const b = { ...base(), i: 'stat-updates' as DashboardWidgetId };
    memo({ lg: [a, b] });

    const shorter = memo({ lg: [a] });

    expect(shorter.lg).toHaveLength(1);
  });

  it('notices a layout that gained a trailing item', () => {
    const memo = createResponsiveLayoutsMemo();
    const a = base();
    const b = { ...base(), i: 'stat-updates' as DashboardWidgetId };
    memo({ lg: [a] });

    const longer = memo({ lg: [a, b] });

    expect(longer.lg).toHaveLength(2);
  });

  it('treats a breakpoint that was empty and is now filled as a change', () => {
    const memo = createResponsiveLayoutsMemo();
    const first = memo({ lg: [base()] });

    const second = memo({ lg: [base()], md: [base()] });

    expect(second).not.toBe(first);
    expect(second.md).toHaveLength(1);
  });
});

describe('persisted responsive layouts', () => {
  it('loads a saved layout for every breakpoint and clamps widths on mobile', () => {
    const saved = (index: number) => [{ i: 'host-status', x: 2, y: 100 + index, w: 5, h: 7 }];
    preferences.dashboard.gridLayouts = {
      xxs: saved(0),
      xs: saved(1),
      sm: saved(2),
      md: saved(3),
      lg: saved(4),
    };

    const { responsiveLayouts } = createState();

    BREAKPOINTS.forEach((breakpoint, index) => {
      expect(responsiveLayouts.value[breakpoint]).toHaveLength(DASHBOARD_WIDGET_IDS.length);
      expect(findItem(responsiveLayouts.value[breakpoint], 'host-status')).toMatchObject({
        y: 100 + index,
        h: 7,
      });
    });
    expect(findItem(responsiveLayouts.value.lg, 'host-status')).toMatchObject({ x: 2, w: 5 });
    expect(findItem(responsiveLayouts.value.md, 'host-status')).toMatchObject({ x: 2, w: 5 });
    for (const singleColumn of ['xxs', 'xs', 'sm'] as const) {
      expect(findItem(responsiveLayouts.value[singleColumn], 'host-status')).toMatchObject({
        x: 0,
        w: 2,
      });
    }
  });

  it.each([42, {}])('uses default visibility for a malformed hidden list %j', (hidden) => {
    Reflect.set(preferences.dashboard, 'hiddenWidgets', hidden);
    preferences.dashboard.gridLayouts = {
      xs: [
        { i: 'stat-updates', x: 0, y: 0, w: 1, h: 3 },
        { i: 'stat-triggers', x: 0, y: 3, w: 1, h: 3 },
        { i: 'stat-containers', x: 0, y: 6, w: 1, h: 3 },
      ],
    };
    const { responsiveLayouts } = createState();
    expect(findItem(responsiveLayouts.value.xs, 'stat-containers')).toMatchObject({ x: 1, y: 0 });
  });

  it('preserves free space around a widened tablet card in a legacy profile', () => {
    Reflect.deleteProperty(preferences.dashboard, 'hiddenWidgets');
    preferences.dashboard.gridLayouts = {
      md: [{ i: 'stat-updates', x: 1, y: 80, w: 2, h: 3 }],
    };

    const { responsiveLayouts } = createState();
    expect(findItem(responsiveLayouts.value.md, 'stat-updates')).toMatchObject({
      x: 1,
      y: 80,
      w: 3,
    });
  });

  it('repositions overlapping cards when migrating narrower medium layouts', () => {
    preferences.dashboard.gridLayouts = {
      md: [
        { i: 'stat-approvals', x: 0, y: 0, w: 2, h: 3 },
        { i: 'stat-updates', x: 2, y: 0, w: 2, h: 3 },
      ],
    };

    const { responsiveLayouts } = createState();
    const cards = responsiveLayouts.value.md!.filter(({ i }) =>
      ['stat-approvals', 'stat-updates'].includes(i),
    );
    expect(cards.map(({ w }) => w)).toEqual([3, 3]);
    expect(layoutsOverlap(cards)).toBe(false);
  });

  it('keeps the saved host card in place when adding GPU to a legacy layout', () => {
    preferences.dashboard.gridLayouts = {
      lg: [{ i: 'host-status', x: 0, y: 33, w: 4, h: 9 }],
    };
    const desktop = createState().responsiveLayouts.value.lg;
    expect(findItem(desktop, 'host-status')).toMatchObject({ x: 0, y: 33 });
    expect(findItem(desktop, 'gpu').y).toBeGreaterThanOrEqual(42);
  });

  it('moves only widened cards past collisions and preserves unrelated tablet gaps', () => {
    preferences.dashboard.hiddenWidgets = ['stat-watchers', 'unknown-widget'];
    preferences.dashboard.gridLayouts = {
      md: [
        { i: 'stat-approvals', x: 1, y: 40, w: 2, h: 4 },
        { i: 'stat-updates', x: 1, y: 52, w: 2, h: 3 },
        { i: 'stat-watchers', x: 1, y: 48, w: 2, h: 5 },
        { i: 'host-status', x: 3, y: 40, w: 4, h: 8 },
        { i: 'resource-usage', x: 2, y: 70, w: 4, h: 7 },
        { i: 'recent-activity', x: 8, y: 95, w: 4, h: 6 },
      ],
    };

    const { responsiveLayouts } = createState();
    const tablet = responsiveLayouts.value.md;
    expect(findItem(tablet, 'stat-approvals')).toMatchObject({ x: 1, y: 48, w: 3, h: 4 });
    expect(findItem(tablet, 'stat-updates')).toMatchObject({ x: 1, y: 52, w: 3, h: 3 });
    expect(findItem(tablet, 'stat-watchers')).toMatchObject({ x: 1, y: 48, w: 3, h: 5 });
    expect(findItem(tablet, 'host-status')).toMatchObject({ x: 3, y: 40, w: 4, h: 8 });
    expect(findItem(tablet, 'resource-usage')).toMatchObject({ x: 2, y: 70, w: 4, h: 7 });
    expect(findItem(tablet, 'recent-activity')).toMatchObject({ x: 8, y: 95, w: 4, h: 6 });
    expect(layoutsOverlap(tablet!.filter(({ i }) => i !== 'stat-watchers'))).toBe(false);
  });

  it('shows the saved lg layout through the active layout', () => {
    preferences.dashboard.gridLayouts = {
      lg: [{ i: 'recent-updates', x: 3, y: 40, w: 9, h: 12 }],
    };

    const { layout } = createState();

    expect(findItem(layout.value, 'recent-updates')).toMatchObject({ x: 3, y: 40, w: 9, h: 12 });
  });

  it('skips breakpoints whose saved value is not an array', () => {
    preferences.dashboard.gridLayouts = {
      md: 'junk',
      sm: { i: 'host-status' },
      xs: null,
    } as unknown as typeof preferences.dashboard.gridLayouts;

    const { responsiveLayouts } = createState();

    expect(responsiveLayouts.value.md).toBeUndefined();
    expect(responsiveLayouts.value.sm).toBeUndefined();
    expect(responsiveLayouts.value.xs).toBeUndefined();
    expect(responsiveLayouts.value.lg).toHaveLength(DASHBOARD_WIDGET_IDS.length);
  });

  it('adds a default lg layout when only other breakpoints were saved', () => {
    preferences.dashboard.gridLayouts = {
      md: [{ i: 'host-status', x: 1, y: 30, w: 4, h: 6 }],
    };

    const { responsiveLayouts } = createState();

    expect(findItem(responsiveLayouts.value.md, 'host-status')).toMatchObject({ y: 30 });
    expect(findItem(responsiveLayouts.value.lg, 'host-status')).toMatchObject(
      HOST_STATUS_LG_DEFAULT,
    );
  });

  it('ignores the legacy gridLayout once responsive layouts exist', () => {
    preferences.dashboard.gridLayouts = {
      sm: [{ i: 'host-status', x: 0, y: 30, w: 2, h: 6 }],
    };
    preferences.dashboard.gridLayout = [{ i: 'host-status', x: 1, y: 50, w: 6, h: 6 }];

    const { responsiveLayouts } = createState();

    expect(findItem(responsiveLayouts.value.lg, 'host-status')).toMatchObject(
      HOST_STATUS_LG_DEFAULT,
    );
    expect(findItem(responsiveLayouts.value.sm, 'host-status')).toMatchObject({ y: 30 });
  });

  it('ignores a legacy gridLayout that is not an array', () => {
    preferences.dashboard.gridLayout = {
      length: 3,
      0: { i: 'host-status', x: 1, y: 50, w: 6, h: 6 },
    } as unknown as typeof preferences.dashboard.gridLayout;

    const { responsiveLayouts } = createState();

    expect(responsiveLayouts.value.sm).toBeUndefined();
    expect(findItem(responsiveLayouts.value.lg, 'host-status')).toMatchObject(
      HOST_STATUS_LG_DEFAULT,
    );
  });

  it('does not create any extra breakpoint from an empty legacy gridLayout', () => {
    const { responsiveLayouts } = createState();

    expect(Object.keys(responsiveLayouts.value)).toEqual(['lg']);
  });
});

describe('legacy gridLayout migration', () => {
  const legacy = (overrides: Record<string, unknown>[]) =>
    overrides as unknown as typeof preferences.dashboard.gridLayout;

  it('moves a fully single-column legacy layout to sm and leaves lg at defaults', () => {
    preferences.dashboard.gridLayout = legacy(
      DASHBOARD_WIDGET_IDS.map((id, index) => ({ i: id, x: 0, y: index * 4, w: 1, h: 4 })),
    );

    const { responsiveLayouts } = createState();

    expect(findItem(responsiveLayouts.value.sm, 'host-status')).toMatchObject({
      x: 0,
      w: 2,
      h: 4,
    });
    expect(findItem(responsiveLayouts.value.sm, 'stat-containers')).toMatchObject({
      x: 0,
      y: 0,
      w: 1,
    });
    expect(findItem(responsiveLayouts.value.sm, 'stat-updates')).toMatchObject({
      x: 1,
      y: 0,
      w: 1,
    });
    expect(findItem(responsiveLayouts.value.lg, 'host-status')).toMatchObject(
      HOST_STATUS_LG_DEFAULT,
    );
  });

  it('pairs visible summary cards around hidden widgets while preserving the hidden widget sizes', () => {
    preferences.dashboard.hiddenWidgets = ['stat-triggers', 'recent-activity'];
    preferences.dashboard.gridLayouts = {
      xs: [
        { i: 'stat-containers', x: 0, y: 0, w: 1, h: 3 },
        { i: 'stat-triggers', x: 0, y: 3, w: 1, h: 6 },
        { i: 'recent-activity', x: 0, y: 9, w: 1, h: 10 },
        { i: 'stat-updates', x: 0, y: 19, w: 1, h: 4 },
        { i: 'recent-updates', x: 0, y: 23, w: 1, h: 8 },
      ],
    };

    const { responsiveLayouts } = createState();
    const mobile = responsiveLayouts.value.xs;
    expect(findItem(mobile, 'stat-containers')).toMatchObject({ x: 0, y: 0, w: 1, h: 3 });
    expect(findItem(mobile, 'stat-updates')).toMatchObject({ x: 1, y: 0, w: 1, h: 4 });
    expect(findItem(mobile, 'recent-updates')).toMatchObject({ x: 0, y: 4, w: 2, h: 8 });
    expect(findItem(mobile, 'stat-triggers')).toMatchObject({ y: 3, h: 6 });
    expect(findItem(mobile, 'recent-activity')).toMatchObject({ y: 9, w: 2, h: 10 });
    expect(mobile?.map(({ i }) => i)).toEqual([
      'stat-containers',
      'stat-triggers',
      'recent-activity',
      'stat-updates',
      'recent-updates',
      ...DASHBOARD_WIDGET_IDS.filter(
        (id) =>
          ![
            'stat-containers',
            'stat-triggers',
            'recent-activity',
            'stat-updates',
            'recent-updates',
          ].includes(id),
      ),
    ]);
  });

  it('keeps a legacy layout on lg when only some entries are single-column', () => {
    preferences.dashboard.gridLayout = legacy([
      { i: 'host-status', x: 0, y: 1, w: 1, h: 6 },
      { i: 'recent-updates', x: 0, y: 10, w: 6, h: 10 },
    ]);

    const { responsiveLayouts } = createState();

    expect(responsiveLayouts.value.sm).toBeUndefined();
    expect(findItem(responsiveLayouts.value.lg, 'host-status')).toMatchObject({ x: 0, y: 1 });
    expect(findItem(responsiveLayouts.value.lg, 'recent-updates')).toMatchObject({
      y: 10,
      w: 6,
    });
  });

  it('keeps a legacy layout on lg when every entry has w=1 but an x offset', () => {
    preferences.dashboard.gridLayout = legacy([
      { i: 'host-status', x: 3, y: 1, w: 1, h: 6 },
      { i: 'recent-updates', x: 0, y: 10, w: 1, h: 10 },
    ]);

    const { responsiveLayouts } = createState();

    expect(responsiveLayouts.value.sm).toBeUndefined();
    expect(findItem(responsiveLayouts.value.lg, 'host-status')).toMatchObject({ x: 3, y: 1 });
  });

  it('keeps a legacy layout on lg when every entry has x=0 but is wider than one column', () => {
    preferences.dashboard.gridLayout = legacy([
      { i: 'host-status', x: 0, y: 1, w: 5, h: 6 },
      { i: 'recent-updates', x: 0, y: 10, w: 8, h: 10 },
    ]);

    const { responsiveLayouts } = createState();

    expect(responsiveLayouts.value.sm).toBeUndefined();
    expect(findItem(responsiveLayouts.value.lg, 'host-status')).toMatchObject({ y: 1, w: 5 });
  });

  it('does not treat an entry with an unknown widget id as single-column', () => {
    preferences.dashboard.gridLayout = legacy([
      { i: 'not-a-widget', x: 0, y: 0, w: 1, h: 1 },
      { i: 'host-status', x: 0, y: 1, w: 1, h: 6 },
    ]);

    const { responsiveLayouts } = createState();

    expect(responsiveLayouts.value.sm).toBeUndefined();
    expect(findItem(responsiveLayouts.value.lg, 'host-status')).toMatchObject({ x: 0, y: 1 });
  });

  it('does not treat an unknown-id entry as single-column even when it is the only one', () => {
    preferences.dashboard.gridLayout = legacy([{ i: 'not-a-widget', x: 0, y: 0, w: 1, h: 1 }]);

    const { responsiveLayouts } = createState();

    expect(responsiveLayouts.value.sm).toBeUndefined();
  });

  it.each([
    ['y', { i: 'host-status', x: 0, y: '1', w: 1, h: 6 }],
    ['h', { i: 'host-status', x: 0, y: 1, w: 1, h: '6' }],
  ])('does not treat an entry with a non-numeric %s as single-column', (_field, entry) => {
    preferences.dashboard.gridLayout = legacy([entry]);

    const { responsiveLayouts } = createState();

    expect(responsiveLayouts.value.sm).toBeUndefined();
    expect(findItem(responsiveLayouts.value.lg, 'host-status')).toMatchObject(
      HOST_STATUS_LG_DEFAULT,
    );
  });
});

describe('saved layout repair', () => {
  const invalidEntries = [
    ['only x numeric', { i: 'host-status', x: 1, y: '2', w: '3', h: '4' }],
    ['only y numeric', { i: 'host-status', x: '1', y: 2, w: '3', h: '4' }],
    ['only w numeric', { i: 'host-status', x: '1', y: '2', w: 3, h: '4' }],
    ['only h numeric', { i: 'host-status', x: '1', y: '2', w: '3', h: 4 }],
    ['x missing', { i: 'host-status', y: 2, w: 3, h: 4 }],
    ['y missing', { i: 'host-status', x: 1, w: 3, h: 4 }],
    ['w missing', { i: 'host-status', x: 1, y: 2, h: 4 }],
    ['h missing', { i: 'host-status', x: 1, y: 2, w: 3 }],
    ['x null', { i: 'host-status', x: null, y: 2, w: 3, h: 4 }],
    ['id not a string', { i: 7, x: 1, y: 2, w: 3, h: 4 }],
  ] as const;

  it.each(invalidEntries)('drops a saved entry with %s and keeps the default', (_name, entry) => {
    preferences.dashboard.gridLayouts = {
      lg: [entry],
    } as unknown as typeof preferences.dashboard.gridLayouts;

    const { responsiveLayouts } = createState();

    expect(findItem(responsiveLayouts.value.lg, 'host-status')).toMatchObject(
      HOST_STATUS_LG_DEFAULT,
    );
  });

  it('skips non-object entries and applies the valid ones around them', () => {
    preferences.dashboard.gridLayouts = {
      lg: [null, undefined, 'host-status', 42, true, { i: 'host-status', x: 2, y: 3, w: 5, h: 7 }],
    } as unknown as typeof preferences.dashboard.gridLayouts;

    const { responsiveLayouts } = createState();

    expect(findItem(responsiveLayouts.value.lg, 'host-status')).toMatchObject({
      x: 2,
      y: 3,
      w: 5,
      h: 7,
    });
  });

  it('adds back widgets missing from the saved layout and drops unknown saved ones', () => {
    preferences.dashboard.gridLayouts = {
      lg: [
        { i: 'recent-updates', x: 0, y: 20, w: 12, h: 10 },
        { i: 'removed-widget', x: 0, y: 0, w: 3, h: 3 },
      ],
    };

    const { responsiveLayouts } = createState();

    expect(responsiveLayouts.value.lg?.map((item) => item.i)).toEqual([...DASHBOARD_WIDGET_IDS]);
    expect(findItem(responsiveLayouts.value.lg, 'recent-updates')).toMatchObject({ y: 20 });
    expect(findItem(responsiveLayouts.value.lg, 'host-status')).toMatchObject(
      HOST_STATUS_LG_DEFAULT,
    );
  });

  it('clamps saved sizes to the widget bounds', () => {
    preferences.dashboard.gridLayouts = {
      lg: [
        { i: 'stat-containers', x: 0, y: 0, w: 1, h: 1 },
        { i: 'resource-usage', x: 0, y: 3, w: 50, h: 90 },
      ],
    };

    const { responsiveLayouts } = createState();

    expect(findItem(responsiveLayouts.value.lg, 'stat-containers')).toMatchObject({
      w: 2,
      h: 3,
      minW: 2,
      minH: 3,
    });
    expect(findItem(responsiveLayouts.value.lg, 'resource-usage')).toMatchObject({
      w: 12,
      h: 20,
      maxW: 12,
      maxH: 20,
    });
  });
});

describe('rebuilding layouts for a new order', () => {
  it('only rebuilds breakpoints that already hold a layout', () => {
    const lg = [{ i: 'host-status' as DashboardWidgetId, x: 1, y: 2, w: 4, h: 6 }];

    const rebuilt = _rebuildLayoutsForOrderForTests(DASHBOARD_WIDGET_IDS, {
      lg,
      md: [],
    });

    expect(Object.keys(rebuilt)).toEqual(['lg']);
    expect(findItem(rebuilt.lg, 'host-status')).toMatchObject({ x: 1, y: 2 });
  });

  it('keeps an existing lg layout instead of resetting it', () => {
    const rebuilt = _rebuildLayoutsForOrderForTests(DASHBOARD_WIDGET_IDS, {
      lg: [{ i: 'host-status', x: 1, y: 2, w: 4, h: 6 }],
      sm: [{ i: 'host-status', x: 0, y: 9, w: 2, h: 6 }],
    });

    expect(findItem(rebuilt.lg, 'host-status')).toMatchObject({ x: 1, y: 2 });
    expect(findItem(rebuilt.sm, 'host-status')).toMatchObject({ y: 9 });
    expect(rebuilt.md).toBeUndefined();
  });
});

describe('repacking every breakpoint', () => {
  it('packs the active breakpoint from the live layout and the others from their stored layout', () => {
    preferences.dashboard.gridLayouts = {
      md: [{ i: 'host-status', x: 2, y: 6, w: 5, h: 6 }],
    };
    const state = createState();

    state.layout.value = state.layout.value.map((item) =>
      item.i === 'host-status' ? { ...item, w: 3 } : item,
    );
    state.repackAllBreakpoints([]);

    expect(findItem(state.layout.value, 'host-status')).toMatchObject({ w: 3 });
    expect(findItem(state.responsiveLayouts.value.lg, 'host-status')).toMatchObject({ w: 3 });
    expect(findItem(state.responsiveLayouts.value.md, 'host-status')).toMatchObject({ w: 5 });
  });

  it('packs the active md breakpoint from the live layout, not from the stored lg one', () => {
    preferences.dashboard.gridLayouts = {
      lg: [{ i: 'host-status', x: 0, y: 6, w: 8, h: 6 }],
    };
    const state = createState();
    state.onBreakpointChanged('md');

    state.layout.value = state.layout.value.map((item) =>
      item.i === 'host-status' ? { ...item, w: 3 } : item,
    );
    state.repackAllBreakpoints([]);

    expect(findItem(state.layout.value, 'host-status')).toMatchObject({ w: 3 });
    expect(findItem(state.responsiveLayouts.value.md, 'host-status')).toMatchObject({ w: 3 });
    expect(findItem(state.responsiveLayouts.value.lg, 'host-status')).toMatchObject({ w: 8 });
  });
});
