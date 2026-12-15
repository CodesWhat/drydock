import { deepMerge } from './deepMerge';
import {
  CONTAINER_TABLE_COLUMN_KEYS,
  CONTAINER_TABLE_OPT_IN_COLUMN_KEYS,
  CONTAINER_TABLE_REQUIRED_COLUMN_KEYS,
  CURRENT_SCHEMA_VERSION,
  DASHBOARD_LAYOUT_BREAKPOINTS,
  type DashboardLayoutBreakpoint,
  DEFAULTS,
  FLEET_GROUP_DIMENSIONS,
  FLEET_TAG_TYPES,
  type PreferencesSchema,
  VIEW_TABLE_COLUMN_KEYS,
  VIEW_TABLE_REQUIRED_COLUMN_KEYS,
  type ViewTableColumnKey,
} from './schema';
import {
  FONT_FAMILIES,
  ICON_LIBRARIES,
  isValidFontSize,
  isValidLocale,
  isValidScale,
  normalizeKindFilter,
  RADIUS_PRESETS,
  TABLE_ACTIONS,
  THEME_FAMILIES,
  THEME_VARIANTS,
} from './validators';

/** Deep-merge source into a clone of defaults, preserving only keys that exist in defaults. */
export function mergeDefaults(source: Record<string, unknown>): PreferencesSchema {
  const merged = deepMerge(structuredClone(DEFAULTS), source) as PreferencesSchema;
  if (isRecord(source.containers) && isRecord(source.containers.manualGroups)) {
    // `deepMerge` intentionally only walks keys present in defaults. Dynamic
    // identity-keyed maps therefore need an explicit clone, like columnWidths.
    merged.containers.manualGroups = structuredClone(
      source.containers.manualGroups as Record<string, string>,
    );
  }
  if (isRecord(source.tables) && isRecord(source.tables.columnWidths)) {
    merged.tables.columnWidths = structuredClone(
      source.tables.columnWidths as Record<string, Record<string, number>>,
    );
  }
  return merged;
}

// ─── Sanitize persisted data ─────────────────────────────────

