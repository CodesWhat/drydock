<script setup lang="ts">
import { ROUTES } from '@/router/routes';
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import AppBadge from '../components/AppBadge.vue';
import TriggerSkipsPanel from '../components/TriggerSkipsPanel.vue';
import ToggleSwitch from '../components/ToggleSwitch.vue';
import { useBreakpoints } from '../composables/useBreakpoints';
import { can, useCan } from '../composables/useCan';
import { useSearchFromQuery } from '../composables/useSearchFromQuery';
import { useViewMode } from '../preferences/useViewMode';

const { t, te } = useI18n();
const { isAdmin } = useCan();
const canPreview = computed(() => can('triggers:test'));
import type {
  NotificationBellThreshold,
  NotificationRule,
  NotificationRuleUpdate,
  NotificationTemplateOverride,
  NotificationTemplateOverrides,
  NotificationTemplatePreview,
} from '../services/notification';
import {
  getAllNotificationRules,
  previewNotificationTemplates,
  updateNotificationRule,
} from '../services/notification';
import { getAllTriggers, getTriggerTypeBadge } from '../services/trigger';
import { isBellRuleSupported } from '../stores/notifications';
import type { ApiComponent } from '../types/api';
import { errorMessage } from '../utils/error';

interface TriggerSummary {
  id: string;
  name: string;
  type: string;
}

const NON_NOTIFICATION_TRIGGER_TYPES = new Set(['command', 'docker', 'dockercompose', 'portainer']);

function isNotificationTriggerType(type: string) {
  return !NON_NOTIFICATION_TRIGGER_TYPES.has(type.toLowerCase());
}

function ruleDisplayName(rule: { id: string; name: string }): string {
  const key = `notificationsView.rules.${rule.id}.name`;
  return te(key) ? t(key) : rule.name;
}

function ruleDisplayDescription(rule: { id: string; description: string }): string {
  const key = `notificationsView.rules.${rule.id}.description`;
  return te(key) ? t(key) : rule.description;
}

const loading = ref(true);
const error = ref('');
const saveError = ref('');
const savingRuleId = ref<string | null>(null);

const { isMobile } = useBreakpoints();

const notificationsData = ref<NotificationRule[]>([]);
const triggersData = ref<TriggerSummary[]>([]);
const compactTriggerBadgeClass = 'shrink-0';
const compactTriggerBadgeLabelClass = 'block max-w-[160px] truncate';
const compactTriggerRowClass =
  'flex min-w-0 max-w-full flex-nowrap items-center justify-end gap-1 overflow-x-auto';

const selectedRuleId = ref<string | null>(null);
const detailOpen = ref(false);
const detailEnabled = ref(true);
const detailTriggers = ref<string[]>([]);
const detailBellEnabled = ref(true);
const detailBellThreshold = ref<NotificationBellThreshold>('all');
const detailTemplates = ref<NotificationTemplateOverrides>({});
const detailTemplateTriggerId = ref('');
const templatePreview = ref<NotificationTemplatePreview | null>(null);
const templatePreviewError = ref('');
const templatePreviewLoading = ref(false);
let templatePreviewGeneration = 0;

function invalidateTemplatePreview() {
  templatePreviewGeneration += 1;
  templatePreview.value = null;
  templatePreviewError.value = '';
  templatePreviewLoading.value = false;
}

watch(detailTemplateTriggerId, invalidateTemplatePreview);

const selectedRule = computed(
  () => notificationsData.value.find((rule) => rule.id === selectedRuleId.value) ?? null,
);

const triggersById = computed(() => {
  const map: Record<string, TriggerSummary> = {};
  triggersData.value.forEach((trigger) => {
    map[trigger.id] = trigger;
  });
  return map;
});

const triggersSorted = computed(() =>
  [...triggersData.value].sort((triggerA, triggerB) => triggerA.name.localeCompare(triggerB.name)),
);

// A rule with no explicit trigger list fires through every notification trigger.
const skipTriggers = computed(() =>
  triggersSorted.value.filter(
    (trigger) =>
      trigger.id === `${trigger.type}.${trigger.name}` &&
      (detailTriggers.value.length === 0 || detailTriggers.value.includes(trigger.id)),
  ),
);

