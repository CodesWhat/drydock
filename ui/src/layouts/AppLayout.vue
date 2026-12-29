<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import whaleLogo from '@/assets/whale-logo.png';
import { withBasePath } from '@/utils/base-path';
import AnnouncementBanner from '@/components/AnnouncementBanner.vue';
import AppIconButton from '@/components/AppIconButton.vue';
import BuildActivityBadge from '@/components/builds/BuildActivityBadge.vue';
import InstallBanner from '@/components/InstallBanner.vue';
import OfflineBanner from '@/components/OfflineBanner.vue';
import NotificationBell from '@/components/NotificationBell.vue';
import { useBreakpoints } from '@/composables/useBreakpoints';
import { useCan } from '@/composables/useCan';
import { useConnectivity } from '@/composables/useConnectivity';
import { useDeprecationBanner } from '@/composables/useDeprecationBanner';
import { useFocusTrap } from '@/composables/useFocusTrap';
import { useHeaderPopover } from '@/composables/useHeaderPopover';
import { useIcons } from '@/composables/useIcons';
import { useKeyboardShortcuts } from '@/composables/useKeyboardShortcuts';
import { useStorageRef } from '@/composables/useStorageRef';
import { loadRecentItems, saveRecentItems } from '@/layouts/recentStorage';
import { preferences } from '@/preferences/store';
import { usePreference } from '@/preferences/usePreference';
import { getAgents } from '@/services/agent';
import { getAppInfos } from '@/services/app';
import { getUser, logout } from '@/services/auth';
import { getAllAuthentications } from '@/services/authentication';
import { getAllContainers } from '@/services/container';
import { getEffectiveDisplayIcon } from '@/services/image-icon';
import { getApprovalSummary } from '@/services/approval';
import { getAllNotificationRules } from '@/services/notification';
import { getAllRegistries } from '@/services/registry';
import { getServer } from '@/services/server';
import sseService from '@/services/sse';
import { getAllTriggers } from '@/services/trigger';
import { getAllWatchers } from '@/services/watcher';
import { ROUTES } from '@/router/routes';
import { useTheme } from '@/theme/useTheme';
import { timeAgo } from '@/utils/audit-helpers';
import { distinctBuild } from '@/utils/build-identity';

const { t, te, locale } = useI18n();
const router = useRouter();
const route = useRoute();
const { icon } = useIcons();
const { isDark } = useTheme();
const { isMobile, windowNarrow } = useBreakpoints();

const sidebarCollapsed = usePreference(
  () => preferences.layout.sidebarCollapsed,
  (v) => {
    preferences.layout.sidebarCollapsed = v;
  },
);
const isMobileMenuOpen = ref(false);
const isCollapsed = computed(() => sidebarCollapsed.value && !isMobile.value);

// Dynamic badge data
const containerCount = ref('');
const securityIssueCount = ref('');
const approvalCount = ref('');
const imageBuildsEnabled = ref(false);
const currentUser = ref<{ username?: string; displayName?: string } | null>(null);
const userInitials = computed(() => {
  const name = currentUser.value?.displayName || currentUser.value?.username || 'U';
  return name.slice(0, 2).toUpperCase();
});

watch(isMobile, (val) => {
  if (!val) isMobileMenuOpen.value = false;
});

// Close mobile menu on route changes (safety net for non-sidebar navigation)
watch(
  () => route.path,
  () => {
    if (isMobile.value) isMobileMenuOpen.value = false;
  },
);

interface NavItem {
  label: string;
  icon: string;
  route: string;
  badge?: string;
  badgeColor?: string;
}
interface NavGroup {
  label: string;
  items: NavItem[];
}
interface SearchContainerIndexItem {
  id: string;
  name: string;
  displayName: string;
  icon: string;
  image: string;
  status: string;
  host: string;
  // Cached flag so the sidebar security badge can update from a single-container
  // SSE patch without re-walking the raw API response's nested security.scan.summary.
  hasSecurityIssues: boolean;
}
interface SearchResources {
  agents?: unknown;
  triggers?: unknown;
  watchers?: unknown;
  registries?: unknown;
  authentications?: unknown;
  notificationRules?: unknown;
}
interface SearchResultItem {
  id: string;
  title: string;
  subtitle: string;
  icon: string;
  containerIcon?: string;
  route: string;
  query?: Record<string, string>;
  kind:
    | 'page'
    | 'setting'
    | 'container'
    | 'agent'
    | 'trigger'
    | 'watcher'
    | 'registry'
    | 'auth'
    | 'notification';
  searchable: string;
}

const {
  role: currentRole,
  isAdmin: currentIsAdmin,
  canManageApiKeys: currentCanManageApiKeys,
} = useCan();

// An operator has no Settings entry but manages their own API keys, so the user menu gets one.
const showApiKeysMenuItem = computed(() => currentCanManageApiKeys.value && !currentIsAdmin.value);

// Settings belong to admins; everyone else keeps Profile in the user menu.
const navGroups = computed<NavGroup[]>(() =>
  baseNavGroups.value.map((group) => ({
    ...group,
    items: group.items.filter((item) => item.route !== ROUTES.CONFIG || currentIsAdmin.value),
  })),
);

const roleLabel = computed(() => {
  const role = currentRole.value;
  if (role === undefined) {
    return '';
  }
  if (role === 'viewer') {
    return t('appShell.layout.topbar.roleViewer');
  }
  if (role === 'operator') {
    return t('appShell.layout.topbar.roleOperator');
  }
  return t('appShell.layout.topbar.roleAdmin');
});

const baseNavGroups = computed<NavGroup[]>(() => [
  {
    label: '',
    items: [
      { label: t('appShell.layout.nav.dashboard'), icon: 'dashboard', route: ROUTES.DASHBOARD },
      {
        label: t('appShell.layout.nav.containers'),
        icon: 'containers',
        route: ROUTES.CONTAINERS,
        badge: containerCount.value || undefined,
        badgeColor: 'blue',
      },
      {
        label: t('appShell.layout.nav.security'),
        icon: 'security',
        route: ROUTES.SECURITY,
        badge: securityIssueCount.value || undefined,
        badgeColor: 'red',
      },
      {
        label: t('appShell.layout.nav.approvals'),
        icon: 'updates',
        route: ROUTES.APPROVALS,
        badge: approvalCount.value || undefined,
        badgeColor: 'red',
      },
      { label: t('appShell.layout.nav.audit'), icon: 'audit', route: ROUTES.AUDIT },
      { label: t('appShell.layout.nav.systemLogs'), icon: 'logs', route: ROUTES.LOGS },
    ],
  },
  {
    label: t('appShell.layout.nav.manageGroup'),
    items: [
      { label: t('appShell.layout.nav.hosts'), icon: 'servers', route: ROUTES.SERVERS },
      { label: t('appShell.layout.nav.fleetHealth'), icon: 'uptime', route: ROUTES.FLEET },
      { label: t('appShell.layout.nav.registries'), icon: 'registries', route: ROUTES.REGISTRIES },
      { label: t('appShell.layout.nav.watchers'), icon: 'watchers', route: ROUTES.WATCHERS },
      { label: t('appShell.layout.nav.images'), icon: 'images', route: ROUTES.IMAGES },
      ...(currentIsAdmin.value
        ? [{ label: t('buildsView.tabs.builds'), icon: 'images', route: ROUTES.BUILDS }]
        : []),
    ],
  },
  {
    label: t('appShell.layout.nav.settingsGroup'),
    items: [
      { label: t('appShell.layout.nav.general'), icon: 'config', route: ROUTES.CONFIG },
      {
        label: t('appShell.layout.nav.notifications'),
        icon: 'notifications',
        route: ROUTES.NOTIFICATIONS,
      },
      {
        label: t('appShell.layout.nav.outbox'),
        icon: 'outbox',
        route: ROUTES.NOTIFICATION_OUTBOX,
      },
      { label: t('appShell.layout.nav.triggers'), icon: 'triggers', route: ROUTES.TRIGGERS },
      { label: t('appShell.layout.nav.auth'), icon: 'auth', route: ROUTES.AUTH },
      { label: t('appShell.layout.nav.agents'), icon: 'agents', route: ROUTES.AGENTS },
      { label: t('appShell.layout.nav.apiExplorer'), icon: 'terminal', route: ROUTES.API_EXPLORER },
    ],
  },
]);

const workspaces = computed(() => [
  {
    label: t('appShell.layout.nav.inventory'),
    routes: [
      ROUTES.CONTAINERS,
      ROUTES.IMAGES,
      ...(currentIsAdmin.value ? [ROUTES.BUILDS] : []),
      ROUTES.REGISTRIES,
    ],
  },
  { label: t('appShell.layout.nav.fleet'), routes: [ROUTES.FLEET, ROUTES.SERVERS, ROUTES.AGENTS] },
  {
    label: t('appShell.layout.nav.automation'),
    routes: [ROUTES.WATCHERS, ROUTES.TRIGGERS, ROUTES.NOTIFICATIONS],
  },
  {
    label: t('appShell.layout.nav.activity'),
    routes: [ROUTES.AUDIT, ROUTES.NOTIFICATION_OUTBOX, ROUTES.LOGS],
  },
]);
const pages = computed(
  () => new Map(navGroups.value.flatMap((group) => group.items).map((item) => [item.route, item])),
);
const logId = computed(() => route.path.match(/^\/containers\/([^/]+)\/logs\/?$/)?.[1]);
const activePath = computed(() => {
  if (logId.value) return ROUTES.LOGS;
  if (route.path.startsWith(`${ROUTES.BUILDS}/`)) return ROUTES.BUILDS;
  return route.path;
});
const workspace = computed(() =>
  workspaces.value.find((group) => group.routes.some((path) => path === activePath.value)),
);
const tabs = computed(() => workspace.value?.routes.map((path) => pages.value.get(path)!) ?? []);
const sidebarPath = computed(() => tabs.value[0]?.route ?? activePath.value);
const sidebarGroups = computed(() => [
  {
    label: '',
    items: [ROUTES.DASHBOARD, ROUTES.APPROVALS, ROUTES.SECURITY].map(
      (path) => pages.value.get(path)!,
    ),
  },
  {
    label: t('appShell.layout.nav.manageGroup'),
    items: workspaces.value.map((group) => ({
      ...pages.value.get(group.routes[0]!)!,
      label: group.label,
    })),
  },
  {
    label: t('appShell.layout.nav.settingsGroup'),
    items: [ROUTES.CONFIG, ROUTES.AUTH, ROUTES.API_EXPLORER].flatMap(
      (path) => pages.value.get(path) ?? [],
    ),
  },
]);
const SETTINGS_TAB_TITLES: Record<string, string> = {
  apiKeys: 'configView.tabs.apiKeys',
  appearance: 'configView.tabs.appearance',
  profile: 'configView.tabs.profile',
  groupPolicies: 'groupPolicyEditor.tab',
  users: 'usersTab.tab',
};
const currentPageLabel = computed(() => {
  const tabTitle =
    route.path === ROUTES.CONFIG ? SETTINGS_TAB_TITLES[String(route.query?.tab)] : undefined;
  if (tabTitle) return t(tabTitle);
  return (
    workspace.value?.label ??
    pages.value.get(route.path)?.label ??
    (route.path === ROUTES.CONFIG
      ? t('appShell.layout.topbar.profile')
      : t('appShell.layout.nav.dashboardFallback'))
  );
});
const currentPageIcon = computed(
  () =>
    pages.value.get(sidebarPath.value)?.icon ??
    (route.path === ROUTES.CONFIG ? 'user' : 'dashboard'),
);
const topBarTitleTag = computed(() => (logId.value ? 'span' : 'h1'));
const shortcutMenu = ref<HTMLDetailsElement>();
function closeShortcuts(restore = false) {
  if (!shortcutMenu.value?.open) return;
  shortcutMenu.value.open = false;
  if (restore) shortcutMenu.value.querySelector('summary')?.focus();
}
watch(
  () => route.fullPath,
  () => closeShortcuts(),
);
const shortcuts = computed(() => {
  const links: { route: string; label: string }[] = [];
  function add(path: string, suffix = '', label = pages.value.get(path)?.label) {
    if (label && (route.path !== path || suffix)) links.push({ route: path + suffix, label });
  }
  for (const tab of tabs.value) add(tab.route);
  switch (route.path) {
    case ROUTES.APPROVALS:
      if (currentIsAdmin.value)
        add(ROUTES.CONFIG, '?tab=groupPolicies', t('groupPolicyEditor.tab'));
      add(ROUTES.AUDIT);
      add(ROUTES.CONTAINERS, '?filterKind=any');
      break;
    case ROUTES.NOTIFICATIONS:
    case ROUTES.TRIGGERS:
      add(
        ROUTES.NOTIFICATION_OUTBOX,
        '?status=dead-letter',
        t('appShell.layout.nav.failedDeliveries'),
      );
      break;
    case ROUTES.WATCHERS:
      add(ROUTES.REGISTRIES);
      break;
    case ROUTES.REGISTRIES:
      add(ROUTES.WATCHERS);
      break;
    case ROUTES.SECURITY:
      add(ROUTES.IMAGES);
      add(ROUTES.CONTAINERS, '?filterKind=any');
      break;
    case ROUTES.IMAGES:
      add(ROUTES.SECURITY);
      break;
    case ROUTES.CONFIG:
      add(ROUTES.AUTH);
      add(ROUTES.API_EXPLORER);
      break;
    case ROUTES.AUTH:
      add(ROUTES.CONFIG, '?tab=profile', t('appShell.layout.topbar.profile'));
      break;
    case ROUTES.API_EXPLORER:
      if (currentCanManageApiKeys.value)
        add(ROUTES.CONFIG, '?tab=apiKeys', t('configView.tabs.apiKeys'));
      break;
  }
  if (logId.value)
    add(
      ROUTES.CONTAINERS,
      '?containerIds=' + encodeURIComponent(String(route.params?.id ?? logId.value)),
    );
  return links;
});