function deleteIfInvalid(obj: Record<string, unknown>, key: string, allow: Set<string>): void {
  // Delete unless the value is a string AND in the allow-list — a non-string
  // value (object, array, number, null) is just as invalid as an unknown
  // string and must not survive to reach deepMerge/applyRadius etc. verbatim.
  // An absent key stays absent either way (delete on a missing key is a
  // no-op) — mergeDefaults fills in the default for absent keys.
  if (
    !(
      allow.has(obj[key] as string) &&
      // Stryker disable next-line ConditionalExpression: the allow-list only holds strings, so has() already rejects every non-string value
      typeof obj[key] === 'string'
    )
  ) {
    delete obj[key];
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isLegacySingleColumnGridLayout(layout: unknown[]): boolean {
  return (
    layout.length > 0 &&
    layout.every((item) => {
      if (!isRecord(item)) {
        return false;
      }
      return item.x === 0 && item.w === 1;
    })
  );
}

function getMutableDashboard(data: Record<string, unknown>): Record<string, unknown> | undefined {
  const dashboard = data.dashboard;
  return isRecord(dashboard) ? dashboard : undefined;
}

function pruneResponsiveDashboardLayouts(
  dashboard: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!('gridLayouts' in dashboard)) {
    return undefined;
  }

  // dropMalformedSections already removed a gridLayouts that is not a plain object.
  const gridLayouts = dashboard.gridLayouts as Record<string, unknown>;
  for (const key of Object.keys(gridLayouts)) {
    if (
      !(DASHBOARD_LAYOUT_BREAKPOINTS as readonly string[]).includes(key) ||
      !Array.isArray(gridLayouts[key])
    ) {
      delete gridLayouts[key];
    }
  }

  return gridLayouts;
}

function normalizeLegacyGridLayout(
  dashboard: Record<string, unknown>,
  responsiveLayouts: Record<string, unknown> | undefined,
): void {
  if (!Array.isArray(dashboard.gridLayout)) {
    // Stryker disable next-line ConditionalExpression: deleting a key that is not there is a no-op
    if ('gridLayout' in dashboard) {
      delete dashboard.gridLayout;
    }
    return;
  }

  if (responsiveLayouts && Object.keys(responsiveLayouts).length > 0) {
    dashboard.gridLayouts = responsiveLayouts;
    return;
  }

  const breakpoint: DashboardLayoutBreakpoint = isLegacySingleColumnGridLayout(dashboard.gridLayout)
    ? 'sm'
    : 'lg';
  dashboard.gridLayouts = { [breakpoint]: dashboard.gridLayout };
}

function normalizeDashboardLayouts(data: Record<string, unknown>): void {
  const dashboard = getMutableDashboard(data);
  if (!dashboard) {
    return;
  }

  const responsiveLayouts = pruneResponsiveDashboardLayouts(dashboard);
  normalizeLegacyGridLayout(dashboard, responsiveLayouts);
}

/**
 * Drop every object section, at any depth, whose persisted value is not a plain object
 * (a string, number, array or null from a corrupt or hand-edited save). `deepMerge` would
 * otherwise copy that value over the whole default section, such as `containers.sort`.
 */
function dropMalformedSections(
  data: Record<string, unknown>,
  defaults: Record<string, unknown> = DEFAULTS as unknown as Record<string, unknown>,
): void {
  for (const [key, fallback] of Object.entries(defaults)) {
    if (!isRecord(fallback) || !(key in data)) {
      continue;
    }
    if (isRecord(data[key])) {
      dropMalformedSections(data[key], fallback);
    } else {
      delete data[key];
    }
  }
}

/**
 * Remove invalid enum values from persisted preferences so that
 * deepMerge preserves defaults for those fields instead of
 * overwriting them with stale/renamed values (e.g. 'drydock' theme).
 */
function sanitize(data: Record<string, unknown>): void {
  dropMalformedSections(data);
  normalizeDashboardLayouts(data);
  sanitizeTheme(data);
  sanitizeLocale(data);
  sanitizeFont(data);
  sanitizeIcons(data);
  sanitizeAppearance(data);
  sanitizeContainers(data);
  sanitizeTables(data);
  sanitizeViews(data);
  sanitizeSync(data);
}

function sanitizeLocale(data: Record<string, unknown>): void {
  const locale = data.locale;
  if (!isRecord(locale)) {
    return;
  }
  if ('language' in locale && !isValidLocale(locale.language)) {
    delete locale.language;
  }
}

function sanitizeTheme(data: Record<string, unknown>): void {
  const theme = data.theme;
  if (theme) {
    const t = theme as Record<string, unknown>;
    deleteIfInvalid(t, 'family', THEME_FAMILIES);
    deleteIfInvalid(t, 'variant', THEME_VARIANTS);
  }
}

function sanitizeFont(data: Record<string, unknown>): void {
  const font = data.font;
  if (font) {
    deleteIfInvalid(font as Record<string, unknown>, 'family', FONT_FAMILIES);
  }
}

function sanitizeIcons(data: Record<string, unknown>): void {
  const icons = data.icons;
  if (icons) {
    const i = icons as Record<string, unknown>;
    deleteIfInvalid(i, 'library', ICON_LIBRARIES);
    if ('scale' in i && !isValidScale(i.scale)) {
      delete i.scale;
    }
  }
}

function sanitizeAppearance(data: Record<string, unknown>): void {
  const appearance = data.appearance;
  if (appearance) {
    const a = appearance as Record<string, unknown>;
    deleteIfInvalid(a, 'radius', RADIUS_PRESETS);
    if ('fontSize' in a && !isValidFontSize(a.fontSize)) {
      delete a.fontSize;
    }
  }
}

function sanitizeContainers(data: Record<string, unknown>): void {
  const containers = data.containers;
  if (containers) {
    const c = containers as Record<string, unknown>;
    deleteIfInvalid(c, 'tableActions', TABLE_ACTIONS);
    // The update-kind filter was a single string before it became multi-select.
    if (isRecord(c.filters) && 'kind' in c.filters) {
      c.filters.kind = normalizeKindFilter(c.filters.kind);
    }
    // dropMalformedSections already removed a fleet or manualGroups that is not a plain object.
    if ('fleet' in c) {
      const fleet = c.fleet as Record<string, unknown>;
      for (const key of ['agent', 'registry', 'labelKey', 'labelValue', 'groupLabel']) {
        if (typeof fleet[key] !== 'string') delete fleet[key];
      }
      deleteIfInvalid(fleet, 'groupBy', new Set(FLEET_GROUP_DIMENSIONS));
      deleteIfInvalid(fleet, 'tagType', new Set(FLEET_TAG_TYPES));
      deleteIfInvalid(fleet, 'labelMatch', new Set(['exists', 'equals', 'missing']));
    }

    if ('manualGroups' in c) {
      c.manualGroups = Object.fromEntries(
        Object.entries(c.manualGroups as Record<string, unknown>).flatMap(
          ([identityKey, groupName]) => {
            const normalizedIdentityKey = identityKey.trim();
            const normalizedGroupName = typeof groupName === 'string' ? groupName.trim() : '';
            return normalizedIdentityKey && normalizedGroupName
              ? [[normalizedIdentityKey, normalizedGroupName]]
              : [];
          },
        ),
      );
    }

    // Stryker disable next-line ConditionalExpression: a missing columns key fails isStringArray and the delete below is a no-op
    if ('columns' in c) {
      if (!isStringArray(c.columns)) {
        delete c.columns;
      } else {
        const visible = new Set(c.columns);
        const allKnownKeys = [
          ...CONTAINER_TABLE_COLUMN_KEYS,
          ...CONTAINER_TABLE_OPT_IN_COLUMN_KEYS,
        ] as readonly string[];
        c.columns = allKnownKeys.filter(
          (key) =>
            visible.has(key) ||
            (CONTAINER_TABLE_REQUIRED_COLUMN_KEYS as readonly string[]).includes(key),
        );
      }
    }
  }
}

function sanitizeTables(data: Record<string, unknown>): void {
  const tables = data.tables;
  if (!isRecord(tables)) {
    return;
  }

  if (tables.columnWidths === undefined) {
    return;
  }

  // dropMalformedSections already removed a columnWidths that is not a plain object.
  const columnWidths = tables.columnWidths as Record<string, unknown>;
  for (const [tableKey, tableWidths] of Object.entries(columnWidths)) {
    if (!isRecord(tableWidths)) {
      delete columnWidths[tableKey];
      continue;
    }
    for (const [columnKey, value] of Object.entries(tableWidths)) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 40 || value > 2000) {
        delete tableWidths[columnKey];
      }
    }
    if (Object.keys(tableWidths).length === 0) {
      delete columnWidths[tableKey];
    }
  }
}

