<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import AppIconButton from '@/components/AppIconButton.vue';
import AppStatusIndicator from '@/components/AppStatusIndicator.vue';
import ContainerLinkActions from '@/components/containers/ContainerLinkActions.vue';
import { registryLookup } from '@/components/containers/registry-link';
import { useNow } from '@/composables/useNow';
import { formatLiftCountdown } from '@/composables/useUpdateStatus';
import { findMaturityLiftableAt } from '@/utils/update-eligibility';
import {
  type DashboardUpdateSequenceEntry,
  type RecentUpdateRow,
  UPDATE_KIND_TEXT_COLORS,
  type UpdateKind,
} from '../dashboardTypes';
import DashboardWidgetHeader from './DashboardWidgetHeader.vue';

const { t } = useI18n();

interface Props {
  dashboardUpdateAllInProgress: boolean;
  dashboardUpdateError: string | null;
  dashboardUpdateInProgress: string | null;
  dashboardUpdatingById: Map<string, true>;
  dashboardUpdateSequence: Map<string, DashboardUpdateSequenceEntry>;
  editMode: boolean;
  pendingUpdatesCount: number;
  recentUpdates: RecentUpdateRow[];
  updatesAllowed: boolean;
}

const props = defineProps<Props>();
const displayRows = computed(() => props.recentUpdates.filter(getDashboardRecentUpdateRowKey));

function getUpdateKindTextColor(kind: UpdateKind | null): string {
  return (kind && UPDATE_KIND_TEXT_COLORS[kind]) || 'var(--dd-text-muted)';
}

const dashboardUpdateSequenceHeadPosition = computed<number | null>(() => {
  let headPosition: number | null = null;
  for (const sequence of props.dashboardUpdateSequence.values()) {
    if (headPosition === null || sequence.position < headPosition) {
      headPosition = sequence.position;
    }
  }
  return headPosition;
});

const nowMs = useNow(60_000, () =>
  props.recentUpdates.some((row) => getRowMaturityLiftableAt(row)),
);

function getRowMaturityLiftableAt(row: RecentUpdateRow): string | undefined {
  return row.status === 'maturity-blocked' ? findMaturityLiftableAt({ ...row }) : undefined;
}

function getRowMaturityCountdown(row: RecentUpdateRow): string | undefined {
  const liftableAt = getRowMaturityLiftableAt(row);
  if (!liftableAt) {
    return undefined;
  }
  return t('dashboardView.recentUpdates.maturityCountdown', {
    // liftableAt was validated as parseable by findMaturityLiftableAt, so a countdown always exists.
    countdown: formatLiftCountdown(liftableAt, nowMs.value),
    date: new Date(liftableAt).toLocaleString(),
  });
}

const isDashboardBulkUpdateLocked = computed(
  () =>
    props.dashboardUpdateAllInProgress ||
    props.dashboardUpdateSequence.size > 0 ||
    props.recentUpdates.some((row) => row.status === 'queued' || row.status === 'updating'),
);

function getDashboardRecentUpdateRowKey(row: RecentUpdateRow) {
  return row.id || row.name;
}

function getRowSequence(row: RecentUpdateRow) {
  const key = getDashboardRecentUpdateRowKey(row);
  return key ? props.dashboardUpdateSequence.get(key) : undefined;
}

function getRowUpdateState(row: RecentUpdateRow): 'queued' | 'updating' | null {
  const localSequence = getRowSequence(row);
  if (localSequence) {
    return dashboardUpdateSequenceHeadPosition.value === localSequence.position
      ? 'updating'
      : 'queued';
  }

  const { id, status } = row;
  if (status === 'queued' || status === 'updating') {
    return status;
  }

  if (props.dashboardUpdateInProgress === id || props.dashboardUpdatingById.has(id)) {
    return 'updating';
  }

  return null;
}

function isRowUpdating(row: RecentUpdateRow): boolean {
  return getRowUpdateState(row) === 'updating';
}

function isRowQueued(row: RecentUpdateRow): boolean {
  return getRowUpdateState(row) === 'queued';
}

function getRowUpdateLabel(row: RecentUpdateRow): string {
  return isRowQueued(row)
    ? t('dashboardView.recentUpdates.status.queued')
    : t('dashboardView.recentUpdates.status.updating');
}

function getRowClass(row: RecentUpdateRow): string {
  if (isRowUpdating(row) || isRowQueued(row)) {
    return 'dd-row-updating pointer-events-none opacity-60 transition-opacity duration-300';
  }
  return '';
}

const emit = defineEmits<{
  confirmUpdate: [row: RecentUpdateRow];
  confirmUpdateAll: [];
  viewAll: [];
  openContainer: [row: RecentUpdateRow];
}>();

function handleConfirmUpdate(row: RecentUpdateRow) {
  emit('confirmUpdate', row);
}

function handleConfirmUpdateAll() {
  emit('confirmUpdateAll');
}

