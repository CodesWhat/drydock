<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink, useRouter } from 'vue-router';
import { useBuildList } from '../../composables/useBuildList';
import { useRebuild } from '../../composables/useRebuild';
import { ROUTES } from '../../router/routes';
import { type BuildCapabilities, type BuildSummary, cancelBuild } from '../../services/builds';
import {
  durationMs,
  formatDuration,
  formatStarted,
  isActive,
  middleTruncate,
  sourceLabel,
} from '../../utils/build-display';
import { errorMessage } from '../../utils/error';
import AppButton from '../AppButton.vue';
import DataTable, { type DataTableColumn } from '../DataTable.vue';
import BuildStatusLabel from './BuildStatusLabel.vue';

const props = defineProps<{ capabilities: BuildCapabilities }>();
const { t, locale } = useI18n();
const router = useRouter();
const { builds, progress, loading, error, updatedAt, now, refresh } = useBuildList();

const filters = ['all', 'building', 'failed', 'base'] as const;
type Filter = (typeof filters)[number];
const filter = ref<Filter>('all');
const host = ref('');
const query = ref('');
const shown = ref(50);
const cancelling = ref<string>();
const actionError = ref('');

const details = (id: string) => ({ name: 'build-detail', params: { id } });
const {
  rebuild,
  busy,
  error: rebuildError,
} = useRebuild({
  started: (build) => void router.push(details(build.id)),
  needsValues: (id) => void router.push({ ...details(id), query: { rebuild: '1' } }),
});

const hosts = computed(() => {
  const known = new Map(props.capabilities.hosts.map(({ id, name }) => [id, name]));
  for (const { hostId, hostName } of builds.value) {
    if (!known.has(hostId)) known.set(hostId, hostName);
  }
  return [...known].map(([id, name]) => ({ id, name }));
});
const showHost = computed(() => hosts.value.length > 1);
const columns = computed<DataTableColumn[]>(() => [
  {
    key: 'tag',
    label: t('buildsView.list.image'),
    size: 230,
    minSize: 170,
    flex: 2,
    sortable: false,
  },
  {
    key: 'status',
    label: t('buildsView.list.result'),
    size: 175,
    minSize: 135,
    overflow: 'wrap',
    cardPriority: 2,
    sortable: false,
  },
  ...(showHost.value
    ? [
        {
          key: 'hostName',
          label: t('buildsView.list.host'),
          size: 125,
          minSize: 90,
          sortable: false,
        },
      ]
    : []),
  {
    key: 'source',
    label: t('buildsView.list.source'),
    size: 145,
    minSize: 100,
    flex: 1,
    sortable: false,
  },
  {
    key: 'duration',
    label: t('buildsView.list.took'),
    size: 100,
    minSize: 75,
    sortable: false,
  },
  {
    key: 'startedAt',
    label: t('buildsView.list.started'),
    size: 155,
    minSize: 120,
    sortable: false,
  },
]);
const matching = computed(() => {
  const needle = query.value.trim().toLowerCase();
  return builds.value.filter(
    (build) =>
      (!host.value || build.hostId === host.value) &&
      (build.tag.toLowerCase().includes(needle) ||
        (build.gitUrl ?? '').toLowerCase().includes(needle)),
  );
});
const byResult = computed(() => ({
  all: matching.value,
  building: matching.value.filter((build) => isActive(build.status)),
  failed: matching.value.filter(
    (build) => build.status === 'failed' || build.status === 'interrupted',
  ),
  base: matching.value.filter((build) => build.baseChanged),
}));
const sorted = computed(() =>
  [...byResult.value[filter.value]].sort(
    (a, b) =>
      Number(isActive(b.status)) - Number(isActive(a.status)) ||
      Date.parse(b.startedAt) - Date.parse(a.startedAt),
  ),
);
const rows = computed(() => sorted.value.slice(0, shown.value));
watch([filter, host, query], () => {
  shown.value = 50;
});

function statusText(build: BuildSummary) {
  const step = progress.value[build.id];
  return build.status === 'running' && step
    ? t('buildsView.status.progress', step)
    : t(`buildsView.status.${build.status}`);
}

function duration(build: BuildSummary) {
  const live = isActive(build.status);
  const time = formatDuration(durationMs(build.startedAt, build.finishedAt, now.value), live);
  return live ? t('buildsView.list.soFar', { time }) : time;
}

async function cancel(build: BuildSummary) {
  cancelling.value = build.id;
  actionError.value = '';
  try {
    await cancelBuild(build.id);
    await refresh();
  } catch (failure) {
    actionError.value = errorMessage(failure);
  } finally {
    cancelling.value = undefined;
  }
}
</script>

