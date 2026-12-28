<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ContainerStatsSummarySnapshot } from '../../../services/stats';
import { getUsageThreshold } from '../../../utils/stats-thresholds';
import DashboardMeter from './DashboardMeter.vue';
import DashboardWidgetHeader from './DashboardWidgetHeader.vue';

interface Props {
  editMode: boolean;
  summary: ContainerStatsSummarySnapshot;
}

const props = defineProps<Props>();

const { t, locale } = useI18n();

const emit = defineEmits<{
  viewAll: [];
}>();

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

function toBytes(value: number): { amount: string; unit: string } {
  let amount = Math.max(0, Number.isFinite(value) ? value : 0);
  let index = 0;
  while (amount >= 1024 && index < UNITS.length - 1) {
    amount /= 1024;
    index += 1;
  }
  return { amount: amount.toFixed(index === 0 ? 0 : 1), unit: UNITS[index]! };
}

const memoryTotal = computed(() => {
  const used = toBytes(props.summary.totalMemoryUsageBytes);
  const limit = toBytes(props.summary.totalMemoryLimitBytes);
  return t('dashboardView.resourceUsage.memoryOf', {
    used: used.unit === limit.unit ? used.amount : `${used.amount} ${used.unit}`,
    limit: `${limit.amount} ${limit.unit}`,
  });
});

const METER_STATES = {
  healthy: 'normal',
  warning: 'warning',
  critical: 'over',
} as const satisfies Record<ReturnType<typeof getUsageThreshold>, string>;

type MeterState = (typeof METER_STATES)[keyof typeof METER_STATES];

function meterState(percent: number): MeterState {
  return METER_STATES[getUsageThreshold(percent)];
}

function formatPercent(percent: number, digits = 0): string {
  return new Intl.NumberFormat(locale.value, {
    style: 'percent',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(percent / 100);
}

/** The words behind the warning icon, so a high value is not told by color alone. */
function stateLabel(state: MeterState): string {
  if (state === 'normal') return '';
  return state === 'over'
    ? t('dashboardView.resourceUsage.veryHigh')
    : t('dashboardView.resourceUsage.high');
}

const totals = computed(() => [
  {
    key: 'cpu',
    label: t('dashboardView.resourceUsage.cpu'),
    value: formatPercent(props.summary.avgCpuPercent, 1),
    percent: props.summary.avgCpuPercent,
  },
  {
    key: 'memory',
    label: t('dashboardView.resourceUsage.memory'),
    value: `${memoryTotal.value} (${formatPercent(props.summary.totalMemoryPercent, 1)})`,
    percent: props.summary.totalMemoryPercent,
  },
]);

const rootEl = ref<HTMLElement | null>(null);
const headerEl = ref<HTMLElement | null>(null);
const totalsEl = ref<HTMLElement | null>(null);
const containerHeight = ref(999);
const containerWidth = ref(0);
// Measured height of the header and totals block, which wrap at narrow widths.
const chromeHeight = ref(0);
const fontScale = ref(1);

// Unscaled px below the totals block: body padding, section spacing, list labels and footer.
// A row is one list line plus its gap; the lists sit side by side once there is room.
const SIDE_BY_SIDE_WIDTH = 620;
const STACKED_BASE_HEIGHT = 108;
const SIDE_BY_SIDE_BASE_HEIGHT = 92;
const ROW_HEIGHT = 26;
const MAX_ROWS = 5;

let observer: ResizeObserver | null = null;

onMounted(() => {
  if (!rootEl.value || typeof ResizeObserver === 'undefined') return;
  observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      if (entry.target === totalsEl.value || entry.target === headerEl.value) continue;
      containerHeight.value = entry.contentRect.height;
      containerWidth.value = entry.contentRect.width;
    }
    chromeHeight.value = (headerEl.value?.offsetHeight ?? 0) + (totalsEl.value?.offsetHeight ?? 0);
    fontScale.value =
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 || 1;
  });
  observer.observe(rootEl.value);
  if (headerEl.value) observer.observe(headerEl.value);
  if (totalsEl.value) observer.observe(totalsEl.value);
});

onBeforeUnmount(() => {
  observer?.disconnect();
});

const sideBySide = computed(() => containerWidth.value >= SIDE_BY_SIDE_WIDTH * fontScale.value);