const VIEW_KEYS_WITH_HIDDEN_COLUMNS = Object.keys(VIEW_TABLE_COLUMN_KEYS) as ViewTableColumnKey[];

/**
 * Clamp a single view's persisted `hiddenColumns` to a known-safe array: non-array/
 * non-string-array garbage resets to `[]`, unknown keys are dropped, and required
 * columns (which must never persist as hidden) are dropped.
 */
function sanitizeViewHiddenColumns(
  view: Record<string, unknown>,
  viewKey: ViewTableColumnKey,
): void {
  if (!('hiddenColumns' in view)) {
    return;
  }
  if (!isStringArray(view.hiddenColumns)) {
    view.hiddenColumns = [];
    return;
  }
  const allowedKeys = VIEW_TABLE_COLUMN_KEYS[viewKey] as readonly string[];
  const requiredKeys = VIEW_TABLE_REQUIRED_COLUMN_KEYS[viewKey] as readonly string[];
  view.hiddenColumns = view.hiddenColumns.filter(
    (key) => allowedKeys.includes(key) && !requiredKeys.includes(key),
  );
}

function sanitizeViews(data: Record<string, unknown>): void {
  const views = data.views;
  if (views) {
    const v = views as Record<string, unknown>;
    // dropMalformedSections already removed any view section that is not a plain object.
    if ('logs' in v) {
      const logs = v.logs as Record<string, unknown>;
      if ('newestFirst' in logs && !isBoolean(logs.newestFirst)) {
        delete logs.newestFirst;
      }
    }
    if ('security' in v) {
      const security = v.security as Record<string, unknown>;
      if ('groupByImage' in security && !isBoolean(security.groupByImage)) {
        delete security.groupByImage;
      }
    }
    for (const viewKey of VIEW_KEYS_WITH_HIDDEN_COLUMNS) {
      if (!(viewKey in v)) {
        continue;
      }
      sanitizeViewHiddenColumns(v[viewKey] as Record<string, unknown>, viewKey);
      // Stryker disable next-line ConditionalExpression: only agents has a density in the defaults, so mergeDefaults drops it from every other view anyway
      if (viewKey === 'agents') {
        deleteIfInvalid(
          v[viewKey] as Record<string, unknown>,
          'density',
          new Set(['normal', 'compact']),
        );
      }
    }
  }
}

