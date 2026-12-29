<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import AppBadge from '@/components/AppBadge.vue';
import DataTableColumnPicker from '@/components/DataTableColumnPicker.vue';
import DetailField from '@/components/DetailField.vue';
import StatusDot from '@/components/StatusDot.vue';
import WatcherImagesEditor from '@/components/WatcherImagesEditor.vue';
import WatcherScheduleEditor from '@/components/WatcherScheduleEditor.vue';
import { useGpuMonitoring } from '../composables/useGpuMonitoring';
import { gpuHostLabel } from '../utils/gpu-display';
import { useBreakpoints } from '../composables/useBreakpoints';
import { useSearchFromQuery } from '../composables/useSearchFromQuery';
import { type PickerColumn, useViewColumnVisibility } from '../composables/useViewColumnVisibility';
import { useViewMode } from '../preferences/useViewMode';
import { getAllWatchers, getWatcher } from '../services/watcher';
import type { WatcherIdentity } from '../services/config-editor';
import type { ApiComponentResponse } from '../types/api';
import { ROUTES } from '../router/routes';
import { formatAbsoluteTime, timeAgo } from '../utils/audit-helpers';
import { deriveServer } from '../utils/container-mapper';

const { t, locale } = useI18n();
const { view: gpuView } = useGpuMonitoring();
const { isMobile } = useBreakpoints();
const router = useRouter();
type WatcherRow = ReturnType<typeof mapWatcher>;

const selectedWatcher = ref<WatcherRow | null>(null);
const detailOpen = ref(false);
const detailLoading = ref(false);
const detailError = ref('');
let detailRequestId = 0;

const watchersData = ref<WatcherRow[]>([]);
const loading = ref(true);
const error = ref('');

function watcherStatusColor(status: string) {
  if (status === 'watching') return 'var(--dd-success-text)';
  if (status === 'paused') return 'var(--dd-warning-text)';
  return 'var(--dd-neutral-text)';
}

const nextRunFormatters = computed(() => {
  const formatter = (unit: 'day' | 'hour' | 'minute') =>
    new Intl.NumberFormat(locale.value, { style: 'unit', unit, unitDisplay: 'narrow' });
  return { day: formatter('day'), hour: formatter('hour'), minute: formatter('minute') };
});

function timeUntil(isoString: string): string {
  const then = new Date(isoString).getTime();
  if (Number.isNaN(then)) return isoString;

  const diffMs = then - Date.now();
  if (diffMs <= 0) return t('watchersView.soon');

  const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;

  const formats = nextRunFormatters.value;
  if (days > 0) return `${formats.day.format(days)} ${formats.hour.format(hours)}`;
  if (hours > 0) return `${formats.hour.format(hours)} ${formats.minute.format(minutes)}`;
  return formats.minute.format(minutes);
}

const searchQuery = ref('');
const showFilters = ref(false);
const watcherViewMode = useViewMode('watchers');
// Set by DataTable's measured-width reflow (< 640px): hides the table/cards toggle when the
// width has already forced cards, so the switcher isn't a dead control at that size.
const cardReflowForced = ref(false);
const activeFilterCount = computed(() => (searchQuery.value ? 1 : 0));

useSearchFromQuery(searchQuery);

const filteredWatchers = computed(() => {
  if (!searchQuery.value) return watchersData.value;
  const q = searchQuery.value.toLowerCase();
  return watchersData.value.filter((item) => item.name.toLowerCase().includes(q));
});