function navigateTo(navRoute: string) {
  router.push(navRoute);
  if (isMobile.value) isMobileMenuOpen.value = false;
}

const staticSearchResults = computed<SearchResultItem[]>(() => {
  const pageResults: SearchResultItem[] = navGroups.value.flatMap((group) =>
    group.items.map((item) => ({
      id: `page:${item.route}`,
      title: item.label,
      subtitle: t('appShell.layout.search.pageSubtitle', { route: item.route }),
      icon: item.icon,
      route: item.route,
      kind: 'page',
      searchable: `${item.label} ${item.route} ${group.label}`.toLowerCase(),
    })),
  );

  const settingsResults: SearchResultItem[] = [
    {
      id: 'settings:appearance',
      title: t('appShell.layout.search.settings.appearanceTitle'),
      subtitle: t('appShell.layout.search.settings.appearanceSubtitle'),
      icon: 'config',
      route: ROUTES.CONFIG,
      query: { tab: 'appearance' },
      kind: 'setting',
      searchable: 'appearance settings config theme color font icon library',
    },
    {
      id: 'settings:profile',
      title: t('appShell.layout.search.settings.profileTitle'),
      subtitle: t('appShell.layout.search.settings.profileSubtitle'),
      icon: 'user',
      route: ROUTES.CONFIG,
      query: { tab: 'profile' },
      kind: 'setting',
      searchable: 'profile settings config account user',
    },
    {
      id: 'settings:api-keys',
      title: t('appShell.layout.search.settings.apiKeysTitle'),
      subtitle: t('appShell.layout.search.settings.apiKeysSubtitle'),
      icon: 'key',
      route: ROUTES.CONFIG,
      query: { tab: 'apiKeys' },
      kind: 'setting',
      searchable: 'api keys credentials scopes automation integration',
    },
  ];

  return [...pageResults, ...settingsResults];
});

// User menu
const {
  open: showUserMenu,
  style: userMenuStyle,
  toggle: toggleUserMenu,
} = useHeaderPopover('.user-menu-wrapper', 220);
function handleShortcutClickOutside(e: PointerEvent) {
  const target = e.target as HTMLElement;
  if (!shortcutMenu.value?.contains(target)) closeShortcuts();
}
onMounted(() => document.addEventListener('pointerdown', handleShortcutClickOutside));
onUnmounted(() => document.removeEventListener('pointerdown', handleShortcutClickOutside));
async function handleSignOut() {
  showUserMenu.value = false;
  try {
    await logout();
  } finally {
    router.push(ROUTES.LOGIN);
  }
}

// About modal
const showAbout = ref(false);
const aboutDialog = ref<HTMLElement | null>(null);
useFocusTrap(aboutDialog, showAbout);
const appVersion = ref('');
const appBuild = ref('');

// Search modal
const showSearch = ref(false);
const mobileMenuButton = ref<{ $el: HTMLButtonElement } | null>(null);
let searchReturnTarget: HTMLElement | null = null;

function openSearch(event?: MouseEvent) {
  const origin = event?.currentTarget ?? document.activeElement;
  searchReturnTarget = isMobileMenuOpen.value
    ? (mobileMenuButton.value?.$el ?? null)
    : origin instanceof HTMLElement
      ? origin
      : null;
  isMobileMenuOpen.value = false;
  showSearch.value = true;
}
const searchQuery = ref('');
const searchInput = ref<HTMLInputElement | null>(null);
const searchActiveIndex = ref(0);
const searchContainers = ref<SearchContainerIndexItem[]>([]);
const searchResources = ref<SearchResources>({});
const searchResourceResults = computed(() => buildSearchIndexResults(searchResources.value));
const searchResourcesLoading = ref(false);
interface LegacyInputSourceSummary {
  total: number;
  keys: string[];
  lastSeen?: Record<string, string>;
}

interface LegacyInputSummary {
  total: number;
  env: LegacyInputSourceSummary;
  label: LegacyInputSourceSummary;
  api?: LegacyInputSourceSummary;
}

interface CurlHealthcheckOverrideSummary {
  detected: boolean;
  commandPreview?: string;
}

const LEGACY_KEY_PREVIEW_LIMIT = 6;
const legacyInputSummary = ref<LegacyInputSummary | null>(null);
const curlHealthcheckOverrideSummary = ref<CurlHealthcheckOverrideSummary | null>(null);
const scannerBanner = useDeprecationBanner('dd-banner-trivy-worker-v1');
const legacyConfigDeprecationBanner = useDeprecationBanner('dd-banner-legacy-config-v1');
const legacyApiPathDeprecationBanner = useDeprecationBanner('dd-banner-legacy-api-paths-v1');
const curlHealthcheckDeprecationBanner = useDeprecationBanner('dd-banner-curl-healthcheck-v1');

type SearchScope = 'all' | 'pages' | 'containers' | 'runtime' | 'config';
type SearchPrefix = '/' | '@' | '#';
interface SearchScopeOption {
  id: SearchScope;
  label: string;
  kinds: SearchResultItem['kind'][];
}
interface SearchGroupDefinition {
  id: string;
  label: string;
  kinds: SearchResultItem['kind'][];
}
interface SearchResultGroup {
  id: string;
  label: string;
  items: SearchResultItem[];
}
interface ParsedSearchQuery {
  text: string;
  scopeOverride?: SearchScope;
  prefix?: SearchPrefix;
}

const SEARCH_SCOPE_OPTIONS = computed<SearchScopeOption[]>(() => [
  { id: 'all', label: t('appShell.layout.search.scope.all'), kinds: [] },
  { id: 'pages', label: t('appShell.layout.search.scope.pages'), kinds: ['page', 'setting'] },
  { id: 'containers', label: t('appShell.layout.search.scope.containers'), kinds: ['container'] },
  {
    id: 'runtime',
    label: t('appShell.layout.search.scope.runtime'),
    kinds: ['agent', 'trigger', 'watcher'],
  },
  {
    id: 'config',
    label: t('appShell.layout.search.scope.config'),
    kinds: ['registry', 'auth', 'notification'],
  },
]);

const SEARCH_GROUP_DEFINITIONS = computed<SearchGroupDefinition[]>(() => [
  {
    id: 'navigation',
    label: t('appShell.layout.search.group.navigation'),
    kinds: ['page', 'setting'],
  },
  { id: 'containers', label: t('appShell.layout.search.group.containers'), kinds: ['container'] },
  {
    id: 'runtime',
    label: t('appShell.layout.search.group.runtime'),
    kinds: ['agent', 'trigger', 'watcher'],
  },
  {
    id: 'configuration',
    label: t('appShell.layout.search.group.configuration'),
    kinds: ['registry', 'auth', 'notification'],
  },
]);

const SEARCH_RECENT_STORAGE_KEY = 'dd-cmdk-recent';
const SEARCH_RECENT_STORAGE_LEGACY_KEY = 'dd-cmdk-recent-v1';
const SEARCH_RECENT_MAX_ITEMS = 8;
const SEARCH_SCOPE_ORDER = computed<SearchScope[]>(() =>
  SEARCH_SCOPE_OPTIONS.value.map((option) => option.id),
);
const EMPTY_QUERY_GROUP_LIMIT = 4;
const searchScope = ref<SearchScope>('all');

function scopeFromSearchPrefix(prefix: string): SearchScope | undefined {
  if (prefix === '/') return 'pages';
  if (prefix === '@') return 'runtime';
  if (prefix === '#') return 'config';
  return undefined;
}

function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  const trimmedStart = rawQuery.trimStart();
  if (!trimmedStart) {
    return { text: '' };
  }
  const prefixCandidate = trimmedStart.charAt(0);
  const scopeOverride = scopeFromSearchPrefix(prefixCandidate);
  if (!scopeOverride) {
    return { text: trimmedStart.trim() };
  }
  return {
    text: trimmedStart.slice(1).trim(),
    scopeOverride,
    prefix: prefixCandidate as SearchPrefix,
  };
}

function normalizeSearchValue(value: unknown): string {
  return `${value ?? ''}`.trim();
}

function isSearchResultItem(item: unknown): item is SearchResultItem {
  return (
    item !== null &&
    typeof item === 'object' &&
    typeof (item as Record<string, unknown>).id === 'string' &&
    typeof (item as Record<string, unknown>).title === 'string' &&
    typeof (item as Record<string, unknown>).subtitle === 'string' &&
    typeof (item as Record<string, unknown>).icon === 'string' &&
    typeof (item as Record<string, unknown>).route === 'string' &&
    typeof (item as Record<string, unknown>).kind === 'string'
  );
}

function loadRecentSearchResults(): SearchResultItem[] {
  return loadRecentItems({
    key: SEARCH_RECENT_STORAGE_KEY,
    legacyKey: SEARCH_RECENT_STORAGE_LEGACY_KEY,
    maxItems: SEARCH_RECENT_MAX_ITEMS,
    validate: isSearchResultItem,
  });
}

function saveRecentSearchResults(items: SearchResultItem[]) {
  saveRecentItems(SEARCH_RECENT_STORAGE_KEY, items);
}

const recentSearchResults = ref<SearchResultItem[]>(loadRecentSearchResults());

function recordRecentSearchResult(result: SearchResultItem) {
  const nextResults = [
    { ...result },
    ...recentSearchResults.value.filter((item) => item.id !== result.id),
  ].slice(0, SEARCH_RECENT_MAX_ITEMS);
  recentSearchResults.value = nextResults;
  saveRecentSearchResults(nextResults);
}