function sanitizeSync(data: Record<string, unknown>): void {
  const sync = data.sync;
  if (!isRecord(sync)) {
    return;
  }
  if ('enabled' in sync && typeof sync.enabled !== 'boolean') {
    delete sync.enabled;
  }
}

// ─── Legacy key readers ─────────────────────────────────────

function readString(key: string): string | undefined {
  try {
    const v = localStorage.getItem(key);
    // Stryker disable BlockStatement: an empty catch falls off the end and returns undefined, the same value
    return typeof v === 'string' ? v : undefined;
  } catch {
    // Stryker restore BlockStatement
    return undefined;
  }
}

function readJSON<T>(key: string, guard: (v: unknown) => v is T): T | undefined {
  try {
    const raw = localStorage.getItem(key);
    // Stryker disable next-line ConditionalExpression: JSON.parse(null) yields null, which every guard passed here rejects
    if (raw === null) return undefined;
    const parsed: unknown = JSON.parse(raw);
    // Stryker disable BlockStatement: an empty catch falls off the end and returns undefined, the same value
    return guard(parsed) ? parsed : undefined;
  } catch {
    // Stryker restore BlockStatement
    return undefined;
  }
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function isBoolean(v: unknown): v is boolean {
  return typeof v === 'boolean';
}

// Stryker disable ConditionalExpression,LogicalOperator: the object pre-checks in isSortObject and isLegacyFilters are unobservable. Their only caller is readJSON on JSON.parse output inside its try/catch, so a null that gets past a weakened pre-check throws and is caught as undefined, and any other non-object has no key, asc or filter fields.
function isSortObject(v: unknown): v is { key: string; asc: boolean } {
  return (
    v !== null &&
    typeof v === 'object' &&
    typeof (v as Record<string, unknown>).key === 'string' &&
    typeof (v as Record<string, unknown>).asc === 'boolean'
  );
}

interface LegacyFilters {
  status?: string;
  registry?: string;
  bouncer?: string;
  server?: string;
  kind?: string;
}

function isLegacyFilters(v: unknown): v is LegacyFilters {
  return v !== null && typeof v === 'object';
}

// Stryker restore ConditionalExpression,LogicalOperator

// ─── Legacy key migration ───────────────────────────────────

const LEGACY_KEYS = [
  'drydock-theme-family-v1',
  'drydock-theme-variant-v1',
  'drydock-font-family-v1',
  'drydock-icon-library-v1',
  'drydock-icon-scale-v1',
  'drydock-radius-v1',
  'dd-sidebar-v1',
  'dd-table-cols-v1',
  'dd-containers-filters-v1',
  'dd-containers-sort-v1',
  'dd-containers-view-v1',
  'dd-table-actions-v1',
  'dd-group-by-stack-v1',
  'dd-dashboard-widget-order-v3',
  'dd-security-view-v1',
  'dd-security-sort-field-v1',
  'dd-security-sort-asc-v1',
  'dd-audit-view-v1',
  'dd-agents-view-v1',
  'dd-agents-sort-key-v1',
  'dd-agents-sort-asc-v1',
  'dd-triggers-view-v1',
  'dd-watchers-view-v1',
  'dd-servers-view-v1',
  'dd-registries-view-v1',
  'dd-notifications-view-v1',
  'dd-auth-view-v1',
] as const;

function cleanupLegacyKeys(): void {
  for (const key of LEGACY_KEYS) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Individual key removal failure is non-critical
    }
  }
}