<template>
  <section class="space-y-4" :aria-label="t('buildsView.crumb')">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h2 class="text-xl font-semibold dd-text">{{ t('buildsView.crumb') }}</h2>
      <RouterLink :to="ROUTES.BUILD_NEW" class="inline-flex min-h-11 items-center dd-rounded px-3 font-semibold build-main-link">
        {{ t('buildsView.newBuild') }}
      </RouterLink>
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <input v-model="query" type="search" :placeholder="t('buildsView.list.search')" :aria-label="t('buildsView.list.search')"
             class="min-h-11 w-full sm:w-auto min-w-48 dd-rounded dd-border dd-bg px-3 text-base md:text-sm dd-text" />
      <div class="flex flex-wrap gap-1" role="group" :aria-label="t('buildsView.list.filters')">
        <AppButton v-for="kind in filters" :key="kind" size="sm" :variant="kind === filter ? 'info-subtle' : 'plain'"
                   :aria-pressed="kind === filter" @click="filter = kind">
          {{ t(`buildsView.list.${kind}`) }} <span class="ms-1 tabular-nums">{{ byResult[kind].length }}</span>
        </AppButton>
      </div>
      <select v-if="showHost" v-model="host" :aria-label="t('buildsView.list.host')"
              class="min-h-11 dd-rounded dd-border dd-bg px-2 text-base md:text-sm dd-text">
        <option value="">{{ t('buildsView.list.allHosts') }}</option>
        <option v-for="entry in hosts" :key="entry.id" :value="entry.id">{{ entry.name }}</option>
      </select>
      <AppButton size="sm" variant="plain" :disabled="loading" @click="refresh">{{ t('imagesView.refresh') }}</AppButton>
    </div>

    <p v-if="loading" class="dd-text-muted" role="status">{{ t('buildsView.list.loading') }}</p>
    <p v-if="error || actionError || rebuildError" class="dd-text-danger" role="alert">
      {{ actionError || rebuildError || (updatedAt
        ? t('buildsView.list.stale', { time: new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(updatedAt) })
        : error) }}
    </p>
    <p v-if="!loading && !error && !builds.length" class="dd-rounded dd-bg-card p-4 dd-text-muted">{{ t('buildsView.list.empty') }}</p>
    <div v-else-if="!loading && builds.length && !rows.length" class="flex flex-wrap items-center gap-2 dd-rounded dd-bg-card p-4">
      <span class="dd-text-muted">{{ t('buildsView.list.noMatch') }}</span>
      <AppButton size="sm" variant="outlined" @click="filter = 'all'; query = ''; host = ''">{{ t('buildsView.list.clear') }}</AppButton>
    </div>
    <DataTable v-if="rows.length" :rows="rows" :columns="columns" row-key="id" show-actions actions-width="116px"
               @row-click="router.push(details($event.id))">
      <template #cell-tag="{ row }">
        <RouterLink :to="details(row.id)" class="min-h-11 md:min-h-0 inline-flex items-center font-mono font-semibold dd-text-info"
                    data-test="build-row" :title="row.tag" :aria-label="row.tag" @click.stop @keydown.enter.stop>
          {{ middleTruncate(row.tag, showHost ? 29 : 36) }}
        </RouterLink>
      </template>
      <template #cell-status="{ row }">
        <BuildStatusLabel :status="row.status" :label="statusText(row)" />
        <span v-if="row.baseChanged" class="block mt-1 text-xs dd-text-warning">{{ t('buildsView.list.baseUpdated') }}</span>
        <span v-else-if="row.lastPush?.status === 'succeeded'" class="block mt-1 text-xs dd-text-muted">
          {{ t('buildsView.list.pushedTo', { host: row.lastPush.destination.split('/')[0] }) }}
        </span>
      </template>
      <template #cell-source="{ row }">
        <span class="dd-text-muted">{{ row.gitUrl ? sourceLabel(row.gitUrl) : t('buildsView.list.dockerfile') }}</span>
      </template>
      <template #cell-duration="{ row }">
        <span class="tabular-nums dd-text-muted">{{ duration(row) }}</span>
      </template>
      <template #cell-startedAt="{ row }">
        <time :datetime="row.startedAt" class="dd-text-muted">
          {{ formatStarted(row.startedAt, locale, now, t('buildsView.list.justNow')) }}
        </time>
      </template>
      <template #actions="{ row }">
        <AppButton v-if="row.status === 'running' || row.status === 'queued'" size="sm" variant="outlined"
                   :disabled="!!cancelling" @click.stop="cancel(row)" @keydown.enter.stop @keydown.space.stop>
          {{ t('buildsView.detail.cancel') }}
        </AppButton>
        <AppButton v-else-if="row.baseChanged" size="sm" variant="outlined" :disabled="busy"
                   @click.stop="rebuild(row.id, row.tag)" @keydown.enter.stop @keydown.space.stop>
          {{ t('buildsView.detail.rebuild') }}
        </AppButton>
      </template>
    </DataTable>
    <div v-if="rows.length" class="flex flex-wrap items-center justify-between">
      <p class="text-xs dd-text-muted">{{ t('buildsView.list.showing', { shown: rows.length, total: sorted.length }) }}</p>
      <AppButton v-if="rows.length < sorted.length" size="sm" variant="outlined" @click="shown += 50">{{ t('buildsView.list.more') }}</AppButton>
    </div>
  </section>
</template>

<style scoped>
.build-main-link {
  background: var(--color-drydock-secondary);
  color: var(--dd-text-on-secondary, #fff);
}
</style>