function localizeContainerStatus(status: string): string {
  if (!status || status === 'unknown') return t('common.unknown');
  const key = `containersView.status.${status}`;
  return te(key) ? t(key) : status;
}

const containerSearchResults = computed<SearchResultItem[]>(() =>
  searchContainers.value.map((container) => ({
    id: `container:${container.id}`,
    title: container.displayName,
    subtitle: t('appShell.layout.search.containerSubtitle', {
      image: container.image || t('appShell.layout.search.unknownImage'),
      status: localizeContainerStatus(container.status),
      host: container.host || t('appShell.layout.search.localHost'),
    }),
    icon: 'containers',
    containerIcon: container.icon,
    route: ROUTES.CONTAINERS,
    query: { q: container.displayName },
    kind: 'container',
    searchable:
      `${container.displayName} ${container.name} ${container.image} ${container.status} ${container.host}`.toLowerCase(),
  })),
);

function isSearchResultInScope(result: SearchResultItem, scope: SearchScope): boolean {
  if (scope === 'all') {
    return true;
  }
  const scopeOption = SEARCH_SCOPE_OPTIONS.value.find((option) => option.id === scope);
  if (!scopeOption) {
    return true;
  }
  return scopeOption.kinds.includes(result.kind);
}

function searchScopeChipStyles(scope: SearchScope, active: boolean) {
  if (active) {
    return {
      backgroundColor: 'var(--dd-primary-muted)',
      borderColor: 'var(--dd-primary)',
      color: 'var(--dd-primary-badge)',
    };
  }
  if (scope === 'all') {
    return {
      backgroundColor: 'var(--dd-bg-elevated)',
      borderColor: 'var(--dd-border-strong)',
      color: 'var(--dd-text-secondary)',
    };
  }
  return {
    backgroundColor: 'var(--dd-bg-card)',
    borderColor: 'var(--dd-border)',
    color: 'var(--dd-text-muted)',
  };
}

function buildSearchIndexResults(resources: SearchResources): SearchResultItem[] {
  const results: SearchResultItem[] = [];

  const agents = Array.isArray(resources.agents) ? resources.agents : [];
  agents.forEach((agent: Record<string, unknown>) => {
    const name = normalizeSearchValue(agent.name || agent.id || 'agent');
    const host = normalizeSearchValue(agent.host);
    const port = normalizeSearchValue(agent.port);
    const hostLabel = host
      ? `${host}${port ? `:${port}` : ''}`
      : t('appShell.layout.search.unknownHost');
    const status = agent.connected ? 'connected' : 'disconnected';
    results.push({
      id: `agent:${name}`,
      title: name,
      subtitle: t('appShell.layout.search.agentSubtitle', {
        status: t(`agentsView.list.status.${status}`),
        host: hostLabel,
      }),
      icon: 'agents',
      route: ROUTES.AGENTS,
      query: { q: name },
      kind: 'agent',
      searchable: `${name} ${hostLabel} ${status} agent`.toLowerCase(),
    });
  });

  const triggers = Array.isArray(resources.triggers) ? resources.triggers : [];
  triggers.forEach((trigger: Record<string, unknown>) => {
    const name = normalizeSearchValue(trigger.name || trigger.id || 'trigger');
    const type = normalizeSearchValue(trigger.type || 'unknown');
    const id = normalizeSearchValue(trigger.id || `${type}.${name}`);
    results.push({
      id: `trigger:${id}`,
      title: name,
      subtitle: t('appShell.layout.search.triggerSubtitle', {
        type: normalizeSearchValue(trigger.type) ? type : t('common.unknown'),
      }),
      icon: 'triggers',
      route: ROUTES.TRIGGERS,
      query: { q: name },
      kind: 'trigger',
      searchable: `${name} ${id} ${type} trigger`.toLowerCase(),
    });
  });

  const watchers = Array.isArray(resources.watchers) ? resources.watchers : [];
  watchers.forEach((watcher: Record<string, unknown>) => {
    const name = normalizeSearchValue(watcher.name || watcher.id || 'watcher');
    const type = normalizeSearchValue(watcher.type || 'unknown');
    const id = normalizeSearchValue(watcher.id || `${type}.${name}`);
    results.push({
      id: `watcher:${id}`,
      title: name,
      subtitle: t('appShell.layout.search.watcherSubtitle', {
        type: normalizeSearchValue(watcher.type) ? type : t('common.unknown'),
      }),
      icon: 'watchers',
      route: ROUTES.WATCHERS,
      query: { q: name },
      kind: 'watcher',
      searchable: `${name} ${id} ${type} watcher`.toLowerCase(),
    });
  });

  const registries = Array.isArray(resources.registries) ? resources.registries : [];
  registries.forEach((registry: Record<string, unknown>) => {
    const name = normalizeSearchValue(registry.name || registry.id || 'registry');
    const type = normalizeSearchValue(registry.type || 'unknown');
    const id = normalizeSearchValue(registry.id || `${type}.${name}`);
    results.push({
      id: `registry:${id}`,
      title: name,
      subtitle: t('appShell.layout.search.registrySubtitle', {
        type: normalizeSearchValue(registry.type) ? type : t('common.unknown'),
      }),
      icon: 'registries',
      route: ROUTES.REGISTRIES,
      query: { q: name },
      kind: 'registry',
      searchable: `${name} ${id} ${type} registry`.toLowerCase(),
    });
  });

  const authentications = Array.isArray(resources.authentications) ? resources.authentications : [];
  authentications.forEach((authentication: Record<string, unknown>) => {
    const name = normalizeSearchValue(authentication.name || authentication.id || 'authentication');
    const type = normalizeSearchValue(authentication.type || 'unknown');
    const id = normalizeSearchValue(authentication.id || `${type}.${name}`);
    results.push({
      id: `auth:${id}`,
      title: name,
      subtitle: t('appShell.layout.search.authSubtitle', {
        type: normalizeSearchValue(authentication.type) ? type : t('common.unknown'),
      }),
      icon: 'auth',
      route: ROUTES.AUTH,
      query: { q: name },
      kind: 'auth',
      searchable: `${name} ${id} ${type} auth authentication`.toLowerCase(),
    });
  });

  const notificationRules = Array.isArray(resources.notificationRules)
    ? resources.notificationRules
    : [];
  notificationRules.forEach((rule: Record<string, unknown>) => {
    const name = normalizeSearchValue(rule.name || rule.id || 'notification');
    const id = normalizeSearchValue(rule.id || name);
    results.push({
      id: `notification:${id}`,
      title: name,
      subtitle: t('appShell.layout.search.notificationSubtitle', { id }),
      icon: 'notifications',
      route: ROUTES.NOTIFICATIONS,
      query: { q: name },
      kind: 'notification',
      searchable: `${name} ${id} notification rule alerts`.toLowerCase(),
    });
  });

  return results;
}

function normalizeLegacyInputSourceSummary(rawValue: unknown): LegacyInputSourceSummary {
  const parsedTotal = Number((rawValue as { total?: unknown })?.total);
  const parsedKeys = Array.isArray((rawValue as { keys?: unknown })?.keys)
    ? (rawValue as { keys: unknown[] }).keys.filter(
        (value): value is string => typeof value === 'string',
      )
    : [];
  const uniqueKeys = Array.from(new Set(parsedKeys)).sort((left, right) =>
    left.localeCompare(right),
  );
  const total =
    Number.isFinite(parsedTotal) && parsedTotal >= 0
      ? Math.max(Math.floor(parsedTotal), uniqueKeys.length)
      : uniqueKeys.length;
  const rawLastSeen = (rawValue as { lastSeen?: unknown })?.lastSeen;
  const lastSeen: Record<string, string> = {};
  if (rawLastSeen && typeof rawLastSeen === 'object' && !Array.isArray(rawLastSeen)) {
    for (const [key, value] of Object.entries(rawLastSeen)) {
      if (typeof value === 'string') {
        lastSeen[key] = value;
      }
    }
  }
  return Object.keys(lastSeen).length > 0
    ? { total, keys: uniqueKeys, lastSeen }
    : { total, keys: uniqueKeys };
}

function normalizeLegacyInputSummary(rawValue: unknown): LegacyInputSummary | null {
  if (!rawValue || typeof rawValue !== 'object') {
    return null;
  }

  const env = normalizeLegacyInputSourceSummary((rawValue as { env?: unknown }).env);
  const label = normalizeLegacyInputSourceSummary((rawValue as { label?: unknown }).label);
  const apiSource =
    (rawValue as { api?: unknown }).api ??
    (rawValue as { path?: unknown }).path ??
    (rawValue as { paths?: unknown }).paths;
  const api = normalizeLegacyInputSourceSummary(apiSource);
  const parsedTotal = Number((rawValue as { total?: unknown }).total);
  const totalFromSources = env.total + label.total + api.total;
  const total =
    Number.isFinite(parsedTotal) && parsedTotal >= 0
      ? Math.max(Math.floor(parsedTotal), totalFromSources)
      : totalFromSources;

  if (total <= 0) {
    return null;
  }

  const summary: LegacyInputSummary = { total, env, label };
  if (api.total > 0 || api.keys.length > 0) {
    summary.api = api;
  }
  return summary;
}

function normalizeCurlHealthcheckOverrideSummary(
  rawValue: unknown,
): CurlHealthcheckOverrideSummary | null {
  if (!rawValue || typeof rawValue !== 'object') {
    return null;
  }

  const detected = (rawValue as { detected?: unknown }).detected === true;
  const commandPreview =
    typeof (rawValue as { commandPreview?: unknown }).commandPreview === 'string'
      ? (rawValue as { commandPreview: string }).commandPreview
      : undefined;

  return {
    detected,
    ...(commandPreview ? { commandPreview } : {}),
  };
}

function summarizeLegacyKeys(keys: string[]): string {
  if (keys.length === 0) {
    return '';
  }
  const previewKeys = keys.slice(0, LEGACY_KEY_PREVIEW_LIMIT);
  const hiddenCount = keys.length - previewKeys.length;
  return hiddenCount > 0
    ? `${previewKeys.join(', ')} ${t('appShell.banners.hiddenMore', { count: hiddenCount })}`
    : previewKeys.join(', ');
}

const legacyEnvKeysPreview = computed(() =>
  summarizeLegacyKeys(legacyInputSummary.value?.env.keys ?? []),
);
const legacyLabelKeysPreview = computed(() =>
  summarizeLegacyKeys(legacyInputSummary.value?.label.keys ?? []),
);
// Keys recorded for the removed alias look like "/api/containers/* via homepage"
// (resource, then a coarse client class). Older or compat-route keys without
// the suffix are shown as recorded.
const LEGACY_API_CALLER_KEY = /^(.+) via ([a-z-]+)$/;
const legacyApiCallerLines = computed(() => {
  const api = legacyInputSummary.value?.api;
  const keys = api?.keys ?? [];
  const lines = keys.slice(0, LEGACY_KEY_PREVIEW_LIMIT).map((key) => {
    const match = LEGACY_API_CALLER_KEY.exec(key);
    if (!match) {
      return key;
    }
    const resource = match[1];
    const client =
      match[2] === 'none'
        ? t('appShell.banners.apiClientNone')
        : match[2] === 'other'
          ? t('appShell.banners.apiClientOther')
          : match[2];
    const lastSeen = api?.lastSeen?.[key];
    return lastSeen
      ? t('appShell.banners.apiCallerLabel', {
          resource,
          client,
          time: timeAgo(lastSeen, locale.value, t),
        })
      : t('appShell.banners.apiCallerLabelNoTime', { resource, client });
  });
  const hiddenCount = keys.length - lines.length;
  if (hiddenCount > 0) {
    lines.push(t('appShell.banners.hiddenMore', { count: hiddenCount }));
  }
  return lines;
});

