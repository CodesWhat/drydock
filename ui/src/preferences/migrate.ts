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
  // The allow-lists only hold strings, so has() already rejects every non-string value.
  if (!allow.has(obj[key] as string)) {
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
    // Deleting a key that is not there is a no-op, so no presence check.
    delete dashboard.gridLayout;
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
    if (isRecord(c.filters)) {
      for (const key of ['stack', 'network', 'networkScope']) {
        if (typeof c.filters[key] !== 'string') delete c.filters[key];
      }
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

    // A missing columns key fails isStringArray and the delete is a no-op, so no presence check.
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

function sanitizeViewFlag(view: unknown, key: string) {
  if (isRecord(view) && key in view && !isBoolean(view[key])) delete view[key];
}

function sanitizeViews(data: Record<string, unknown>): void {
  const views = data.views;
  if (views) {
    const v = views as Record<string, unknown>;
    // dropMalformedSections already removed any view section that is not a plain object.
    sanitizeViewFlag(v.logs, 'newestFirst');
    sanitizeViewFlag(v.security, 'groupByImage');
    for (const viewKey of VIEW_KEYS_WITH_HIDDEN_COLUMNS) {
      if (!(viewKey in v)) {
        continue;
      }
      sanitizeViewHiddenColumns(v[viewKey] as Record<string, unknown>, viewKey);
    }
    if ('agents' in v) {
      deleteIfInvalid(
        v.agents as Record<string, unknown>,
        'density',
        new Set(['normal', 'compact']),
      );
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
    // A missing key reads as null and JSON.parse(null) yields null, which every guard rejects.
    const parsed: unknown = JSON.parse(raw as string);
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

function isSortObject(v: unknown): v is { key: string; asc: boolean } {
  const candidate = v as { key?: unknown; asc?: unknown } | null;
  // Stryker disable next-line OptionalChaining: the only caller is readJSON, whose try/catch turns the null this would throw on into the same undefined as a rejected value
  return typeof candidate?.key === 'string' && typeof candidate.asc === 'boolean';
}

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

// The migrators below copy what the legacy keys hold without validating it. sanitize() runs on
// the result and drops every invalid or missing value, and deepMerge ignores undefined, so the
// checks that used to sit here changed nothing.

function migrateThemePreference(): Record<string, string | undefined> {
  return {
    family: readString('drydock-theme-family-v1'),
    variant: readString('drydock-theme-variant-v1'),
  };
}

function migrateFontPreference(): { family: string | undefined } {
  return { family: readString('drydock-font-family-v1') };
}

function migrateIconsPreference(): Record<string, unknown> {
  return {
    library: readString('drydock-icon-library-v1'),
    // A missing key reads as the string "undefined", which parses to NaN and is dropped by sanitizeIcons.
    scale: Number.parseFloat(String(readString('drydock-icon-scale-v1'))),
  };
}

function migrateAppearancePreference(): { radius: string | undefined } {
  return { radius: readString('drydock-radius-v1') };
}

function migrateLayoutPreference(): { sidebarCollapsed: boolean | undefined } {
  return { sidebarCollapsed: readJSON('dd-sidebar-v1', isBoolean) };
}

function migrateContainerFilters(): Record<string, string> | undefined {
  const filters = readJSON('dd-containers-filters-v1', isRecord);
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

  return migrated;
}

function migrateContainersPreference(): Record<string, unknown> {
  const containers: Record<string, unknown> = {
    tableActions: readString('dd-table-actions-v1'),
    // groupByStack defaults to false, so any value but "true" merges to the default.
    groupByStack: readString('dd-group-by-stack-v1') === 'true',
    sort: readJSON('dd-containers-sort-v1', isSortObject),
    filters: migrateContainerFilters(),
  };

  const columns = readJSON('dd-table-cols-v1', isStringArray);
  if (columns) {
    // Legacy column preferences predate the Resources column, so show the
    // shipped default once on migration. Current-schema users can hide it and
    // that explicit choice is preserved by sanitizeContainers.
    const hasLinks = columns.includes(
      // Stryker disable next-line StringLiteral: sanitizeContainers rebuilds the column list without duplicates, so appending 'links' a second time changes nothing
      'links',
    );
    containers.columns = hasLinks ? columns : [...columns, 'links'];
  }

  return containers;
}

function migrateDashboardPreference(): { widgetOrder: string[] | undefined } {
  return { widgetOrder: readJSON('dd-dashboard-widget-order-v3', isStringArray) };
}

function migrateSortableViewPreference(args: {
  sortFieldKey: string;
  sortFieldOutputKey: string;
  sortAscKey: string;
}): Record<string, unknown> {
  return {
    [args.sortFieldOutputKey]: readString(args.sortFieldKey),
    sortAsc: readJSON(args.sortAscKey, isBoolean),
  };
}

function migrateSecurityViewPreference(): Record<string, unknown> {
  return migrateSortableViewPreference({
    sortFieldKey: 'dd-security-sort-field-v1',
    sortFieldOutputKey: 'sortField',
    sortAscKey: 'dd-security-sort-asc-v1',
  });
}

function migrateAgentsViewPreference(): Record<string, unknown> {
  return migrateSortableViewPreference({
    sortFieldKey: 'dd-agents-sort-key-v1',
    sortFieldOutputKey: 'sortKey',
    sortAscKey: 'dd-agents-sort-asc-v1',
  });
}

function migrateViewsPreference(): Record<string, unknown> {
  return {
    security: migrateSecurityViewPreference(),
    agents: migrateAgentsViewPreference(),
  };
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
  // DEFAULTS carries the current schemaVersion, so the merge supplies it.
  const prefs: Record<string, unknown> = {
    theme: migrateThemePreference(),
    font: migrateFontPreference(),
    icons: migrateIconsPreference(),
    appearance: migrateAppearancePreference(),
    layout: migrateLayoutPreference(),
    containers: migrateContainersPreference(),
    dashboard: migrateDashboardPreference(),
    views: migrateViewsPreference(),
  };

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
            ...['stat-images', 'stat-triggers', 'stat-watchers', 'recent-activity'].filter(
              (id) => !hidden.includes(id),
            ),
          ],
        },
      };
    }
    data = { ...data, schemaVersion: 13 };
  }

  // Version 13 to 14 turned the update-kind filter into a multi-select ('all' becomes [] and a
  // single kind a one-element array). sanitizeContainers applies that same normalization to every
  // saved filters.kind, and the step below raises the version, so there is no 13 step of its own.

  // 13 and 14 both land here: the 13 to 14 step above has no version bump of its own.
  if (
    typeof data.schemaVersion === 'number' &&
    data.schemaVersion >= 13 &&
    data.schemaVersion < 15
  ) {
    // The Update History widget is opt-in. Hide it once for saved layouts so
    // upgrading never changes what a user already sees; unhiding it later is preserved.
    const dashboard = isRecord(data.dashboard) ? data.dashboard : undefined;
    if (dashboard && Array.isArray(dashboard.hiddenWidgets)) {
      const hidden = dashboard.hiddenWidgets as unknown[];
      if (!hidden.includes('operations-history')) {
        data = {
          ...data,
          dashboard: { ...dashboard, hiddenWidgets: [...hidden, 'operations-history'] },
        };
      }
    }
    data = { ...data, schemaVersion: 15 };
  }

  if (typeof data.schemaVersion === 'number') {
    data = {
      ...data,
      schemaVersion: Math.max(data.schemaVersion, CURRENT_SCHEMA_VERSION),
    };
  }

  sanitize(data);
  return mergeDefaults(data);
}
