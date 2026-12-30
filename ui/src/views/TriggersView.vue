<script setup lang="ts">
import { ROUTES } from '@/router/routes';
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import AppBadge from '@/components/AppBadge.vue';
import AppIconButton from '@/components/AppIconButton.vue';
import DetailField from '@/components/DetailField.vue';
import NotificationPolicyEditor from '@/components/NotificationPolicyEditor.vue';
import TriggerSkipsPanel from '@/components/TriggerSkipsPanel.vue';
import ActionPolicyEditor from '@/components/ActionPolicyEditor.vue';
import { isActionProvider } from '../services/action-editor';
import { useBreakpoints } from '../composables/useBreakpoints';
import { useSearchFromQuery } from '../composables/useSearchFromQuery';
import { useViewMode } from '../preferences/useViewMode';
import { can, useCan } from '../composables/useCan';
import {
  getAllTriggers,
  getTrigger,
  getTriggerTestScope,
  getTriggerTypeBadge,
  runTrigger,
} from '../services/trigger';
import { isNotificationProvider, type NotificationIdentity } from '../services/notification-editor';
import type { ApiComponentResponse } from '../types/api';
import { isDryRunActionTrigger } from './containers/useContainerTriggers';

const { t } = useI18n();
const { isMobile } = useBreakpoints();
const { isAdmin } = useCan();

function canTestTrigger(type: unknown): boolean {
  return can(getTriggerTestScope(String(type)));
}
type TriggerRow = ReturnType<typeof mapTrigger>;

const selectedTrigger = ref<TriggerRow | null>(null);
const detailOpen = ref(false);
const detailLoading = ref(false);
const detailError = ref('');
let detailRequestId = 0;

const triggersData = ref<TriggerRow[]>([]);
const loading = ref(true);
const error = ref('');
const testingTrigger = ref<string | null>(null);
const testResult = ref<{ id: string; success: boolean } | null>(null);
const testError = ref<{ id: string; message: string } | null>(null);

function parseTriggerTestErrorMessage(errorValue: unknown): string {
  const defaultMessage = t('triggersView.test.defaultError');
  const message =
    typeof errorValue === 'string'
      ? errorValue
      : typeof errorValue === 'object' &&
          errorValue !== null &&
          'message' in errorValue &&
          typeof errorValue.message === 'string'
        ? errorValue.message
        : '';

  if (!message.trim()) {
    return defaultMessage;
  }

  const nestedMessage = message.match(/^Error when running trigger [^()]+ \((.*)\)$/);
  return nestedMessage?.[1]?.trim() || message.trim();
}

async function testTrigger(trigger: TriggerRow) {
  if (testingTrigger.value) return;
  testingTrigger.value = trigger.id;
  testResult.value = null;
  testError.value = null;
  try {
    await runTrigger({
      triggerType: trigger.type,
      triggerName: trigger.name,
      triggerAgent: trigger.agent || undefined,
      container: {
        id: 'test',
        name: t('triggersView.testContainerName'),
        image: { name: 'test/image', tag: { value: 'latest' } },
        result: { tag: 'latest' },
        updateKind: { kind: 'unknown', semverDiff: 'unknown' },
      },
    });
    testResult.value = { id: trigger.id, success: true };
  } catch (e: unknown) {
    testResult.value = { id: trigger.id, success: false };
    testError.value = { id: trigger.id, message: parseTriggerTestErrorMessage(e) };
  } finally {
    testingTrigger.value = null;
    setTimeout(() => {
      testResult.value = null;
      testError.value = null;
    }, 5000);
  }
}

const searchQuery = ref('');
const showFilters = ref(false);
const triggerViewMode = useViewMode('triggers');
// Set by DataTable's measured-width reflow (< 640px): hides the table/cards toggle when the
// width has already forced cards, so the switcher isn't a dead control at that size.
const cardReflowForced = ref(false);
const activeFilterCount = computed(() => (searchQuery.value ? 1 : 0));