function triggerNameById(id: string) {
  return triggersById.value[id]?.name ?? id;
}

function isImplicitAllTriggersRule(rule: NotificationRule | null | undefined) {
  return rule?.id === 'update-available';
}

function usesImplicitAllTriggers(rule: NotificationRule | null | undefined) {
  return !!rule && isImplicitAllTriggersRule(rule) && rule.triggers.length === 0;
}

function triggerAssignmentSummary(rule: NotificationRule | null | undefined) {
  if (!rule) {
    return '';
  }
  if (usesImplicitAllTriggers(rule)) {
    return t('notificationsView.allNotificationTriggers');
  }
  if (rule.triggers.length === 0) {
    return t('notificationsView.noTriggers');
  }
  return '';
}

function detailTriggerHelpText(rule: NotificationRule | null | undefined) {
  if (!rule) {
    return '';
  }
  if (isImplicitAllTriggersRule(rule)) {
    return t('notificationsView.detail.helpTextImplicitAll');
  }
  return t('notificationsView.detail.helpTextExplicit');
}

function normalizeTriggerIds(triggerIds: string[]) {
  return Array.from(new Set(triggerIds)).sort();
}

function hasTriggerChanges() {
  if (!selectedRule.value) {
    return false;
  }
  const currentTriggers = normalizeTriggerIds(selectedRule.value.triggers);
  const draftTriggers = normalizeTriggerIds(detailTriggers.value);
  if (currentTriggers.length !== draftTriggers.length) {
    return true;
  }
  return currentTriggers.some((triggerId, index) => triggerId !== draftTriggers[index]);
}

function normalizedTemplates(templates: NotificationTemplateOverrides) {
  return Object.fromEntries(
    Object.entries(templates)
      .filter(([, template]) => Object.keys(template).length > 0)
      .sort(([triggerA], [triggerB]) => triggerA.localeCompare(triggerB)),
  );
}

function cloneTemplates(templates: NotificationTemplateOverrides): NotificationTemplateOverrides {
  return Object.fromEntries(
    Object.entries(templates).map(([triggerId, template]) => [triggerId, { ...template }]),
  );
}

function hasTemplateChanges() {
  if (!selectedRule.value) return false;
  return (
    JSON.stringify(normalizedTemplates(detailTemplates.value)) !==
    JSON.stringify(normalizedTemplates(selectedRule.value.templates))
  );
}

const detailBellSupported = computed(
  () => !!selectedRule.value && isBellRuleSupported(selectedRule.value.id),
);
const detailBellThresholdSupported = computed(
  () => detailBellSupported.value && selectedRule.value?.id === 'update-available',
);

const detailHasChanges = computed(() => {
  if (!selectedRule.value) {
    return false;
  }
  return (
    detailEnabled.value !== selectedRule.value.enabled ||
    (detailBellSupported.value && detailBellEnabled.value !== selectedRule.value.bellEnabled) ||
    (detailBellThresholdSupported.value &&
      detailBellThreshold.value !== selectedRule.value.bellThreshold) ||
    hasTriggerChanges() ||
    hasTemplateChanges()
  );
});

const detailSaving = computed(
  () => !!selectedRuleId.value && savingRuleId.value === selectedRuleId.value,
);

const searchQuery = ref('');
const showFilters = ref(false);
const notificationViewMode = useViewMode('notifications');
// Set by DataTable's measured-width reflow (< 640px): hides the table/cards toggle when the
// width has already forced cards, so the switcher isn't a dead control at that size.
const cardReflowForced = ref(false);
const activeFilterCount = computed(() => (searchQuery.value ? 1 : 0));

useSearchFromQuery(searchQuery);

const filteredNotifications = computed(() => {
  if (!searchQuery.value) return notificationsData.value;
  const q = searchQuery.value.toLowerCase();
  return notificationsData.value.filter(
    (item) =>
      item.name.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.triggers.some((triggerId) => triggerNameById(triggerId).toLowerCase().includes(q)),
  );
});