const tableColumns = computed(() => [
  {
    key: 'name',
    label: t('watchersView.columns.watcher'),
    size: 240,
    minSize: 180,
    maxSize: 360,
    flex: 1,
    sortable: false,
    required: true,
  },
  {
    key: 'status',
    label: t('watchersView.columns.status'),
    size: 110,
    minSize: 96,
    maxSize: 140,
    sortable: false,
  },
  {
    key: 'containers',
    label: t('watchersView.columns.containers'),
    size: 110,
    minSize: 96,
    maxSize: 140,
    sortable: false,
  },
  {
    key: 'cron',
    label: t('watchersView.columns.schedule'),
    size: 180,
    minSize: 130,
    maxSize: 280,
    sortable: false,
    cardPriority: -1,
  },
  {
    key: 'nextRun',
    label: t('watchersView.columns.nextRun'),
    size: 140,
    minSize: 116,
    maxSize: 180,
    sortable: false,
  },
  {
    key: 'lastRun',
    label: t('watchersView.columns.lastRun'),
    size: 140,
    minSize: 116,
    maxSize: 180,
    align: 'text-right',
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
  'watchers',
  pickerColumns,
);

function readWatcherContainerTotal(metadata: unknown): number {
  if (!metadata || typeof metadata !== 'object') return 0;
  const containers = (metadata as { containers?: unknown }).containers;
  if (!containers || typeof containers !== 'object') return 0;
  const total = (containers as { total?: unknown }).total;
  return typeof total === 'number' ? total : 0;
}

function mapWatcher(watcher: ApiComponentResponse, status = 'watching') {
  const configuration = watcher.configuration ?? {};
  const lastRunAt = watcher.metadata?.lastRunAt ? String(watcher.metadata.lastRunAt) : undefined;
  const nextRunAt = watcher.metadata?.nextRunAt ? String(watcher.metadata.nextRunAt) : undefined;
  return {
    id: watcher.id,
    name: watcher.name,
    server:
      watcher.name || watcher.agent
        ? deriveServer({ watcher: watcher.name, agent: watcher.agent })
        : '',
    type: watcher.type,
    status,
    containers: readWatcherContainerTotal(watcher.metadata),
    cron:
      typeof configuration === 'object' && 'cron' in configuration
        ? (configuration.cron ?? '')
        : '',
    nextRunAt,
    get nextRun() {
      return nextRunAt ? timeUntil(nextRunAt) : '\u2014';
    },
    get lastRun() {
      return lastRunAt ? timeAgo(lastRunAt, locale.value, t) : '\u2014';
    },
    config: Object.fromEntries(
      Object.entries(configuration).sort(([a], [b]) => a.localeCompare(b)),
    ),
    agent: watcher.agent ?? undefined,
  };
}

function resetDetailState() {
  detailOpen.value = false;
  detailLoading.value = false;
  detailError.value = '';
  selectedWatcher.value = null;
  detailRequestId += 1;
}

function handleDetailOpenChange(value: boolean) {
  if (!value) {
    resetDetailState();
  } else {
    detailOpen.value = true;
  }
}

async function openDetail(watcher: WatcherRow, refreshRow = false) {
  selectedWatcher.value = watcher;
  detailOpen.value = true;
  detailLoading.value = true;
  detailError.value = '';
  const requestId = ++detailRequestId;

  try {
    const detail = await getWatcher({
      type: String(watcher.type),
      name: String(watcher.name),
      agent: watcher.agent,
    });
    if (requestId !== detailRequestId || !detailOpen.value) return;
    selectedWatcher.value = mapWatcher(detail, String(watcher.status));
    if (refreshRow) {
      const refreshed = selectedWatcher.value;
      watchersData.value = watchersData.value.map((row) =>
        row.id === watcher.id && row.name === watcher.name && row.agent === watcher.agent
          ? refreshed
          : row,
      );
    }
  } catch {
    if (requestId !== detailRequestId) return;
    detailError.value = t('watchersView.detail.loadError');
  } finally {
    if (requestId === detailRequestId) {
      detailLoading.value = false;
    }
  }
}

function refreshSavedWatcher(identity: WatcherIdentity) {
  const current = selectedWatcher.value;
  if (
    !detailOpen.value ||
    !current ||
    current.id !== identity.id ||
    current.name !== identity.name ||
    current.agent !== identity.agent
  )
    return;
  void openDetail(current, true);
}

onMounted(async () => {
  try {
    const watcherData = await getAllWatchers();
    watchersData.value = watcherData.map((watcher) => mapWatcher(watcher));
  } catch {
    error.value = t('watchersView.loadError');
  } finally {
    loading.value = false;
  }
});
</script>

<template>
  <DataViewLayout>
    <div v-if="error"
         class="mb-3 px-3 py-2 text-2xs-plus dd-rounded"
         :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }">
      {{ error }}
    </div>

    <div v-if="loading" class="text-2xs-plus dd-text-muted py-3 px-1">{{ t('watchersView.loadingWatchers') }}</div>

    <section v-if="gpuView?.sources.length" class="mb-3 dd-rounded dd-bg-inset p-3 text-2xs-plus">
      <h2 class="font-semibold">{{ t('gpuView.sources') }}</h2>
      <ul class="mt-1 space-y-1">
        <li v-for="source in gpuView.sources" :key="source.name">
          <span class="font-semibold">{{ source.name }}</span> · {{ gpuHostLabel(source) }}
          <template v-if="source.status === 'error'">
            <span class="dd-text-danger"> · {{ source.error || t('gpuView.sourceError') }}</span>
            <span> · {{ t('gpuView.sourceHelp') }}</span>
          </template>
          <template v-else-if="source.status === 'ok'">
            · {{ t('gpuView.found', source.gpuCount) }} · {{ t('gpuView.matched', source.containerCount) }}
          </template>
          <template v-else> · {{ t('common.loading') }}</template>
        </li>
      </ul>
    </section>

    <!-- Filter bar -->
    <DataFilterBar
      v-model="watcherViewMode"
      v-model:showFilters="showFilters"
      :filtered-count="filteredWatchers.length"
      :total-count="watchersData.length"
      :active-filter-count="activeFilterCount"
      :hide-view-toggle="cardReflowForced"
    >
      <template #filters>
        <input v-model="searchQuery"
               type="text"
               :placeholder="t('watchersView.filterPlaceholder')"
               class="flex-1 min-w-[120px] max-w-[var(--dd-layout-filter-max-width)] px-2.5 py-1.5 dd-rounded text-2xs-plus font-medium outline-none dd-bg dd-text dd-placeholder" />
        <AppButton size="none" variant="text-muted" weight="medium" class="text-2xs" v-if="searchQuery"
                
                @click="searchQuery = ''">
          {{ t('watchersView.clear') }}
        </AppButton>
      </template>
      <template #extra-buttons>
        <DataTableColumnPicker
          :columns="pickerColumns"
          :hidden-keys="hiddenColumnKeys"
          @toggle="toggleColumn"
          @reset="resetColumns" />
      </template>
    </DataFilterBar>

    <!-- Table view -->
    <DataTable
      v-if="filteredWatchers.length > 0 && !loading"
      :columns="tableColumns"
      storage-key="watchers"
      :rows="filteredWatchers"
      row-key="id"
      :hidden-column-keys="hiddenColumnKeys"
      :selected-key="selectedWatcher?.id"
      :prefer-cards="watcherViewMode === 'cards'"
      @update:card-reflow-forced="cardReflowForced = $event"
      @row-click="openDetail($event)"
    >
      <template #cell-name="{ row }">
        <div class="flex items-center gap-2">
          <StatusDot :color="watcherStatusColor(row.status)" v-tooltip.top="row.status === 'watching' ? t('watchersView.status.watching') : t('watchersView.status.paused')" />
          <span class="font-medium dd-text">{{ row.name }}</span>
        </div>
      </template>
      <template #cell-status="{ row }">
        <AppIcon :name="row.status === 'watching' ? 'watchers' : 'pause'" :size="13" class="shrink-0 md:!hidden"
                 role="img" :aria-label="row.status === 'watching' ? t('watchersView.status.watching') : t('watchersView.status.paused')"
                 v-tooltip.top="row.status === 'watching' ? t('watchersView.status.watching') : t('watchersView.status.paused')"
                 :style="{ color: watcherStatusColor(row.status) }" />
        <AppBadge :tone="row.status === 'watching' ? 'success' : 'warning'" size="xs" class="max-md:!hidden">
          {{ row.status === 'watching' ? t('watchersView.status.watching') : t('watchersView.status.paused') }}
        </AppBadge>
      </template>
      <template #cell-containers="{ row }">
        <span class="dd-text-secondary">{{ row.containers }}</span>
      </template>
      <template #cell-cron="{ row }">
        <span class="block max-w-[180px] truncate font-mono text-2xs dd-text-secondary" v-tooltip.top="row.cron">
          {{ row.cron }}
        </span>
      </template>
      <template #cell-nextRun="{ row }">
        <span class="dd-text-secondary" v-tooltip.top="row.nextRunAt ? formatAbsoluteTime(row.nextRunAt) : ''">{{ row.nextRun }}</span>
      </template>
      <template #cell-lastRun="{ row }">
        <span class="dd-text-muted">{{ row.lastRun }}</span>
      </template>
      <template #card="{ row }">
        <div class="flex flex-col flex-1">
          <!-- Header: status dot + name + cron -->
          <div class="px-4 pt-4 pb-2 flex items-start justify-between">
            <div class="flex items-center gap-2.5 min-w-0">
              <StatusDot :color="watcherStatusColor(row.status)" size="lg" class="mt-1"
                         v-tooltip.top="row.status === 'watching' ? t('watchersView.status.watching') : t('watchersView.status.paused')" />
              <div class="min-w-0">
                <div class="text-sm-plus font-semibold truncate dd-text">{{ row.name }}</div>
                <div class="text-2xs-plus truncate mt-0.5 dd-text-muted font-mono max-w-[180px]" v-tooltip.top="row.cron">
                  {{ row.cron }}
                </div>
              </div>
            </div>
            <AppIcon :name="row.status === 'watching' ? 'watchers' : 'pause'" :size="13" class="shrink-0 ml-2 md:!hidden"
                     role="img" :aria-label="row.status === 'watching' ? t('watchersView.status.watching') : t('watchersView.status.paused')"
                     v-tooltip.top="row.status === 'watching' ? t('watchersView.status.watching') : t('watchersView.status.paused')"
                     :style="{ color: watcherStatusColor(row.status) }" />
            <AppBadge :tone="row.status === 'watching' ? 'success' : 'warning'" size="xs" class="shrink-0 ml-2 max-md:!hidden">
              {{ row.status === 'watching' ? t('watchersView.status.watching') : t('watchersView.status.paused') }}
            </AppBadge>
          </div>
          <!-- Body: containers / next run / last run -->
          <div class="px-4 py-3">
            <div class="grid grid-cols-2 gap-2 text-2xs-plus">
              <div>
                <span class="dd-text-muted">{{ t('watchersView.card.containers') }}</span>
                <span class="ml-1 font-semibold dd-text">{{ row.containers }}</span>
              </div>
              <div>
                <span class="dd-text-muted">{{ t('watchersView.card.nextRun') }}</span>
                <span class="ml-1 font-semibold dd-text" v-tooltip.top="row.nextRunAt ? formatAbsoluteTime(row.nextRunAt) : ''">{{ row.nextRun }}</span>
              </div>
              <div>
                <span class="dd-text-muted">{{ t('watchersView.card.lastRun') }}</span>
                <span class="ml-1 font-semibold dd-text">{{ row.lastRun }}</span>
              </div>
            </div>
          </div>
          <!-- Footer: containers watched -->
          <div class="px-4 py-2.5 mt-auto"
               :style="{ backgroundColor: 'var(--dd-bg-elevated)' }">
            <span class="text-2xs dd-text-muted">{{ t('watchersView.card.containersWatched', { count: row.containers }) }}</span>
          </div>
        </div>
      </template>
    </DataTable>

    <!-- Empty state -->
    <EmptyState
      v-if="filteredWatchers.length === 0 && !loading && !error"
      icon="watchers"
      :message="activeFilterCount > 0 ? t('watchersView.emptyFiltered') : t('watchersView.emptyUnfiltered')"
      :show-clear="activeFilterCount > 0"
      @clear="searchQuery = ''"
    />

    <template #panel>
      <DetailPanel
        :open="detailOpen"
        :is-mobile="isMobile"
        :show-size-controls="false"
        :show-full-page="false"
        @update:open="handleDetailOpenChange"
      >
        <template #header>
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="text-sm font-bold truncate dd-text">{{ selectedWatcher?.name }}</span>
            <AppBadge v-if="selectedWatcher" :tone="selectedWatcher.status === 'watching' ? 'success' : 'warning'" size="xs" class="shrink-0">
              {{ selectedWatcher.status === 'watching' ? t('watchersView.status.watching') : t('watchersView.status.paused') }}
            </AppBadge>
          </div>
        </template>

        <template #subtitle>
          <span class="text-2xs-plus font-mono dd-text-secondary">{{ selectedWatcher?.type }}</span>
        </template>

        <template v-if="selectedWatcher" #default>
          <div class="p-4 space-y-5">
            <div v-if="detailLoading" class="text-2xs-plus dd-text-muted">{{ t('watchersView.detail.refreshing') }}</div>
            <div v-if="detailError"
                 class="px-3 py-2 text-2xs-plus dd-rounded"
                 :style="{ backgroundColor: 'var(--dd-warning-muted)', color: 'var(--dd-warning-badge)' }">
              {{ detailError }}
            </div>

            <DetailField :label="t('watchersView.detail.containersWatched')">
              <div class="text-lg font-bold dd-text">{{ selectedWatcher.containers }}</div>
              <AppButton
                v-if="selectedWatcher.containers > 0"
                size="none"
                variant="plain"
                weight="none"
                class="mt-1 inline-flex items-center gap-1 text-2xs-plus font-medium transition-colors text-drydock-secondary hover:text-drydock-secondary-hover"
                @click="router.push({ path: ROUTES.CONTAINERS, query: { filterServer: selectedWatcher.server } })">
                <AppIcon name="arrow-right" :size="10" />
                {{ t('watchersView.detail.viewContainers') }}
              </AppButton>
            </DetailField>
            <DetailField :label="t('watchersView.detail.schedule')" mono>{{ selectedWatcher.cron || '\u2014' }}</DetailField>
            <DetailField :label="t('watchersView.detail.nextRun')" v-tooltip.top="selectedWatcher.nextRunAt ? formatAbsoluteTime(String(selectedWatcher.nextRunAt)) : ''">{{ selectedWatcher.nextRun }}</DetailField>
            <DetailField :label="t('watchersView.detail.lastRun')">{{ selectedWatcher.lastRun }}</DetailField>
            <WatcherScheduleEditor v-if="detailOpen" :watcher="{ id: String(selectedWatcher.id), name: String(selectedWatcher.name), agent: selectedWatcher.agent as string | undefined }" @saved="refreshSavedWatcher" />
            <WatcherImagesEditor v-if="detailOpen && selectedWatcher.type === 'file' && !selectedWatcher.agent" :name="String(selectedWatcher.name)" />
            <DetailField v-for="(val, key) in selectedWatcher.config" :key="key" :label="String(key)" mono>{{ val }}</DetailField>
          </div>
        </template>
      </DetailPanel>
    </template>
  </DataViewLayout>
</template>