function scheduleLegacyKeyCleanup(): void {
  if (typeof globalThis.requestIdleCallback === 'function') {
    globalThis.requestIdleCallback(() => cleanupLegacyKeys());
    return;
  }

  setTimeout(() => cleanupLegacyKeys(), 0);
}

const LEGACY_FILTER_KEYS = ['status', 'registry', 'bouncer', 'server', 'kind'] as const;

function migrateThemePreference(): Record<string, string> | undefined {
  const family = readString('drydock-theme-family-v1');
  const variant = readString('drydock-theme-variant-v1');

  const theme: Record<string, string> = {};
  // Stryker disable next-line ConditionalExpression,LogicalOperator: sanitize() drops an invalid or missing family from the result, so a weaker check changes nothing
  if (family && THEME_FAMILIES.has(family)) {
    theme.family = family;
  }
  // Stryker disable next-line ConditionalExpression,LogicalOperator: sanitize() drops an invalid or missing variant from the result, so a weaker check changes nothing
  if (variant && THEME_VARIANTS.has(variant)) {
    theme.variant = variant;
  }

  // Stryker disable next-line ConditionalExpression,EqualityOperator: an empty theme object merges into the defaults as a no-op
  return Object.keys(theme).length > 0 ? theme : undefined;
}

function migrateFontPreference(): { family: string } | undefined {
  const font = readString('drydock-font-family-v1');
  // Stryker disable next-line ConditionalExpression,LogicalOperator: sanitize() drops an invalid or missing family from the result, so a weaker check changes nothing
  if (font && FONT_FAMILIES.has(font)) {
    return { family: font };
  }
  return undefined;
}

function migrateIconsPreference(): Record<string, unknown> | undefined {
  const iconLib = readString('drydock-icon-library-v1');
  const iconScaleRaw = readString('drydock-icon-scale-v1');
  const iconScale = iconScaleRaw ? Number.parseFloat(iconScaleRaw) : undefined;
  const icons: Record<string, unknown> = {};
  // Stryker disable next-line ConditionalExpression,LogicalOperator: sanitize() drops an invalid or missing library from the result, so a weaker check changes nothing
  if (iconLib && ICON_LIBRARIES.has(iconLib)) {
    icons.library = iconLib;
  }
  // Stryker disable next-line ConditionalExpression,LogicalOperator: sanitize() drops an invalid or missing scale from the result, so a weaker check changes nothing
  if (iconScale !== undefined && isValidScale(iconScale)) {
    icons.scale = iconScale;
  }
  // An empty icons object merges into the defaults as a no-op, so there is no early return for "nothing valid".
  return icons;
}

