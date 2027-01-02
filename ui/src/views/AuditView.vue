<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute } from 'vue-router';
import AppBadge from '../components/AppBadge.vue';
import AppIconButton from '../components/AppIconButton.vue';
import DataTableColumnPicker from '../components/DataTableColumnPicker.vue';
import DetailField from '../components/DetailField.vue';
import { useBreakpoints } from '../composables/useBreakpoints';
import { type PickerColumn, useViewColumnVisibility } from '../composables/useViewColumnVisibility';
import { useViewMode } from '../preferences/useViewMode';
import { exportAuditLog, getAuditLog } from '../services/audit';
import type { AuditEntry } from '../utils/audit-helpers';
import { downloadTextFile } from '../utils/download-text';
import {
  actionIcon,
  actionLabel,
  auditDateBound,
  statusBg,
  statusColor,
  statusLabel,
  targetLabel,
} from '../utils/audit-helpers';
const { t, te } = useI18n();

const actionTypes = [
  'update-available',
  'update-applied',
  'update-failed',
  'notification-delivery-failed',
  'container-update',
  'security-alert',
  'agent-disconnect',
  'container-resource-threshold',
  'gpu-threshold',
  'container-added',
  'container-removed',
  'rollback',
  'preview',
  'container-start',
  'container-stop',
  'container-restart',
  'autoheal-restart',
  'autoheal-gave-up',
  'webhook-watch',
  'webhook-watch-container',
  'webhook-update',
  'hook-pre-success',
  'hook-pre-failed',
  'hook-post-success',
  'hook-post-failed',
  'hook-label-ignored',
  'auto-rollback',
  'update-policy-override-set',
  'update-policy-override-cleared',
  'group-policy-set',
  'group-policy-cleared',
  'label-override-set',
  'label-override-cleared',
  'mqtt-command-update',
  'update-applied-dryrun',
  'update-staged',
  'security-scan-skipped',
  'scanner-asset-pull-started',
  'scanner-asset-pull-succeeded',
  'scanner-asset-pull-failed',
  'scanner-asset-warm-started',
  'scanner-asset-warm-succeeded',
  'scanner-asset-warm-failed',
  'container-unhealthy',
  'container-stopped',
  'container-exited',
  'container-oom-killed',
  'container-restart-loop',
  'maturity-cleared',
  'hook-configured',
  'auth-login',
  'auth-sessions-revoked',
  'totp-recovery-used',
  'totp-enrollment-started',
  'totp-enabled',
  'totp-replaced',
  'totp-disabled',
  'totp-recovery-codes-replaced',
  'totp-break-glass',
  'env-reveal',
  'debug-dump',
  'config-read',
  'config-validated',
  'config-reloaded',
  'config-written',
  'auto-update-blocked',
  'security-fast-lane',
  'update-approved',
  'update-rejected',
  'update-deferred',
  'api-key-created',
  'api-key-revoked',
  'api-key-auth-failed',
  'user-created',
  'user-updated',
  'user-deleted',
  'agent-enroll-code-created',
  'agent-enroll-code-revoked',
  'agent-enroll-code-consumed',
  'agent-enroll-code-expired',
  'image-prune',
  'image-build',
  'image-build-cancel',
  'image-push',
  'cleanup',
  'notification-silence-set',
  'notification-silence-cleared',
  'settings-updated',
  'notification-rule-updated',
  'notification-outbox-updated',
  'operation-cancelled',
  'agent-key-changed',
  'volume-browse',
  'volume-download',
  'volume-upload',
  'auth-denied',
  'request-failed',
];

const route = useRoute();
const { isMobile } = useBreakpoints();

function firstQueryValue(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' ? raw : undefined;
}

function parsePageQuery(value: unknown): number {
  const raw = firstQueryValue(value);
  if (!raw || !/^\d+$/.test(raw)) return 1;
  return Math.max(1, Number.parseInt(raw, 10));
}

