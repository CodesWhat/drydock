<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import AppStatusIndicator from '@/components/AppStatusIndicator.vue';
import type { DashboardVulnerabilityRow } from '../dashboardTypes';

interface SecuritySeverityTotals {
  critical: number;
  high: number;
  low: number;
  medium: number;
}

interface Props {
  editMode: boolean;
  securityCleanPercent: number;
  securityCleanCount: number;
  securityIssuePercent: number;
  securityIssueCount: number;
  securityNotScannedPercent: number;
  securityNotScannedCount: number;
  securitySeverityTotals: SecuritySeverityTotals;
  securityTotalCount: number;
  showSecuritySeverityBreakdown: boolean;
  vulnerabilities: DashboardVulnerabilityRow[];
}

const props = defineProps<Props>();

const { t } = useI18n();
const coverageRows = computed(() => [
  {
    label: t('dashboardView.securityOverview.issues'),
    count: props.securityIssueCount,
    percent: props.securityIssuePercent,
    color: 'var(--dd-danger)',
  },
  {
    label: t('dashboardView.securityOverview.notScanned'),
    count: props.securityNotScannedCount,
    percent: props.securityNotScannedPercent,
    color: 'var(--dd-neutral)',
  },
  {
    label: t('dashboardView.securityOverview.clean'),
    count: props.securityCleanCount,
    percent: props.securityCleanPercent,
    color: 'var(--dd-success)',
  },
]);

const emit = defineEmits<{
  viewAll: [];
}>();

function handleViewAll() {
  emit('viewAll');
}

function severityTone(severity: DashboardVulnerabilityRow['severity']) {
  return severity === 'CRITICAL' ? 'danger' : 'warning';
}

// Reuses the securityView.badge.critical/high catalog (already fully
// translated in all 16 locales, and already the vocabulary SecurityView.vue's
// own severityBadgeLabel uses for the same per-item severity badge) instead
// of minting a duplicate key.
function severityLabel(severity: DashboardVulnerabilityRow['severity']) {
  return severity === 'CRITICAL' ? t('securityView.badge.critical') : t('securityView.badge.high');
}

const rootEl = ref<HTMLElement | null>(null);
const containerHeight = ref(999);

let observer: ResizeObserver | null = null;

onMounted(() => {
  if (!rootEl.value) return;
  observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      containerHeight.value = entry.contentRect.height;
    }
  });
  observer.observe(rootEl.value);
});

onBeforeUnmount(() => {
  observer?.disconnect();
});

// Progressive collapse thresholds
const showHeader = ref(true);
const showLegend = ref(true);
const showBreakdown = ref(true);
const showVulns = ref(true);

// Reactively update based on height
import { watchEffect } from 'vue';
watchEffect(() => {
  const h = containerHeight.value;
  showVulns.value = h >= 400;
  showBreakdown.value = h >= 300;
  showLegend.value = h >= 200;
  showHeader.value = h >= 200;
});
</script>

