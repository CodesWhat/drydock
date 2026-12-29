<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  OPERATIONS_SUMMARY_RANGES,
  type OperationsSummary,
  type OperationsSummaryRange,
} from '../../../services/operations';
import DashboardWidgetHeader from './DashboardWidgetHeader.vue';

interface Props {
  editMode: boolean;
  summary: OperationsSummary | undefined;
  range: OperationsSummaryRange;
  error: string | null;
  loading: boolean;
}

const props = defineProps<Props>();

const { t, n, locale } = useI18n();
const today = ref(new Date().toISOString().slice(0, 10));
let midnight: ReturnType<typeof setTimeout>;
function refreshDay() {
  const now = new Date();
  today.value = now.toISOString().slice(0, 10);
  const next = now.setUTCHours(24, 0, 0, 0);
  midnight = setTimeout(refreshDay, next - Date.now());
}
onMounted(refreshDay);
onScopeDispose(() => clearTimeout(midnight));

const emit = defineEmits<{
  retry: [];
  'update:range': [range: OperationsSummaryRange];
}>();

const OUTCOMES = [
  {
    key: 'applied',
    color: 'var(--dd-success-text)',
    text: 'var(--dd-success-badge)',
    icon: 'check',
  },
  { key: 'failed', color: 'var(--dd-danger-text)', text: 'var(--dd-danger-badge)', icon: 'xmark' },
  { key: 'rolledBack', color: 'var(--dd-warning-text)', text: 'var(--dd-warning-badge)', icon: '' },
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

/** First, middle and last day under the bars; the last one reads "Today" when it is. */
const axisLabels = computed(() => {
  const days = props.summary?.days ?? [];
  if (days.length === 0) return [];
  const formatter = new Intl.DateTimeFormat(locale.value, {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
  const indexes = [...new Set([0, Math.floor((days.length - 1) / 2), days.length - 1])];
  return indexes.map((index) => {
    const { date } = days[index]!;
    if (date === today.value) return t('dashboardView.operationsHistory.today');
    const parsed = Date.parse(date);
    return Number.isNaN(parsed) ? date : formatter.format(parsed);
  });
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
    <DashboardWidgetHeader
      :title="t('dashboardView.operationsHistory.title')"
      icon="updates"
      :edit-mode="editMode">
      <div
        role="group"
        :aria-label="t('dashboardView.operationsHistory.rangeLabel')"
        class="flex items-center gap-0.5 p-0.5 my-1 dd-rounded"
        :style="{ backgroundColor: 'var(--dd-bg-card)' }">
        <AppButton
          v-for="option in OPERATIONS_SUMMARY_RANGES"
          :key="option"
          size="xs"
          variant="plain"
          weight="none"
          class="whitespace-nowrap dd-text"
          :class="option === range ? 'font-bold shadow-sm' : 'font-medium'"
          :style="option === range ? { backgroundColor: 'var(--dd-widget-selected)', color: 'var(--dd-band-text)' } : undefined"
          :data-range="option"
          :aria-pressed="option === range"
          @click="emit('update:range', option)">{{ rangeLabel(option) }}</AppButton>
      </div>
    </DashboardWidgetHeader>

    <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain dd-scroll-stable flex flex-col p-3.5 gap-2 tabular-nums">
      <div v-if="loading" class="text-2xs-plus dd-text-muted">{{ t('dashboardView.operationsHistory.loading') }}</div>
      <div v-else-if="error && !summary" role="alert" class="text-2xs-plus dd-text-danger">
        {{ t('dashboardView.operationsHistory.loadFailed') }}
        <AppButton size="sm" variant="plain" @click="emit('retry')">{{ t('common.retry') }}</AppButton>
      </div>
      <div v-else-if="!summary || totalCount === 0" data-history-empty class="text-2xs-plus dd-text-muted">
        {{ t('dashboardView.operationsHistory.empty') }}
      </div>
      <template v-else>
        <div data-history-totals class="shrink-0 flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs-plus font-semibold">
          <span class="text-sm font-bold dd-text">{{ t('dashboardView.operationsHistory.updates', { count: totalCount }, totalCount) }}</span>
          <span
            v-for="outcome in OUTCOMES"
            :key="outcome.key"
            class="inline-flex items-center gap-1"
            :style="{ color: outcome.text }">
            <AppIcon v-if="outcome.icon" :name="outcome.icon" :size="12" />
            {{ n(summary.totals[outcome.key]) }} {{ t(`dashboardView.operationsHistory.${outcome.key}`) }}
          </span>
        </div>
        <div
          role="img"
          data-history-chart
          :aria-label="chartSummary"
          class="flex-1 min-h-[3rem] flex items-end gap-0.5"
          :style="{ borderBottom: '1px solid color-mix(in srgb, var(--dd-text) 18%, transparent)' }">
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
        <div data-history-axis aria-hidden="true" class="shrink-0 flex items-center justify-between gap-2 text-2xs dd-text-muted">
          <span v-for="(label, index) in axisLabels" :key="index" class="whitespace-nowrap">{{ label }}</span>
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