function parseActionQuery(value: unknown): string {
  const raw = firstQueryValue(value);
  return raw && actionTypes.includes(raw) ? raw : '';
}

function parseActionsQuery(actionsValue: unknown, actionValue: unknown): string[] {
  const rawList = firstQueryValue(actionsValue);
  if (rawList) {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of rawList.split(',')) {
      const trimmed = part.trim();
      if (trimmed && actionTypes.includes(trimmed) && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    return out;
  }
  const single = parseActionQuery(actionValue);
  return single ? [single] : [];
}

function parseContainerQuery(value: unknown): string {
  const raw = firstQueryValue(value);
  return raw?.trim() ?? '';
}

function parseActorQuery(value: unknown): string {
  const raw = firstQueryValue(value);
  return raw?.trim() ?? '';
}

function parseDateQuery(value: unknown): string {
  const raw = firstQueryValue(value);
  if (!raw) return '';
  const normalized = raw.includes('T') ? raw.slice(0, 10) : raw;
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : '';
}

const selectedEntry = ref<AuditEntry | null>(null);
const detailOpen = ref(false);

function openDetail(entry: AuditEntry) {
  selectedEntry.value = entry;
  detailOpen.value = true;
}

const entries = ref<AuditEntry[]>([]);
// How many days the server keeps entries; 0 until a list response says.
const retentionDays = ref(0);
const loading = ref(true);
const error = ref('');
const loadFailed = ref(false);
let requestId = 0;

// Pagination
const page = ref(parsePageQuery(route.query.page));
const limit = ref(50);
const total = ref(0);
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / limit.value)));

// Filters
const searchQuery = ref(firstQueryValue(route.query.q) ?? '');
const actionFilter = ref<string[]>(parseActionsQuery(route.query.actions, route.query.action));
const containerFilter = ref(parseContainerQuery(route.query.container));
const actorFilter = ref(parseActorQuery(route.query.actor));
const fromDateFilter = ref(parseDateQuery(route.query.from));
const toDateFilter = ref(parseDateQuery(route.query.to));
const showFilters = ref(false);
const showEventPicker = ref(false);
const auditViewMode = useViewMode('audit');
const contentWidth = ref(0);
const loadingCards = computed(
  () => auditViewMode.value === 'cards' || (contentWidth.value > 0 && contentWidth.value < 640),
);
// Set by DataTable's measured-width reflow (< 640px): hides the table/cards toggle when the
// width has already forced cards, so the switcher isn't a dead control at that size.
const cardReflowForced = ref(false);
const normalizedSearchQuery = computed(() => searchQuery.value.trim().toLowerCase());
const activeFilterCount = computed(() => {
  let count = 0;
  if (normalizedSearchQuery.value) count++;
  if (actionFilter.value.length > 0) count++;
  if (containerFilter.value) count++;
  if (actorFilter.value.trim()) count++;
  if (fromDateFilter.value) count++;
  if (toDateFilter.value) count++;
  return count;
});

const eventFilterLabel = computed(() => {
  if (actionFilter.value.length === 0) return t('auditView.allEvents');
  if (actionFilter.value.length === 1) return actionLabel(actionFilter.value[0], { t, te });
  return t('auditView.eventsSelected', { count: actionFilter.value.length });
});

function toggleAction(action: string) {
  const current = actionFilter.value;
  actionFilter.value = current.includes(action)
    ? current.filter((a) => a !== action)
    : [...current, action];
  page.value = 1;
}

function clearActionFilter() {
  actionFilter.value = [];
  page.value = 1;
}

function clearFilters() {
  searchQuery.value = '';
  actionFilter.value = [];
  containerFilter.value = '';
  actorFilter.value = '';
  fromDateFilter.value = '';
  toDateFilter.value = '';
  page.value = 1;
}

