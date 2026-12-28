<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import AppStatusIndicator from '@/components/AppStatusIndicator.vue';
import type { DashboardServerRow } from '../dashboardTypes';
import DashboardWidgetHeader from './DashboardWidgetHeader.vue';

interface Props {
  editMode: boolean;
  servers: DashboardServerRow[];
}

defineProps<Props>();

const { t } = useI18n();

const emit = defineEmits<{
  viewAll: [];
}>();

function statusText(server: DashboardServerRow): string {
  if (server.statusLabel) return server.statusLabel;
  return server.status === 'connected'
    ? t('dashboardView.hostStatus.connected')
    : t('dashboardView.hostStatus.disconnected');
}

function hostText(host: string): string {
  return host.replace(/^unix:\/\//, '');
}
</script>

<template>
  <div
    :aria-label="t('dashboardView.hostStatus.title')"
    class="dashboard-widget dd-rounded overflow-hidden flex flex-col"
    :style="{ backgroundColor: 'var(--dd-bg-card)' }">
    <DashboardWidgetHeader
      :title="t('dashboardView.hostStatus.title')"
      icon="servers"
      :edit-mode="editMode"
      :view-all-label="t('dashboardView.viewAll')"
      @view-all="emit('viewAll')" />

    <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain dd-scroll-stable dd-touch-scroll p-1.5 space-y-1">
      <AppButton
        v-for="server in servers"
        :key="server.name"
        size="compact"
        variant="plain"
        weight="none"
        data-host-row
        class="block w-full min-h-11 text-start cursor-pointer hover:dd-bg-elevated"
        @click="emit('viewAll')">
        <span class="flex flex-wrap items-center justify-between gap-x-3">
          <span class="min-w-0 max-w-full truncate text-xs font-semibold dd-text" :title="server.name">{{ server.name }}</span>
          <AppStatusIndicator
            marker="icon"
            :icon="server.status === 'connected' ? 'check' : 'xmark'"
            size="sm"
            :tone="server.status === 'connected' ? 'success' : 'danger'"
            :label="statusText(server)" />
        </span>
        <span class="flex flex-wrap items-center justify-between gap-x-3 text-2xs-plus dd-text-muted">
          <span v-if="server.host" data-test="host-address" class="min-w-0 max-w-full truncate" :title="server.host">{{ hostText(server.host) }}</span>
          <span class="ms-auto whitespace-nowrap">{{ t('dashboardView.hostStatus.containerCount', { running: server.containers.running, total: server.containers.total }) }}</span>
        </span>
      </AppButton>
    </div>
  </div>
</template>
