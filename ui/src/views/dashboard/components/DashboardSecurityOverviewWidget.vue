<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import AppStatusIndicator from '@/components/AppStatusIndicator.vue';
import type { DashboardVulnerabilityRow } from '../dashboardTypes';
import DashboardMeter from './DashboardMeter.vue';
import DashboardWidgetHeader from './DashboardWidgetHeader.vue';

interface SecuritySeverityTotals {
  critical: number;
  high: number;
  low: number;
  medium: number;
}

interface Props {
  editMode: boolean;
  securityCleanCount: number;
  securityIssueCount: number;
  securityNotScannedCount: number;
  securitySeverityTotals: SecuritySeverityTotals;
  securityTotalCount: number;
  showSecuritySeverityBreakdown: boolean;
  vulnerabilities: DashboardVulnerabilityRow[];
}

const props = defineProps<Props>();

const { t, n } = useI18n();

const emit = defineEmits<{
  viewAll: [];
}>();

const SEVERITIES = [
  { key: 'critical', fill: 'var(--dd-danger)', text: 'var(--dd-danger-badge)' },
  { key: 'high', fill: 'var(--dd-warning)', text: 'var(--dd-warning-badge)' },
  { key: 'medium', fill: 'var(--dd-caution)', text: 'var(--dd-caution-badge)' },
  { key: 'low', fill: 'var(--dd-info)', text: 'var(--dd-info-badge)' },
] as const;

const severityRows = computed(() => {
  const largest = Math.max(1, ...SEVERITIES.map(({ key }) => props.securitySeverityTotals[key]));
  return SEVERITIES.map((severity) => {
    const count = props.securitySeverityTotals[severity.key];
    return {
      ...severity,
      label: t(`securityView.badge.${severity.key}`),
      count,
      percent: (count / largest) * 100,
    };
  });
});

const coverage = computed(() =>
  [
    `${n(props.securityCleanCount)} ${t('dashboardView.securityOverview.clean')}`,
    `${n(props.securityNotScannedCount)} ${t('dashboardView.securityOverview.notScanned')}`,
  ].join(', '),
);

function severityColor(severity: DashboardVulnerabilityRow['severity']) {
  return severity === 'CRITICAL' ? 'var(--dd-danger-badge)' : 'var(--dd-warning-badge)';
}

// Reuses the securityView.badge.critical/high catalog, the same vocabulary SecurityView.vue
// uses for the per-item severity badge.
function severityLabel(severity: DashboardVulnerabilityRow['severity']) {
  return severity === 'CRITICAL' ? t('securityView.badge.critical') : t('securityView.badge.high');
}
</script>

<template>
  <div
    :aria-label="t('dashboardView.securityOverview.title')"
    class="dashboard-widget dd-rounded overflow-hidden flex flex-col"
    :style="{ backgroundColor: 'var(--dd-bg-card)' }">
    <DashboardWidgetHeader
      :title="t('dashboardView.securityOverview.title')"
      icon="security"
      :edit-mode="editMode"
      :view-all-label="t('dashboardView.viewAll')"
      @view-all="emit('viewAll')" />

    <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain dd-scroll-stable dd-touch-scroll flex flex-col gap-3 p-3.5 tabular-nums">
      <div v-if="securityTotalCount === 0" data-test="security-empty" class="text-2xs-plus dd-text-muted">
        {{ t('imagesView.empty.title') }}
      </div>
      <div v-else data-test="security-headline">
        <div class="text-sm-plus font-bold dd-text">
          {{ t('dashboardView.securityOverview.headline', { issues: securityIssueCount, total: securityTotalCount }) }}
        </div>
        <div class="text-2xs-plus dd-text-muted">{{ coverage }}</div>
      </div>

      <div v-if="showSecuritySeverityBreakdown" data-test="security-severity-breakdown" class="space-y-1.5">
        <div class="text-2xs-plus font-semibold dd-text-muted">{{ t('dashboardView.securityOverview.severityBreakdown') }}</div>
        <div
          v-for="row in severityRows"
          :key="row.key"
          data-test="severity-row"
          class="grid grid-cols-[minmax(4.5rem,max-content)_minmax(0,1fr)_minmax(1.5rem,max-content)] items-center gap-3 text-2xs-plus">
          <AppStatusIndicator marker="none" size="md" wrap :label="row.label" :style="{ color: row.text }" />
          <DashboardMeter :percent="row.percent" :color="row.fill" />
          <span class="text-end font-semibold dd-text">{{ row.count }}</span>
        </div>
      </div>

      <!-- Only when the widget is tall enough to hold it under the summary. -->
      <div data-test="security-vulnerabilities" class="hidden [@container_widget_(min-height:28rem)]:block space-y-2">
        <div class="text-2xs-plus font-semibold dd-text-muted">{{ t('dashboardView.securityOverview.topVulnerabilities') }}</div>
        <div v-for="vuln in vulnerabilities" :key="vuln.id" data-test="vulnerability-row" class="flex items-baseline gap-3 text-2xs-plus">
          <AppStatusIndicator
            class="shrink-0"
            marker="none"
            size="md"
            :label="severityLabel(vuln.severity)"
            :style="{ color: severityColor(vuln.severity) }" />
          <span class="min-w-0">
            <span class="block font-semibold truncate dd-text" :title="vuln.id">{{ vuln.id }}</span>
            <span class="block truncate dd-text-muted" :title="`${vuln.package} · ${vuln.image}`">{{ vuln.package }} &middot; {{ vuln.image }}</span>
          </span>
        </div>
        <div v-if="vulnerabilities.length === 0" class="text-2xs-plus dd-text-muted">
          {{ t('dashboardView.securityOverview.noVulnerabilities') }}
        </div>
      </div>

    </div>
  </div>
</template>
