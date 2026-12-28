<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  OPERATIONS_SUMMARY_RANGES,
  type OperationsSummary,
  type OperationsSummaryRange,
} from '../../../services/operations';

interface Props {
  editMode: boolean;
  summary: OperationsSummary | undefined;
  range: OperationsSummaryRange;
  error: string | null;
  loading: boolean;
}

const props = defineProps<Props>();

const { t, locale } = useI18n();

const emit = defineEmits<{
  retry: [];
  'update:range': [range: OperationsSummaryRange];
}>();

const OUTCOMES = [
  { key: 'applied', color: 'var(--dd-success)' },
  { key: 'failed', color: 'var(--dd-danger)' },
  { key: 'rolledBack', color: 'var(--dd-warning)' },
] as const;

const totalCount = computed(() => {
  const totals = props.summary?.totals;
  return totals ? totals.applied + totals.failed + totals.rolledBack : 0;
});

const maxDayCount = computed(() =>
  Math.max(
    1,
    ...(props.summary?.days ?? []).map((day) => day.applied + day.failed + day.rolledBack),
  ),
);

const chartSummary = computed(() => {
  const totals = props.summary?.totals;
  return t('dashboardView.operationsHistory.summary', {
    days: props.summary?.days.length ?? 0,
    applied: totals?.applied ?? 0,
    failed: totals?.failed ?? 0,
    rolledBack: totals?.rolledBack ?? 0,
  });
});

const dateRange = computed(() => {
  if (!props.summary) return '';
  const from = Date.parse(props.summary.from);
  const to = Date.parse(props.summary.to);
  if (!(from <= to)) return '';
  const formatter = new Intl.DateTimeFormat(locale.value, {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
  return formatter.formatRange(from, to);
});

function rangeLabel(range: OperationsSummaryRange): string {
  if (range === '7d') return t('dashboardView.operationsHistory.range7d');
  if (range === '90d') return t('dashboardView.operationsHistory.range90d');
  return t('dashboardView.operationsHistory.range30d');
}

function dayTitle(day: { date: string; applied: number; failed: number; rolledBack: number }) {
  return t('dashboardView.operationsHistory.dayTitle', day);
}

function segmentHeight(count: number): string {
  return `${(count / maxDayCount.value) * 100}%`;
}
</script>

<template>
  <div
    :aria-label="t('dashboardView.operationsHistory.title')"
    class="dashboard-widget dd-rounded overflow-hidden flex flex-col"
    :style="{ backgroundColor: 'var(--dd-bg-card)' }">
    <div class="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2" :style="{ borderBottom: '1px solid var(--dd-border)' }">
      <div class="flex items-center gap-2 min-w-0">
        <div v-if="editMode" class="drag-handle dd-drag-handle" v-tooltip.top="t('dashboardView.dragToReorder')"><AppIcon name="ph:dots-six-vertical" :size="14" /></div>
        <AppIcon name="updates" :size="14" class="text-drydock-secondary" />
        <h2 class="dd-text-heading-section dd-text truncate">{{ t('dashboardView.operationsHistory.title') }}</h2>
      </div>
      <span v-if="dateRange && !loading" data-history-window class="text-xs dd-text-secondary tabular-nums">
        {{ totalCount }} · {{ dateRange }}
      </span>
      <div role="group" :aria-label="t('dashboardView.operationsHistory.rangeLabel')" class="flex flex-wrap items-center gap-1">
        <AppButton
          v-for="option in OPERATIONS_SUMMARY_RANGES"
          :key="option"
          size="compact"
          :variant="option === range ? 'secondary' : 'text-muted'"
          weight="medium"
          class="text-2xs-plus"
          :data-range="option"
          :aria-pressed="option === range"
          @click="emit('update:range', option)">{{ rangeLabel(option) }}</AppButton>
      </div>
    </div>

    <div class="flex-1 min-h-0 flex flex-col p-4 gap-3">
      <div v-if="loading" class="text-2xs-plus dd-text-muted">{{ t('dashboardView.operationsHistory.loading') }}</div>
      <div v-else-if="error && !summary" role="alert" class="text-2xs-plus dd-text-danger">
        {{ t('dashboardView.operationsHistory.loadFailed') }}
        <AppButton size="sm" variant="plain" @click="emit('retry')">{{ t('common.retry') }}</AppButton>
      </div>
      <div
        v-else-if="!summary || totalCount === 0"
        data-history-empty
        class="p-3 dd-rounded text-2xs-plus text-center dd-text-muted"
        :style="{ backgroundColor: 'var(--dd-bg-inset)' }">
        {{ t('dashboardView.operationsHistory.empty') }}
      </div>
      <template v-else>
        <div
          role="img"
          data-history-chart
          :aria-label="chartSummary"
          class="flex-1 min-h-[80px] flex items-end gap-px">
          <div
            v-for="day in summary.days"
            :key="day.date"
            data-history-day
            :title="dayTitle(day)"
            class="flex-1 min-w-0 h-full flex flex-col-reverse justify-start">
            <div
              v-for="outcome in OUTCOMES"
              :key="outcome.key"
              :data-outcome="outcome.key"
              :style="{ height: segmentHeight(day[outcome.key]), backgroundColor: outcome.color }" />
          </div>
        </div>
        <div class="shrink-0 flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs dd-text-muted">
          <span v-for="outcome in OUTCOMES" :key="outcome.key" class="inline-flex items-center gap-1.5">
            <span class="inline-block w-2 h-2 dd-rounded-sm" :style="{ backgroundColor: outcome.color }" />
            {{ t(`dashboardView.operationsHistory.${outcome.key}`) }}
            <span class="font-semibold dd-text">{{ summary.totals[outcome.key] }}</span>
          </span>
        </div>
        <div role="table" class="sr-only" data-history-table :aria-label="chartSummary">
          <div role="rowgroup">
            <div role="row">
              <span role="columnheader">{{ t('dashboardView.operationsHistory.date') }}</span>
              <span v-for="outcome in OUTCOMES" :key="outcome.key" role="columnheader">{{ t(`dashboardView.operationsHistory.${outcome.key}`) }}</span>
            </div>
          </div>
          <div role="rowgroup">
            <div v-for="day in summary.days" :key="day.date" role="row" data-history-row>
              <span role="rowheader">{{ day.date }}</span>
              <span v-for="outcome in OUTCOMES" :key="outcome.key" role="cell">{{ day[outcome.key] }}</span>
            </div>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>