const tableColumns = computed(() => [
  {
    key: 'enabled',
    label: t('notificationsView.columns.on'),
    sortable: false,
    px: 'px-1',
    size: 56,
    minSize: 48,
    maxSize: 72,
  },
  {
    key: 'name',
    label: t('notificationsView.columns.rule'),
    align: 'text-start',
    sortable: false,
    size: 320,
    minSize: 220,
    maxSize: 560,
    flex: 1,
    cardTitle: true,
  },
  {
    key: 'triggers',
    label: t('notificationsView.columns.triggers'),
    align: 'text-right',
    sortable: false,
    size: 260,
    minSize: 180,
    maxSize: 420,
    cardPriority: 1,
  },
]);

function clearFilters() {
  searchQuery.value = '';
}

function syncDetailDraftFromRule() {
  if (!selectedRule.value) {
    detailEnabled.value = true;
    detailTriggers.value = [];
    detailBellEnabled.value = true;
    detailBellThreshold.value = 'all';
    detailTemplates.value = {};
    detailTemplateTriggerId.value = '';
    return;
  }
  detailEnabled.value = selectedRule.value.enabled;
  detailTriggers.value = [...selectedRule.value.triggers];
  detailBellEnabled.value = selectedRule.value.bellEnabled;
  detailBellThreshold.value = selectedRule.value.bellThreshold;
  detailTemplates.value = cloneTemplates(selectedRule.value.templates);
  const availableTriggerIds = new Set(triggersData.value.map((trigger) => trigger.id));
  if (!availableTriggerIds.has(detailTemplateTriggerId.value)) {
    detailTemplateTriggerId.value =
      detailTriggers.value.find((triggerId) => availableTriggerIds.has(triggerId)) ??
      triggersSorted.value[0]?.id ??
      '';
  }
  invalidateTemplatePreview();
}

function openDetail(rule: NotificationRule) {
  selectedRuleId.value = rule.id;
  detailOpen.value = true;
  syncDetailDraftFromRule();
}

function setDetailOpen(nextOpen: boolean) {
  detailOpen.value = nextOpen;
  if (!nextOpen) {
    selectedRuleId.value = null;
    syncDetailDraftFromRule();
  }
}

function updateRuleInList(updatedRule: NotificationRule) {
  const ruleIndex = notificationsData.value.findIndex((rule) => rule.id === updatedRule.id);
  if (ruleIndex < 0) {
    return;
  }
  notificationsData.value[ruleIndex] = {
    ...notificationsData.value[ruleIndex],
    ...updatedRule,
    triggers: [...updatedRule.triggers],
    templates: cloneTemplates(updatedRule.templates),
  };
}

async function persistRule(ruleId: string, update: NotificationRuleUpdate) {
  saveError.value = '';
  savingRuleId.value = ruleId;

  try {
    const updatedRule = await updateNotificationRule(ruleId, update);
    updateRuleInList(updatedRule);
    if (selectedRuleId.value === ruleId) {
      syncDetailDraftFromRule();
    }
    return updatedRule;
  } catch (e: unknown) {
    saveError.value = errorMessage(e, t('notificationsView.saveError'));
    throw e;
  } finally {
    savingRuleId.value = null;
  }
}

async function toggleNotification(ruleId: string) {
  if (savingRuleId.value) {
    return;
  }
  const rule = notificationsData.value.find((item) => item.id === ruleId);
  if (!rule) {
    return;
  }

  const enabledCurrent = rule.enabled;
  rule.enabled = !enabledCurrent;

  try {
    await persistRule(ruleId, { enabled: rule.enabled });
  } catch {
    rule.enabled = enabledCurrent;
    if (selectedRuleId.value === ruleId) {
      detailEnabled.value = enabledCurrent;
    }
  }
}

function isTriggerSelected(triggerId: string) {
  return detailTriggers.value.includes(triggerId);
}

function toggleDetailTrigger(triggerId: string) {
  if (isTriggerSelected(triggerId)) {
    detailTriggers.value = detailTriggers.value.filter((id) => id !== triggerId);
    return;
  }
  detailTriggers.value = [...detailTriggers.value, triggerId].sort();
}

function currentTemplate(): NotificationTemplateOverride {
  return detailTemplates.value[detailTemplateTriggerId.value] ?? {};
}

function templateFieldValue(field: keyof NotificationTemplateOverride): string {
  return currentTemplate()[field] ?? '';
}

