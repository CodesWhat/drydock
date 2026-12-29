/**
 * Mutation-testing pins for the preference migration: persisted values that must survive
 * sanitizing, garbage that must fall back to defaults, dashboard grid normalization, size
 * bounds, the schema version chain and the legacy localStorage keys.
 */
import { migrate, migrateFromLegacyKeys } from '@/preferences/migrate';
import { CURRENT_SCHEMA_VERSION, DEFAULTS } from '@/preferences/schema';

const item = (overrides: Record<string, unknown> = {}) => ({
  i: 'stat-containers',
  x: 0,
  y: 0,
  w: 1,
  h: 1,
  ...overrides,
});

const current = (data: Record<string, unknown>) =>
  migrate({ schemaVersion: CURRENT_SCHEMA_VERSION, ...data });

describe('sanitize keeps valid persisted choices', () => {
  it('keeps every valid enum value across sections', () => {
    const result = current({
      theme: { family: 'github', variant: 'light' },
      font: { family: 'jetbrains-mono' },
      icons: { library: 'lucide', scale: 1.2 },
      appearance: { radius: 'soft', fontSize: 1.1 },
      containers: { tableActions: 'buttons' },
      views: { agents: { density: 'compact' } },
    });

    expect(result.theme).toEqual({ family: 'github', variant: 'light' });
    expect(result.font.family).toBe('jetbrains-mono');
    expect(result.icons).toEqual({ library: 'lucide', scale: 1.2 });
    expect(result.appearance).toEqual({ radius: 'soft', fontSize: 1.1 });
    expect(result.containers.tableActions).toBe('buttons');
    expect(result.views.agents.density).toBe('compact');
  });

  it('falls back to defaults for unknown or non-string enum values', () => {
    const result = current({
      theme: { family: 'drydock', variant: 5 },
      font: { family: ['x'] },
      icons: { library: null, scale: 9 },
      appearance: { radius: 'huge', fontSize: 'big' },
      containers: { tableActions: 'rows' },
      views: { agents: { density: 'tight' } },
    });

    expect(result.theme).toEqual(DEFAULTS.theme);
    expect(result.font).toEqual(DEFAULTS.font);
    expect(result.icons).toEqual(DEFAULTS.icons);
    expect(result.appearance).toEqual(DEFAULTS.appearance);
    expect(result.containers.tableActions).toBe(DEFAULTS.containers.tableActions);
    expect(result.views.agents.density).toBe(DEFAULTS.views.agents.density);
  });

  it('keeps a valid fleet filter and drops each invalid field on its own', () => {
    const valid = {
      agent: 'edge-a',
      registry: 'ghcr',
      tagType: 'semver',
      labelKey: 'env',
      labelValue: 'prod',
      labelMatch: 'equals',
      groupBy: 'registry',
      groupLabel: 'team',
    };
    expect(current({ containers: { fleet: valid } }).containers.fleet).toEqual(valid);

    for (const key of ['agent', 'registry', 'labelKey', 'labelValue', 'groupLabel'] as const) {
      const fleet = current({ containers: { fleet: { ...valid, [key]: 5 } } }).containers.fleet;
      expect(fleet[key], key).toBe(DEFAULTS.containers.fleet[key]);
      expect(fleet.tagType).toBe('semver');
    }
  });

  it.each(['exists', 'equals', 'missing'])('keeps the %s label match', (labelMatch) => {
    expect(current({ containers: { fleet: { labelMatch } } }).containers.fleet.labelMatch).toBe(
      labelMatch,
    );
  });

  it('drops an unknown label match, tag type and group dimension', () => {
    const fleet = current({
      containers: { fleet: { labelMatch: 'like', tagType: 'beta', groupBy: 'zone' } },
    }).containers.fleet;
    expect(fleet).toEqual(DEFAULTS.containers.fleet);
  });

  it('does not throw when a section is a string instead of an object', () => {
    for (const section of ['views', 'containers', 'appearance', 'icons']) {
      expect(() => current({ [section]: 'oops' }), section).not.toThrow();
    }
  });
});