const filteredEntries = computed(() => {
  let result = entries.value;
  if (normalizedSearchQuery.value) {
    const q = normalizedSearchQuery.value;
    result = result.filter(
      (e) =>
        e.containerName?.toLowerCase().includes(q) ||
        e.action.toLowerCase().includes(q) ||
        e.details?.toLowerCase().includes(q),
    );
  }
  return result;
});

// The free-text box filters only the rows already fetched. The container,
// action and date filters all go server-side, but the audit API has no
// full-text parameter to send this one to, so it can only ever see the current
// page. Counting a page-scoped match against the server's full total renders
// as "2/500", which reads as "2 of your 500 entries matched" when it means "2
// of the 50 on this page, nobody looked at the other 450". While the search is
// active, count against the page and label it.
const searchIsPageScoped = computed(() => normalizedSearchQuery.value.length > 0);
const filterBarTotal = computed(() =>
  searchIsPageScoped.value ? entries.value.length : total.value,
);
const filterBarCountLabel = computed(() =>
  searchIsPageScoped.value ? t('auditView.onThisPage') : undefined,
);

function formatTimestamp(ts: string) {
  try {
    const d = new Date(ts);
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return ts;
  }
}

const tableColumns = computed(() => [
  {
    key: 'timestamp',
    label: t('auditView.columns.time'),
    size: 150,
    minSize: 130,
    maxSize: 210,
    sortable: false,
  },
  {
    key: 'action',
    label: t('auditView.columns.event'),
    size: 190,
    minSize: 150,
    maxSize: 280,
    sortable: false,
    cardPriority: 1,
  },
  {
    key: 'actor',
    label: t('auditView.columns.actor'),
    size: 150,
    minSize: 110,
    maxSize: 240,
    sortable: false,
  },
  {
    key: 'containerName',
    label: t('auditView.columns.target'),
    size: 260,
    minSize: 180,
    maxSize: 420,
    flex: 1,
    sortable: false,
    cardTitle: true,
    required: true,
  },
  {
    key: 'status',
    label: t('auditView.columns.status'),
    size: 110,
    minSize: 92,
    maxSize: 140,
    sortable: false,
  },
  {
    key: 'details',
    label: t('auditView.columns.details'),
    align: 'text-right',
    size: 220,
    minSize: 160,
    maxSize: 380,
    overflow: 'clamp-2',
    sortable: false,
  },
]);

const pickerColumns = computed<PickerColumn[]>(() =>
  tableColumns.value.map((column) => ({
    key: column.key,
    label: column.label,
    required: 'required' in column ? column.required : undefined,
  })),
);

const { hiddenColumnKeys, toggleColumn, resetColumns } = useViewColumnVisibility(
  'audit',
  pickerColumns,
);

function buildServerFilters(): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  if (actionFilter.value.length === 1) params.action = actionFilter.value[0];
  else if (actionFilter.value.length > 1) params.actions = [...actionFilter.value];
  if (containerFilter.value) params.container = containerFilter.value;
  const actor = actorFilter.value.trim();
  if (actor) params.actor = actor;
  // The picked days are the viewer's own calendar days, so they go out as local
  // day boundaries rather than bare dates, which the server reads as UTC days.
  const from = auditDateBound(fromDateFilter.value, 'from');
  const to = auditDateBound(toDateFilter.value, 'to');
  if (from) params.from = from;
  if (to) params.to = to;
  return params;
}

// A range that ends before it starts can't match anything. Say so instead of
// sending a request the server would refuse.
const dateRangeInvalid = computed(
  () => !!fromDateFilter.value && !!toDateFilter.value && fromDateFilter.value > toDateFilter.value,
);

const exporting = ref(false);

async function exportEntries(format: 'csv' | 'json') {
  if (exporting.value) return;
  if (dateRangeInvalid.value) {
    error.value = t('auditView.dateRangeError');
    return;
  }
  exporting.value = true;
  error.value = '';
  try {
    const file = await exportAuditLog(format, buildServerFilters());
    if (!downloadTextFile(file.filename, file.text)) {
      error.value = t('auditView.exportError');
    }
  } catch {
    error.value = t('auditView.exportError');
  } finally {
    exporting.value = false;
  }
}