const showLegacyConfigDeprecationBanner = computed(
  () => legacyConfigDeprecationBanner.visible.value,
);
const showLegacyApiPathDeprecationBanner = computed(
  () => legacyApiPathDeprecationBanner.visible.value,
);
const showCurlHealthcheckDeprecationBanner = computed(
  () => curlHealthcheckDeprecationBanner.visible.value,
);
const legacyConfigBannerTitle = computed(() => {
  const { env, label } = legacyInputSummary.value ?? {};
  const total = (env?.keys.length || env?.total || 0) + (label?.keys.length || label?.total || 0);
  return total !== 1
    ? t('appShell.banners.legacyConfigTitlePlural', { total })
    : t('appShell.banners.legacyConfigTitleSingular', { total });
});
const legacyApiPathBannerTitle = computed(() => {
  const total = legacyInputSummary.value?.api?.total ?? 0;
  return t('appShell.banners.legacyApiPathTitle', { total });
});
async function refreshLegacyInputSummary() {
  const serverData = await getServer().catch(() => null);
  imageBuildsEnabled.value = serverData?.configuration?.feature?.imagebuilds === true;
  const summary = normalizeLegacyInputSummary(serverData?.compatibility?.legacyInputs);
  const curlHealthcheckOverride = normalizeCurlHealthcheckOverrideSummary(
    serverData?.compatibility?.curlHealthcheckOverride,
  );
  const scannerKey = 'DD_SECURITY_SCANNER=trivy';
  scannerBanner.detected.value = summary?.env.keys.includes(scannerKey) === true;
  if (summary && scannerBanner.detected.value) {
    summary.env.keys = summary.env.keys.filter((key) => key !== scannerKey);
    summary.env.total = Math.max(0, summary.env.total - 1);
  }
  legacyInputSummary.value = summary;
  curlHealthcheckOverrideSummary.value = curlHealthcheckOverride;
  legacyConfigDeprecationBanner.detected.value =
    (summary?.env.total ?? 0) > 0 || (summary?.label.total ?? 0) > 0;
  legacyApiPathDeprecationBanner.detected.value = (summary?.api?.total ?? 0) > 0;
  curlHealthcheckDeprecationBanner.detected.value = curlHealthcheckOverride?.detected === true;
}

async function refreshSearchResources() {
  searchResourcesLoading.value = true;
  try {
    const [agents, triggers, watchers, registries, authentications, notificationRules] =
      await Promise.all([
        getAgents().catch(() => []),
        getAllTriggers().catch(() => []),
        getAllWatchers().catch(() => []),
        getAllRegistries().catch(() => []),
        getAllAuthentications().catch(() => []),
        getAllNotificationRules().catch(() => []),
      ]);
    searchResources.value = {
      agents,
      triggers,
      watchers,
      registries,
      authentications,
      notificationRules,
    };
  } finally {
    searchResourcesLoading.value = false;
  }
}

const allSearchResults = computed<SearchResultItem[]>(() => [
  ...staticSearchResults.value,
  ...searchResourceResults.value,
  ...containerSearchResults.value,
]);

const parsedSearchQuery = computed<ParsedSearchQuery>(() => parseSearchQuery(searchQuery.value));
const effectiveSearchScope = computed<SearchScope>(
  () => parsedSearchQuery.value.scopeOverride || searchScope.value,
);

const scopePrefixLabel = computed(() => {
  if (parsedSearchQuery.value.scopeOverride === 'pages')
    return `/ ${t('appShell.layout.search.scope.pages')}`;
  if (parsedSearchQuery.value.scopeOverride === 'runtime')
    return `@ ${t('appShell.layout.search.scope.runtime')}`;
  if (parsedSearchQuery.value.scopeOverride === 'config')
    return `# ${t('appShell.layout.search.scope.config')}`;
  return '';
});

const searchResultById = computed(() => {
  const map = new Map<string, SearchResultItem>();
  allSearchResults.value.forEach((result) => {
    map.set(result.id, result);
  });
  return map;
});

const hydratedRecentSearchResults = computed<SearchResultItem[]>(() =>
  recentSearchResults.value.map((result) => searchResultById.value.get(result.id) || result),
);

const scopedRecentSearchResults = computed<SearchResultItem[]>(() =>
  hydratedRecentSearchResults.value
    .filter((result) => isSearchResultInScope(result, effectiveSearchScope.value))
    .slice(0, 5),
);

function scoreSearchResult(result: SearchResultItem, queryNormalized: string): number {
  if (!queryNormalized) {
    return result.kind === 'page' || result.kind === 'setting' ? 110 : 80;
  }
  const title = result.title.toLowerCase();
  const subtitle = result.subtitle.toLowerCase();

  if (title === queryNormalized) {
    return 120;
  }
  if (title.startsWith(queryNormalized)) {
    return 110;
  }
  if (title.includes(queryNormalized)) {
    return 95;
  }
  if (subtitle.includes(queryNormalized)) {
    return 80;
  }
  if (result.searchable.includes(queryNormalized)) {
    return 60;
  }
  return -1;
}

const rankedSearchResults = computed<SearchResultItem[]>(() => {
  const queryNormalized = parsedSearchQuery.value.text.toLowerCase();
  return allSearchResults.value
    .map((result) => ({ result, score: scoreSearchResult(result, queryNormalized) }))
    .filter(({ score }) => score >= 0)
    .sort(
      (left, right) =>
        right.score - left.score || left.result.title.localeCompare(right.result.title),
    )
    .map(({ result }) => result);
});

const searchScopeCounts = computed<Record<SearchScope, number>>(() => {
  const counts: Record<SearchScope, number> = {
    all: rankedSearchResults.value.length,
    pages: 0,
    containers: 0,
    runtime: 0,
    config: 0,
  };

  rankedSearchResults.value.forEach((result) => {
    if (isSearchResultInScope(result, 'pages')) counts.pages += 1;
    if (isSearchResultInScope(result, 'containers')) counts.containers += 1;
    if (isSearchResultInScope(result, 'runtime')) counts.runtime += 1;
    if (isSearchResultInScope(result, 'config')) counts.config += 1;
  });

  return counts;
});

const scopedSearchResults = computed<SearchResultItem[]>(() =>
  rankedSearchResults.value.filter((result) =>
    isSearchResultInScope(result, effectiveSearchScope.value),
  ),
);

const groupedSearchResults = computed<SearchResultGroup[]>(() => {
  const groups: SearchResultGroup[] = [];
  const queryNormalized = parsedSearchQuery.value.text.toLowerCase();
  const seenResultIds = new Set<string>();

  if (!queryNormalized) {
    const recentItems = scopedRecentSearchResults.value.filter((result) => {
      if (seenResultIds.has(result.id)) {
        return false;
      }
      seenResultIds.add(result.id);
      return true;
    });
    if (recentItems.length > 0) {
      groups.push({
        id: 'recent',
        label: t('appShell.layout.search.recentGroup'),
        items: recentItems,
      });
    }
  }

  const baseResults = scopedSearchResults.value.filter((result) => !seenResultIds.has(result.id));

  if (queryNormalized) {
    const limitedResults = baseResults.slice(0, 24);
    SEARCH_GROUP_DEFINITIONS.value.forEach((groupDefinition) => {
      const groupItems = limitedResults.filter((result) =>
        groupDefinition.kinds.includes(result.kind),
      );
      if (groupItems.length > 0) {
        groups.push({
          id: groupDefinition.id,
          label: groupDefinition.label,
          items: groupItems,
        });
      }
    });
    return groups;
  }

  SEARCH_GROUP_DEFINITIONS.value.forEach((groupDefinition) => {
    const groupItems = baseResults
      .filter((result) => groupDefinition.kinds.includes(result.kind))
      .slice(0, EMPTY_QUERY_GROUP_LIMIT);
    if (groupItems.length > 0) {
      groups.push({
        id: groupDefinition.id,
        label: groupDefinition.label,
        items: groupItems,
      });
    }
  });

  return groups;
});

const searchResults = computed<SearchResultItem[]>(() =>
  groupedSearchResults.value.flatMap((group) => group.items),
);

const searchResultIndexById = computed(() => {
  const indexMap = new Map<string, number>();
  searchResults.value.forEach((result, index) => {
    indexMap.set(result.id, index);
  });
  return indexMap;
});

function isSearchResultActive(resultId: string): boolean {
  return searchResultIndexById.value.get(resultId) === searchActiveIndex.value;
}

function setActiveSearchResult(resultId: string) {
  const index = searchResultIndexById.value.get(resultId);
  if (index !== undefined) {
    searchActiveIndex.value = index;
  }
}

watch(searchResults, (results) => {
  if (results.length === 0) {
    searchActiveIndex.value = 0;
    return;
  }
  if (searchActiveIndex.value >= results.length) {
    searchActiveIndex.value = results.length - 1;
  }
});

function moveSearchSelection(offset: number) {
  if (searchResults.value.length === 0) {
    return;
  }
  const next = searchActiveIndex.value + offset;
  if (next < 0) {
    searchActiveIndex.value = searchResults.value.length - 1;
    return;
  }
  searchActiveIndex.value = next % searchResults.value.length;
}

function applySearchScope(nextScope: SearchScope) {
  searchScope.value = nextScope;
  if (parsedSearchQuery.value.scopeOverride) {
    searchQuery.value = parsedSearchQuery.value.text;
  }
}

async function selectSearchResult(result: SearchResultItem | undefined) {
  if (!result) {
    return;
  }
  recordRecentSearchResult(result);
  searchReturnTarget = null;
  showSearch.value = false;
  await router.push({
    path: result.route,
    query: result.query || undefined,
  });
}

function cycleSearchScope(step = 1) {
  const currentIndex = SEARCH_SCOPE_ORDER.value.indexOf(effectiveSearchScope.value);
  const startIndex = currentIndex >= 0 ? currentIndex : 0;
  const totalScopes = SEARCH_SCOPE_ORDER.value.length;
  const nextIndex = (startIndex + step + totalScopes) % totalScopes;
  applySearchScope(SEARCH_SCOPE_ORDER.value[nextIndex]);
}

function handleSearchInputKeydown(event: KeyboardEvent) {
  if (event.key === 'Tab') {
    event.preventDefault();
    cycleSearchScope(event.shiftKey ? -1 : 1);
    return;
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    moveSearchSelection(1);
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    moveSearchSelection(-1);
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    void selectSearchResult(searchResults.value[searchActiveIndex.value]);
  }
}

function handleKeydown(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
    e.preventDefault();
    if (showSearch.value) showSearch.value = false;
    else openSearch();
  }
}

const { shortcutsOverlay } = useKeyboardShortcuts({
  onFocusSearch: () => openSearch(),
});

// Closes the topmost open layer. The user menu handles its own Escape.
function closeOverlay(): boolean {
  if (shortcutsOverlay.visible.value) shortcutsOverlay.close();
  else if (showSearch.value) showSearch.value = false;
  else if (showAbout.value) showAbout.value = false;
  else if (shortcutMenu.value?.open) closeShortcuts(true);
  else if (isMobile.value && isMobileMenuOpen.value) isMobileMenuOpen.value = false;
  else return false;
  return true;
}

// Capture phase, so an open panel underneath never sees the same Escape.
function handleOverlayEscape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !closeOverlay()) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