<template>
  <div
    ref="rootEl"
    :aria-label="t('dashboardView.securityOverview.title')"
    class="dashboard-widget dd-rounded overflow-hidden flex flex-col"
    :style="{ backgroundColor: 'var(--dd-bg-card)' }">

    <!-- Header — hides when very small -->
    <div v-if="showHeader" class="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2" :style="{ borderBottom: '1px solid var(--dd-border)' }">
      <div class="flex items-center gap-2">
        <div v-if="editMode" class="drag-handle dd-drag-handle" v-tooltip.top="t('dashboardView.dragToReorder')"><AppIcon name="ph:dots-six-vertical" :size="14" /></div>
        <AppIcon name="security" :size="14" class="text-drydock-accent" />
        <h2 class="dd-text-heading-section dd-text">{{ t('dashboardView.securityOverview.title') }}</h2>
      </div>
      <AppButton size="compact" variant="link-secondary" weight="medium" class="text-2xs-plus whitespace-nowrap" @click="handleViewAll">{{ t('dashboardView.viewAll') }}</AppButton>
    </div>

    <div class="flex-1 min-h-0 overflow-auto px-3 py-2 flex flex-col items-center relative">
      <!-- Drag handle when header is hidden — pinned top-left -->
      <div v-if="!showHeader && editMode" class="drag-handle dd-drag-handle absolute top-2 left-2 z-10" v-tooltip.top="t('dashboardView.dragToReorder')"><AppIcon name="ph:dots-six" :size="14" /></div>

      <div class="w-full text-xs dd-text tabular-nums" :class="showBreakdown?'mb-3':''">
        <div v-if="showLegend" class="font-semibold mb-1">{{ securityTotalCount }} {{ t('dashboardView.securityOverview.images') }}</div>
        <div v-for="row in coverageRows" :key="row.label" data-test="coverage-row" class="grid grid-cols-[minmax(0,1fr)_1fr_auto] items-center gap-2 py-0.5">
          <span class="truncate" :title="row.label">{{ row.label }}</span>
          <div aria-hidden="true" class="h-1.5 dd-bg-elevated rounded-full overflow-hidden">
            <div class="h-full rounded-full" :style="{width:row.percent+'%',backgroundColor:row.color}" />
          </div>
          <span class="min-w-6 text-end">{{ row.count }}</span>
        </div>
      </div>

      <!-- Severity breakdown -->
      <div v-if="showBreakdown && showSecuritySeverityBreakdown" data-test="security-severity-breakdown" class="w-full mb-5">
        <div class="dd-text-label mb-2 dd-text-muted">{{ t('dashboardView.securityOverview.severityBreakdown') }}</div>
        <div class="grid grid-cols-2 gap-2">
          <div class="flex items-center justify-between px-2 py-1.5 dd-rounded dd-bg-danger-muted">
            <AppStatusIndicator marker="none" tone="danger" size="sm" :label="t('dashboardView.securityOverview.critical', { count: securitySeverityTotals.critical })" />
          </div>
          <div class="flex items-center justify-between px-2 py-1.5 dd-rounded dd-bg-warning-muted">
            <AppStatusIndicator marker="none" tone="warning" size="sm" :label="t('dashboardView.securityOverview.high', { count: securitySeverityTotals.high })" />
          </div>
          <div class="flex items-center justify-between px-2 py-1.5 dd-rounded dd-bg-caution-muted">
            <AppStatusIndicator marker="none" tone="caution" size="sm" :label="t('dashboardView.securityOverview.medium', { count: securitySeverityTotals.medium })" />
          </div>
          <div class="flex items-center justify-between px-2 py-1.5 dd-rounded dd-bg-info-muted">
            <AppStatusIndicator marker="none" tone="info" size="sm" :label="t('dashboardView.securityOverview.low', { count: securitySeverityTotals.low })" />
          </div>
        </div>
      </div>

      <!-- Top Vulnerabilities -->
      <template v-if="showVulns">
        <div class="w-full mb-4" :style="{ borderTop: '1px solid var(--dd-border)' }" />
        <div class="w-full dd-text-label mb-3 dd-text-muted">{{ t('dashboardView.securityOverview.topVulnerabilities') }}</div>
        <div class="w-full space-y-2.5 overflow-y-auto overscroll-contain dd-scroll-stable dd-touch-scroll max-h-[200px]">
          <div v-for="vuln in vulnerabilities" :key="vuln.id"
            class="flex items-start gap-3 p-2.5 dd-rounded"
            :style="{ backgroundColor: 'var(--dd-bg-inset)' }">
            <div class="shrink-0 mt-0.5">
              <AppStatusIndicator
                size="xs"
                :tone="severityTone(vuln.severity)"
                :label="severityLabel(vuln.severity)" />
            </div>
            <div class="flex-1 min-w-0">
              <div class="text-2xs-plus font-semibold truncate dd-text">{{ vuln.id }}</div>
              <div class="text-2xs mt-0.5 truncate dd-text-muted">{{ vuln.package }} &middot; {{ vuln.image }}</div>
            </div>
          </div>
          <div v-if="vulnerabilities.length === 0"
            class="p-2.5 dd-rounded text-2xs-plus text-center dd-text-muted"
            :style="{ backgroundColor: 'var(--dd-bg-inset)' }">
            {{ t('dashboardView.securityOverview.noVulnerabilities') }}
          </div>
        </div>
      </template>
    </div>
  </div>
</template>