async function fetchAudit() {
  const current = ++requestId;
  loadFailed.value = false;
  if (dateRangeInvalid.value) {
    entries.value = [];
    total.value = 0;
    loading.value = false;
    error.value = t('auditView.dateRangeError');
    return;
  }
  loading.value = true;
  error.value = '';
  try {
    const params: Record<string, unknown> = {
      page: page.value,
      limit: limit.value,
      ...buildServerFilters(),
    };
    const data = await getAuditLog(params);
    if (current !== requestId) return;
    entries.value = data.entries ?? [];
    total.value = data.total ?? 0;
    retentionDays.value = typeof data.retentionDays === 'number' ? data.retentionDays : 0;
  } catch {
    if (current !== requestId) return;
    entries.value = [];
    total.value = 0;
    loadFailed.value = true;
  } finally {
    if (current === requestId) loading.value = false;
  }
}

watch(
  [page, actionFilter, containerFilter, actorFilter, fromDateFilter, toDateFilter],
  () => fetchAudit(),
  { deep: true },
);
watch(
  () => [
    route.query.page,
    route.query.action,
    route.query.actions,
    route.query.q,
    route.query.container,
    route.query.actor,
    route.query.from,
    route.query.to,
  ],
  ([nextPage, nextAction, nextActions, nextSearch, nextContainer, nextActor, nextFrom, nextTo]) => {
    page.value = parsePageQuery(nextPage);
    actionFilter.value = parseActionsQuery(nextActions, nextAction);
    searchQuery.value = firstQueryValue(nextSearch) ?? '';
    containerFilter.value = parseContainerQuery(nextContainer);
    actorFilter.value = parseActorQuery(nextActor);
    fromDateFilter.value = parseDateQuery(nextFrom);
    toDateFilter.value = parseDateQuery(nextTo);
  },
);

function prevPage() {
  if (page.value > 1) page.value--;
}
function nextPage() {
  if (page.value < totalPages.value) page.value++;
}

onMounted(fetchAudit);

function handleDocumentClick() {
  if (showEventPicker.value) showEventPicker.value = false;
}
onMounted(() => {
  document.addEventListener('click', handleDocumentClick);
});
onUnmounted(() => {
  document.removeEventListener('click', handleDocumentClick);
});
</script>