function migrateAppearancePreference(): { radius: string } | undefined {
  const radius = readString('drydock-radius-v1');
  // Stryker disable next-line ConditionalExpression,LogicalOperator: sanitize() drops an invalid or missing radius from the result, so a weaker check changes nothing
  if (radius && RADIUS_PRESETS.has(radius)) {
    return { radius };
  }
  return undefined;
}

function migrateLayoutPreference(): { sidebarCollapsed: boolean } | undefined {
  const parsed = readJSON('dd-sidebar-v1', isBoolean);
  // Stryker disable next-line ConditionalExpression,BlockStatement: deepMerge ignores an undefined sidebarCollapsed, so the defaults stay either way
  if (parsed === undefined) {
    return undefined;
  }
  return { sidebarCollapsed: parsed };
}

function migrateContainerFilters(): Record<string, string> | undefined {
  const filters = readJSON('dd-containers-filters-v1', isLegacyFilters);
  if (!filters) {
    return undefined;
  }

  const migrated: Record<string, string> = {};
  for (const key of LEGACY_FILTER_KEYS) {
    const value = filters[key];
    if (typeof value === 'string') {
      migrated[key] = value;
    }
  }

  // Stryker disable next-line ConditionalExpression,EqualityOperator: an empty filters object merges into the defaults as a no-op
  return Object.keys(migrated).length > 0 ? migrated : undefined;
}

function migrateContainersPreference(): Record<string, unknown> | undefined {
  const containers: Record<string, unknown> = {};

  const tableActions = readString('dd-table-actions-v1');
  // Stryker disable next-line ConditionalExpression,LogicalOperator: sanitize() drops an invalid or missing tableActions from the result, so a weaker check changes nothing
  if (tableActions && TABLE_ACTIONS.has(tableActions)) {
    containers.tableActions = tableActions;
  }

  const groupByStack = readString('dd-group-by-stack-v1');
  // Stryker disable next-line ConditionalExpression,EqualityOperator,StringLiteral: groupByStack defaults to false, so skipping this or writing false for any other value merges to the same result
  if (groupByStack === 'true' || groupByStack === 'false') {
    containers.groupByStack = groupByStack === 'true';
  }

  const sort = readJSON('dd-containers-sort-v1', isSortObject);
  // Stryker disable next-line ConditionalExpression: dropMalformedSections removes an undefined sort before the merge
  if (sort) {
    containers.sort = sort;
  }

  const filters = migrateContainerFilters();
  // Stryker disable next-line ConditionalExpression: dropMalformedSections removes undefined filters before the merge
  if (filters) {
    containers.filters = filters;
  }

  const columns = readJSON('dd-table-cols-v1', isStringArray);
  if (columns) {
    // Legacy column preferences predate the Resources column, so show the
    // shipped default once on migration. Current-schema users can hide it and
    // that explicit choice is preserved by sanitizeContainers.
    // Stryker disable next-line StringLiteral: sanitizeContainers rebuilds the column list without duplicates, so appending 'links' twice changes nothing
    containers.columns = columns.includes('links') ? columns : [...columns, 'links'];
  }

  // Stryker disable next-line ConditionalExpression,EqualityOperator: an empty containers object merges into the defaults as a no-op
  return Object.keys(containers).length > 0 ? containers : undefined;
}

function migrateDashboardPreference(): { widgetOrder: string[] } | undefined {
  const widgetOrder = readJSON('dd-dashboard-widget-order-v3', isStringArray);
  // Stryker disable next-line ConditionalExpression: deepMerge ignores an undefined widgetOrder, so the defaults stay either way
  if (widgetOrder) {
    return { widgetOrder };
  }
  return undefined;
}

