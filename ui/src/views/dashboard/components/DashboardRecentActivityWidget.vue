<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import {
  actionIcon,
  actionLabel,
  type AuditEntry,
  statusLabel,
  timeAgo,
} from '../../../utils/audit-helpers';
import DashboardWidgetHeader from './DashboardWidgetHeader.vue';

interface Props {
  editMode: boolean;
  entries: AuditEntry[];
  error: string | null;
  loading: boolean;
}

defineProps<Props>();

const { t, te, locale } = useI18n();

const emit = defineEmits<{
  retry: [];
  viewAll: [];
  openEntry: [entry: AuditEntry];
}>();

// The shared status colors are fill tones; text needs the badge tones to hold contrast.
function statusTextColor(status: string): string {
  if (status === 'success') return 'var(--dd-success-badge)';
  if (status === 'error') return 'var(--dd-danger-badge)';
  return 'var(--dd-info-badge)';
}

function actor(entry: AuditEntry): string {
  return entry.triggerName || t('dashboardView.recentActivity.system');
}
</script>

<template>
  <div
    :aria-label="t('dashboardView.recentActivity.title')"
    class="dashboard-widget dd-rounded overflow-hidden flex flex-col"
    :style="{ backgroundColor: 'var(--dd-bg-card)' }">
    <DashboardWidgetHeader
      :title="t('dashboardView.recentActivity.title')"
      icon="audit"
      :edit-mode="editMode"
      :view-all-label="t('dashboardView.recentActivity.viewAudit')"
      @view-all="emit('viewAll')" />

    <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain dd-scroll-stable dd-touch-scroll p-2 space-y-1">
      <div v-if="loading" class="text-2xs-plus dd-text-muted">{{ t('dashboardView.recentActivity.loading') }}</div>
      <div v-else-if="error && entries.length === 0" role="alert" class="text-2xs-plus dd-text-danger">
        {{ t('dashboardView.recentActivity.loadFailed') }}
        <AppButton size="sm" variant="plain" @click="emit('retry')">{{ t('common.retry') }}</AppButton>
      </div>
      <div v-else-if="entries.length === 0" class="text-2xs-plus dd-text-muted">{{ t('dashboardView.recentActivity.empty') }}</div>
      <template v-else>
        <AppButton
          size="sm" variant="plain" weight="none"
          v-for="entry in entries"
          :key="entry.id"
          data-activity-row
          class="w-full min-h-11 px-1.5 text-start flex items-center gap-2.5 dd-rounded cursor-pointer transition-colors hover:dd-bg-elevated"
          @click="emit('openEntry', entry)">
          <span class="w-7 shrink-0 flex items-center justify-center" :style="{ color: statusTextColor(entry.status) }">
            <AppIcon :name="actionIcon(entry.action)" :size="14" />
          </span>
          <span class="flex-1 min-w-0">
            <span class="block text-xs font-semibold break-words dd-text">
              {{ actionLabel(entry.action, { t, te }) }}
              <span class="font-normal dd-text-muted">{{ entry.containerName }}</span>
            </span>
            <span class="block text-2xs dd-text-muted break-words">{{ actor(entry) }}</span>
          </span>
          <span class="shrink-0 max-w-[45%] text-end text-2xs">
            <span class="block font-medium" :style="{ color: statusTextColor(entry.status) }">{{ statusLabel(entry.status, { t, te }) }}</span>
            <span class="dd-text-muted" :title="entry.timestamp">{{ timeAgo(entry.timestamp, locale, t) }}</span>
          </span>
        </AppButton>
      </template>
    </div>
  </div>
</template>