useSearchFromQuery(searchQuery);

const filteredTriggers = computed(() => {
  if (!searchQuery.value) return triggersData.value;
  const q = searchQuery.value.toLowerCase();
  return triggersData.value.filter((item) => item.name.toLowerCase().includes(q));
});

const tableColumns = computed(() => [
  {
    key: 'name',
    label: t('triggersView.columns.trigger'),
    sortable: false,
    size: 300,
    minSize: 220,
    maxSize: 560,
    flex: 1,
  },
  {
    key: 'type',
    label: t('triggersView.columns.type'),
    sortable: false,
    size: 120,
    minSize: 96,
    maxSize: 150,
  },
  {
    key: 'status',
    label: t('triggersView.columns.status'),
    sortable: false,
    size: 120,
    minSize: 96,
    maxSize: 150,
  },
]);

function clearFilters() {
  searchQuery.value = '';
}

function mapTrigger(trigger: ApiComponentResponse, status = 'active') {
  const config = trigger.configuration ?? {};
  const dryrun = typeof config === 'object' && 'dryrun' in config && config.dryrun === true;
  return {
    id: trigger.id,
    name: trigger.name,
    type: trigger.type,
    status,
    config,
    dryRun: isDryRunActionTrigger({ ...trigger, configuration: { dryrun } }),
    agent: trigger.agent ?? undefined,
  };
}

function resetDetailState() {
  detailOpen.value = false;
  detailLoading.value = false;
  detailError.value = '';
  selectedTrigger.value = null;
  detailRequestId += 1;
}

function handleDetailOpenChange(value: boolean) {
  if (!value) {
    resetDetailState();
  } else {
    detailOpen.value = true;
  }
}

async function openDetail(trigger: TriggerRow, refreshRow = false) {
  selectedTrigger.value = trigger;
  detailOpen.value = true;
  detailLoading.value = true;
  detailError.value = '';
  const requestId = ++detailRequestId;

  try {
    const detail = await getTrigger({
      type: String(trigger.type),
      name: String(trigger.name),
      agent: trigger.agent,
    });
    if (requestId !== detailRequestId || !detailOpen.value) return;
    selectedTrigger.value = mapTrigger(detail, String(trigger.status));
    if (refreshRow) {
      const refreshed = selectedTrigger.value;
      triggersData.value = triggersData.value.map((row) =>
        row.id === trigger.id &&
        row.type === trigger.type &&
        row.name === trigger.name &&
        row.agent === trigger.agent
          ? refreshed
          : row,
      );
    }
  } catch {
    if (requestId !== detailRequestId) return;
    detailError.value = t('triggersView.detail.loadError');
  } finally {
    if (requestId === detailRequestId) {
      detailLoading.value = false;
    }
  }
}

function refreshSavedTrigger(identity: NotificationIdentity) {
  const current = selectedTrigger.value;
  if (
    !detailOpen.value ||
    !current ||
    current.id !== identity.id ||
    current.type !== identity.type ||
    current.name !== identity.name ||
    current.agent !== identity.agent
  )
    return;
  void openDetail(current, true);
}

async function loadRules() {
  loading.value = true;
  error.value = '';
  try {
    const data = await getAllTriggers();
    triggersData.value = data.map((trigger) => mapTrigger(trigger));
  } catch {
    error.value = t('triggersView.loadError');
  } finally {
    loading.value = false;
  }
}

onMounted(loadRules);
</script>