function setTemplateField(field: keyof NotificationTemplateOverride, value: string) {
  const triggerId = detailTemplateTriggerId.value;
  if (!triggerId) return;
  const template = { ...currentTemplate() };
  if (value === '') delete template[field];
  else template[field] = value;
  if (Object.keys(template).length === 0) delete detailTemplates.value[triggerId];
  else detailTemplates.value[triggerId] = template;
  invalidateTemplatePreview();
}

function resetTemplate() {
  const triggerId = detailTemplateTriggerId.value;
  if (!triggerId) return;
  delete detailTemplates.value[triggerId];
  invalidateTemplatePreview();
}

async function previewSelectedTemplate() {
  if (!selectedRule.value || !detailTemplateTriggerId.value || templatePreviewLoading.value) return;
  const ruleId = selectedRule.value.id;
  const triggerId = detailTemplateTriggerId.value;
  const requestGeneration = ++templatePreviewGeneration;
  templatePreviewLoading.value = true;
  templatePreviewError.value = '';
  try {
    const preview = await previewNotificationTemplates(ruleId, triggerId, currentTemplate());
    if (
      requestGeneration === templatePreviewGeneration &&
      selectedRule.value?.id === ruleId &&
      detailTemplateTriggerId.value === triggerId
    ) {
      templatePreview.value = preview;
    }
  } catch (e: unknown) {
    if (
      requestGeneration === templatePreviewGeneration &&
      selectedRule.value?.id === ruleId &&
      detailTemplateTriggerId.value === triggerId
    ) {
      templatePreviewError.value = errorMessage(e, t('notificationsView.detail.previewError'));
    }
  } finally {
    if (requestGeneration === templatePreviewGeneration) {
      templatePreviewLoading.value = false;
    }
  }
}

async function saveSelectedRule() {
  if (!selectedRule.value || !detailHasChanges.value || detailSaving.value) {
    return;
  }

  const update: NotificationRuleUpdate = {};
  if (detailEnabled.value !== selectedRule.value.enabled) {
    update.enabled = detailEnabled.value;
  }
  if (hasTriggerChanges()) {
    update.triggers = normalizeTriggerIds(detailTriggers.value);
  }
  if (detailBellSupported.value && detailBellEnabled.value !== selectedRule.value.bellEnabled) {
    update.bellEnabled = detailBellEnabled.value;
  }
  if (
    detailBellThresholdSupported.value &&
    detailBellThreshold.value !== selectedRule.value.bellThreshold
  ) {
    update.bellThreshold = detailBellThreshold.value;
  }
  if (hasTemplateChanges()) {
    update.templates = normalizedTemplates(detailTemplates.value);
  }

  await persistRule(selectedRule.value.id, update);
}