function handleViewAll() {
  emit('viewAll');
}

function handleRowClick(row: RecentUpdateRow) {
  emit('openContainer', row);
}

// Rows whose source, release note and registry links are open.
const openLinkRows = ref(new Set<string>());

function toggleLinks(id: string) {
  const next = new Set(openLinkRows.value);
  if (!next.delete(id)) next.add(id);
  openLinkRows.value = next;
}

function hasLinks(row: RecentUpdateRow): boolean {
  return Boolean(
    row.releaseNotes ||
      row.currentReleaseNotes ||
      row.releaseLink ||
      row.sourceRepo ||
      registryLookup(row.registry, row.registryName, row.registryUrl),
  );
}

function policyStatus(status: RecentUpdateRow['status']): string {
  switch (status) {
    case 'snoozed':
      return t('containerComponents.updateStatus.conditions.snoozed');
    case 'skipped':
      return t('containerComponents.groupedViews.skippedLabel');
    case 'maturity-blocked':
      return t('containerComponents.updateStatus.conditions.maturity-not-reached');
    default:
      return '';
  }
}

function updateKindLabel(kind: UpdateKind | null): string {
  if (!kind || !Object.hasOwn(UPDATE_KIND_TEXT_COLORS, kind)) return t('common.unknown');
  return t(`dashboardView.updateKind.${kind}`);
}
</script>

