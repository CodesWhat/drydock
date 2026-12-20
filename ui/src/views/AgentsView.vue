<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { formatAbsoluteTime } from '../utils/audit-helpers';
import { ROUTES } from '../router/routes';
import AgentEdgeKeysPanel from '../components/agents/AgentEdgeKeysPanel.vue';
import AgentEnrollmentCodesPanel from '../components/agents/AgentEnrollmentCodesPanel.vue';
import AgentDetailConfigTab from '../components/agents/AgentDetailConfigTab.vue';
import AgentDetailLogsTab from '../components/agents/AgentDetailLogsTab.vue';
import AgentDetailOverviewTab from '../components/agents/AgentDetailOverviewTab.vue';
import AppBadge from '../components/AppBadge.vue';
import AppTabBar from '../components/AppTabBar.vue';
import DataSortControl from '../components/DataSortControl.vue';
import DataTableColumnPicker from '../components/DataTableColumnPicker.vue';
import StatusDot from '../components/StatusDot.vue';
import { useBreakpoints } from '../composables/useBreakpoints';
import { useSearchFromQuery } from '../composables/useSearchFromQuery';
import { type PickerColumn, useViewColumnVisibility } from '../composables/useViewColumnVisibility';
import { preferences } from '../preferences/store';
import { usePreference } from '../preferences/usePreference';
import { useViewMode } from '../preferences/useViewMode';
import { getAgents } from '../services/agent';
import { getLogEntries } from '../services/log';
import { getAllTriggers } from '../services/trigger';
import { getAllWatchers } from '../services/watcher';
import type { ApiAgent, ApiAgentLogEntry, ApiComponent } from '../types/api';
import { distinctBuild } from '../utils/build-identity';
import { errorMessage } from '../utils/error';

interface Agent {
  id: string;
  name: string;
  host: string;
  status: 'connected' | 'disconnected';
  os?: string;
  arch?: string;
  cpus?: number;
  memoryGb?: number;
  containers: { total: number; running: number; stopped: number };
  images?: number;
  lastSeen?: string;
  version?: string;
  build?: string;
  hookLabelsTrusted: boolean;
  portwing: boolean;
  audiencePin?: { agentId: string; source: 'pin' | 'config' };
  authFailure?: { reason: string; message: string; at: string };
  uptime?: string;
  logLevel?: string;
  pollInterval?: string;
  watchers: string[];
  triggers: string[];
}

interface AgentLog {
  displayTimestamp: string;
  level: 'info' | 'warn' | 'error' | 'debug';
  component: string;
  message: string;
}

const { t } = useI18n();
// Accepted duplication (DR-94): this view collapses on the window width via `windowNarrow` rather
// than the DataTable width-based card mode the containers table uses. Moving it to the shared
// card mode is a layout rewrite, not a touch-target fix, and is deferred.
const { isMobile, windowNarrow: isCompact } = useBreakpoints();
const router = useRouter();
let activeAgentStatusListener: EventListener | null = null;

const showEdgeKeys = ref(false);
const loading = ref(true);
const error = ref<string | null>(null);
const agentsData = ref<Agent[]>([]);
const agentLogsCache = ref<Record<string, AgentLog[]>>({});
const agentLogsLoading = ref(false);
const agentLogsError = ref('');
const agentLogLevelFilter = ref('all');
const agentLogTail = ref(100);
const agentLogComponent = ref('');
const agentLogsLastFetched = ref('');