function migrateSortableViewPreference(args: {
  sortFieldKey: string;
  sortFieldOutputKey: string;
  sortAscKey: string;
}): Record<string, unknown> | undefined {
  const sortField = readString(args.sortFieldKey);
  const sortAsc = readJSON(args.sortAscKey, isBoolean);
  // Stryker disable next-line ConditionalExpression,BlockStatement: an empty preference object merges into the defaults as a no-op
  if (sortField === undefined && sortAsc === undefined) {
    return undefined;
  }

  const preference: Record<string, unknown> = {};
  // Stryker disable next-line ConditionalExpression: deepMerge ignores an undefined sort field, so the defaults stay either way
  if (sortField !== undefined) {
    preference[args.sortFieldOutputKey] = sortField;
  }
  // Stryker disable next-line ConditionalExpression: deepMerge ignores an undefined sortAsc, so the defaults stay either way
  if (sortAsc !== undefined) {
    preference.sortAsc = sortAsc;
  }

  return preference;
}

function migrateSecurityViewPreference(): Record<string, unknown> | undefined {
  return migrateSortableViewPreference({
    sortFieldKey: 'dd-security-sort-field-v1',
    sortFieldOutputKey: 'sortField',
    sortAscKey: 'dd-security-sort-asc-v1',
  });
}

function migrateAgentsViewPreference(): Record<string, unknown> | undefined {
  return migrateSortableViewPreference({
    sortFieldKey: 'dd-agents-sort-key-v1',
    sortFieldOutputKey: 'sortKey',
    sortAscKey: 'dd-agents-sort-asc-v1',
  });
}

function migrateViewsPreference(): Record<string, unknown> | undefined {
  const views: Record<string, unknown> = {};

  const security = migrateSecurityViewPreference();
  // Stryker disable next-line ConditionalExpression: dropMalformedSections removes an undefined security view before the merge
  if (security) {
    views.security = security;
  }

  const agents = migrateAgentsViewPreference();
  // Stryker disable next-line ConditionalExpression: dropMalformedSections removes an undefined agents view before the merge
  if (agents) {
    views.agents = agents;
  }

  // Stryker disable next-line ConditionalExpression,EqualityOperator: an empty views object merges into the defaults as a no-op
  return Object.keys(views).length > 0 ? views : undefined;
}

function persistMigratedPreferences(result: PreferencesSchema): void {
  try {
    const json = JSON.stringify(result);
    localStorage.setItem('dd-preferences', json);
    const readback = localStorage.getItem('dd-preferences');
    if (readback === json) {
      // Successful write — defer legacy cleanup to avoid blocking initial render.
      scheduleLegacyKeyCleanup();
    }
  } catch {
    // Write failed (quota/private browsing) — keep legacy keys intact
  }
}

export function migrateFromLegacyKeys(): PreferencesSchema {
  // Stryker disable next-line ObjectLiteral: DEFAULTS carries the same current schemaVersion, so the merge restores it
  const prefs: Record<string, unknown> = { schemaVersion: CURRENT_SCHEMA_VERSION };
  // A section the legacy keys did not hold is undefined here, and dropMalformedSections removes
  // every undefined section before the merge, so each one is assigned without a presence check.
  prefs.theme = migrateThemePreference();
  prefs.font = migrateFontPreference();
  prefs.icons = migrateIconsPreference();
  prefs.appearance = migrateAppearancePreference();
  prefs.layout = migrateLayoutPreference();
  prefs.containers = migrateContainersPreference();
  prefs.dashboard = migrateDashboardPreference();
  prefs.views = migrateViewsPreference();

  sanitize(prefs);
  const result = mergeDefaults(prefs);
  persistMigratedPreferences(result);
  return result;
}

