<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { storeToRefs } from 'pinia';
import AppIcon from '@/components/AppIcon.vue';
import AppIconButton from '@/components/AppIconButton.vue';
import { ROUTES } from '../router/routes';
import { useNotificationStore } from '../stores/notifications';
import type { AuditEntry } from '../utils/audit-helpers';
import { actionIcon, actionLabel, statusColor, timeAgo } from '../utils/audit-helpers';

const { t, te, locale } = useI18n();
const router = useRouter();
const notificationStore = useNotificationStore();
const { lastSeen, loading, unreadCount, visibleEntries } = storeToRefs(notificationStore);

const showBell = ref(false);
const bellPanelStyle = ref<Record<string, string>>({});

function closePanel() {
  if (!showBell.value) return;
  showBell.value = false;
  notificationStore.markSeenNow();
}

function toggle(event: MouseEvent) {
  if (showBell.value) {
    closePanel();
    return;
  }
  showBell.value = true;
  const button = event.currentTarget as HTMLElement;
  const rect = button.getBoundingClientRect();
  bellPanelStyle.value = {
    position: 'fixed',
    top: `${rect.bottom + 4}px`,
    right: `${window.innerWidth - rect.right}px`,
  };
  void notificationStore.fetchEntries();
}

function navigateToEntry(entry: AuditEntry) {
  closePanel();
  router.push({ path: ROUTES.AUDIT, query: { container: entry.containerName } });
}

function openFailedDeliveries() {
  closePanel();
  router.push({ path: ROUTES.NOTIFICATION_OUTBOX, query: { status: 'dead-letter' } });
}

function openAuditLog() {
  closePanel();
  router.push(ROUTES.AUDIT);
}

function markAllRead() {
  notificationStore.markSeenNow();
}

function dismissOne(entry: AuditEntry) {
  notificationStore.dismissOne(entry);
}

function dismissAll() {
  notificationStore.dismissAll();
}

function handleClickOutside(e: PointerEvent) {
  const target = e.target as HTMLElement;
  if (!target.closest('.notification-bell-wrapper')) {
    closePanel();
  }
}

onMounted(() => {
  notificationStore.start();
  document.addEventListener('pointerdown', handleClickOutside);
});

onUnmounted(() => {
  notificationStore.stop();
  document.removeEventListener('pointerdown', handleClickOutside);
});

function versionSummary(entry: AuditEntry): string {
  if (entry.fromVersion && entry.toVersion) return `${entry.fromVersion} → ${entry.toVersion}`;
  if (entry.toVersion) return entry.toVersion;
  return '';
}

function isUnread(entry: AuditEntry): boolean {
  if (!lastSeen.value) return true;
  return entry.timestamp > lastSeen.value;
}
</script>

