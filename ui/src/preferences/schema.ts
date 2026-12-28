import { DEFAULT_LOCALE, type SupportedLocale } from '../i18n/locales';
import type { ThemeFamily } from '../theme/palettes';
import type { RadiusPresetId } from './radius';

/** Table/cards view-mode switch. `'list'` (the old 3-way `DataListAccordion` mode) is gone for good. */
export type ViewMode = 'table' | 'cards';
export type TableDensity = 'normal' | 'compact';

export const FLEET_GROUP_DIMENSIONS = [
  'none',
  'agent',
  'registry',
  'status',
  'tagType',
  'label',
] as const;
export type FleetGroupDimension = (typeof FLEET_GROUP_DIMENSIONS)[number];
export const FLEET_TAG_TYPES = [
  'all',
  'specific',
  'floating',
  'digest',
  'semver',
  'tag',
  'unknown',
] as const;
export interface FleetPreferences {
  agent: string;
  registry: string;
  tagType: (typeof FLEET_TAG_TYPES)[number];
  labelKey: string;
  labelValue: string;
  labelMatch: 'exists' | 'equals' | 'missing';
  groupBy: FleetGroupDimension;
  groupLabel: string;
}

export const DASHBOARD_LAYOUT_BREAKPOINTS = ['xxs', 'xs', 'sm', 'md', 'lg'] as const;
export type DashboardLayoutBreakpoint = (typeof DASHBOARD_LAYOUT_BREAKPOINTS)[number];