/** Run schema version migrations on existing preferences data. */
export function migrate(data: Record<string, unknown>): PreferencesSchema {
  if (data.schemaVersion === 1) {
    data = {
      ...data,
      schemaVersion: 2,
      views: {
        ...(isRecord(data.views) ? data.views : {}),
        logs: {
          newestFirst: DEFAULTS.views.logs.newestFirst,
          ...(isRecord(data.views) && isRecord(data.views.logs) ? data.views.logs : {}),
        },
      },
    };
  }

  if (data.schemaVersion === 2) {
    data = { ...data, schemaVersion: 3 };
  }

  if (data.schemaVersion === 3) {
    data = { ...data, schemaVersion: 4 };
  }

  if (data.schemaVersion === 4) {
    data = { ...data, schemaVersion: 5 };
  }

  if (data.schemaVersion === 5) {
    data = { ...data, schemaVersion: 6 };
  }

  if (data.schemaVersion === 6) {
    // Add softwareVersion column for all existing users so they see it immediately.
    const containers = data.containers;
    if (isRecord(containers) && isStringArray(containers.columns)) {
      // sanitizeContainers rebuilds the column list in its canonical order without duplicates,
      // so neither the insert position nor an existing softwareVersion entry matters here.
      (containers.columns as string[]).push('softwareVersion');
    }
    data = { ...data, schemaVersion: 7 };
  }

  if (data.schemaVersion === 7) {
    data = { ...data, schemaVersion: 8 };
  }

  if (data.schemaVersion === 8) {
    data = { ...data, schemaVersion: 9 };
  }

  if (data.schemaVersion === 9) {
    data = { ...data, schemaVersion: 10 };
  }

  if (data.schemaVersion === 10) {
    data = {
      ...data,
      schemaVersion: 11,
      sync: {
        enabled: DEFAULTS.sync.enabled,
        ...(isRecord(data.sync) ? data.sync : {}),
      },
    };
  }

  if (data.schemaVersion === 11) {
    data = {
      ...data,
      schemaVersion: 12,
      containers: {
        ...(isRecord(data.containers) ? data.containers : {}),
        manualGroups:
          isRecord(data.containers) && isRecord(data.containers.manualGroups)
            ? data.containers.manualGroups
            : {},
      },
    };
  }

  if (data.schemaVersion === 12) {
    // The Images, Triggers and Watchers stat cards and the Recent Activity
    // widget are opt-in. Hide them once for saved layouts so upgrading never
    // changes what a user already sees; unhiding them later is preserved.
    const dashboard = isRecord(data.dashboard) ? data.dashboard : undefined;
    if (dashboard && Array.isArray(dashboard.hiddenWidgets)) {
      const hidden = dashboard.hiddenWidgets as unknown[];
      data = {
        ...data,
        dashboard: {
          ...dashboard,
          hiddenWidgets: [
            ...hidden,
            ...DEFAULTS.dashboard.hiddenWidgets.filter((id) => !hidden.includes(id)),
          ],
        },
      };
    }
    data = { ...data, schemaVersion: 13 };
  }

  // Stryker disable next-line BlockStatement: sanitizeContainers normalizes filters.kind the same way for every schema version, and the catch-all below sets the version
  if (data.schemaVersion === 13) {
    // The update-kind filter became a multi-select: 'all' becomes [] and a
    // single kind becomes a one-element array.
    const containers = isRecord(data.containers) ? data.containers : undefined;
    const filters = containers && isRecord(containers.filters) ? containers.filters : undefined;
    // Stryker disable next-line ConditionalExpression,StringLiteral,BlockStatement: sanitizeContainers normalizes filters.kind the same way for every schema version
    if (containers && filters && 'kind' in filters) {
      data = {
        ...data,
        containers: {
          ...containers,
          filters: { ...filters, kind: normalizeKindFilter(filters.kind) },
        },
      };
    }
    data = { ...data, schemaVersion: 14 };
  }

  // Stryker disable next-line EqualityOperator: at the current version the spread writes the same version back
  if (typeof data.schemaVersion === 'number' && data.schemaVersion < CURRENT_SCHEMA_VERSION) {
    data = { ...data, schemaVersion: CURRENT_SCHEMA_VERSION };
  }

  sanitize(data);
  return mergeDefaults(data);
}