<template>
  <div class="relative notification-bell-wrapper">
    <AppIconButton
            icon="notifications"
            size="sm"
            variant="secondary"
            :tooltip="t('appShell.notificationBell.tooltip')"
            :aria-label="t('appShell.notificationBell.buttonLabel')"
            :aria-expanded="String(showBell)"
            class="relative"
            @click="toggle"
    />
    <span v-if="unreadCount > 0"
          class="badge-pulse absolute top-0.5 end-0 min-w-4 h-4 px-1 flex items-center justify-center rounded-full text-3xs font-bold pointer-events-none"
          style="background: var(--dd-danger); color: var(--dd-danger-fg);">
      {{ unreadCount > 9 ? '9+' : unreadCount }}
    </span>
    <Transition name="menu-fade">
      <div v-if="showBell" data-test="notification-dropdown"
           class="w-[calc(100vw-1rem)] max-w-[380px] dd-rounded-lg shadow-lg"
           :style="{ ...bellPanelStyle, zIndex: 'var(--z-popover)', backgroundColor: 'var(--dd-bg-card)', border: '1px solid var(--dd-border-strong)', boxShadow: 'var(--dd-shadow-tooltip)' }">
        <!-- Header: title + Clear -->
        <div class="flex items-center justify-between px-3 py-2"
             :style="{ backgroundColor: 'var(--dd-bg-sidebar)' }">
          <span class="text-2xs-plus font-semibold uppercase tracking-wider dd-text-secondary">{{ t('appShell.notificationBell.header') }}</span>
          <AppButton v-if="visibleEntries.length > 0"
                  size="none" variant="plain" weight="none"
                  class="text-2xs-plus font-medium dd-text hover:dd-text-primary transition-colors"
                  data-test="clear-all-btn"
                  @click="dismissAll">
            {{ t('appShell.notificationBell.clear') }}
          </AppButton>
        </div>

        <!-- Scrollable list -->
        <div class="max-h-[400px] overflow-y-auto">
          <div v-if="loading && visibleEntries.length === 0" class="px-3 py-6 text-center text-2xs-plus dd-text-muted">
            {{ t('appShell.notificationBell.loading') }}
          </div>
          <div v-else-if="visibleEntries.length === 0" class="px-3 py-6 text-center text-2xs-plus dd-text-muted">
            {{ t('appShell.notificationBell.empty') }}
          </div>
          <div v-for="(entry, index) in visibleEntries"
               :key="entry.id"
               data-test="notification-row"
               class="group relative flex items-stretch transition-colors hover:dd-bg-elevated"
               :style="{ backgroundColor: index % 2 === 0 ? 'var(--dd-bg-card)' : 'var(--dd-zebra-stripe)' }">
            <AppButton size="none" variant="plain" weight="none"
                    class="flex-1 text-start px-3 py-2 flex items-start gap-2.5 min-w-0"
                    @click="navigateToEntry(entry)">
              <AppIcon :name="actionIcon(entry.action)"
                       :size="13"
                       class="shrink-0 mt-0.5"
                       :style="{ color: statusColor(entry.status) }" />
              <div class="flex-1 min-w-0">
                <div class="text-2xs-plus truncate dd-text"
                     :class="{ 'font-bold': isUnread(entry), 'font-medium': !isUnread(entry) }">
                  {{ actionLabel(entry.action, { t, te }) }}
                </div>
                <div class="text-2xs truncate dd-text-muted font-mono mt-0.5"
                     :title="entry.containerName"
                     v-tooltip.top="entry.containerName">
                  {{ entry.containerName }}
                </div>
                <div v-if="versionSummary(entry)"
                     class="text-2xs dd-text-secondary font-mono mt-0.5 truncate"
                     data-test="notification-version-summary"
                     :title="versionSummary(entry)"
                     v-tooltip.top="versionSummary(entry)">
                  {{ versionSummary(entry) }}
                </div>
              </div>
              <span class="text-2xs dd-text-muted whitespace-nowrap shrink-0 mt-0.5">
                {{ timeAgo(entry.timestamp, locale, t) }}
              </span>
            </AppButton>
            <div class="dd-bell-dismiss flex items-center pe-1.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
              <AppIconButton icon="xmark"
                             size="sm"
                             variant="danger"
                             :tooltip="t('appShell.notificationBell.dismiss')"
                             :aria-label="t('appShell.notificationBell.dismiss')"
                             data-test="notification-dismiss"
                             @click.stop="dismissOne(entry)" />
            </div>
          </div>
        </div>

        <AppButton size="none" variant="plain" weight="medium"
                   class="w-full px-3 py-2 text-xs dd-text hover:dd-bg-elevated"
                   data-test="failed-deliveries" @click="openFailedDeliveries">
          {{ t('appShell.layout.nav.failedDeliveries') }}
        </AppButton>
        <!-- Footer: split actions -->
        <div class="flex items-stretch"
             :style="{ backgroundColor: 'var(--dd-bg-sidebar)' }">
          <AppButton v-if="unreadCount > 0"
                  size="none" variant="plain" weight="none"
                  class="flex-1 px-3 py-2 text-2xs-plus font-medium dd-text hover:dd-text-primary transition-colors flex items-center justify-center gap-1.5"
                  data-test="mark-all-read-btn"
                  @click="markAllRead">
            <AppIcon name="check" :size="11" />
            {{ t('appShell.notificationBell.markAllRead') }}
          </AppButton>
          <AppButton size="none" variant="plain" weight="none"
                  class="flex-1 px-3 py-2 text-2xs-plus font-medium dd-text hover:dd-text-primary transition-colors flex items-center justify-center gap-1.5"
                  data-test="open-audit-log-btn"
                  @click="openAuditLog">
            {{ t('appShell.notificationBell.openAuditLog') }}
            <AppIcon name="external-link" :size="10" />
          </AppButton>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
@media (pointer: coarse) {
  .dd-bell-dismiss {
    opacity: 1 !important;
  }
}
</style>
