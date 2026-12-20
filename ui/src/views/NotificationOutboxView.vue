<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import AppBadge from '@/components/AppBadge.vue';
import AppButton from '@/components/AppButton.vue';
import AppIcon from '@/components/AppIcon.vue';
import DataTable, { type DataTableColumn } from '@/components/DataTable.vue';
import DataViewLayout from '@/components/DataViewLayout.vue';
import EmptyState from '@/components/EmptyState.vue';
import { can, useCan } from '../composables/useCan';
import { useToast } from '../composables/useToast';
import {
  type NotificationOutboxEntry,
  type NotificationOutboxEntryStatus,
  type NotificationOutboxStatusCounts,
  deleteOutboxEntry,
  getOutboxEntries,
  retryOutboxEntry,
} from '../services/notification-outbox';
import { errorMessage } from '../utils/error';

const route = useRoute();
const router = useRouter();
const toast = useToast();
const { t } = useI18n();
const { isAdmin } = useCan();
const canRetry = computed(() => can('triggers:test'));

const STATUS_TABS: Array<{ key: NotificationOutboxEntryStatus }> = [
  { key: 'dead-letter' },
  { key: 'pending' },
  { key: 'delivered' },
];

const VALID_STATUSES: NotificationOutboxEntryStatus[] = ['dead-letter', 'pending', 'delivered'];

function statusFromQuery(value: unknown): NotificationOutboxEntryStatus {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw === 'string' && (VALID_STATUSES as string[]).includes(raw)) {
    return raw as NotificationOutboxEntryStatus;
  }
  return 'dead-letter';
}

const status = ref<NotificationOutboxEntryStatus>(statusFromQuery(route.query.status));
const entries = ref<NotificationOutboxEntry[]>([]);
const counts = ref<NotificationOutboxStatusCounts>({
  pending: 0,
  delivered: 0,
  deadLetter: 0,
});
const loading = ref(true);
const error = ref('');
const actingId = ref<string | null>(null);
let loadRequestId = 0;

const tableColumns = computed<DataTableColumn[]>(() => [
  {
    key: 'eventName',
    label: t('notificationOutboxView.columns.event'),
    sortable: false,
    size: 220,
    minSize: 160,
    maxSize: 320,
    align: 'text-left',
  },
  {
    key: 'triggerId',
    label: t('notificationOutboxView.columns.trigger'),
    sortable: false,
    size: 260,
    minSize: 180,
    maxSize: 360,
    align: 'text-left',
  },
  {
    key: 'attempts',
    label: t('notificationOutboxView.columns.attempts'),
    sortable: false,
    size: 100,
    minSize: 88,
    maxSize: 130,
  },
  {
    key: 'lastError',
    label: t('notificationOutboxView.columns.lastError'),
    sortable: false,
    size: 360,
    minSize: 220,
    maxSize: 520,
    flex: 1,
    overflow: 'clamp-2',
    align: 'text-left',
  },
  {
    key: 'createdAt',
    label: t('notificationOutboxView.columns.created'),
    sortable: false,
    size: 160,
    minSize: 140,
    maxSize: 220,
  },
]);

function statusToCount(s: NotificationOutboxEntryStatus): number {
  if (s === 'pending') return counts.value.pending;
  if (s === 'delivered') return counts.value.delivered;
  return counts.value.deadLetter;
}

async function loadEntries() {
  const requestId = ++loadRequestId;
  loading.value = true;
  error.value = '';
  try {
    const response = await getOutboxEntries(status.value);
    if (requestId !== loadRequestId) return;
    entries.value = response.data;
    counts.value = response.counts;
  } catch (e: unknown) {
    if (requestId !== loadRequestId) return;
    error.value = errorMessage(e, '') || t('notificationOutboxView.loadError');
  } finally {
    if (requestId === loadRequestId) {
      loading.value = false;
    }
  }
}

watch(
  () => route.query.status,
  (value) => {
    const next = statusFromQuery(value);
    if (next !== status.value) {
      status.value = next;
      loadEntries();
    }
  },
);

function selectStatus(next: NotificationOutboxEntryStatus) {
  if (next === status.value) return;
  router.replace({ query: { ...route.query, status: next } });
}

async function retryEntry(entry: NotificationOutboxEntry) {
  if (actingId.value) return;
  actingId.value = entry.id;
  try {
    await retryOutboxEntry(entry.id);
    toast.success(t('notificationOutboxView.toast.requeued', { name: entry.eventName }));
    await loadEntries();
  } catch (e: unknown) {
    toast.error(
      errorMessage(e, '') ||
        t('notificationOutboxView.toast.retryFailed', { name: entry.eventName }),
    );
  } finally {
    actingId.value = null;
  }
}

async function discardEntry(entry: NotificationOutboxEntry) {
  if (actingId.value) return;
  actingId.value = entry.id;
  try {
    await deleteOutboxEntry(entry.id);
    toast.success(t('notificationOutboxView.toast.discarded', { name: entry.eventName }));
    await loadEntries();
  } catch (e: unknown) {
    toast.error(
      errorMessage(e, '') ||
        t('notificationOutboxView.toast.discardFailed', { name: entry.eventName }),
    );
  } finally {
    actingId.value = null;
  }
}