export interface PersistedLayoutItem {
  i: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export type PersistedResponsiveLayoutMap = Partial<
  Record<DashboardLayoutBreakpoint, PersistedLayoutItem[]>
>;

export interface PreferencesSchema {
  schemaVersion: number;
  locale: { language: SupportedLocale };
  theme: { family: ThemeFamily; variant: string };
  font: { family: string };
  icons: { library: string; scale: number };
  appearance: { radius: RadiusPresetId; fontSize: number };
  layout: { sidebarCollapsed: boolean };
  containers: {
    viewMode: ViewMode;
    tableActions: 'icons' | 'buttons';
    groupByStack: boolean;
    /** Group the list into dependency trees. Mutually exclusive with groupByStack. */
    groupByDependency: boolean;
    fleet: FleetPreferences;
    /** UI-managed container identity key → group name overrides. */
    manualGroups: Record<string, string>;
    sort: { key: string; asc: boolean };
    filters: {
      status: string;
      registry: string;
      bouncer: string;
      server: string;
      /** Stack and network names; '' means all. */
      stack: string;
      network: string;
      /** Agent and watcher for a network picked on the map; empty for a name search. */
      networkScope: string;
      /** Selected update kinds; empty means all containers. */
      kind: string[];
      hidePinned: boolean;
    };
    columns: string[];
  };
  dashboard: {
    widgetOrder: string[];
    hiddenWidgets: string[];
    gridLayout: PersistedLayoutItem[];
    gridLayouts: PersistedResponsiveLayoutMap;
  };
  tables: {
    columnWidths: Record<string, Record<string, number>>;
  };
  views: {
    logs: { newestFirst: boolean };
    security: {
      mode: ViewMode;
      sortField: string;
      sortAsc: boolean;
      groupByImage: boolean;
      hiddenColumns: string[];
    };
    audit: { mode: ViewMode; hiddenColumns: string[] };
    agents: {
      mode: ViewMode;
      density: TableDensity;
      sortKey: string;
      sortAsc: boolean;
      hiddenColumns: string[];
    };
    triggers: { mode: ViewMode };
    watchers: { mode: ViewMode; hiddenColumns: string[] };
    servers: { mode: ViewMode; hiddenColumns: string[] };
    registries: { mode: ViewMode };
    notifications: { mode: ViewMode };
    auth: { mode: ViewMode };
    images: { mode: ViewMode; hiddenColumns: string[] };
  };
  sync: { enabled: boolean };
}

export const CURRENT_SCHEMA_VERSION = 15;

/**
 * Table-mode column keys for the five views that share the `DataTableColumnPicker`
 * infrastructure. Persisted preferences store the HIDDEN set (not the visible set) —
 * see `VIEW_TABLE_REQUIRED_COLUMN_KEYS` and `sanitizeViews` in `migrate.ts` — so a
 * column added in a future release is automatically visible for existing users.
 */
export const VIEW_TABLE_COLUMN_KEYS = {
  security: ['image', 'critical', 'high', 'medium', 'low', 'fixable', 'total'],
  watchers: ['name', 'status', 'containers', 'cron', 'nextRun', 'lastRun'],
  servers: ['name', 'host', 'status', 'containers', 'lastSeen'],
  audit: ['timestamp', 'action', 'actor', 'containerName', 'status', 'details'],
  agents: ['name', 'status', 'containers', 'os', 'version', 'lastSeen'],
  images: ['repository', 'tag', 'imageId', 'size', 'containers', 'created', 'lastSeen', 'host'],
} as const;

export type ViewTableColumnKey = keyof typeof VIEW_TABLE_COLUMN_KEYS;

export const VIEW_TABLE_REQUIRED_COLUMN_KEYS = {
  security: ['image'],
  watchers: ['name'],
  servers: ['name'],
  audit: ['containerName'],
  agents: ['name'],
  images: ['repository'],
} as const;

export const CONTAINER_TABLE_COLUMN_KEYS = [
  'icon',
  'name',
  'version',
  'softwareVersion',
  'kind',
  'status',
  'server',
  'registry',
  'links',
] as const;

export const CONTAINER_TABLE_OPT_IN_COLUMN_KEYS = ['uptime', 'ports'] as const;

export const CONTAINER_TABLE_REQUIRED_COLUMN_KEYS = ['icon', 'name'] as const;

export const DEFAULTS: PreferencesSchema = {
  schemaVersion: CURRENT_SCHEMA_VERSION,
  locale: { language: DEFAULT_LOCALE },
  theme: { family: 'one-dark', variant: 'dark' },
  font: { family: 'ibm-plex-mono' },
  icons: { library: 'ph-duotone', scale: 1 },
  appearance: { radius: 'sharp', fontSize: 1 },
  layout: { sidebarCollapsed: false },
  containers: {
    viewMode: 'table',
    tableActions: 'icons',
    groupByStack: false,
    groupByDependency: false,
    fleet: {
      agent: 'all',
      registry: 'all',
      tagType: 'all',
      labelKey: '',
      labelValue: '',
      labelMatch: 'exists',
      groupBy: 'none',
      groupLabel: '',
    },
    manualGroups: {},
    sort: { key: 'name', asc: true },
    filters: {
      status: 'all',
      registry: 'all',
      bouncer: 'all',
      server: 'all',
      stack: '',
      network: '',
      networkScope: '',
      kind: [],
      hidePinned: false,
    },
    columns: [...CONTAINER_TABLE_COLUMN_KEYS],
  },
  dashboard: {
    widgetOrder: [
      'stat-approvals',
      'stat-updates',
      'stat-containers',
      'stat-security',
      'recent-updates',
      'security-overview',
      'resource-usage',
      'update-breakdown',
      'host-status',
      'stat-registries',
      'stat-images',
      'operations-history',
      'stat-triggers',
      'stat-watchers',
      'recent-activity',
      'gpu',
    ],
    hiddenWidgets: ['stat-triggers', 'stat-watchers', 'recent-activity'],
    gridLayout: [],
    gridLayouts: {
      xxs: undefined,
      xs: undefined,
      sm: undefined,
      md: undefined,
      lg: undefined,
    },
  },
  tables: {
    columnWidths: {},
  },
  views: {
    logs: { newestFirst: false },
    security: {
      mode: 'table',
      sortField: 'critical',
      sortAsc: false,
      groupByImage: false,
      hiddenColumns: [],
    },
    audit: { mode: 'table', hiddenColumns: [] },
    agents: { mode: 'table', density: 'normal', sortKey: 'name', sortAsc: true, hiddenColumns: [] },
    triggers: { mode: 'table' },
    watchers: { mode: 'table', hiddenColumns: [] },
    servers: { mode: 'table', hiddenColumns: [] },
    registries: { mode: 'table' },
    notifications: { mode: 'table' },
    auth: { mode: 'table' },
    images: { mode: 'table', hiddenColumns: ['imageId', 'created'] },
  },
  sync: { enabled: false },
};