describe('sanitize column lists', () => {
  it.each([
    ['a mixed list', ['name', 5]],
    ['a list of numbers', [5]],
    ['a string', 'name'],
  ])('resets container columns for %s', (_label, columns) => {
    expect(current({ containers: { columns } }).containers.columns).toEqual(
      DEFAULTS.containers.columns,
    );
  });

  it('keeps chosen container columns in canonical order and re-adds required ones', () => {
    expect(current({ containers: { columns: ['status', 'version'] } }).containers.columns).toEqual([
      'icon',
      'name',
      'version',
      'status',
    ]);
  });

  it('keeps default hidden columns for a view that does not store any', () => {
    const result = current({ views: { images: { mode: 'cards' } } });
    expect(result.views.images).toEqual({ mode: 'cards', hiddenColumns: ['imageId', 'created'] });
  });

  it.each([
    ['a mixed list', ['critical', 5]],
    ['a number', 5],
    ['a string', 'critical'],
  ])('resets hidden columns for %s', (_label, hiddenColumns) => {
    expect(
      current({ views: { security: { hiddenColumns } } }).views.security.hiddenColumns,
    ).toEqual([]);
  });

  it('drops unknown and required hidden columns but keeps the rest', () => {
    const result = current({ views: { watchers: { hiddenColumns: ['name', 'cron', 'bogus'] } } });
    expect(result.views.watchers.hiddenColumns).toEqual(['cron']);
  });
});

describe('column width bounds', () => {
  it('keeps widths from 40 through 2000 and drops anything outside', () => {
    const result = current({
      tables: {
        columnWidths: {
          containers: { low: 40, high: 2000, tooLow: 39.9, tooHigh: 2000.1, text: '50' },
        },
      },
    });
    expect(result.tables.columnWidths).toEqual({ containers: { low: 40, high: 2000 } });
  });
});

describe('dashboard grid layout normalization', () => {
  it.each([
    ['an empty layout', [], 'lg'],
    ['a single column layout', [item(), item({ y: 1 })], 'sm'],
    ['a wide layout', [item({ w: 2 })], 'lg'],
    ['an offset layout', [item({ x: 1 })], 'lg'],
    ['a mixed layout', [item(), item({ w: 2 })], 'lg'],
    ['a layout holding a non-object', [item(), 'junk'], 'lg'],
  ])('puts %s on the %s breakpoint', (_label, gridLayout, breakpoint) => {
    const { gridLayouts } = current({ dashboard: { gridLayout } }).dashboard;
    expect(gridLayouts[breakpoint as 'sm' | 'lg']).toEqual(gridLayout);
    const other = breakpoint === 'sm' ? 'lg' : 'sm';
    expect(gridLayouts[other]).toBeUndefined();
  });

  it('still converts the legacy layout when every stored breakpoint was invalid', () => {
    const gridLayout = [item({ w: 3 })];
    const result = current({
      dashboard: { gridLayout, gridLayouts: { bogus: [item()], md: 'not-an-array' } },
    });
    expect(result.dashboard.gridLayouts.lg).toEqual(gridLayout);
    expect(result.dashboard.gridLayouts.md).toBeUndefined();
    expect(Object.hasOwn(result.dashboard.gridLayouts, 'bogus')).toBe(false);
  });

  it('keeps stored breakpoints over the legacy layout', () => {
    const md = [item({ w: 2 })];
    const result = current({ dashboard: { gridLayout: [item()], gridLayouts: { md } } });
    expect(result.dashboard.gridLayouts.md).toEqual(md);
    expect(result.dashboard.gridLayouts.sm).toBeUndefined();
    expect(result.dashboard.gridLayouts.lg).toBeUndefined();
  });
});