function formatTimestamp(value: string | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

function statusBadge(s: NotificationOutboxEntryStatus): {
  tone: 'danger' | 'warning' | 'success';
  label: string;
} {
  if (s === 'dead-letter')
    return { tone: 'danger', label: t('notificationOutboxView.status.dead-letter') };
  if (s === 'pending')
    return { tone: 'warning', label: t('notificationOutboxView.status.pending') };
  return { tone: 'success', label: t('notificationOutboxView.status.delivered') };
}

onMounted(() => {
  loadEntries();
});
</script>

<template>
  <DataViewLayout>
    <div class="mb-3 flex items-center justify-between">
      <div class="flex items-center gap-2">
        <h2 class="text-base font-semibold dd-text">{{ t('appShell.layout.nav.outbox') }}</h2>
        <span class="text-xs dd-text-muted">{{ t('notificationOutboxView.ofCount', { count: entries.length, total: statusToCount(status) }) }}</span>
      </div>
      <AppButton size="xs" variant="text-muted" weight="medium" :disabled="loading" @click="loadEntries">
        <AppIcon name="refresh" :size="14" class="mr-1" /> {{ t('notificationOutboxView.refresh') }}
      </AppButton>
    </div>

    <div class="mb-3 flex flex-wrap items-center gap-2">
      <AppButton v-for="tab in STATUS_TABS" :key="tab.key" type="button" size="md" weight="medium"
                 :aria-pressed="status === tab.key"
                 :variant="status === tab.key ? 'elevated' : 'text-muted'"
                 @click="selectStatus(tab.key)">
        {{ t(`notificationOutboxView.tabs.${tab.key}`) }}
        <AppBadge :tone="statusBadge(tab.key).tone" size="xs" class="ml-2">
          {{ statusToCount(tab.key) }}
        </AppBadge>
      </AppButton>
    </div>

    <div v-if="error" role="alert"
         class="mb-3 flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-2xs-plus dd-rounded"
         :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }">
      <span>{{ error }}</span>
      <AppButton size="xs" variant="outlined" data-test="queue-retry" @click="loadEntries">{{ t('common.retry') }}</AppButton>
    </div>

    <div v-if="loading" class="text-2xs-plus dd-text-muted py-3 px-1">{{ t('notificationOutboxView.loading') }}</div>

    <DataTable
      v-if="!loading && !error"
      :columns="tableColumns"
      storage-key="notification-outbox"
      :rows="entries"
      row-key="id"
      :fixed-layout="true"
      :show-actions="true"
      actions-width="180px"
    >
      <template #cell-eventName="{ row }">
        <span
          data-testid="outbox-event-name"
          class="block min-w-0 truncate whitespace-nowrap font-mono text-2xs-plus font-semibold dd-text"
          :title="row.eventName"
        >
          {{ row.eventName }}
        </span>
      </template>
      <template #cell-triggerId="{ row }">
        <span
          data-testid="outbox-trigger-id"
          class="block min-w-0 truncate whitespace-nowrap font-mono text-2xs-plus dd-text"
          :title="row.triggerId"
        >
          {{ row.triggerId }}
        </span>
        <span
          v-if="row.containerId"
          class="block min-w-0 truncate whitespace-nowrap text-2xs dd-text-muted"
          :title="row.containerId"
        >
          {{ row.containerId }}
        </span>
      </template>
      <template #cell-attempts="{ row }">
        <AppBadge
          :tone="row.attempts >= row.maxAttempts ? 'danger' : 'warning'"
          size="xs"
          class="whitespace-nowrap"
        >
          {{ row.attempts }} / {{ row.maxAttempts }}
        </AppBadge>
      </template>
      <template #cell-lastError="{ row }">
        <span
          data-testid="outbox-last-error"
          class="line-clamp-2 min-w-0 break-words text-2xs dd-text-muted"
          :title="row.lastError"
        >
          {{ row.lastError ?? '—' }}
        </span>
      </template>
      <template #cell-createdAt="{ row }">
        <span
          data-testid="outbox-created-at"
          class="block whitespace-nowrap text-2xs dd-text-muted"
        >
          {{ formatTimestamp(row.createdAt) }}
        </span>
      </template>
      <template #actions="{ row }">
        <div class="flex items-center justify-end gap-1 whitespace-nowrap">
          <AppButton
            v-if="canRetry && row.status === 'dead-letter'"
            size="sm"
            variant="success-subtle"
            weight="bold"
            class="inline-flex min-w-[74px] items-center justify-center gap-1 whitespace-nowrap"
            :disabled="actingId === row.id"
            :aria-label="t('notificationOutboxView.actions.retryAriaLabel')"
            @click.stop="retryEntry(row)"
          >
            <AppIcon name="refresh" :size="12" />
            {{ t('notificationOutboxView.actions.retry') }}
          </AppButton>
          <AppButton
            v-if="isAdmin"
            size="sm"
            variant="danger-subtle"
            weight="bold"
            class="inline-flex min-w-[82px] items-center justify-center gap-1 whitespace-nowrap"
            :disabled="actingId === row.id"
            :aria-label="t('notificationOutboxView.actions.discardAriaLabel')"
            @click.stop="discardEntry(row)"
          >
            <AppIcon name="trash" :size="12" />
            {{ t('notificationOutboxView.actions.discard') }}
          </AppButton>
        </div>
      </template>
      <template #empty>
        <EmptyState icon="notifications" :message="t(`notificationOutboxView.empty.${status}`)" />
      </template>
    </DataTable>
  </DataViewLayout>
</template>