<template>
  <DataViewLayout>
    <div v-if="error" role="alert"
         class="mb-3 px-3 py-2 text-2xs-plus dd-rounded flex items-center justify-between gap-2"
         :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }">
      <span>{{ error }}</span>
      <AppButton size="sm" variant="plain" :disabled="loading" @click="loadRules">{{ t('common.retry') }}</AppButton>
    </div>

    <div v-if="loading" class="text-2xs-plus dd-text-muted py-3 px-1">{{ t('triggersView.loadingTriggers') }}</div>

    <!-- Filter bar -->
    <DataFilterBar
      v-model="triggerViewMode"
      v-model:showFilters="showFilters"
      :filtered-count="filteredTriggers.length"
      :total-count="triggersData.length"
      :active-filter-count="activeFilterCount"
      :hide-view-toggle="cardReflowForced"
    >
      <template #filters>
        <input v-model="searchQuery"
               type="text"
               :placeholder="t('triggersView.filterPlaceholder')"
               class="flex-1 min-w-[120px] max-w-[var(--dd-layout-filter-max-width)] px-2.5 py-1.5 dd-rounded text-2xs-plus font-medium outline-none dd-bg dd-text dd-placeholder" />
        <AppButton size="none" variant="text-muted" weight="medium" class="text-2xs" v-if="searchQuery"
                
                @click="clearFilters">
          {{ t('triggersView.clear') }}
        </AppButton>
      </template>
      <template #extra-buttons>
        <RouterLink class="text-xs font-medium text-drydock-secondary hover:underline" :to="{ path: ROUTES.NOTIFICATION_OUTBOX, query: { status: 'dead-letter' } }">{{ t('appShell.layout.nav.failedDeliveries') }}</RouterLink>
      </template>
    </DataFilterBar>

    <!-- Table view -->
    <DataTable
      v-if="!loading && !error"
      :columns="tableColumns"
      storage-key="triggers"
      :rows="filteredTriggers"
      row-key="id"
      :selected-key="selectedTrigger?.id"
      show-actions
      :prefer-cards="triggerViewMode === 'cards'"
      @update:card-reflow-forced="cardReflowForced = $event"
      @row-click="openDetail($event)"
    >
      <template #cell-name="{ row }">
        <span class="inline-flex flex-wrap items-center gap-2 font-medium dd-text">
          {{ row.name }}
          <AppBadge
            v-if="row.dryRun"
            tone="warning"
            size="xs"
            data-test="trigger-dry-run-badge"
            :title="t('triggersView.dryRun.tooltip')"
          >
            {{ t('triggersView.dryRun.badge') }}
          </AppBadge>
        </span>
      </template>
      <template #cell-type="{ row }">
        <AppBadge :custom="{ bg: getTriggerTypeBadge(row.type).bg, text: getTriggerTypeBadge(row.type).text }" size="xs">
          {{ getTriggerTypeBadge(row.type).label }}
        </AppBadge>
      </template>
      <template #cell-status="{ row }">
        <AppIcon :name="row.status === 'active' ? 'check' : 'xmark'" :size="13" class="shrink-0 md:!hidden"
                 v-tooltip.top="row.status === 'active' ? t('triggersView.status.active') : t('triggersView.status.inactive')"
                 :style="{ color: row.status === 'active' ? 'var(--dd-success)' : 'var(--dd-danger)' }" />
        <AppBadge :tone="row.status === 'active' ? 'success' : 'danger'" size="xs" class="max-md:!hidden">
          {{ row.status === 'active' ? t('triggersView.status.active') : t('triggersView.status.inactive') }}
        </AppBadge>
      </template>
      <template #actions="{ row }">
        <AppIconButton
          v-if="canTestTrigger(row.type)"
          :icon="testingTrigger === row.id ? 'pending' : testResult?.id === row.id ? (testResult.success ? 'check' : 'xmark') : 'play'"
          size="toolbar"
          variant="plain"
          :aria-label="t('triggersView.test.runTest')"
          :disabled="testingTrigger !== null"
          v-tooltip.top="testingTrigger === row.id ? t('triggersView.test.testing') : testResult?.id === row.id ? (testResult.success ? t('triggersView.test.testPassed') : t('triggersView.test.testFailed')) : t('triggersView.test.runTest')"
          @click.stop="testTrigger(row)"
        />
      </template>
      <template #card="{ row }">
        <div class="relative flex flex-col flex-1">
          <!-- Header: name + status badge top-right -->
          <div class="px-4 pt-4 pb-2 flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="text-sm-plus font-semibold truncate dd-text">{{ row.name }}</div>
              <div v-if="row.agent" class="text-2xs-plus truncate mt-0.5 dd-text-muted">{{ row.agent }}</div>
            </div>
            <span
              class="inline-flex items-center gap-1.5 shrink-0 text-2xs-plus font-semibold"
              :style="{ color: row.status === 'active' ? 'var(--dd-success-text)' : 'var(--dd-danger-text)' }"
            >
              <span class="h-2 w-2 shrink-0 rounded-full"
                    :style="{ backgroundColor: row.status === 'active' ? 'var(--dd-success)' : 'var(--dd-danger)' }"></span>
              {{ row.status === 'active' ? t('triggersView.status.active') : t('triggersView.status.inactive') }}
            </span>
          </div>
          <!-- Body: provider type -->
          <div class="px-4 py-3">
            <div class="flex flex-wrap items-center gap-2">
              <AppBadge :custom="{ bg: getTriggerTypeBadge(row.type).bg, text: getTriggerTypeBadge(row.type).text }" size="xs">
                {{ getTriggerTypeBadge(row.type).label }}
              </AppBadge>
              <AppBadge
                v-if="row.dryRun"
                tone="warning"
                size="xs"
                data-test="trigger-dry-run-badge"
                :title="t('triggersView.dryRun.tooltip')"
              >
                {{ t('triggersView.dryRun.badge') }}
              </AppBadge>
            </div>
          </div>
          <!-- Footer: test action -->
          <div class="px-4 py-2.5 flex items-center justify-end mt-auto"
               :style="{ backgroundColor: 'var(--dd-bg-elevated)' }">
            <AppIconButton
              v-if="canTestTrigger(row.type)"
              :icon="testingTrigger === row.id ? 'pending' : testResult?.id === row.id ? (testResult.success ? 'check' : 'xmark') : 'play'"
              size="sm"
              variant="plain"
              :aria-label="t('triggersView.test.runTest')"
              :disabled="testingTrigger !== null"
              v-tooltip.top="testingTrigger === row.id ? t('triggersView.test.testing') : testResult?.id === row.id ? (testResult.success ? t('triggersView.test.testPassed') : t('triggersView.test.testFailed')) : t('triggersView.test.runTest')"
              @click.stop="testTrigger(row)"
            />
          </div>
        </div>
      </template>
      <template #empty>
        <EmptyState icon="triggers"
                    :message="activeFilterCount > 0 ? t('triggersView.emptyFiltered') : t('triggersView.emptyUnfiltered')"
                    :show-clear="activeFilterCount > 0"
                    @clear="clearFilters" />
      </template>
    </DataTable>

    <template #panel>
      <DetailPanel
        :open="detailOpen"
        :is-mobile="isMobile"
        :show-size-controls="false"
        :show-full-page="false"
        @update:open="handleDetailOpenChange"
      >
        <template #header>
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="text-sm font-bold truncate dd-text">{{ selectedTrigger?.name }}</span>
            <AppBadge v-if="selectedTrigger" :custom="{ bg: getTriggerTypeBadge(selectedTrigger.type).bg, text: getTriggerTypeBadge(selectedTrigger.type).text }" size="xs" class="shrink-0">
              {{ getTriggerTypeBadge(selectedTrigger.type).label }}
            </AppBadge>
          </div>
        </template>

        <template #subtitle>
          <AppBadge v-if="selectedTrigger" :tone="selectedTrigger.status === 'active' ? 'success' : 'danger'" size="xs">
            {{ selectedTrigger.status === 'active' ? t('triggersView.status.active') : t('triggersView.status.inactive') }}
          </AppBadge>
        </template>

        <template v-if="selectedTrigger" #default>
          <div class="p-4 space-y-5">
            <div v-if="detailLoading" class="text-2xs-plus dd-text-muted">{{ t('triggersView.detail.refreshing') }}</div>
            <div v-if="detailError"
                 class="px-3 py-2 text-2xs-plus dd-rounded"
                 :style="{ backgroundColor: 'var(--dd-warning-muted)', color: 'var(--dd-warning-badge)' }">
              {{ detailError }}
            </div>

            <div
              v-if="selectedTrigger.dryRun"
              class="px-3 py-2.5 dd-rounded text-xs"
              :style="{ backgroundColor: 'var(--dd-warning-muted)', color: 'var(--dd-warning-badge)' }"
              data-test="trigger-detail-dry-run-warning"
            >
              <div class="font-semibold">{{ t('triggersView.dryRun.badge') }}</div>
              <div class="mt-0.5">{{ t('triggersView.dryRun.tooltip') }}</div>
            </div>

            <NotificationPolicyEditor v-if="isAdmin && detailOpen && isNotificationProvider(String(selectedTrigger.type))" :trigger="{ id: String(selectedTrigger.id), type: String(selectedTrigger.type), name: String(selectedTrigger.name), agent: selectedTrigger.agent as string | undefined }" @saved="refreshSavedTrigger" />
            <TriggerSkipsPanel v-if="detailOpen && isNotificationProvider(String(selectedTrigger.type))" :trigger="{ type: String(selectedTrigger.type), name: String(selectedTrigger.name), agent: selectedTrigger.agent as string | undefined }" />
            <ActionPolicyEditor v-if="isAdmin && detailOpen && isActionProvider(selectedTrigger.type)" :action="{ id: selectedTrigger.id, type: selectedTrigger.type, name: selectedTrigger.name, agent: selectedTrigger.agent }" @saved="refreshSavedTrigger" />
            <DetailField v-for="(val, key) in selectedTrigger.config" :key="key" :label="String(key)" mono>{{ val }}</DetailField>
            <div v-if="Object.keys(selectedTrigger.config).length === 0">
              <div class="text-2xs-plus dd-text-muted">{{ t('triggersView.detail.noConfig') }}</div>
            </div>

            <!-- Test trigger button -->
            <div v-if="canTestTrigger(selectedTrigger.type)" class="pt-2" :style="{ borderTop: '1px solid var(--dd-border)' }">
              <AppButton size="none" variant="plain" weight="none" class="inline-flex items-center gap-1.5 px-3 py-1.5 dd-rounded text-2xs-plus font-bold tracking-wide transition-[color,background-color,border-color,opacity,transform,box-shadow]"
                      :style="{ background: testResult?.id === selectedTrigger.id
                        ? (testResult.success ? 'var(--dd-success)' : 'var(--dd-danger)')
                        : 'var(--dd-primary)',
                        color: testResult?.id === selectedTrigger.id ? '#ffffff' : 'var(--dd-primary-fg)',
                        boxShadow: 'var(--dd-shadow-sm)' }"
                      :disabled="testingTrigger !== null"
                      @click.stop="testTrigger(selectedTrigger)">
                <AppIcon :name="testingTrigger === selectedTrigger.id ? 'pending' : testResult?.id === selectedTrigger.id ? (testResult.success ? 'check' : 'xmark') : 'play'" :size="11"
                         v-tooltip.top="testingTrigger === selectedTrigger.id ? t('triggersView.test.testing') : testResult?.id === selectedTrigger.id ? (testResult.success ? t('triggersView.test.testPassed') : t('triggersView.test.testFailed')) : t('triggersView.test.runTest')" />
                {{ testingTrigger === selectedTrigger.id ? t('triggersView.test.testing') : testResult?.id === selectedTrigger.id ? (testResult.success ? t('triggersView.test.sent') : t('triggersView.test.failed')) : t('triggersView.test.testTrigger') }}
              </AppButton>
              <p v-if="testError?.id === selectedTrigger.id"
                 class="mt-2 text-2xs break-words"
                 style="color: var(--dd-danger-text);">
                {{ testError.message }}
              </p>
            </div>
          </div>
        </template>
      </DetailPanel>
    </template>
  </DataViewLayout>
</template>