describe('schema version handling', () => {
  const ADDED_BY_V13 = ['stat-images', 'stat-triggers', 'stat-watchers', 'recent-activity'];

  it.each(Array.from({ length: 12 }, (_, index) => index + 1))(
    'upgrades a v%i save without losing choices',
    (version) => {
      const result = migrate({
        schemaVersion: version,
        dashboard: { hiddenWidgets: ['custom'] },
        sync: { enabled: true },
        containers: { manualGroups: { 'edge::docker::web': 'frontend' } },
      });

      expect(result.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
      expect(result.dashboard.hiddenWidgets).toEqual([
        'custom',
        ...ADDED_BY_V13,
        'operations-history',
      ]);
      expect(result.sync.enabled).toBe(true);
      expect(result.containers.manualGroups).toEqual({ 'edge::docker::web': 'frontend' });
    },
  );

  it('does not hide opt-in widgets again for a current save', () => {
    const result = current({ dashboard: { hiddenWidgets: ['custom'] } });
    expect(result.dashboard.hiddenWidgets).toEqual(['custom']);
  });

  it('adds only the opt-in widgets that are not already hidden', () => {
    const result = migrate({ schemaVersion: 12, dashboard: { hiddenWidgets: ['stat-images'] } });
    expect(result.dashboard.hiddenWidgets).toEqual([
      'stat-images',
      'stat-triggers',
      'stat-watchers',
      'recent-activity',
      'operations-history',
    ]);
  });

  it('carries views and the logs choice through the v1 upgrade', () => {
    const result = migrate({
      schemaVersion: 1,
      views: { audit: { mode: 'cards' }, logs: { newestFirst: true } },
    });
    expect(result.views.audit.mode).toBe('cards');
    expect(result.views.logs.newestFirst).toBe(true);
  });

  it('upgrades a v1 save that has no views', () => {
    expect(migrate({ schemaVersion: 1 }).views.logs).toEqual(DEFAULTS.views.logs);
  });

  it('adds the software version column for v6 users right after the version column', () => {
    const result = migrate({
      schemaVersion: 6,
      containers: { columns: ['icon', 'name', 'version', 'kind'] },
    });
    expect(result.containers.columns).toEqual([
      'icon',
      'name',
      'version',
      'softwareVersion',
      'kind',
    ]);
  });

  it('keeps data from a save older than every known version and stamps it current', () => {
    const result = migrate({ schemaVersion: 0, theme: { family: 'github' } });
    expect(result.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(result.theme.family).toBe('github');
  });

  it('does not downgrade a save written by a newer release', () => {
    const result = migrate({
      schemaVersion: CURRENT_SCHEMA_VERSION + 1,
      theme: { family: 'github' },
    });
    expect(result.schemaVersion).toBe(CURRENT_SCHEMA_VERSION + 1);
    expect(result.theme.family).toBe('github');
  });
});

describe('legacy localStorage keys', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('keeps a legacy sort that has both a key and a direction', () => {
    localStorage.setItem('dd-containers-sort-v1', JSON.stringify({ key: 'status', asc: false }));
    expect(migrateFromLegacyKeys().containers.sort).toEqual({ key: 'status', asc: false });
  });

  it.each([
    ['no direction', { key: 'status' }],
    ['no key', { asc: false }],
    ['a non-boolean direction', { key: 'status', asc: 'no' }],
    ['a non-string key', { key: 5, asc: false }],
    ['a bare string', 'status'],
    ['null', null],
  ])('ignores a legacy sort with %s', (_label, sort) => {
    localStorage.setItem('dd-containers-sort-v1', JSON.stringify(sort));
    expect(migrateFromLegacyKeys().containers.sort).toEqual(DEFAULTS.containers.sort);
  });

  it('keeps a legacy widget order made of strings', () => {
    localStorage.setItem(
      'dd-dashboard-widget-order-v3',
      JSON.stringify(['stat-updates', 'stat-containers']),
    );
    expect(migrateFromLegacyKeys().dashboard.widgetOrder).toEqual([
      'stat-updates',
      'stat-containers',
    ]);
  });

  it.each([
    ['a mixed list', ['stat-updates', 5]],
    ['a list of numbers', [1, 2]],
  ])('ignores a legacy widget order that is %s', (_label, order) => {
    localStorage.setItem('dd-dashboard-widget-order-v3', JSON.stringify(order));
    expect(migrateFromLegacyKeys().dashboard.widgetOrder).toEqual(DEFAULTS.dashboard.widgetOrder);
  });

  it('shows the Resources column once for legacy column choices', () => {
    localStorage.setItem('dd-table-cols-v1', JSON.stringify(['name', 'status']));
    expect(migrateFromLegacyKeys().containers.columns).toEqual(['icon', 'name', 'status', 'links']);
  });

  it.each([
    ['a mixed list', ['name', 5]],
    ['a list of numbers', [5]],
  ])('ignores legacy columns that are %s', (_label, columns) => {
    localStorage.setItem('dd-table-cols-v1', JSON.stringify(columns));
    expect(migrateFromLegacyKeys().containers.columns).toEqual(DEFAULTS.containers.columns);
  });
});