<template>
  <DataViewLayout @content-width="contentWidth = $event">
    <div v-if="loadFailed" role="alert" class="mb-3 px-3 py-2 text-2xs-plus dd-rounded flex items-center justify-between gap-2"
         :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }">
      <span>{{ t('auditView.loadError') }}</span>
      <AppButton size="xs" variant="outlined" data-test="audit-retry" @click="fetchAudit">{{ t('common.retry') }}</AppButton>
    </div>
    <div v-if="error" role="alert"
         class="mb-3 px-3 py-2 text-2xs-plus dd-rounded"
         :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }">
      {{ error }}
    </div>

    <div v-if="loading" role="status" class="text-2xs-plus dd-text-muted py-3 px-1">{{ t('auditView.loadingAuditLog') }}</div>

    <!-- Filter bar -->
    <DataFilterBar
      v-model="auditViewMode"
      v-model:showFilters="showFilters"
      :filtered-count="filteredEntries.length"
      :total-count="filterBarTotal"
      :count-label="filterBarCountLabel"
      :active-filter-count="activeFilterCount"
      :hide-view-toggle="cardReflowForced"
    >
      <template #filters>
        <input v-model="searchQuery"
               type="text"
               :placeholder="t('auditView.filterPlaceholder')"
               class="flex-1 min-w-[120px] max-w-[var(--dd-layout-filter-max-width)] px-2.5 py-1.5 dd-rounded text-2xs-plus font-medium outline-none dd-bg dd-text dd-placeholder" />
        <input v-model="containerFilter"
               name="container-name"
               type="text"
               @input="page = 1"
               :placeholder="t('auditView.containerFilterPlaceholder')"
               class="min-w-[140px] max-w-[220px] px-2.5 py-1.5 dd-rounded text-2xs-plus font-medium outline-none dd-bg dd-text dd-placeholder" />
        <input v-model="actorFilter"
               name="actor"
               type="text"
               @input="page = 1"
               :placeholder="t('auditView.actorFilterPlaceholder')"
               :aria-label="t('auditView.actorFilterLabel')"
               class="min-w-[120px] max-w-[180px] px-2.5 py-1.5 dd-rounded text-2xs-plus font-medium outline-none dd-bg dd-text dd-placeholder" />
        <div class="relative">
          <AppButton size="none" variant="plain" weight="none"
                  type="button"
                  :aria-haspopup="'listbox'"
                  :aria-expanded="showEventPicker"
                  class="px-2.5 py-1.5 dd-rounded text-2xs-plus font-medium dd-bg dd-text flex items-center gap-1.5"
                  @click.stop="showEventPicker = !showEventPicker">
            <span>{{ eventFilterLabel }}</span>
            <AppIcon name="chevron-down" :size="11" class="dd-text-muted" />
          </AppButton>
          <div v-if="showEventPicker"
               class="absolute mt-1 min-w-[200px] max-h-[320px] overflow-y-auto py-1.5 dd-rounded shadow-lg"
               :style="{
                 zIndex: 'var(--z-popover)',
                 backgroundColor: 'var(--dd-bg-card)',
                 border: '1px solid var(--dd-border-strong)',
                 boxShadow: 'var(--dd-shadow-tooltip)',
               }"
               role="listbox"
               aria-multiselectable="true"
               @click.stop>
            <AppButton size="none" variant="plain" weight="none"
                    type="button"
                    role="option"
                    :aria-selected="actionFilter.length === 0"
                    class="w-full text-left px-3 py-1.5 text-2xs-plus font-medium transition-colors flex items-center gap-2 hover:dd-bg-elevated dd-text"
                    @click="clearActionFilter">
              <AppIcon
                :name="actionFilter.length === 0 ? 'check' : 'square'"
                :size="13"
                :style="actionFilter.length === 0 ? { color: 'var(--dd-primary)' } : {}" />
              {{ t('auditView.allEvents') }}
            </AppButton>
            <AppButton size="none" variant="plain" weight="none"
                    type="button"
                    role="option"
                    v-for="a in actionTypes" :key="a"
                    :aria-selected="actionFilter.includes(a)"
                    class="w-full text-left px-3 py-1.5 text-2xs-plus font-medium transition-colors flex items-center gap-2 hover:dd-bg-elevated dd-text"
                    @click="toggleAction(a)">
              <AppIcon
                :name="actionFilter.includes(a) ? 'check' : 'square'"
                :size="13"
                :style="actionFilter.includes(a) ? { color: 'var(--dd-primary)' } : {}" />
              {{ actionLabel(a, { t, te }) }}
            </AppButton>
          </div>
        </div>
        <input v-model="fromDateFilter"
               name="from-date"
               type="date"
               @input="page = 1"
               :aria-label="t('auditView.fromDateLabel')"
               class="px-2.5 py-1.5 dd-rounded text-2xs-plus font-medium outline-none dd-bg dd-text" />
        <input v-model="toDateFilter"
               name="to-date"
               type="date"
               @input="page = 1"
               :aria-label="t('auditView.toDateLabel')"
               class="px-2.5 py-1.5 dd-rounded text-2xs-plus font-medium outline-none dd-bg dd-text" />
        <AppButton size="none" variant="plain" weight="none" v-if="activeFilterCount > 0"
                class="text-2xs dd-text-muted hover:dd-text transition-colors"
                @click="clearFilters">
          {{ t('auditView.clear') }}
        </AppButton>
      </template>
      <template #extra-buttons>
        <AppButton size="none" variant="plain" weight="none"
                type="button"
                data-test="audit-export-csv"
                :disabled="exporting"
                class="px-2.5 py-1.5 dd-rounded text-2xs-plus font-medium dd-bg dd-text hover:dd-bg-elevated"
                @click="exportEntries('csv')">
          {{ t('auditView.export.csv') }}
        </AppButton>
        <AppButton size="none" variant="plain" weight="none"
                type="button"
                data-test="audit-export-json"
                :disabled="exporting"
                class="px-2.5 py-1.5 dd-rounded text-2xs-plus font-medium dd-bg dd-text hover:dd-bg-elevated"
                @click="exportEntries('json')">
          {{ t('auditView.export.json') }}
        </AppButton>
        <DataTableColumnPicker
          :columns="pickerColumns"
          :hidden-keys="hiddenColumnKeys"
          @toggle="toggleColumn"
          @reset="resetColumns" />
      </template>
    </DataFilterBar>

    <div v-if="loading" data-test="audit-loading" aria-busy="true">
      <div
        aria-hidden="true"
        class="grid min-w-0"
        :data-layout="loadingCards ? 'cards' : 'table'"
        :class="loadingCards ? 'grid-cols-[repeat(auto-fit,minmax(min(100%,320px),1fr))] gap-3' : ''"
      >
        <div
          v-for="row in 6" :key="row"
          data-test="audit-loading-entry"
          class="grid min-w-0 gap-3 dd-border"
          :class="loadingCards ? 'grid-cols-2 border dd-rounded dd-bg-card p-4' : 'grid-cols-5 border-b px-4 py-3'"
        >
          <span
            v-for="column in 5" :key="column"
            class="block h-3 min-w-0 dd-rounded dd-bg-elevated"
            :class="loadingCards && column === 5 ? 'col-span-2' : ''"
          />
        </div>
      </div>
    </div>

    <!-- Table view -->
    <DataTable
      v-if="filteredEntries.length > 0 && !loading"
      :columns="tableColumns"
      storage-key="audit"
      :rows="filteredEntries"
      row-key="id"
      :hidden-column-keys="hiddenColumnKeys"
      :selected-key="selectedEntry?.id"
      :prefer-cards="auditViewMode === 'cards'"
      @update:card-reflow-forced="cardReflowForced = $event"
      @row-click="openDetail($event)"
    >
      <template #cell-timestamp="{ row }">
        <time :datetime="row.timestamp" class="whitespace-normal text-2xs tabular-nums dd-text-secondary">{{ formatTimestamp(row.timestamp) }}</time>
      </template>
      <template #cell-action="{ row }">
        <div class="flex min-w-0 items-center gap-2">
          <AppIcon :name="actionIcon(row.action)" :size="12" class="dd-text-secondary shrink-0" />
          <span class="min-w-0 truncate font-medium text-2xs-plus dd-text" data-test="audit-event-label" :title="actionLabel(row.action, { t, te })">{{ actionLabel(row.action, { t, te }) }}</span>
        </div>
      </template>
      <template #cell-actor="{ row }">
        <span class="block max-w-[200px] truncate text-2xs-plus dd-text" :class="row.actor ? '' : 'dd-text-muted'" v-tooltip.top="row.actor || t('auditView.systemActor')">
          {{ row.actor || t('auditView.systemActor') }}
        </span>
      </template>
      <template #cell-containerName="{ row }">
        <span class="block max-w-[220px] truncate font-mono text-2xs-plus dd-text" v-tooltip.top="row.containerName">
          {{ row.containerName }}
        </span>
      </template>
      <template #cell-status="{ row }">
        <AppIcon :name="row.status === 'success' ? 'check' : row.status === 'error' ? 'xmark' : 'info'" :size="13" class="shrink-0 md:!hidden"
                 :style="{ color: statusColor(row.status) }"
                 v-tooltip.top="statusLabel(row.status, { t, te })" />
        <AppBadge :custom="{ bg: statusBg(row.status), text: statusColor(row.status) }" size="xs" class="max-md:!hidden">
          {{ statusLabel(row.status, { t, te }) }}
        </AppBadge>
      </template>
      <template #cell-details="{ row }">
        <span
          v-if="row.fromVersion || row.toVersion"
          class="block max-w-[220px] truncate text-2xs font-mono dd-text-secondary"
          v-tooltip.top="`${row.fromVersion || '—'}${row.fromVersion && row.toVersion ? ' → ' : ''}${row.toVersion || '—'}`"
        >
          {{ row.fromVersion }}{{ row.fromVersion && row.toVersion ? ' → ' : '' }}{{ row.toVersion }}
        </span>
        <span v-else-if="row.details" class="block max-w-full truncate text-2xs dd-text-muted" v-tooltip.top="row.details">{{ row.details }}</span>
        <span v-else class="dd-text-muted">—</span>
      </template>
      <template #card="{ row }">
        <div class="relative flex flex-col flex-1">
          <!-- Header: action icon + label, container name, status badge -->
          <div class="px-4 pt-4 pb-2 flex items-start justify-between gap-2">
            <div class="flex items-center gap-2.5 min-w-0">
              <AppIcon :name="actionIcon(row.action)" :size="14" class="dd-text-secondary shrink-0 mt-0.5" />
              <div class="min-w-0">
                <div class="text-sm font-semibold truncate dd-text">{{ actionLabel(row.action, { t, te }) }}</div>
                <div class="text-2xs-plus truncate mt-0.5 dd-text-muted font-mono">{{ row.containerName }}</div>
              </div>
            </div>
            <AppBadge :custom="{ bg: statusBg(row.status), text: statusColor(row.status) }" size="xs" class="shrink-0 ml-2">
              {{ statusLabel(row.status, { t, te }) }}
            </AppBadge>
          </div>
          <!-- Body: time / version -->
          <div class="px-4 py-3">
            <div class="grid grid-cols-2 gap-2 text-2xs-plus">
              <div>
                <span class="dd-text-muted">{{ t('auditView.card.time') }}</span>
                <span class="ml-1 font-semibold dd-text">{{ formatTimestamp(row.timestamp) }}</span>
              </div>
              <div v-if="row.fromVersion || row.toVersion">
                <span class="dd-text-muted">{{ t('auditView.card.version') }}</span>
                <span
                  class="ml-1 max-w-[180px] truncate font-mono dd-text inline-block"
                  v-tooltip.top="`${row.fromVersion || '—'} → ${row.toVersion || '—'}`"
                >
                  {{ row.fromVersion || '—' }} → {{ row.toVersion || '—' }}
                </span>
              </div>
            </div>
          </div>
          <!-- Footer: timestamp -->
          <div class="px-4 py-2.5 mt-auto"
               :style="{ backgroundColor: 'var(--dd-bg-elevated)' }">
            <span class="text-2xs dd-text-muted font-mono">{{ formatTimestamp(row.timestamp) }}</span>
          </div>
        </div>
      </template>
    </DataTable>

    <!-- Empty state -->
    <EmptyState
      v-if="filteredEntries.length === 0 && !loading && !loadFailed && !dateRangeInvalid"
      icon="audit"
      :message="activeFilterCount > 0 ? t('auditView.emptyFiltered') : t('auditView.emptyUnfiltered')"
      :show-clear="activeFilterCount > 0"
      @clear="clearFilters"
    />

    <!-- Pagination -->
    <div v-if="total > limit" class="flex items-center justify-between px-4 py-2.5"
         :style="{ borderTop: '1px solid var(--dd-border)' }">
      <span class="text-2xs-plus dd-text-muted">
        {{ t('auditView.pagination.summary', { page, totalPages, total }) }}
      </span>
      <div class="flex items-center gap-1.5">
        <AppIconButton icon="chevron-left" size="toolbar" variant="plain"
                class="dd-bg dd-text hover:dd-bg-elevated"
                :disabled="page <= 1"
                v-tooltip.top="t('auditView.pagination.previousPage')"
                @click="prevPage" />
        <AppIconButton icon="chevron-right" size="toolbar" variant="plain"
                class="dd-bg dd-text hover:dd-bg-elevated"
                :disabled="page >= totalPages"
                v-tooltip.top="t('auditView.pagination.nextPage')"
                @click="nextPage" />
      </div>
    </div>

    <p v-if="retentionDays > 0" data-test="audit-retention" class="px-4 py-2 text-2xs-plus dd-text-muted">
      {{ t('auditView.retention', { days: retentionDays }) }}
    </p>

    <template #panel>
      <DetailPanel
        :open="detailOpen"
        :is-mobile="isMobile"
        :show-size-controls="false"
        :show-full-page="false"
        @update:open="detailOpen = $event; if (!$event) selectedEntry = null"
      >
        <template #header>
          <div class="flex items-center gap-2.5 min-w-0">
            <AppIcon v-if="selectedEntry" :name="actionIcon(selectedEntry.action)" :size="14" class="dd-text-secondary shrink-0" />
            <span class="text-sm font-bold truncate dd-text">{{ selectedEntry ? actionLabel(selectedEntry.action, { t, te }) : '' }}</span>
            <AppBadge v-if="selectedEntry" :custom="{ bg: statusBg(selectedEntry.status), text: statusColor(selectedEntry.status) }" size="xs" class="shrink-0">
              {{ statusLabel(selectedEntry.status, { t, te }) }}
            </AppBadge>
          </div>
        </template>

        <template #subtitle>
          <span class="text-2xs-plus font-mono dd-text-secondary">{{ selectedEntry?.containerName }}</span>
        </template>

        <template v-if="selectedEntry" #default>
          <div class="p-4 space-y-5">
            <DetailField :label="t('auditView.detail.timestamp')" mono>{{ formatTimestamp(selectedEntry.timestamp) }}</DetailField>
            <DetailField :label="t('auditView.detail.event')">
              <span class="font-medium">{{ actionLabel(selectedEntry.action, { t, te }) }}</span>
            </DetailField>
            <DetailField :label="t('auditView.detail.actor')">
              <span class="break-all">{{ selectedEntry.actor || t('auditView.systemActor') }}</span>
            </DetailField>
            <DetailField :label="targetLabel(selectedEntry.action, { t, te })" mono>
              <span class="break-all">{{ selectedEntry.containerName }}</span>
            </DetailField>
            <DetailField v-if="selectedEntry.containerImage" :label="t('auditView.detail.image')" mono>
              <span class="break-all">{{ selectedEntry.containerImage }}</span>
            </DetailField>
            <DetailField v-if="selectedEntry.fromVersion" :label="t('auditView.detail.fromVersion')" mono>
              <span class="break-all">{{ selectedEntry.fromVersion }}</span>
            </DetailField>
            <DetailField v-if="selectedEntry.toVersion" :label="t('auditView.detail.toVersion')" mono>
              <span class="break-all">{{ selectedEntry.toVersion }}</span>
            </DetailField>
            <DetailField v-if="selectedEntry.triggerName" :label="t('auditView.detail.trigger')" mono>{{ selectedEntry.triggerName }}</DetailField>
            <DetailField v-if="selectedEntry.details" :label="t('auditView.detail.details')" mono>
              <span class="break-all">{{ selectedEntry.details }}</span>
            </DetailField>
          </div>
        </template>
      </DetailPanel>
    </template>
  </DataViewLayout>
</template>