watch(showSearch, async (val) => {
  if (val) {
    searchQuery.value = '';
    searchScope.value = 'all';
    searchActiveIndex.value = 0;
    void refreshSidebarData();
    void refreshSearchResources();
    await nextTick();
    searchInput.value?.focus();
  } else {
    searchActiveIndex.value = 0;
    const target = searchReturnTarget;
    searchReturnTarget = null;
    await nextTick();
    target?.focus();
  }
});

// Server connectivity monitor
const connectionLost = ref(false);
const connectivity = useConnectivity();
const selfUpdateInProgress = ref(false);
const selfUpdateOperationId = ref<string | undefined>(undefined);
const CONNECTIVITY_POLL_INTERVAL_MS = 5_000;
let connectivityTimer: ReturnType<typeof setInterval> | undefined;
let sidebarRefreshDebounceTimer: ReturnType<typeof setTimeout> | undefined;
const sidebarDataLoading = ref(false);

function startConnectivityPolling() {
  if (connectivityTimer) {
    return;
  }
  connectivityTimer = setInterval(checkConnectivity, CONNECTIVITY_POLL_INTERVAL_MS);
}

function stopConnectivityPolling() {
  if (!connectivityTimer) {
    return;
  }
  clearInterval(connectivityTimer);
  connectivityTimer = undefined;
}

function recoverFromOutage() {
  // Server is back — stop SSE reconnect loop, then hard-reload to login.
  // Hard reload is required because a server restart produces new asset
  // hashes; router.push would try to lazy-load stale chunks and fail.
  sseService.disconnect();
  stopConnectivityPolling();
  globalThis.location.replace(withBasePath('/login'));
}

async function checkConnectivity() {
  if (!connectionLost.value) {
    stopConnectivityPolling();
    return;
  }

  const opId = selfUpdateOperationId.value;

  // During a self-update with a known operation id, poll the status endpoint
  // rather than /auth/user. The old server keeps answering /auth/user during
  // the image pull phase, so "server responds" is not "update finished"; the
  // status turns terminal only after the helper container commits the swap
  // (succeeded) or gives up (rolled-back / failed / expired).
  if (selfUpdateInProgress.value && opId) {
    try {
      const res = await fetch(`/api/v1/self-update/${encodeURIComponent(opId)}/status`, {
        credentials: 'include',
        redirect: 'manual',
      });
      if (res.status === 404) {
        // Operation unknown — pruned or store reset; recovering beats hanging.
        recoverFromOutage();
      } else if (res.ok) {
        const body = await res.json().catch(() => undefined);
        const status =
          body && typeof body === 'object' ? (body as Record<string, unknown>).status : undefined;
        if (typeof status === 'string' && status !== 'queued' && status !== 'in-progress') {
          // Terminal status — update completed (or failed/rolled-back/expired).
          recoverFromOutage();
        }
        // Still active or unparseable body — keep holding, interval polls again.
      }
      // Any other non-ok response (5xx/429/403) — keep holding.
    } catch {
      // Network error — expected mid-restart, keep holding.
    }
    return;
  }

  try {
    const res = await fetch('/auth/user', { credentials: 'include', redirect: 'manual' });
    if (res.ok || res.status === 401) {
      recoverFromOutage();
    }
  } catch {
    // Network error — server is unreachable
    connectionLost.value = true;
    startConnectivityPolling();
  }
}

// The overlay only shows during a self-update; ordinary outages use the
// offline banner and read-only views instead.
const connectionOverlayTitle = computed(() => t('appShell.layout.connection.applyingUpdateTitle'));
const connectionOverlayMessage = computed(() =>
  t('appShell.layout.connection.restartingMessage', {
    opId: selfUpdateOperationId.value ? ` (${selfUpdateOperationId.value.slice(0, 8)})` : '',
  }),
);
const connectionOverlayStatus = computed(() => t('appShell.layout.connection.restartingService'));

function asSidebarRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function rawContainerHasSecurityIssues(container: Record<string, unknown>): boolean {
  const security = asSidebarRecord(container.security);
  const scan = asSidebarRecord(security?.scan);
  const summary = asSidebarRecord(scan?.summary);
  return Number(summary?.critical || 0) > 0 || Number(summary?.high || 0) > 0;
}

function buildSidebarContainerEntry(container: Record<string, unknown>): SearchContainerIndexItem {
  const displayName = String(
    container.displayName || container.name || container.id || 'container',
  );
  const displayIcon = String(container.displayIcon || '');
  const imageDetails = asSidebarRecord(container.image);
  const imageName = String(imageDetails?.name || '');
  const imageTag = String(asSidebarRecord(imageDetails?.tag)?.value || '');
  const image = imageName ? `${imageName}${imageTag ? `:${imageTag}` : ''}` : '';
  return {
    id: String(container.id || displayName),
    name: String(container.name || displayName),
    displayName,
    icon: getEffectiveDisplayIcon(displayIcon, imageName),
    image,
    status: String(container.status || 'unknown'),
    host: String(container.agent || container.watcher || ''),
    hasSecurityIssues: rawContainerHasSecurityIssues(container),
  };
}

function recomputeSidebarCounts() {
  containerCount.value = String(searchContainers.value.length);
  const issues = searchContainers.value.filter((entry) => entry.hasSecurityIssues).length;
  securityIssueCount.value = issues > 0 ? String(issues) : '';
}

// Apply a single-container SSE payload to the sidebar's search index in place,
// then recompute the container + security badge counts. Replaces the previous
// 800ms-debounced full GET /api/v1/containers for every lifecycle event.
// Returns false if the payload cannot be patched (caller falls back to a full
// refresh).
function applySidebarContainerPatch(
  payload: unknown,
  kind: 'added' | 'updated' | 'removed',
): boolean {
  if (!payload || typeof payload !== 'object') {
    return false;
  }
  const raw = payload as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id : undefined;
  const name = typeof raw.name === 'string' ? raw.name : undefined;
  if (!id && !name) {
    return false;
  }

  const idx = searchContainers.value.findIndex(
    (entry) =>
      (typeof id === 'string' && id.length > 0 && entry.id === id) ||
      (typeof name === 'string' && name.length > 0 && entry.name === name),
  );

  if (kind === 'removed') {
    if (idx !== -1) {
      searchContainers.value.splice(idx, 1);
    }
    recomputeSidebarCounts();
    return true;
  }

  const entry = buildSidebarContainerEntry(raw);
  if (idx === -1) {
    searchContainers.value.push(entry);
  } else {
    searchContainers.value.splice(idx, 1, entry);
  }
  recomputeSidebarCounts();
  return true;
}

async function refreshSidebarData() {
  sidebarDataLoading.value = true;
  try {
    const containers = await getAllContainers().catch(() => []);
    if (!Array.isArray(containers)) {
      searchContainers.value = [];
      return;
    }
    searchContainers.value = containers.map((container: Record<string, unknown>) =>
      buildSidebarContainerEntry(container),
    );
    recomputeSidebarCounts();
  } catch {
    // Sidebar works without badge data
  } finally {
    sidebarDataLoading.value = false;
  }
}

function scheduleSidebarDataRefresh() {
  clearTimeout(sidebarRefreshDebounceTimer);
  sidebarRefreshDebounceTimer = setTimeout(() => {
    void refreshSidebarData();
  }, 800);
}

function emitUiSseEvent(name: string, detail?: unknown) {
  globalThis.dispatchEvent(new CustomEvent(name, detail !== undefined ? { detail } : undefined));
}

function handleSseEvent(event: string, payload?: unknown) {
  if (event === 'sse:connected') {
    connectivity.markServerReachable();
    connectionLost.value = false;
    stopConnectivityPolling();
    selfUpdateInProgress.value = false;
    selfUpdateOperationId.value = undefined;
    emitUiSseEvent('dd:sse-connected');
    return;
  }
  if (event === 'self-update') {
    selfUpdateInProgress.value = true;
    connectionLost.value = true;
    startConnectivityPolling();
    selfUpdateOperationId.value =
      payload && typeof payload === 'object'
        ? String((payload as Record<string, unknown>).opId || '') || undefined
        : undefined;
    emitUiSseEvent('dd:sse-self-update');
    return;
  }
  if (event === 'scan-started') {
    emitUiSseEvent('dd:sse-scan-started', payload);
    return;
  }
  if (event === 'scan-completed') {
    emitUiSseEvent('dd:sse-scan-completed', payload);
    scheduleSidebarDataRefresh();
    return;
  }
  if (event === 'container-added') {
    emitUiSseEvent('dd:sse-container-added', payload);
    if (!applySidebarContainerPatch(payload, 'added')) {
      scheduleSidebarDataRefresh();
    }
    return;
  }
  if (event === 'container-updated') {
    emitUiSseEvent('dd:sse-container-updated', payload);
    if (!applySidebarContainerPatch(payload, 'updated')) {
      scheduleSidebarDataRefresh();
    }
    return;
  }
  if (event === 'container-removed') {
    emitUiSseEvent('dd:sse-container-removed', payload);
    if (!applySidebarContainerPatch(payload, 'removed')) {
      scheduleSidebarDataRefresh();
    }
    return;
  }
  if (event === 'container-changed') {
    // Legacy bare signal — still fired from sse.ts alongside the granular
    // events for back-compat. The granular branches above already patched the
    // sidebar in place, so do not schedule a redundant full refresh here.
    emitUiSseEvent('dd:sse-container-changed', payload);
    return;
  }
  if (event === 'agent-status-changed') {
    emitUiSseEvent('dd:sse-agent-status-changed');
    return;
  }
  if (event === 'resync-required') {
    const reason =
      payload && typeof payload === 'object'
        ? String((payload as Record<string, unknown>).reason || 'boot-mismatch')
        : 'boot-mismatch';
    emitUiSseEvent('dd:sse-resync-required', { reason });
    return;
  }
  if (event === 'preferences-updated') {
    emitUiSseEvent('dd:sse-preferences-updated', payload);
    return;
  }
  if (event === 'connection-lost') {
    connectivity.markServerUnreachable();
    connectionLost.value = true;
    startConnectivityPolling();
  }
  if (event === 'approval-created') {
    applyApprovalEventPayload(payload);
    emitUiSseEvent('dd:sse-approval-created', payload);
    return;
  }
  if (event === 'approval-decided') {
    applyApprovalEventPayload(payload);
    emitUiSseEvent('dd:sse-approval-decided', payload);
    return;
  }
  if (event === 'approval-resolved') {
    applyApprovalEventPayload(payload);
    emitUiSseEvent('dd:sse-approval-resolved', payload);
  }
}

// The approval SSE payload already carries the post-write pending count (see
// app/approvals/events.ts), so the sidebar badge is a direct set rather than an
// increment/decrement that could drift from the store.
function applyApprovalEventPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object') {
    return;
  }
  const pendingCount = (payload as Record<string, unknown>).pendingCount;
  if (typeof pendingCount !== 'number') {
    return;
  }
  approvalCount.value = pendingCount > 0 ? String(pendingCount) : '';
}

async function refreshApprovalCount() {
  try {
    const summary = await getApprovalSummary();
    approvalCount.value = summary.pending > 0 ? String(summary.pending) : '';
  } catch {
    // Sidebar works without badge data
  }
}

onMounted(async () => {
  globalThis.addEventListener('keydown', handleKeydown);
  globalThis.addEventListener('keydown', handleOverlayEscape, true);
  sseService.connect({
    emit: (event, payload) => handleSseEvent(event, payload),
  });
  // Fetch sidebar badge data and user info
  try {
    const [, , , , user, appInfos] = await Promise.all([
      refreshSidebarData(),
      refreshSearchResources(),
      refreshLegacyInputSummary(),
      refreshApprovalCount(),
      getUser().catch(() => null),
      getAppInfos().catch(() => null),
    ]);
    if (user) currentUser.value = user;
    if (appInfos?.version) {
      appVersion.value = appInfos.version;
      appBuild.value = distinctBuild(appInfos.version, appInfos.build) ?? '';
    }
  } catch {
    // Sidebar works without badge data
  }
});
onUnmounted(() => {
  clearTimeout(sidebarRefreshDebounceTimer);
  globalThis.removeEventListener('keydown', handleKeydown);
  globalThis.removeEventListener('keydown', handleOverlayEscape, true);
  stopConnectivityPolling();
  sseService.disconnect();
});
</script>