function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '';
  }
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${Math.max(minutes, 1)}m`;
}

function getAgentLogs(agentId: string): AgentLog[] {
  return agentLogsCache.value[agentId] ?? [];
}

function agentStatusLabel(status: string): string {
  if (status === 'connected') return t('agentsView.list.status.connected');
  return t('agentsView.list.status.disconnected');
}

function formatLastFetched(iso: string): string {
  if (!iso) {
    return t('agentsView.detail.fields.never');
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return t('agentsView.detail.fields.never');
  }
  return date.toLocaleTimeString();
}

function normalizeAgentKey(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

function mapComponentNamesByAgent(components: ApiComponent[]): Record<string, string[]> {
  const mapped: Record<string, string[]> = {};
  for (const component of components) {
    const agentKey = normalizeAgentKey(component?.agent);
    if (!agentKey) continue;
    const label =
      typeof component?.type === 'string' && typeof component?.name === 'string'
        ? `${component.type}.${component.name}`
        : component?.id;
    if (typeof label !== 'string' || label.length === 0) continue;
    if (!mapped[agentKey]) {
      mapped[agentKey] = [];
    }
    mapped[agentKey].push(label);
  }

  for (const labels of Object.values(mapped)) {
    labels.sort((left, right) => left.localeCompare(right));
  }
  return mapped;
}

async function fetchAgents() {
  loading.value = true;
  error.value = null;
  try {
    const [rawAgents, rawWatchers, rawTriggers] = await Promise.all([
      getAgents(),
      getAllWatchers().catch(() => []),
      getAllTriggers().catch(() => []),
    ]);
    const watchersByAgent = mapComponentNamesByAgent(Array.isArray(rawWatchers) ? rawWatchers : []);
    const triggersByAgent = mapComponentNamesByAgent(Array.isArray(rawTriggers) ? rawTriggers : []);

    agentsData.value = rawAgents.map((a: ApiAgent) => ({
      id: a.name,
      name: a.name,
      host: `${a.host}${a.port ? `:${a.port}` : ''}`,
      status: a.connected ? 'connected' : 'disconnected',
      os: typeof a.os === 'string' ? a.os : undefined,
      arch: typeof a.arch === 'string' ? a.arch : undefined,
      cpus: Number.isFinite(a.cpus) ? Number(a.cpus) : undefined,
      memoryGb: Number.isFinite(a.memoryGb) ? Number(a.memoryGb) : undefined,
      containers:
        a.containers &&
        Number.isFinite(a.containers.total) &&
        Number.isFinite(a.containers.running) &&
        Number.isFinite(a.containers.stopped)
          ? {
              total: Number(a.containers.total),
              running: Number(a.containers.running),
              stopped: Number(a.containers.stopped),
            }
          : { total: 0, running: 0, stopped: 0 },
      images: Number.isFinite(a.images) ? Number(a.images) : undefined,
      lastSeen:
        typeof a.lastSeen === 'string'
          ? a.lastSeen
          : a.connected
            ? undefined
            : t('agentsView.detail.fields.never'),
      version: typeof a.version === 'string' ? a.version : undefined,
      build: distinctBuild(a.version, a.build),
      hookLabelsTrusted: a.warnings?.includes('hook-labels-trusted') ?? false,
      portwing: a.portwing === true,
      audiencePin: a.audiencePin,
      authFailure: a.authFailure,
      uptime: Number.isFinite(a.uptimeSeconds) ? formatUptime(Number(a.uptimeSeconds)) : undefined,
      logLevel: typeof a.logLevel === 'string' ? a.logLevel : undefined,
      pollInterval: typeof a.pollInterval === 'string' ? a.pollInterval : undefined,
      watchers: watchersByAgent[normalizeAgentKey(a.name)] ?? [],
      triggers: triggersByAgent[normalizeAgentKey(a.name)] ?? [],
    }));

    if (selectedAgent.value) {
      const refreshedSelectedAgent = agentsData.value.find(
        (agent) => agent.id === selectedAgent.value?.id,
      );
      if (refreshedSelectedAgent) {
        selectedAgent.value = refreshedSelectedAgent;
      } else {
        closeAgentPanel();
      }
    }
  } catch (e: unknown) {
    error.value = errorMessage(e, t('agentsView.list.loadError'));
  } finally {
    loading.value = false;
  }
}

async function fetchAgentLogs(
  agentName: string,
  options: { level?: string; component?: string; tail?: number; silent?: boolean } = {},
) {
  if (!options.silent) {
    agentLogsLoading.value = true;
    agentLogsError.value = '';
  }
  try {
    const level = options.level ?? agentLogLevelFilter.value;
    const component = options.component ?? (agentLogComponent.value.trim() || undefined);
    const tail = options.tail ?? agentLogTail.value;
    const entries = await getLogEntries({
      agent: agentName,
      level: level && level !== 'all' ? level : undefined,
      component,
      tail,
    });
    agentLogsCache.value[agentName] = (entries ?? []).map((e: ApiAgentLogEntry) => ({
      displayTimestamp: e.displayTimestamp ?? '-',
      level: e.level ?? 'info',
      component: e.component ?? '',
      message: e.msg ?? e.message ?? '',
    }));
    if (!options.silent) {
      agentLogsLastFetched.value = new Date().toISOString();
    }
  } catch (e: unknown) {
    void errorMessage(e, t('agentsView.detail.logs.loadError'));
    if (!options.silent) {
      agentLogsError.value = t('agentsView.detail.logs.loadError');
    }
  } finally {
    if (!options.silent) {
      agentLogsLoading.value = false;
    }
  }
}

function handleAgentStatusChanged() {
  void fetchAgents();
}

const agentStatusChangedListener = handleAgentStatusChanged as EventListener;

onMounted(() => {
  if (activeAgentStatusListener) {
    globalThis.removeEventListener('dd:sse-agent-status-changed', activeAgentStatusListener);
    globalThis.removeEventListener('dd:sse-connected', activeAgentStatusListener);
    globalThis.removeEventListener('dd:sse-resync-required', activeAgentStatusListener);
  }
  activeAgentStatusListener = agentStatusChangedListener;
  globalThis.addEventListener('dd:sse-agent-status-changed', agentStatusChangedListener);
  globalThis.addEventListener('dd:sse-connected', agentStatusChangedListener);
  globalThis.addEventListener('dd:sse-resync-required', agentStatusChangedListener);
  void fetchAgents();
});

onUnmounted(() => {
  globalThis.removeEventListener('dd:sse-agent-status-changed', agentStatusChangedListener);
  globalThis.removeEventListener('dd:sse-connected', agentStatusChangedListener);
  globalThis.removeEventListener('dd:sse-resync-required', agentStatusChangedListener);
  if (activeAgentStatusListener === agentStatusChangedListener) {
    activeAgentStatusListener = null;
  }
});

// -- Search filter --
const searchQuery = ref('');
const showFilters = ref(false);
const agentViewMode = useViewMode('agents');
const agentDensity = usePreference(
  () => preferences.views.agents.density,
  (value) => {
    preferences.views.agents.density = value;
  },
);
// Set by DataTable's measured-width reflow (< 640px): hides the table/cards toggle when the
// width has already forced cards, so the switcher isn't a dead control at that size.
const cardReflowForced = ref(false);
const activeFilterCount = computed(() => (searchQuery.value ? 1 : 0));

useSearchFromQuery(searchQuery);

const filteredAgents = computed(() => {
  if (!searchQuery.value) return agentsData.value;
  const q = searchQuery.value.toLowerCase();
  return agentsData.value.filter((item) => item.name.toLowerCase().includes(q));
});

// -- Sorting --
const agentSortKey = usePreference(
  () => preferences.views.agents.sortKey,
  (v) => {
    preferences.views.agents.sortKey = v;
  },
);
const agentSortAsc = usePreference(
  () => preferences.views.agents.sortAsc,
  (v) => {
    preferences.views.agents.sortAsc = v;
  },
);

const sortedAgents = computed(() => {
  const list = [...filteredAgents.value];
  const key = agentSortKey.value;
  const asc = agentSortAsc.value;
  list.sort((a, b) => {
    const av = String((a as Record<string, unknown>)[key] ?? '');
    const bv = String((b as Record<string, unknown>)[key] ?? '');
    const cmp = av.localeCompare(bv);
    return asc ? cmp : -cmp;
  });
  return list;
});

// -- Column visibility --
const agentAllColumns = computed(() => [
  {
    key: 'name',
    label: t('agentsView.list.columns.name'),
    align: 'text-left',
    size: 260,
    minSize: 200,
    maxSize: 520,
    flex: 1,
    sortable: true,
    required: true,
  },
  {
    key: 'status',
    label: t('agentsView.list.columns.status'),
    size: 120,
    minSize: 96,
    maxSize: 150,
    sortable: true,
    required: false,
    cardPriority: 5,
  },
  {
    key: 'containers',
    label: t('agentsView.list.columns.containers'),
    size: 130,
    minSize: 112,
    maxSize: 160,
    sortable: true,
    required: false,
  },
  {
    key: 'os',
    label: t('agentsView.list.columns.os'),
    size: 120,
    minSize: 96,
    maxSize: 180,
    sortable: true,
    required: false,
    cardPriority: -1,
  },
  {
    key: 'version',
    label: t('agentsView.list.columns.version'),
    size: 120,
    minSize: 96,
    maxSize: 160,
    sortable: true,
    required: false,
  },
  {
    key: 'lastSeen',
    label: t('agentsView.list.columns.lastSeen'),
    align: 'text-right',
    size: 140,
    minSize: 116,
    maxSize: 190,
    sortable: true,
    required: false,
  },
]);

const pickerColumns = computed<PickerColumn[]>(() =>
  agentAllColumns.value.map((column) => ({
    key: column.key,
    label: column.label,
    required: 'required' in column ? column.required : undefined,
  })),
);

// Cards are showing when the user toggled to them OR the width forced the reflow.
const inCardMode = computed(() => cardReflowForced.value || agentViewMode.value === 'cards');

// Card-mode sort options, hoisted into the filter bar (table mode sorts via headers).
// (No icon-only columns exist in this view's column set, unlike containers'.)
const sortableColumns = computed(() =>
  agentAllColumns.value
    .filter((column) => column.sortable)
    .map((column) => ({ key: column.key, label: column.label })),
);

const {
  hiddenColumnKeys: pickerHiddenColumnKeys,
  toggleColumn,
  resetColumns,
} = useViewColumnVisibility('agents', pickerColumns);

/**
 * Compact mode (< 1024px) used to swap the active column set down to just the required
 * columns. Now `agentAllColumns` always returns the full 6-column set (so card mode can
 * surface the `status` cardPriority annotation on mobile), and the non-required columns are
 * force-hidden here instead — the union of the picker's hidden set with every non-required
 * column key. The picker itself is hidden in compact mode (see template) so a user can never
 * toggle back on a column this override is about to re-hide anyway.
 */
const hiddenColumnKeys = computed(() =>
  isCompact.value
    ? [
        ...new Set([
          ...pickerHiddenColumnKeys.value,
          ...agentAllColumns.value.filter((c) => !c.required).map((c) => c.key),
        ]),
      ]
    : pickerHiddenColumnKeys.value,
);

// -- Detail panel --
const selectedAgent = ref<Agent | null>(null);
const agentPanelOpen = ref(false);
const agentDetailTab = ref('overview');

// Portwing agents have no Drydock log route, so their detail panel has no Logs tab.
const agentDetailTabs = computed(() => [
  { id: 'overview', label: t('agentsView.detail.tabs.overview'), icon: 'info' },
  ...(selectedAgent.value?.portwing
    ? []
    : [{ id: 'logs', label: t('agentsView.detail.tabs.logs'), icon: 'logs' }]),
  { id: 'config', label: t('agentsView.detail.tabs.config'), icon: 'config' },
]);

function selectAgent(agent: Agent) {
  selectedAgent.value = agent;
  agentDetailTab.value = 'overview';
  agentPanelOpen.value = true;
}

function closeAgentPanel() {
  agentPanelOpen.value = false;
  selectedAgent.value = null;
}

function refreshSelectedAgentLogs() {
  if (!selectedAgent.value) return;
  void fetchAgentLogs(selectedAgent.value.name);
}

function resetAgentLogFilters() {
  agentLogLevelFilter.value = 'all';
  agentLogTail.value = 100;
  agentLogComponent.value = '';
  refreshSelectedAgentLogs();
}

watch(
  () => [agentDetailTab.value, selectedAgent.value?.name] as const,
  ([tab, agentName]) => {
    if (tab !== 'logs' || !agentName) return;
    if (getAgentLogs(agentName).length === 0 && !agentLogsLoading.value) {
      void fetchAgentLogs(agentName);
    }
  },
);

type AgentDetailField = {
  label: string;
  value: string | number;
  muted?: boolean;
};

function getResourceFields(agent: Agent): AgentDetailField[] {
  const fields: AgentDetailField[] = [];
  if (Number.isFinite(agent.cpus)) {
    fields.push({ label: t('agentsView.detail.fields.cpus'), value: Number(agent.cpus) });
  }
  if (Number.isFinite(agent.memoryGb)) {
    fields.push({
      label: t('agentsView.detail.fields.memory'),
      value: `${Number(agent.memoryGb)} GB`,
    });
  }
  if (Number.isFinite(agent.images)) {
    fields.push({ label: t('agentsView.detail.fields.images'), value: Number(agent.images) });
  }
  if (agent.uptime) {
    fields.push({ label: t('agentsView.detail.fields.uptime'), value: agent.uptime });
  }
  return fields;
}

function getSystemFields(agent: Agent): AgentDetailField[] {
  const fields: AgentDetailField[] = [];
  if (agent.os) {
    fields.push({ label: t('agentsView.detail.fields.os'), value: agent.os });
  }
  if (agent.arch) {
    fields.push({ label: t('agentsView.detail.fields.architecture'), value: agent.arch });
  }
  if (agent.version) {
    fields.push({ label: t('agentsView.detail.fields.agent'), value: `v${agent.version}` });
  }
  return fields;
}

function getConfigFields(agent: Agent): AgentDetailField[] {
  const fields: AgentDetailField[] = [
    { label: t('agentsView.detail.fields.host'), value: agent.host },
  ];
  if (agent.version) {
    fields.push({ label: t('agentsView.detail.fields.agentVersion'), value: `v${agent.version}` });
  }
  if (agent.build) {
    fields.push({ label: t('agentsView.detail.fields.agentBuild'), value: agent.build });
  }
  if (agent.logLevel) {
    fields.push({ label: t('agentsView.detail.fields.logLevel'), value: agent.logLevel });
  }
  if (agent.pollInterval) {
    fields.push({ label: t('agentsView.detail.fields.pollInterval'), value: agent.pollInterval });
  }
  fields.push({
    label: t('agentsView.detail.fields.dockerSocket'),
    value: agent.host.startsWith('unix://') ? agent.host : '/var/run/docker.sock',
  });
  if (agent.lastSeen) {
    fields.push({
      label: t('agentsView.detail.fields.lastSeen'),
      value: formatAbsoluteTime(agent.lastSeen) || agent.lastSeen,
      muted: agent.status === 'disconnected',
    });
  }
  return fields;
}
</script>

<template>
  <DataViewLayout>
          <div v-if="error"
               class="mb-3 px-3 py-2 text-2xs-plus dd-rounded"
               :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }">
            {{ error }}
          </div>

          <div v-if="loading" class="text-2xs-plus dd-text-muted py-3 px-1">{{ t('agentsView.list.loading') }}</div>

          <!-- Filter bar -->
          <DataFilterBar
            v-model="agentViewMode"
            v-model:showFilters="showFilters"
            :filtered-count="filteredAgents.length"
            :total-count="agentsData.length"
            :active-filter-count="activeFilterCount"
            :hide-view-toggle="cardReflowForced">
            <template v-if="inCardMode && sortableColumns.length > 0" #sort>
              <DataSortControl
                :columns="sortableColumns"
                :sort-key="agentSortKey"
                :sort-asc="agentSortAsc"
                @update:sort-key="agentSortKey = $event"
                @update:sort-asc="agentSortAsc = $event" />
            </template>
            <template #filters>
              <input v-model="searchQuery"
                     type="text"
                     :placeholder="t('agentsView.list.filterPlaceholder')"
                     class="flex-1 min-w-[120px] max-w-[var(--dd-layout-filter-max-width)] px-2.5 py-1.5 dd-rounded text-2xs-plus font-medium outline-none dd-bg dd-text dd-placeholder" />
              <AppButton size="none" variant="text-muted" weight="medium" class="text-2xs" v-if="searchQuery"

                      @click="searchQuery = ''">
                {{ t('agentsView.list.clearFilter') }}
              </AppButton>
            </template>
            <template #extra-buttons>
              <select v-if="!inCardMode"
                      v-model="agentDensity"
                      :aria-label="t('agentsView.list.density.label')"
                      class="min-h-[44px] px-2 dd-rounded text-2xs-plus dd-bg dd-text border dd-border-strong cursor-pointer">
                <option value="normal">{{ t('agentsView.list.density.normal') }}</option>
                <option value="compact">{{ t('agentsView.list.density.compact') }}</option>
              </select>
              <DataTableColumnPicker
                v-if="!isCompact"
                :columns="pickerColumns"
                :hidden-keys="pickerHiddenColumnKeys"
                @toggle="toggleColumn"
                @reset="resetColumns" />
            </template>
          </DataFilterBar>

          <!-- Table view -->
          <DataTable v-if="!loading"
                     :columns="agentAllColumns"
                     storage-key="agents"
                     :rows="sortedAgents"
                     row-key="id"
                     :sort-key="agentSortKey"
                     :sort-asc="agentSortAsc"
                     :selected-key="selectedAgent?.id ?? null"
                     :hidden-column-keys="hiddenColumnKeys"
                     :prefer-cards="agentViewMode === 'cards'"
                     :density="agentDensity"
                     :hoist-card-sort="inCardMode"
                     @update:sort-key="agentSortKey = $event"
                     @update:sort-asc="agentSortAsc = $event"
                     @update:card-reflow-forced="cardReflowForced = $event"
                     @row-click="selectAgent($event)">
            <template #cell-name="{ row }">
              <div class="flex items-start gap-2 min-w-0">
                <StatusDot :status="row.status" size="md" class="mt-1.5" :aria-label="agentStatusLabel(row.status)" v-tooltip.top="agentStatusLabel(row.status)" />
                <div class="min-w-0 flex-1">
                  <div class="font-medium truncate dd-text">{{ row.name }}</div>
                  <div class="text-2xs mt-0.5 truncate dd-text-muted">{{ row.host }}</div>
                  <!-- Compact mode: folded badge row -->
                  <div v-if="isCompact" class="flex items-center gap-1.5 mt-1.5">
                    <AppBadge :tone="row.status === 'connected' ? 'success' : 'danger'" size="xs" class="px-1.5 py-0 hidden md:inline-flex">
                      {{ agentStatusLabel(row.status) }}
                    </AppBadge>
                    <span class="text-3xs dd-text-secondary">
                      {{ row.containers.running }}/{{ row.containers.total }}
                    </span>
                    <span class="text-3xs dd-text-muted ml-auto">{{ formatAbsoluteTime(row.lastSeen) || row.lastSeen }}</span>
                  </div>
                </div>
              </div>
            </template>
            <template #cell-status="{ row }">
              <AppBadge :tone="row.status === 'connected' ? 'success' : 'danger'" size="xs" class="hidden md:inline-flex">
                {{ agentStatusLabel(row.status) }}
              </AppBadge>
              <AppBadge v-if="row.authFailure" tone="warning" size="xs" class="ml-1.5" data-testid="agent-auth-refused-badge" v-tooltip.top="row.authFailure.message">
                {{ t('agentsView.list.warnings.refused') }}
              </AppBadge>
            </template>
            <template #cell-containers="{ row }">
              <span class="font-bold" style="color: var(--dd-success);">{{ row.containers.running }}</span>
              <span class="dd-text-muted">/{{ row.containers.total }}</span>
            </template>
            <template #cell-os="{ row }">
              <span :class="row.os ? 'dd-text-secondary' : 'dd-text-muted'">{{ row.os ?? '—' }}</span>
            </template>
            <template #cell-version="{ row }">
              <span v-if="!row.version" class="dd-text-muted">-</span>
              <span v-else class="px-1.5 py-0.5 dd-rounded-sm text-2xs font-medium dd-bg-elevated dd-text-secondary">
                v{{ row.version }}
              </span>
              <AppBadge v-if="row.hookLabelsTrusted" tone="warning" size="xs" class="ml-1.5" v-tooltip.top="t('agentsView.list.warnings.hookLabelsTrusted')">
                {{ t('agentsView.list.warnings.outdated') }}
              </AppBadge>
            </template>
            <template #cell-lastSeen="{ row }">
              <span class="dd-text-muted">{{ formatAbsoluteTime(row.lastSeen) || row.lastSeen }}</span>
            </template>
            <template #card="{ row }">
              <div class="relative flex flex-col flex-1">
                <!-- Header: status dot + name/host left, connection status badge top-right -->
                <div class="px-4 pt-4 pb-2 flex items-start justify-between gap-2">
                  <div class="flex items-start gap-2 min-w-0">
                    <StatusDot :status="row.status" size="md" class="mt-1.5" v-tooltip.top="row.status === 'connected' ? t('agentsView.list.status.connected') : t('agentsView.list.status.disconnected')" />
                    <div class="min-w-0">
                      <div class="text-sm-plus font-semibold truncate dd-text">{{ row.name }}</div>
                      <div class="text-2xs-plus truncate mt-0.5 dd-text-muted font-mono">{{ row.host }}</div>
                    </div>
                  </div>
                  <span
                    class="inline-flex items-center gap-1.5 shrink-0 text-2xs-plus font-semibold"
                    :style="{ color: row.status === 'connected' ? 'var(--dd-success)' : 'var(--dd-danger)' }"
                  >
                    <span class="h-2 w-2 shrink-0 rounded-full"
                          :style="{ backgroundColor: row.status === 'connected' ? 'var(--dd-success)' : 'var(--dd-danger)' }"></span>
                    {{ row.status === 'connected' ? t('agentsView.list.status.connected') : t('agentsView.list.status.disconnected') }}
                  </span>
                </div>
                <!-- Body: compact facts list -->
                <div class="px-4 py-3 flex flex-col gap-2">
                  <div class="field flex items-baseline justify-between gap-3">
                    <span class="dd-text-label dd-text-muted shrink-0">{{ t('agentsView.list.columns.containers') }}</span>
                    <span class="text-2xs-plus">
                      <span class="font-bold" style="color: var(--dd-success);">{{ row.containers.running }}</span><span class="dd-text-muted">/{{ row.containers.total }}</span>
                    </span>
                  </div>
                  <div class="field flex items-baseline justify-between gap-3">
                    <span class="dd-text-label dd-text-muted shrink-0">{{ t('agentsView.list.columns.version') }}</span>
                    <span v-if="!row.version" class="text-2xs-plus dd-text-muted">-</span>
                    <span v-else class="px-1.5 py-0.5 dd-rounded-sm text-2xs font-medium dd-bg-elevated dd-text-secondary">
                      v{{ row.version }}
                    </span>
                    <AppBadge v-if="row.hookLabelsTrusted" tone="warning" size="xs" class="ml-1.5" v-tooltip.top="t('agentsView.list.warnings.hookLabelsTrusted')">
                      {{ t('agentsView.list.warnings.outdated') }}
                    </AppBadge>
                  </div>
                  <div class="field flex items-baseline justify-between gap-3">
                    <span class="dd-text-label dd-text-muted shrink-0">{{ t('agentsView.list.columns.os') }}</span>
                    <span class="text-2xs-plus" :class="row.os ? 'dd-text-secondary' : 'dd-text-muted'">{{ row.os ?? '—' }}</span>
                  </div>
                </div>
                <!-- Footer: last-seen timestamp (agents have no per-row actions) -->
                <div class="px-4 py-2.5 flex items-center justify-start mt-auto"
                     :style="{ backgroundColor: 'var(--dd-bg-elevated)' }">
                  <span class="text-2xs-plus dd-text-muted">{{ formatAbsoluteTime(row.lastSeen) || row.lastSeen }}</span>
                </div>
              </div>
            </template>
            <template #empty>
              <EmptyState icon="filter"
                          :message="t('agentsView.list.emptyFiltered')"
                          :show-clear="activeFilterCount > 0"
                          @clear="searchQuery = ''" />
            </template>
          </DataTable>

          <AppButton variant="outlined" size="sm" class="mt-4" data-testid="edge-keys-toggle" @click="showEdgeKeys = !showEdgeKeys">
            {{ showEdgeKeys ? t('agentsView.edgeKeys.hide') : t('agentsView.edgeKeys.toggle') }}
          </AppButton>
          <AgentEdgeKeysPanel v-if="showEdgeKeys" />
          <AgentEnrollmentCodesPanel v-if="showEdgeKeys" />

    <template #panel>
        <!-- Detail panel -->
        <DetailPanel
          :open="agentPanelOpen"
          :is-mobile="isMobile"
          size="md"
          :show-size-controls="false"
          :show-full-page="false"
          @update:open="agentPanelOpen = $event; if (!$event) selectedAgent = null">
          <template #header>
            <div class="flex items-center gap-2.5 min-w-0">
              <StatusDot :status="selectedAgent?.status === 'connected' ? 'connected' : 'disconnected'" size="lg" v-tooltip.top="selectedAgent?.status === 'connected' ? t('agentsView.list.status.connected') : t('agentsView.list.status.disconnected')" />
              <span class="text-sm font-bold truncate dd-text">{{ selectedAgent?.name }}</span>
              <AppBadge :tone="selectedAgent?.status === 'connected' ? 'success' : 'danger'" size="xs" class="shrink-0">
                {{ selectedAgent ? agentStatusLabel(selectedAgent.status) : '' }}
              </AppBadge>
            </div>
          </template>

          <template #subtitle>
            <span class="text-2xs-plus font-mono dd-text-secondary">{{ selectedAgent?.host }}</span>
          </template>

          <template #tabs>
            <AppTabBar
              :tabs="agentDetailTabs"
              :model-value="agentDetailTab"
              @update:model-value="agentDetailTab = $event"
            />
          </template>

          <!-- Tab content -->
          <template v-if="selectedAgent">
            <AgentDetailOverviewTab
              v-if="agentDetailTab === 'overview'"
              :agent="selectedAgent"
              :resource-fields="getResourceFields(selectedAgent)"
              :system-fields="getSystemFields(selectedAgent)"
              @view-containers="router.push({ path: ROUTES.CONTAINERS, query: { filterServer: selectedAgent.name } })"
              @pin-cleared="fetchAgents()"
            />

            <AgentDetailLogsTab
              v-if="agentDetailTab === 'logs'"
              :logs="getAgentLogs(selectedAgent.id)"
              :loading="agentLogsLoading"
              :error="agentLogsError"
              :log-level-filter="agentLogLevelFilter"
              :tail="agentLogTail"
              :component-filter="agentLogComponent"
              :last-fetched-iso="agentLogsLastFetched"
              :status="selectedAgent.status"
              :format-last-fetched="formatLastFetched"
              @update:log-level-filter="agentLogLevelFilter = $event"
              @update:tail="agentLogTail = $event"
              @update:component-filter="agentLogComponent = $event"
              @refresh="refreshSelectedAgentLogs"
              @reset="resetAgentLogFilters"
            />

            <AgentDetailConfigTab
              v-if="agentDetailTab === 'config'"
              :fields="getConfigFields(selectedAgent)"
            />
          </template>
        </DetailPanel>
    </template>
  </DataViewLayout>
</template>