async function loadRules() {
  loading.value = true;
  error.value = '';
  try {
    const [notificationRules, triggers] = await Promise.all([
      getAllNotificationRules(),
      getAllTriggers(),
    ]);

    const notificationTriggers: TriggerSummary[] = triggers
      .filter((trigger: ApiComponent) => isNotificationTriggerType(trigger.type))
      .map((trigger: ApiComponent) => ({
        id: trigger.id,
        name: trigger.name,
        type: trigger.type,
      }));
    const allowedTriggerIds = new Set(notificationTriggers.map((trigger) => trigger.id));

    notificationsData.value = notificationRules.map((rule: NotificationRule) => ({
      ...rule,
      triggers: normalizeTriggerIds(
        rule.triggers.filter((triggerId) => allowedTriggerIds.has(triggerId)),
      ),
      bellEnabled: rule.bellEnabled ?? false,
      bellThreshold: rule.bellThreshold ?? 'all',
      templates: rule.templates ?? {},
    }));
    triggersData.value = notificationTriggers;
  } catch (e: unknown) {
    error.value = errorMessage(e, t('notificationsView.loadError'));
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

    <div v-if="saveError"
         class="mb-3 px-3 py-2 text-2xs-plus dd-rounded"
         :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }">
      {{ saveError }}
    </div>

    <DataFilterBar
      v-model="notificationViewMode"
      v-model:showFilters="showFilters"
      :filtered-count="filteredNotifications.length"
      :total-count="notificationsData.length"
      :active-filter-count="activeFilterCount"
      :hide-view-toggle="cardReflowForced">
      <template #filters>
        <input v-model="searchQuery"
               type="text"
               :placeholder="t('notificationsView.filterPlaceholder')"
               class="flex-1 min-w-[120px] max-w-[320px] px-2.5 py-1.5 dd-rounded text-2xs-plus font-medium outline-none dd-bg dd-text dd-placeholder" />
        <AppButton size="none" variant="text-muted" weight="medium" class="text-2xs" v-if="searchQuery"

                @click="clearFilters">
          {{ t('notificationsView.clear') }}
        </AppButton>
      </template>
      <template #extra-buttons>
        <RouterLink class="text-xs font-medium text-drydock-secondary hover:underline" :to="{ path: ROUTES.NOTIFICATION_OUTBOX, query: { status: 'dead-letter' } }">{{ t('appShell.layout.nav.failedDeliveries') }}</RouterLink>
      </template>
    </DataFilterBar>

    <div v-if="loading" class="text-2xs-plus dd-text-muted py-3 px-1">{{ t('notificationsView.loadingRules') }}</div>

    <DataTable
      v-if="!loading && !error"
      :columns="tableColumns"
      storage-key="notifications"
      :rows="filteredNotifications"
      row-key="id"
      :selected-key="selectedRule?.id"
      :prefer-cards="notificationViewMode === 'cards'"
      @update:card-reflow-forced="cardReflowForced = $event"
      @row-click="openDetail($event)">
      <template #cell-enabled="{ row }">
        <ToggleSwitch
          :model-value="row.enabled"
          size="sm"
          class="mx-auto shrink-0"
          :disabled="savingRuleId === row.id || !isAdmin"
          :aria-label="t('notificationsView.toggleAriaLabel')"
          on-color="var(--dd-success)"
          off-color="var(--dd-border-strong)"
          @click.stop
          @update:model-value="toggleNotification(row.id)"
        />
      </template>
      <template #cell-name="{ row }">
        <div class="font-medium truncate dd-text" :title="ruleDisplayName(row)" v-tooltip.top="ruleDisplayName(row)">{{ ruleDisplayName(row) }}</div>
        <div class="text-2xs mt-0.5 dd-text-muted truncate"
             :title="ruleDisplayDescription(row)"
             v-tooltip.top="ruleDisplayDescription(row)">
          {{ ruleDisplayDescription(row) }}
        </div>
      </template>
      <template #cell-triggers="{ row }">
        <div :class="compactTriggerRowClass">
          <AppBadge v-for="triggerId in row.triggers" :key="triggerId"
                    :custom="{ bg: 'var(--dd-neutral-muted)', text: 'var(--dd-text-secondary)' }"
                    size="xs"
                    :uppercase="false"
                    :title="triggerNameById(triggerId)"
                    v-tooltip.top="triggerNameById(triggerId)"
                    :class="compactTriggerBadgeClass">
            <span :class="compactTriggerBadgeLabelClass">{{ triggerNameById(triggerId) }}</span>
          </AppBadge>
          <span v-if="triggerAssignmentSummary(row)" class="text-2xs italic dd-text-muted shrink-0 whitespace-nowrap">
            {{ triggerAssignmentSummary(row) }}
          </span>
        </div>
      </template>
      <template #card="{ row }">
        <div class="relative flex flex-col flex-1">
          <!-- Header: rule name/description + enabled state badge top-right -->
          <div class="px-4 pt-4 pb-2 flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="text-sm-plus font-semibold truncate dd-text">{{ ruleDisplayName(row) }}</div>
              <div v-if="ruleDisplayDescription(row)" class="text-2xs-plus truncate mt-0.5 dd-text-muted">{{ ruleDisplayDescription(row) }}</div>
            </div>
            <span
              class="inline-flex items-center gap-1.5 shrink-0 text-2xs-plus font-semibold"
              :style="{ color: row.enabled ? 'var(--dd-success-text)' : 'var(--dd-text-muted)' }"
            >
              <span class="h-2 w-2 shrink-0 rounded-full"
                    :style="{ backgroundColor: row.enabled ? 'var(--dd-success)' : 'var(--dd-text-muted)' }"></span>
              {{ row.enabled ? t('notificationsView.detail.enabled') : t('notificationsView.detail.disabled') }}
            </span>
          </div>
          <!-- Body: trigger chips (mirrors #cell-triggers) -->
          <div class="px-4 py-3">
            <div :class="compactTriggerRowClass">
              <AppBadge v-for="triggerId in row.triggers" :key="triggerId"
                        :custom="{ bg: 'var(--dd-neutral-muted)', text: 'var(--dd-text-secondary)' }"
                        size="xs"
                        :uppercase="false"
                        :title="triggerNameById(triggerId)"
                        v-tooltip.top="triggerNameById(triggerId)"
                        :class="compactTriggerBadgeClass">
                <span :class="compactTriggerBadgeLabelClass">{{ triggerNameById(triggerId) }}</span>
              </AppBadge>
              <span v-if="triggerAssignmentSummary(row)" class="text-2xs italic dd-text-muted shrink-0 whitespace-nowrap">
                {{ triggerAssignmentSummary(row) }}
              </span>
            </div>
          </div>
          <!-- Footer: enabled toggle (mirrors #cell-enabled) -->
          <div class="px-4 py-2.5 flex items-center justify-end mt-auto"
               :style="{ backgroundColor: 'var(--dd-bg-elevated)' }">
            <ToggleSwitch
              :model-value="row.enabled"
              size="sm"
              class="shrink-0"
              :disabled="savingRuleId === row.id || !isAdmin"
              :aria-label="t('notificationsView.toggleAriaLabel')"
              on-color="var(--dd-success)"
              off-color="var(--dd-border-strong)"
              @click.stop
              @update:model-value="toggleNotification(row.id)"
            />
          </div>
        </div>
      </template>
      <template #empty>
        <EmptyState icon="notifications"
                    :message="activeFilterCount > 0 ? t('notificationsView.emptyFiltered') : t('notificationsView.emptyUnfiltered')"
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
        @update:open="setDetailOpen($event)">
        <template #header>
          <div class="flex items-center gap-2.5 min-w-0">
            <AppIcon name="notifications" :size="14" class="dd-text-secondary" />
            <span class="text-sm font-bold truncate dd-text">{{ selectedRule ? ruleDisplayName(selectedRule) : '' }}</span>
          </div>
        </template>

        <template #subtitle>
          <AppBadge v-if="selectedRule" :tone="selectedRule.enabled ? 'success' : 'neutral'" size="xs">
            {{ selectedRule.enabled ? t('notificationsView.detail.enabled') : t('notificationsView.detail.disabled') }}
          </AppBadge>
          <span v-if="selectedRule"
                class="text-2xs font-mono dd-text-muted truncate max-w-full"
                :title="selectedRule.id"
                v-tooltip.top="selectedRule.id">
            {{ selectedRule.id }}
          </span>
        </template>

        <template v-if="selectedRule" #default>
          <div class="p-4 space-y-5">
            <div class="text-2xs-plus dd-text-muted">{{ ruleDisplayDescription(selectedRule) }}</div>

            <div>
              <div class="text-2xs font-semibold uppercase tracking-wider mb-2 dd-text-muted">{{ t('notificationsView.detail.ruleStatusLabel') }}</div>
              <ToggleSwitch
                :model-value="detailEnabled"
                :disabled="detailSaving || !isAdmin"
                :aria-label="t('notificationsView.detail.ruleStatusAriaLabel')"
                on-color="var(--dd-success)"
                off-color="var(--dd-border-strong)"
                @update:model-value="detailEnabled = $event"
              />
              <div class="text-2xs mt-1 dd-text-muted">
                {{ detailEnabled ? t('notificationsView.detail.enabledText') : t('notificationsView.detail.disabledText') }}
              </div>
            </div>

            <div>
              <div class="text-2xs font-semibold uppercase tracking-wider mb-2 dd-text-muted">
                {{ t('notificationsView.detail.assignedTriggersLabel') }}
              </div>
              <div class="text-2xs-plus mb-2 dd-text-muted">
                {{ detailTriggerHelpText(selectedRule) }}
              </div>
              <div v-if="triggersSorted.length === 0" class="text-2xs-plus dd-text-muted">
                {{ t('notificationsView.detail.noTriggersConfigured') }} <RouterLink to="/triggers"
                class="underline hover:no-underline">{{ t('notificationsView.detail.triggersPageLink') }}</RouterLink>.
              </div>
              <div v-else class="space-y-2">
                <label v-for="trigger in triggersSorted" :key="trigger.id"
                       class="flex items-center gap-2.5 px-2.5 py-2 dd-rounded cursor-pointer"
                       :style="{ backgroundColor: 'var(--dd-bg-elevated)' }">
                  <input type="checkbox"
                         :checked="isTriggerSelected(trigger.id)"
                         :disabled="detailSaving || !isAdmin"
                         @change="toggleDetailTrigger(trigger.id)" />
                  <div class="flex-1 min-w-0">
                    <div class="text-xs font-semibold truncate dd-text">{{ trigger.name }}</div>
                    <div class="text-2xs font-mono dd-text-muted truncate"
                         :title="trigger.id"
                         v-tooltip.top="trigger.id">
                      {{ trigger.id }}
                    </div>
                  </div>
                  <AppBadge :custom="{ bg: getTriggerTypeBadge(trigger.type).bg, text: getTriggerTypeBadge(trigger.type).text }" size="xs" class="shrink-0">
                    {{ getTriggerTypeBadge(trigger.type).label }}
                  </AppBadge>
                </label>
              </div>
            </div>

            <TriggerSkipsPanel
              v-for="trigger in skipTriggers"
              :key="trigger.id"
              :trigger="{ type: trigger.type, name: trigger.name }"
              :label="trigger.name"
            />

            <div v-if="detailBellSupported">
              <div class="text-2xs font-semibold uppercase tracking-wider mb-2 dd-text-muted">
                {{ t('notificationsView.detail.bellLabel') }}
              </div>
              <div class="flex items-center gap-3">
                <ToggleSwitch
                  :model-value="detailBellEnabled"
                  :disabled="detailSaving || !isAdmin"
                  :aria-label="t('notificationsView.detail.bellAriaLabel')"
                  on-color="var(--dd-success)"
                  off-color="var(--dd-border-strong)"
                  @update:model-value="detailBellEnabled = $event"
                />
                <select
                  v-if="detailBellThresholdSupported"
                  v-model="detailBellThreshold"
                  :disabled="detailSaving || !isAdmin"
                  :aria-label="t('notificationsView.detail.bellThresholdAriaLabel')"
                  class="px-2.5 py-1.5 dd-rounded text-2xs-plus dd-bg dd-text"
                >
                  <option value="all">{{ t('notificationsView.detail.thresholdAll') }}</option>
                  <option value="major">{{ t('notificationsView.detail.thresholdMajor') }}</option>
                  <option value="minor">{{ t('notificationsView.detail.thresholdMinor') }}</option>
                  <option value="patch">{{ t('notificationsView.detail.thresholdPatch') }}</option>
                </select>
              </div>
              <div class="text-2xs mt-1 dd-text-muted">{{ t('notificationsView.detail.bellHelp') }}</div>
            </div>

            <div v-if="triggersSorted.length > 0" class="space-y-2">
              <div class="text-2xs font-semibold uppercase tracking-wider dd-text-muted">
                {{ t('notificationsView.detail.templatesLabel') }}
              </div>
              <div class="text-2xs dd-text-muted">{{ t('notificationsView.detail.templatesHelp') }}</div>
              <select
                v-model="detailTemplateTriggerId"
                :aria-label="t('notificationsView.detail.templateTriggerAriaLabel')"
                class="w-full px-2.5 py-1.5 dd-rounded text-2xs-plus dd-bg dd-text"
              >
                <option v-for="trigger in triggersSorted" :key="trigger.id" :value="trigger.id">
                  {{ trigger.name }} ({{ trigger.id }})
                </option>
              </select>
              <label class="block text-2xs dd-text-muted">
                {{ t('notificationsView.detail.simpleTitle') }}
                <textarea
                  :value="templateFieldValue('simpleTitle')"
                  :aria-label="t('notificationsView.detail.simpleTitleAriaLabel')"
                  :readonly="!isAdmin"
                  rows="2"
                  class="mt-1 w-full px-2.5 py-2 dd-rounded text-2xs font-mono dd-bg dd-text"
                  @input="setTemplateField('simpleTitle', ($event.target as HTMLTextAreaElement).value)"
                />
              </label>
              <label class="block text-2xs dd-text-muted">
                {{ t('notificationsView.detail.simpleBody') }}
                <textarea
                  :value="templateFieldValue('simpleBody')"
                  :aria-label="t('notificationsView.detail.simpleBodyAriaLabel')"
                  :readonly="!isAdmin"
                  rows="4"
                  class="mt-1 w-full px-2.5 py-2 dd-rounded text-2xs font-mono dd-bg dd-text"
                  @input="setTemplateField('simpleBody', ($event.target as HTMLTextAreaElement).value)"
                />
              </label>
              <label class="block text-2xs dd-text-muted">
                {{ t('notificationsView.detail.batchTitle') }}
                <textarea
                  :value="templateFieldValue('batchTitle')"
                  :aria-label="t('notificationsView.detail.batchTitleAriaLabel')"
                  :readonly="!isAdmin"
                  rows="2"
                  class="mt-1 w-full px-2.5 py-2 dd-rounded text-2xs font-mono dd-bg dd-text"
                  @input="setTemplateField('batchTitle', ($event.target as HTMLTextAreaElement).value)"
                />
              </label>
              <div class="flex items-center gap-2">
                <AppButton
                  v-if="canPreview"
                  size="none"
                  variant="plain"
                  class="px-3 py-1.5 dd-rounded text-2xs-plus font-semibold"
                  :aria-label="t('notificationsView.detail.previewAriaLabel')"
                  :disabled="templatePreviewLoading"
                  @click="previewSelectedTemplate"
                >
                  {{ templatePreviewLoading ? t('notificationsView.detail.previewing') : t('notificationsView.detail.preview') }}
                </AppButton>
                <AppButton
                  v-if="isAdmin"
                  size="none"
                  variant="text-muted"
                  class="px-3 py-1.5 text-2xs-plus"
                  @click="resetTemplate"
                >
                  {{ t('notificationsView.detail.resetTemplate') }}
                </AppButton>
              </div>
              <div role="status" aria-live="polite" aria-atomic="true">
                <div v-if="templatePreviewError" class="text-2xs dd-text-danger">{{ templatePreviewError }}</div>
                <div v-if="templatePreview" class="space-y-1 p-2.5 dd-rounded text-2xs dd-bg-elevated">
                  <div><strong>{{ t('notificationsView.detail.simpleTitle') }}:</strong> {{ templatePreview.simpleTitle }}</div>
                  <div class="whitespace-pre-wrap"><strong>{{ t('notificationsView.detail.simpleBody') }}:</strong> {{ templatePreview.simpleBody }}</div>
                  <div><strong>{{ t('notificationsView.detail.batchTitle') }}:</strong> {{ templatePreview.batchTitle }}</div>
                </div>
              </div>
            </div>

            <div v-if="isAdmin" class="pt-2 flex items-center gap-2">
              <AppButton size="none" variant="plain" weight="none" class="inline-flex items-center gap-1.5 px-3 py-1.5 dd-rounded text-2xs-plus font-semibold transition-colors disabled:opacity-50 disabled:pointer-events-none"
                      :style="{ backgroundColor: 'var(--dd-primary)', color: 'var(--dd-primary-fg)' }"
                      :disabled="detailSaving || !detailHasChanges"
                      @click="saveSelectedRule">
                <AppIcon :name="detailSaving ? 'pending' : 'check'" :size="12" />
                {{ detailSaving ? t('notificationsView.detail.saving') : t('notificationsView.detail.saveChanges') }}
              </AppButton>
              <AppButton size="none" variant="plain" weight="none" class="px-3 py-1.5 dd-rounded text-2xs-plus font-semibold transition-colors dd-text-muted hover:dd-text hover:dd-bg-elevated disabled:opacity-50 disabled:pointer-events-none"
                      :disabled="detailSaving || !detailHasChanges"
                      @click="syncDetailDraftFromRule">
                {{ t('notificationsView.detail.reset') }}
              </AppButton>
            </div>
          </div>
        </template>
      </DetailPanel>
    </template>
  </DataViewLayout>
</template>