// Only whole rows: as many per list as fit under the header and totals.
const topListLimit = computed(() => {
  const base = sideBySide.value ? SIDE_BY_SIDE_BASE_HEIGHT : STACKED_BASE_HEIGHT;
  const rowCost = sideBySide.value ? ROW_HEIGHT : ROW_HEIGHT * 2;
  const spare = containerHeight.value - chromeHeight.value - base * fontScale.value;
  const rows = Math.floor(spare / (rowCost * fontScale.value));
  return Math.max(0, Math.min(MAX_ROWS, rows));
});

const lists = computed(() => [
  {
    key: 'cpu',
    title: t('dashboardView.resourceUsage.topCpu'),
    empty: t('dashboardView.resourceUsage.noCpuData'),
    rows: props.summary.topCpu
      .slice(0, topListLimit.value)
      .map((row) => ({ id: row.id, name: row.name, percent: row.cpuPercent })),
  },
  {
    key: 'memory',
    title: t('dashboardView.resourceUsage.topMemory'),
    empty: t('dashboardView.resourceUsage.noMemoryData'),
    rows: props.summary.topMemory
      .slice(0, topListLimit.value)
      .map((row) => ({ id: row.id, name: row.name, percent: row.memoryPercent })),
  },
]);
</script>

<template>
  <div
    ref="rootEl"
    :aria-label="t('dashboardView.resourceUsage.title')"
    class="dashboard-widget dd-rounded overflow-hidden flex flex-col"
    :style="{ backgroundColor: 'var(--dd-bg-card)' }">
    <div ref="headerEl" data-test="resource-usage-header" class="shrink-0">
      <DashboardWidgetHeader
        :title="t('dashboardView.resourceUsage.title')"
        icon="uptime"
        :edit-mode="editMode"
        :view-all-label="t('dashboardView.viewAll')"
        @view-all="emit('viewAll')" />
    </div>

    <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain dd-scroll-stable dd-touch-scroll flex flex-col gap-3 p-3.5 tabular-nums">
      <div ref="totalsEl" data-test="resource-usage-totals" class="shrink-0 space-y-2.5">
        <div v-for="total in totals" :key="total.key" :data-test="`resource-total-${total.key}`" class="text-2xs-plus">
          <div class="flex flex-wrap items-center justify-between gap-x-2 mb-1">
            <span class="dd-text-muted">{{ total.label }}</span>
            <span class="inline-flex flex-wrap items-center gap-1 font-semibold dd-text">
              <AppIcon
                v-if="meterState(total.percent) !== 'normal'"
                name="warning"
                :size="12"
                role="img"
                :aria-label="stateLabel(meterState(total.percent))" />
              {{ total.value }}
            </span>
          </div>
          <DashboardMeter :percent="total.percent" :state="meterState(total.percent)" />
        </div>
      </div>

      <div v-if="topListLimit > 0" class="grid gap-3" :class="sideBySide ? 'grid-cols-2 gap-x-6' : 'grid-cols-1'">
        <div v-for="list in lists" :key="list.key" :data-test="`resource-list-${list.key}`" class="min-w-0">
          <div class="text-2xs-plus font-semibold mb-1.5 dd-text-muted">{{ list.title }}</div>
          <div class="space-y-1.5">
            <div
              v-for="row in list.rows"
              :key="row.id"
              :data-test="`top-${list.key}-row`"
              class="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_minmax(3.25rem,max-content)] @max-[16rem]/widget:grid-cols-[minmax(0,3fr)_minmax(1rem,1fr)_minmax(3rem,max-content)] items-center gap-2 min-h-5 text-2xs-plus">
              <span class="min-w-0 truncate dd-text" :title="row.name">{{ row.name }}</span>
              <DashboardMeter :percent="row.percent" :state="meterState(row.percent)" />
              <span class="inline-flex items-center justify-end gap-1 font-semibold dd-text">
                <AppIcon
                  v-if="meterState(row.percent) !== 'normal'"
                  name="warning"
                  :size="12"
                  role="img"
                  :aria-label="stateLabel(meterState(row.percent))" />
                {{ formatPercent(row.percent) }}
              </span>
            </div>
            <div v-if="list.rows.length === 0" class="text-2xs-plus dd-text-muted">{{ list.empty }}</div>
          </div>
        </div>
      </div>

      <div data-test="resource-usage-watched" class="mt-auto text-2xs dd-text-muted">
        {{ t('dashboardView.resourceUsage.totalUsage', { watched: summary.watchedCount }) }}
      </div>
    </div>
  </div>
</template>