<template>
  <div :class="[isDark ? 'dark' : 'light']"
       class="h-dvh flex overflow-clip font-mono"
       :style="{ background: 'var(--dd-bg)' }">

    <!-- Mobile overlay -->
    <div v-if="isMobileMenuOpen && isMobile"
         class="sidebar-overlay fixed inset-0 bg-black/60 z-40"
         @click="isMobileMenuOpen = false" />

    <!-- SIDEBAR -->
    <aside
      :inert="isMobile && !isMobileMenuOpen ? true : undefined"
      :class="[
        'sidebar-transition flex flex-col z-50 h-full',
        isMobile ? 'fixed top-0 start-0' : 'relative',
        isMobile && !isMobileMenuOpen ? '-translate-x-full rtl:translate-x-full' : 'translate-x-0',
        isCollapsed ? 'sidebar-collapsed' : '',
      ]"
      :style="{
        width: isCollapsed ? 'var(--dd-layout-sidebar-collapsed-width)' : 'var(--dd-layout-sidebar-expanded-width)',
        minWidth: isCollapsed ? 'var(--dd-layout-sidebar-collapsed-width)' : 'var(--dd-layout-sidebar-expanded-width)',
        backgroundColor: 'var(--dd-bg-sidebar)',
        overflowX: 'clip',
      }">

      <!-- Logo -->
      <div class="flex items-center h-12 shrink-0 overflow-hidden"
           :class="isCollapsed ? 'justify-center px-1' : 'justify-between px-3'">
        <div class="flex items-center overflow-hidden" :class="isCollapsed ? '' : 'gap-2 shrink-0'">
          <img :src="whaleLogo" alt="Drydock"
               class="h-5 w-auto shrink-0 transition-transform duration-300"
               :style="[isCollapsed ? { transform: 'scaleX(-1)' } : {}, isDark ? { filter: 'invert(1)' } : {}]" />
          <span class="sidebar-label font-bold text-sm tracking-widest dd-text"
                style="letter-spacing: var(--dd-letter-spacing-brand);">DRYDOCK</span>
        </div>
        <AppIconButton v-if="isMobile"
                icon="xmark"
                size="xs"
                variant="muted"
                :tooltip="t('appShell.layout.sidebar.closeMobileMenu')"
                :aria-label="t('appShell.layout.sidebar.closeMobileMenu')"
                @click="isMobileMenuOpen = false"
        />
      </div>

      <!-- Nav groups -->
      <nav :aria-label="t('appShell.layout.search.group.navigation')" class="flex-1 overflow-y-auto overflow-x-hidden pt-1 pb-3 px-2 space-y-4">
        <div v-for="group in sidebarGroups" :key="group.label">
          <div v-if="group.label && !isCollapsed"
               class="px-2 mb-1 text-2xs font-semibold uppercase tracking-wider dd-text-muted">
            {{ group.label }}
          </div>
          <div v-else-if="group.label" class="flex justify-center py-1 w-9 mx-auto">
            <div class="w-1 h-1 rounded-full dd-bg-elevated" />
          </div>

          <AppButton size="none" variant="plain" weight="none" type="button" :aria-label="item.badge ? `${item.label} ${item.badge}` : item.label" :aria-current="sidebarPath === item.route ? 'page' : undefined" v-for="item in group.items" :key="item.route"
               class="nav-item-wrapper block w-full text-start relative mt-0.5"
               @click="navigateTo(item.route)">
            <div
              class="nav-item flex items-center gap-3 dd-rounded cursor-pointer relative py-[var(--dd-space-6)] px-[var(--dd-space-12)]"
              :class="[
                sidebarPath === item.route
                  ? 'bg-drydock-secondary/10 dark:bg-drydock-secondary/15 text-drydock-secondary'
                  : 'dd-text-secondary hover:dd-bg-elevated hover:dd-text',
              ]">
              <AppIcon :name="item.icon" :size="16" class="shrink-0" style="width:20px; text-align:center;" />
              <span class="sidebar-label text-xs-plus font-medium">{{ item.label }}</span>
              <span v-if="item.badge && !isCollapsed"
                    class="sidebar-label ms-auto badge text-2xs"
                    :style="{
                      backgroundColor: item.badgeColor === 'red'
                        ? 'var(--dd-danger-muted)'
                        : 'var(--dd-warning-muted)',
                      color: item.badgeColor === 'red' ? 'var(--dd-danger-badge)' : 'var(--dd-warning-badge)',
                    }">
                {{ item.badge }}
              </span>
            </div>
            <div class="nav-tooltip text-xs font-medium"
                 :style="{
                   backgroundColor: 'var(--dd-bg-card)',
                   color: 'var(--dd-text)',
                   boxShadow: 'var(--dd-shadow-tooltip)',
                 }">
              {{ item.label }}
            </div>
          </AppButton>
        </div>
      </nav>

      <!-- Sidebar search -->
      <div class="shrink-0 pt-3 pb-3" :class="isCollapsed ? 'px-2' : 'px-3'">
        <AppButton size="none" variant="plain" weight="none" :aria-label="t('appShell.layout.sidebar.searchAriaLabel')"
                class="w-full flex items-center dd-rounded text-xs transition-colors dd-bg-card dd-text-secondary hover:dd-bg-elevated hover:dd-text"
                :class="isCollapsed ? 'justify-center py-2.5' : 'gap-2 px-3 py-2'"
                :style="{ border: 'none' }"
                @click="openSearch">
          <AppIcon name="search" :size="12" class="shrink-0" />
          <template v-if="!isCollapsed">
            <span class="sidebar-label">{{ t('appShell.layout.sidebar.searchButton') }}</span>
            <span class="sidebar-label ms-auto flex items-center gap-1">
              <kbd class="px-1.5 py-0.5 dd-rounded-sm text-2xs font-medium dd-text-secondary" style="background: var(--dd-border);">
                <span class="text-3xs">&#8984;</span>K
              </kbd>
              <kbd class="px-1.5 py-0.5 dd-rounded-sm text-2xs font-medium dd-text-secondary" style="background: var(--dd-border);">
                /
              </kbd>
            </span>
          </template>
        </AppButton>
      </div>

      <!-- Sidebar footer -->
      <div class="shrink-0 px-3 py-2.5 flex items-center gap-1"
           :class="isCollapsed ? 'flex-col' : 'flex-row justify-between'">
        <AppIconButton
                icon="info"
                size="xs"
                variant="muted"
                :tooltip="t('appShell.layout.sidebar.aboutTooltip')"
                :aria-label="t('appShell.layout.sidebar.aboutAriaLabel')"
                @click="showAbout = true"
        />
        <AppIconButton v-if="!isMobile"
                :icon="sidebarCollapsed ? 'sidebar-expand' : 'sidebar-collapse'"
                size="xs"
                variant="muted"
                :tooltip="sidebarCollapsed ? t('appShell.layout.sidebar.expandSidebar') : t('appShell.layout.sidebar.collapseSidebar')"
                :aria-label="sidebarCollapsed ? t('appShell.layout.sidebar.expandSidebar') : t('appShell.layout.sidebar.collapseSidebar')"
                @click="sidebarCollapsed = !sidebarCollapsed"
        />
      </div>
    </aside>

    <!-- MAIN AREA -->
    <div class="flex-1 flex flex-col min-w-0 overflow-hidden" :style="{ backgroundColor: 'var(--dd-bg-sidebar)' }">

      <!-- TOP BAR -->
      <header class="workspace-header min-h-12 grid items-center px-1 min-[360px]:px-2 sm:px-4 py-1 shrink-0 gap-1 sm:gap-2"
              :style="{
                backgroundColor: 'var(--dd-bg-sidebar)',
              }">
        <!-- Left: hamburger + breadcrumb -->
        <div class="flex min-w-0 items-center gap-1 min-[360px]:gap-2">
          <AppButton size="none" variant="plain" weight="none" v-if="isMobile" ref="mobileMenuButton"
                  :tooltip="isMobileMenuOpen ? t('appShell.layout.topbar.closeMenu') : t('appShell.layout.topbar.openMenu')"
                  :aria-label="isMobileMenuOpen ? t('appShell.layout.topbar.closeMenu') : t('appShell.layout.topbar.openMenu')"
                  :aria-expanded="String(isMobileMenuOpen)"
                  class="flex flex-col items-center justify-center w-8 h-8 gap-1 rounded-md transition-colors hover:dd-bg-elevated"
                  @click="isMobileMenuOpen = !isMobileMenuOpen">
            <span class="hamburger-line block w-4 h-[2px] rounded-full" style="background: var(--dd-text-muted)" />
            <span class="hamburger-line block w-4 h-[2px] rounded-full" style="background: var(--dd-text-muted)" />
            <span class="hamburger-line block w-4 h-[2px] rounded-full" style="background: var(--dd-text-muted)" />
          </AppButton>

          <nav class="flex min-w-0 items-center gap-1 min-[360px]:gap-2.5 text-xs-plus">
            <AppIcon :name="currentPageIcon" :size="20" class="shrink-0 leading-none dd-text-muted" />
            <component :is="topBarTitleTag" class="font-semibold text-[0.875rem] [overflow-wrap:anywhere] sm:truncate dd-text" data-test="topbar-title">
              {{ currentPageLabel }}
            </component>
            <details v-if="shortcuts.length" ref="shortcutMenu" class="relative shrink-0" @keydown.esc.stop.prevent="closeShortcuts(true)">
              <summary class="flex items-center justify-center w-7 h-[30px] cursor-pointer dd-rounded hover:dd-bg-elevated" :aria-label="t('appShell.layout.nav.shortcuts')">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <circle v-for="x in [3,8,13]" :key="x" :cx="x" cy="8" r="1.5" />
                </svg>
              </summary>
              <div class="fixed start-3 lg:absolute lg:start-0 min-w-40 w-max max-w-[90vw] p-1 dd-rounded-lg shadow-lg dd-text" style="background:var(--dd-bg-card);z-index:var(--z-popover);border:1px solid var(--dd-border)">
                <AppButton size="none" variant="plain" weight="none" v-for="link in shortcuts" :key="link.route" type="button" class="block w-full text-start px-3 py-2 hover:dd-bg-elevated dd-rounded" @click="closeShortcuts(true); navigateTo(link.route)">{{ link.label }}</AppButton>
              </div>
            </details>
            <div id="breadcrumb-actions" class="flex items-center empty:hidden" />
          </nav>
        </div>

        <nav v-if="tabs.length" :aria-label="currentPageLabel" class="workspace-tabs flex flex-wrap gap-1 col-span-2 row-start-2">
          <AppButton size="none" variant="plain" weight="none" v-for="tab in tabs" :key="tab.route" type="button"
            :aria-current="activePath === tab.route ? 'page' : undefined"
            class="px-2 py-1 dd-rounded text-[0.8125rem] font-medium hover:dd-bg-elevated"
            :class="activePath === tab.route ? 'bg-drydock-secondary/10 text-drydock-secondary' : 'dd-text-secondary'"
            @click="navigateTo(tab.route)">
            {{ tab.label }}
            <BuildActivityBadge v-if="tab.route === ROUTES.BUILDS && imageBuildsEnabled" />
          </AppButton>
        </nav>

        <!-- Right: theme, notifications, avatar -->
        <div class="flex items-center min-[360px]:gap-1 sm:gap-2 justify-end">
          <ThemeToggle />

          <NotificationBell />

          <div class="relative user-menu-wrapper">
            <AppButton size="none" variant="plain" weight="none" :tooltip="t('appShell.layout.topbar.userMenu')" :aria-label="t('appShell.layout.topbar.userMenu')"
                    :aria-expanded="String(showUserMenu)"
                    class="flex items-center gap-2 dd-rounded px-1 sm:px-1.5 py-1 transition-colors hover:dd-bg-elevated"
                    @click="toggleUserMenu">
              <div class="w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold"
                   style="background: var(--dd-primary); color: var(--dd-primary-fg);">
                {{ userInitials }}
              </div>
              <AppIcon v-if="!isMobile" name="chevron-down" :size="12" class="dd-text-muted" />
            </AppButton>
            <Transition name="menu-fade">
              <div v-if="showUserMenu"
                   class="py-1 dd-rounded-lg shadow-lg"
                   :style="{ ...userMenuStyle, zIndex: 'var(--z-popover)', backgroundColor: 'var(--dd-bg-card)', border: '1px solid var(--dd-border-strong)', boxShadow: 'var(--dd-shadow-tooltip)' }">
                <div
                  class="px-3 py-1.5 text-2xs font-semibold uppercase tracking-wider dd-text-muted max-w-[220px] truncate"
                  v-tooltip.top="currentUser?.username || currentUser?.displayName || t('appShell.layout.topbar.userFallback')"
                     :style="{ borderBottom: '1px solid var(--dd-border)' }">
                  {{ currentUser?.username || currentUser?.displayName || t('appShell.layout.topbar.userFallback') }}
                </div>
                <div v-if="roleLabel" class="px-3 py-1 text-2xs dd-text-muted" data-testid="user-role-chip">{{ roleLabel }}</div>
                <AppButton size="md" variant="plain" weight="medium" class="w-full text-start flex items-center gap-2 dd-text" @click="showUserMenu = false; router.push({ path: ROUTES.CONFIG, query: { tab: 'profile' } })">
                  <AppIcon name="user" :size="11" class="dd-text-muted" />
                  {{ t('appShell.layout.topbar.profile') }}
                </AppButton>
                <AppButton v-if="showApiKeysMenuItem" size="md" variant="plain" weight="medium" class="w-full text-start flex items-center gap-2 dd-text" data-testid="user-menu-api-keys" @click="showUserMenu = false; router.push({ path: ROUTES.CONFIG, query: { tab: 'apiKeys' } })">
                  <AppIcon name="key" :size="11" class="dd-text-muted" />
                  {{ t('configView.tabs.apiKeys') }}
                </AppButton>
                <div class="my-0.5" :style="{ borderTop: '1px solid var(--dd-border)' }" />
                <AppButton size="md" variant="plain" weight="medium" class="w-full text-start flex items-center gap-2" style="color: var(--dd-danger-text);"
                        @click="handleSignOut">
                  <AppIcon name="sign-out" :size="11" />
                  {{ t('appShell.layout.topbar.signOut') }}
                </AppButton>
              </div>
            </Transition>
          </div>
        </div>
      </header>

      <div
        class="shrink-0 max-h-[35dvh] overflow-y-auto overscroll-contain empty:hidden flex flex-col gap-1 px-3 pb-2 sm:px-5"
        aria-live="polite"
      >
        <OfflineBanner />

        <InstallBanner />

        <AnnouncementBanner
          v-if="scannerBanner.visible.value"
          data-testid="scanner-deprecation-banner"
          tone="info"
          icon="info"
          collapsible
          :title="t('appShell.banners.scannerTitle')"
          :permanent-dismiss-label="t('appShell.banners.dontShowAgain')"
          link-href="https://getdrydock.com/docs/deprecations#bundled-trivy-cosign"
          @dismiss="scannerBanner.dismissForSession"
          @dismiss-permanent="scannerBanner.dismissPermanently">
          {{ t('appShell.banners.scannerBody') }}
        </AnnouncementBanner>

        <AnnouncementBanner
          v-if="showLegacyConfigDeprecationBanner"
          data-testid="legacy-config-deprecation-banner"
          :title="legacyConfigBannerTitle"
          :permanent-dismiss-label="t('appShell.banners.dontShowAgain')"
          link-href="https://getdrydock.com/docs/deprecations#legacy-trigger-prefix"
          :link-label="t('appShell.announcementBanner.defaultLinkLabel')"
          collapsible
          @dismiss="legacyConfigDeprecationBanner.dismissForSession"
          @dismiss-permanent="legacyConfigDeprecationBanner.dismissPermanently">
          <i18n-t keypath="appShell.banners.legacyConfigBody" tag="span">
            <template #triggerEnv><code class="px-1 py-0.5 dd-rounded-sm" :style="{ backgroundColor: 'var(--dd-bg)', color: 'var(--dd-warning-text)' }">DD_TRIGGER_*</code></template>
            <template #actionEnv><code class="px-1 py-0.5 dd-rounded-sm" :style="{ backgroundColor: 'var(--dd-bg)', color: 'var(--dd-warning-text)' }">DD_ACTION_*</code></template>
            <template #notificationEnv><code class="px-1 py-0.5 dd-rounded-sm" :style="{ backgroundColor: 'var(--dd-bg)', color: 'var(--dd-warning-text)' }">DD_NOTIFICATION_*</code></template>
            <template #triggerLabel><code class="px-1 py-0.5 dd-rounded-sm" :style="{ backgroundColor: 'var(--dd-bg)', color: 'var(--dd-warning-text)' }">dd.trigger.*</code></template>
            <template #actionLabel><code class="px-1 py-0.5 dd-rounded-sm" :style="{ backgroundColor: 'var(--dd-bg)', color: 'var(--dd-warning-text)' }">dd.action.*</code></template>
            <template #notificationLabel><code class="px-1 py-0.5 dd-rounded-sm" :style="{ backgroundColor: 'var(--dd-bg)', color: 'var(--dd-warning-text)' }">dd.notification.*</code></template>
          </i18n-t>
          <span v-if="legacyEnvKeysPreview" class="block mt-1 [overflow-wrap:anywhere]">
            {{ t('appShell.banners.envKeysLabel', { count: legacyInputSummary?.env.keys.length, keys: legacyEnvKeysPreview }) }}
          </span>
          <span v-if="legacyLabelKeysPreview" class="block mt-1 [overflow-wrap:anywhere]">
            {{ t('appShell.banners.labelKeysLabel', { count: legacyInputSummary?.label.keys.length, keys: legacyLabelKeysPreview }) }}
          </span>
        </AnnouncementBanner>

        <AnnouncementBanner
          v-if="showLegacyApiPathDeprecationBanner"
          data-testid="legacy-api-path-deprecation-banner"
          :title="legacyApiPathBannerTitle"
          :permanent-dismiss-label="t('appShell.banners.dontShowAgain')"
          link-href="https://getdrydock.com/docs/deprecations#unversioned-api-paths"
          :link-label="t('appShell.announcementBanner.defaultLinkLabel')"
          collapsible
          @dismiss="legacyApiPathDeprecationBanner.dismissForSession"
          @dismiss-permanent="legacyApiPathDeprecationBanner.dismissPermanently">
          <i18n-t keypath="appShell.banners.legacyApiBody" tag="span">
            <template #oldPrefix><code class="px-1 py-0.5 dd-rounded-sm" :style="{ backgroundColor: 'var(--dd-bg)', color: 'var(--dd-warning-text)' }">/api/*</code></template>
            <template #statusCode><code class="px-1 py-0.5 dd-rounded-sm" :style="{ backgroundColor: 'var(--dd-bg)', color: 'var(--dd-warning-text)' }">410</code></template>
            <template #v1Prefix><code class="px-1 py-0.5 dd-rounded-sm" :style="{ backgroundColor: 'var(--dd-bg)', color: 'var(--dd-warning-text)' }">/api/v1/*</code></template>
            <template #compatFlag><code class="px-1 py-0.5 dd-rounded-sm" :style="{ backgroundColor: 'var(--dd-bg)', color: 'var(--dd-warning-text)' }">DD_COMPAT_WUDCARD=true</code></template>
          </i18n-t>
          <template v-if="legacyApiCallerLines.length > 0">
            <span
              v-for="line in legacyApiCallerLines"
              :key="line"
              data-testid="legacy-api-path-caller"
              class="block mt-1 [overflow-wrap:anywhere]">
              {{ line }}
            </span>
            <span class="block mt-1">{{ t('appShell.banners.apiCallerLogHint') }}</span>
          </template>
        </AnnouncementBanner>

        <AnnouncementBanner
          v-if="showCurlHealthcheckDeprecationBanner"
          data-testid="curl-healthcheck-deprecation-banner"
          :title="t('appShell.banners.curlHealthcheckTitle')"
          :permanent-dismiss-label="t('appShell.banners.dontShowAgain')"
          link-href="https://getdrydock.com/docs/deprecations#curl-healthcheck-override"
          :link-label="t('appShell.announcementBanner.defaultLinkLabel')"
          collapsible
          @dismiss="curlHealthcheckDeprecationBanner.dismissForSession"
          @dismiss-permanent="curlHealthcheckDeprecationBanner.dismissPermanently">
          <i18n-t keypath="appShell.banners.curlHealthcheckBody" tag="span">
            <template #bin><code class="px-1 py-0.5 dd-rounded-sm" :style="{ backgroundColor: 'var(--dd-bg)', color: 'var(--dd-warning-text)' }">/bin/healthcheck</code></template>
          </i18n-t>
          <span v-if="curlHealthcheckOverrideSummary?.commandPreview" class="block mt-1 [overflow-wrap:anywhere]">
            {{ t('appShell.banners.healthcheckCommandLabel', { command: curlHealthcheckOverrideSummary.commandPreview }) }}
          </span>
        </AnnouncementBanner>
      </div>

      <!-- MAIN CONTENT -->
      <main class="flex-1 min-h-0 overflow-clip flex flex-col ps-4 pe-2 py-4 sm:ps-6 sm:pe-[9px] sm:py-6"
            :data-route-name="String(route.name ?? '')"
            :style="{ backgroundColor: 'var(--dd-bg)', borderTopLeftRadius: 'var(--dd-radius-lg)' }">
        <router-view />
      </main>

    </div>

    <!-- About Modal -->
    <Teleport to="body">
      <div v-if="showAbout"
           class="fixed inset-0 z-overlay bg-black/50 backdrop-blur-sm"
           @pointerdown.self="showAbout = false">
        <div class="flex items-start justify-center pt-[20vh] min-h-full px-4"
             @pointerdown.self="showAbout = false">
          <div ref="aboutDialog"
               role="dialog"
               tabindex="-1"
               aria-modal="true"
               aria-labelledby="about-dialog-title"
               class="relative w-full max-w-[var(--dd-layout-about-max-width)] dd-rounded-lg overflow-hidden shadow-2xl"
               :style="{ backgroundColor: 'var(--dd-bg-card)', border: '1px solid var(--dd-border-strong)' }">
            <AppIconButton
                    icon="xmark"
                    size="xs"
                    variant="muted"
                    :tooltip="t('appShell.layout.about.close')"
                    :aria-label="t('appShell.layout.about.close')"
                    class="absolute top-3 end-3 z-10"
                    @click="showAbout = false"
            />
            <div class="flex flex-col items-center pt-6 pb-4 px-6">
              <div class="-mx-6 w-[calc(100%+3rem)] h-12 mb-3 relative pointer-events-none">
                <img :src="whaleLogo" alt="Drydock" class="h-10 w-[65px] absolute top-1 about-swim"
                     :style="isDark ? { filter: 'invert(1)' } : {}" />
              </div>
              <h2 id="about-dialog-title" class="text-base font-bold dd-text">{{ t('appShell.layout.about.title') }}</h2>
              <span class="text-2xs-plus dd-text-muted mt-0.5">{{ t('appShell.layout.about.subtitle') }}</span>
              <span v-if="appVersion" class="badge text-2xs font-semibold mt-2 dd-bg-elevated dd-text-secondary">v{{ appVersion }}</span>
              <span v-if="appBuild" class="text-2xs font-mono dd-text-muted mt-1">{{ t('appShell.layout.about.build') }} <span dir="ltr">{{ appBuild }}</span></span>
            </div>
            <div class="px-6 pb-5 flex flex-col gap-2"
                 :style="{ borderTop: '1px solid var(--dd-border)' }">
              <div class="pt-3 flex flex-col gap-1.5">
                <a href="https://getdrydock.com" target="_blank" rel="noopener"
                   class="flex items-center gap-2.5 px-3 py-2 dd-rounded text-xs font-medium transition-colors dd-text-secondary hover:dd-text hover:dd-bg-elevated no-underline">
                  <AppIcon name="book" :size="12" class="dd-text-muted" />
                  {{ t('appShell.layout.about.documentation') }}
                </a>
                <a href="https://github.com/CodesWhat/drydock" target="_blank" rel="noopener"
                   class="flex items-center gap-2.5 px-3 py-2 dd-rounded text-xs font-medium transition-colors dd-text-secondary hover:dd-text hover:dd-bg-elevated no-underline">
                  <AppIcon name="github" :size="12" class="dd-text-muted" />
                  {{ t('appShell.layout.about.github') }}
                </a>
                <a href="https://github.com/CodesWhat/drydock/blob/main/CHANGELOG.md" target="_blank" rel="noopener"
                   class="flex items-center gap-2.5 px-3 py-2 dd-rounded text-xs font-medium transition-colors dd-text-secondary hover:dd-text hover:dd-bg-elevated no-underline">
                  <AppIcon name="recent-updates" :size="12" class="dd-text-muted" />
                  {{ t('appShell.layout.about.changelog') }}
                </a>
                <a href="https://github.com/CodesWhat/drydock" target="_blank" rel="noopener noreferrer"
                   data-test="about-star-link"
                   class="flex items-center gap-2.5 px-3 py-2 dd-rounded text-xs font-medium transition-colors dd-text-secondary hover:dd-text hover:dd-bg-elevated no-underline">
                  <AppIcon name="github" :size="12" class="dd-text-muted" />
                  {{ t('appShell.layout.about.starPrompt') }}
                </a>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- Search Modal -->
    <Teleport to="body">
      <div v-if="showSearch"
           class="fixed inset-0 z-overlay bg-black/50 backdrop-blur-sm"
           @pointerdown.self="showSearch = false">
        <div class="flex items-start justify-center pt-2 sm:pt-[12dvh] h-dvh px-2 sm:px-4"
             @pointerdown.self="showSearch = false">
          <div role="dialog"
               aria-modal="true"
               :aria-label="t('appShell.layout.search.ariaLabel')"
               class="relative flex flex-col max-h-[calc(100dvh-1rem)] sm:max-h-[85dvh] w-full max-w-[var(--dd-layout-search-max-width)] dd-rounded-lg overflow-hidden shadow-2xl"
               :style="{ backgroundColor: 'var(--dd-bg-card)', border: '1px solid var(--dd-border-strong)' }">
            <div class="flex items-center gap-3 px-4 py-3"
                 :style="{ borderBottom: '1px solid var(--dd-border)' }">
              <AppIcon name="search" :size="14" class="dd-text-muted" />
              <input ref="searchInput" v-model="searchQuery"
                     type="text"
                     :aria-label="t('appShell.layout.search.ariaLabel')"
                     :placeholder="t('appShell.layout.search.placeholder')"
                     class="min-w-0 flex-1 bg-transparent text-sm dd-text font-mono outline-none placeholder:dd-text-muted"
                     @keydown.escape="showSearch = false"
                     @keydown="handleSearchInputKeydown" />
              <span v-if="scopePrefixLabel"
                    class="px-1.5 py-0.5 text-2xs uppercase tracking-wide font-semibold dd-rounded-sm dd-bg-elevated dd-text-secondary">
                {{ scopePrefixLabel }}
              </span>
              <kbd class="px-1.5 py-0.5 dd-rounded-sm text-2xs font-medium dd-bg-elevated dd-text-muted">ESC</kbd>
            </div>
            <div class="px-3 py-2 flex flex-wrap items-center gap-1.5"
                 :style="{ borderBottom: '1px solid var(--dd-border)' }">
              <AppButton size="none" variant="plain" weight="none"
                v-for="scopeOption in SEARCH_SCOPE_OPTIONS"
                :key="scopeOption.id"
                class="inline-flex items-center gap-1 px-2 py-1 text-2xs uppercase tracking-wide font-semibold border dd-rounded transition-colors"
                :aria-pressed="String(scopeOption.id === effectiveSearchScope)"
                :style="searchScopeChipStyles(scopeOption.id, scopeOption.id === effectiveSearchScope)"
                @click="applySearchScope(scopeOption.id)">
                {{ scopeOption.label }}
                <span class="text-3xs">{{ searchScopeCounts[scopeOption.id] }}</span>
              </AppButton>
              <span class="ms-auto text-2xs dd-text-muted">
                {{ t('appShell.layout.search.shown', { count: searchResults.length }) }}
              </span>
            </div>
            <div class="min-h-0 max-h-[360px] overflow-y-auto py-1">
              <template v-for="(group, groupIndex) in groupedSearchResults" :key="group.id">
                <div class="px-4 py-1.5 text-2xs font-bold uppercase tracking-[var(--dd-letter-spacing-section)] dd-text-muted"
                     :style="groupIndex > 0 ? { borderTop: '1px solid var(--dd-border)' } : {}">
                  {{ group.label }}
                </div>
                <AppButton size="none" variant="plain" weight="none"
                  v-for="result in group.items"
                  :key="result.id"
                  class="w-full px-4 py-2.5 text-start flex items-center gap-3 transition-colors"
                  :class="isSearchResultActive(result.id) ? 'dd-bg-elevated' : 'hover:dd-bg-elevated'"
                  @mouseenter="setActiveSearchResult(result.id)"
                  @click="selectSearchResult(result)">
                  <div class="w-7 h-7 dd-rounded flex items-center justify-center shrink-0"
                       :style="{ backgroundColor: 'var(--dd-bg-elevated)' }">
                    <ContainerIcon
                      v-if="result.kind === 'container' && result.containerIcon"
                      :icon="result.containerIcon"
                      :size="16" />
                    <AppIcon v-else :name="result.icon" :size="13" class="dd-text-muted" />
                  </div>
                  <div class="min-w-0 flex-1">
                    <div class="text-xs font-semibold truncate dd-text">{{ result.title }}</div>
                    <div class="text-2xs truncate dd-text-muted">{{ result.subtitle }}</div>
                  </div>
                  <AppIcon name="chevron-right" :size="11" class="dd-text-muted shrink-0 rtl:-scale-x-100" />
                </AppButton>
              </template>
              <div v-if="searchResults.length === 0"
                   class="px-4 py-6 text-center text-xs dd-text-muted">
                <span v-if="sidebarDataLoading || searchResourcesLoading">{{ t('appShell.layout.search.refreshing') }}</span>
                <span v-else-if="parsedSearchQuery.text">{{ t('appShell.layout.search.noMatches', { query: parsedSearchQuery.text }) }}</span>
                <span v-else>{{ t('appShell.layout.search.hint') }}</span>
              </div>
            </div>
            <div class="px-4 py-2.5 flex items-center justify-between text-2xs dd-text-muted"
                 :style="{ borderTop: '1px solid var(--dd-border)' }">
              <span>
                <span v-if="scopePrefixLabel">{{ t('appShell.layout.search.prefixScopeHint') }}</span>
                <span v-else>
                  {{ t('appShell.layout.search.typeHint') }}
                  <kbd class="px-1 py-0.5 dd-rounded-sm dd-bg-elevated">/</kbd>{{ t('appShell.layout.search.slashComma') }}
                  <kbd class="px-1 py-0.5 dd-rounded-sm dd-bg-elevated">@</kbd>{{ t('appShell.layout.search.atOrConnector') }}
                  <kbd class="px-1 py-0.5 dd-rounded-sm dd-bg-elevated">#</kbd>{{ t('appShell.layout.search.hashSemicolon') }}
                </span>
                <kbd class="px-1 py-0.5 dd-rounded-sm dd-bg-elevated">Tab</kbd>
                <span>{{ t('appShell.layout.search.useTab') }}</span>
              </span>
              <span>
                <kbd class="px-1 py-0.5 dd-rounded-sm dd-bg-elevated">↑↓</kbd> {{ t('appShell.layout.search.moveHint') }}
                ·
                <kbd class="px-1 py-0.5 dd-rounded-sm dd-bg-elevated">Enter</kbd> {{ t('appShell.layout.search.openHint') }}
              </span>
            </div>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- Connection Lost Overlay -->
    <Teleport to="body">
      <Transition name="menu-fade">
        <div v-if="connectionLost && selfUpdateInProgress"
             class="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center"
             style="z-index: var(--z-modal, 200)">
          <div class="w-full max-w-[var(--dd-layout-overlay-max-width)] mx-4 dd-rounded-lg overflow-hidden shadow-2xl text-center"
               :style="{ backgroundColor: 'var(--dd-bg-card)', border: '1px solid var(--dd-border-strong)' }">
            <div class="flex flex-col items-center px-6 py-8 gap-3">
              <div class="disconnect-bounce h-10 mb-1">
                <img :src="whaleLogo" alt="" class="h-10 w-auto"
                     :style="[{ transform: 'rotate(180deg) scaleX(-1)' }, isDark ? { filter: 'invert(1)' } : {}]" />
              </div>
              <h2 class="text-sm font-bold dd-text">{{ connectionOverlayTitle }}</h2>
              <p class="text-2xs-plus dd-text-muted leading-relaxed">
                {{ connectionOverlayMessage }}
              </p>
              <div class="flex items-center gap-2 mt-1">
                <AppIcon name="spinner" :size="12" class="dd-spin dd-text-muted" />
                <span class="text-2xs dd-text-muted">{{ connectionOverlayStatus }}</span>
              </div>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
@keyframes swim {
  0% { left: 0; transform: scaleX(-1); }
  45% { left: calc(100% - 65px); transform: scaleX(-1); }
  50% { left: calc(100% - 65px); transform: scaleX(1); }
  95% { left: 0; transform: scaleX(1); }
  100% { left: 0; transform: scaleX(-1); }
}
.about-swim {
  animation: swim var(--dd-duration-decorative) ease-in-out infinite;
}
.disconnect-bounce {
  animation: disconnect-bounce var(--dd-duration-pulse) ease-in-out infinite;
}
@keyframes disconnect-bounce {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(var(--dd-motion-bounce-y)); }
}
</style>

<style scoped>
.workspace-header {grid-template-columns: minmax(0,1fr) auto;}
@media (min-width: 72rem) {
  .workspace-header:has(.workspace-tabs) {grid-template-columns:auto minmax(0,1fr) auto;}
  .workspace-tabs {grid-column:2;grid-row:1;border-inline-start:1px solid var(--dd-border);padding-inline-start:0.5rem;}
}
</style>