<template>
  <div
    :aria-label="t('dashboardView.recentUpdates.widgetAria')"
    class="dashboard-widget dd-rounded overflow-hidden min-w-0 flex flex-col"
    :style="{ backgroundColor: 'var(--dd-bg-card)' }">
    <DashboardWidgetHeader
      :title="t('dashboardView.recentUpdates.title')"
      icon="recent-updates"
      :edit-mode="editMode"
      :view-all-label="t('dashboardView.viewAll')"
      @view-all="handleViewAll">
      <AppButton
        v-can="'containers:update'"
        v-if="updatesAllowed && pendingUpdatesCount > 0"
        data-test="dashboard-update-all-btn"
        size="compact"
        variant="plain"
        weight="semibold"
        class="inline-flex items-center justify-center gap-1.5 min-h-11 min-w-11 md:min-h-7 md:min-w-7 whitespace-nowrap dd-text"
        :style="{ backgroundColor: 'var(--dd-bg-card)' }"
        :disabled="isDashboardBulkUpdateLocked"
        :aria-label="t('dashboardView.recentUpdates.updateAll', { count: pendingUpdatesCount })"
        @click="handleConfirmUpdateAll">
        <AppIcon v-if="dashboardUpdateAllInProgress" name="spinner" :size="12" class="dd-spin" />
        <AppIcon v-else name="cloud-download" :size="14" class="hidden @max-[20rem]/widget:block" />
        <span class="@max-[20rem]/widget:hidden">{{ t('dashboardView.recentUpdates.updateAll', { count: pendingUpdatesCount }) }}</span>
      </AppButton>
    </DashboardWidgetHeader>

    <div
      v-if="dashboardUpdateError"
      data-test="dashboard-update-error"
      class="mx-3.5 mt-2 px-3 py-2 text-2xs-plus dd-rounded"
      :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }">
      {{ dashboardUpdateError }}
    </div>

    <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain dd-scroll-stable dd-touch-scroll px-3.5 py-1.5">
      <div v-if="displayRows.length === 0" class="py-4 text-center text-2xs-plus dd-text-muted">
        {{ t('dashboardView.recentUpdates.noUpdates') }}
      </div>
      <ul v-else>
        <li
          v-for="row in displayRows"
          :key="getDashboardRecentUpdateRowKey(row)"
          data-test="dashboard-update-row"
          class="cursor-pointer"
          :class="getRowClass(row)"
          @click="handleRowClick(row)">
          <div class="flex items-center gap-1.5 @min-[20rem]/widget:gap-2.5 min-h-[3.25rem] py-0.5">
            <ContainerIcon :icon="row.icon" :size="28" class="shrink-0 @max-[18rem]/widget:hidden" />
            <div class="relative isolate flex-1 min-w-0 min-h-11 md:min-h-0">
              <AppButton
                size="xs"
                variant="plain"
                weight="semibold"
                data-test="dashboard-update-name"
                class="absolute inset-0"
                :title="`${row.name} (${row.image})`"
                @click.stop="handleRowClick(row)">
                <span class="sr-only">{{ row.name }}</span>
              </AppButton>
              <span aria-hidden="true" class="block max-w-full truncate text-start text-xs font-semibold dd-text">{{ row.name }}</span>
              <div data-test="dashboard-update-version" class="flex flex-wrap items-center gap-x-1 min-w-0 text-2xs-plus">
                <CopyableTag :tag="row.oldVer" class="relative z-10 min-w-0 max-w-full break-all dd-text-secondary">{{ row.oldVer }}</CopyableTag>
                <span class="shrink-0 dd-text-muted">{{ '→' }}</span>
                <CopyableTag :tag="row.newVer" class="relative z-10 min-w-0 max-w-full break-all font-semibold" :style="{ color: getUpdateKindTextColor(row.updateKind) }">{{ row.newVer }}</CopyableTag>
              </div>
              <div class="hidden @max-[24rem]/widget:flex">
                <AppStatusIndicator
                  marker="none"
                  size="sm"
                  wrap
                  :label="updateKindLabel(row.updateKind)"
                  :style="{ color: getUpdateKindTextColor(row.updateKind) }" />
              </div>
              <div v-if="policyStatus(row.status)" data-test="dashboard-update-policy" class="text-2xs dd-text-muted">
                {{ policyStatus(row.status) }}
              </div>
              <div
                v-if="getRowMaturityCountdown(row)"
                class="relative z-10 text-2xs truncate"
                style="color: var(--dd-primary-badge);"
                data-test="dashboard-maturity-countdown"
                v-tooltip.top="getRowMaturityCountdown(row)">
                {{ getRowMaturityCountdown(row) }}
              </div>
              <div v-if="row.registryError" class="text-2xs truncate" style="color: var(--dd-danger-badge);">
                {{ row.registryError }}
              </div>
            </div>
            <div
              data-test="dashboard-update-kind"
              class="shrink-0 min-w-14 @max-[24rem]/widget:hidden">
              <AppStatusIndicator
                marker="none"
                size="md"
                :label="updateKindLabel(row.updateKind)"
                :style="{ color: getUpdateKindTextColor(row.updateKind) }" />
            </div>
            <div class="shrink-0 flex items-center justify-end" data-test="dashboard-lifecycle-actions">
              <span
                v-if="isRowUpdating(row) || isRowQueued(row)"
                class="inline-flex items-center gap-1.5 text-2xs-plus font-semibold dd-text">
                <AppIcon :name="isRowQueued(row) ? 'clock' : 'spinner'" :size="12" :class="isRowQueued(row) ? '' : 'dd-spin'" />
                {{ getRowUpdateLabel(row) }}
              </span>
              <span
                v-else-if="row.blocked"
                class="inline-flex items-center gap-1.5 text-2xs-plus font-semibold dd-text-muted cursor-not-allowed"
                v-tooltip.top="t('dashboardView.recentUpdates.securityBlocked')">
                <AppIcon name="lock" :size="12" />
                {{ t('containerComponents.updateStatus.actionPolicyBadge.blocked') }}
              </span>
              <AppButton
                v-can="'containers:update'"
                v-else-if="updatesAllowed && (row.status === 'pending' || row.status === 'maturity-blocked')"
                size="sm"
                variant="plain"
                weight="semibold"
                data-test="dashboard-update-btn"
                class="inline-flex items-center justify-center gap-1.5 min-w-[4.5rem] dd-bg-elevated border dd-border-strong"
                :class="row.status === 'maturity-blocked' ? 'dd-text-warning' : 'dd-text'"
                :disabled="dashboardUpdateInProgress === row.id"
                :aria-label="`${t('dashboardView.recentUpdates.updateContainer')}: ${row.name}`"
                @click.stop="handleConfirmUpdate(row)">
                <AppIcon v-if="row.status === 'maturity-blocked'" name="clock" :size="12" />
                {{ t('dashboardView.confirm.updateContainer.accept') }}
              </AppButton>
            </div>
            <AppIconButton
              v-if="hasLinks(row)"
              icon="more"
              size="toolbar"
              variant="muted"
              data-test="dashboard-row-menu"
              class="shrink-0 min-w-11 min-h-11 md:min-w-0 md:min-h-0"
              :aria-label="`${t('dashboardView.recentUpdates.columns.actions')}: ${row.name}`"
              :aria-expanded="openLinkRows.has(getDashboardRecentUpdateRowKey(row))"
              @click.stop="toggleLinks(getDashboardRecentUpdateRowKey(row))"
              @keydown.enter.stop
              @keydown.space.stop />
          </div>
          <div
            v-if="hasLinks(row) && openLinkRows.has(getDashboardRecentUpdateRowKey(row))"
            class="flex justify-end pb-1.5"
            data-test="dashboard-resource-actions"
            @click.stop>
            <ContainerLinkActions
              :source-repo="row.sourceRepo"
              :release-notes="row.releaseNotes"
              :current-release-notes="row.currentReleaseNotes"
              :release-link="row.releaseLink"
              :container-id="row.id"
              :from-tag="row.oldVer"
              :to-tag="row.newVer"
              :registry="row.registry"
              :registry-name="row.registryName"
              :registry-url="row.registryUrl"
              icon-size="sm" />
          </div>
        </li>
      </ul>
    </div>
  </div>
</template>
