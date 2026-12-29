<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import AppBadge from '@/components/AppBadge.vue';
import DataTable, { type DataTableColumn } from '@/components/DataTable.vue';
import type { UpdateMode } from '@/services/settings';

const { t } = useI18n();

interface InfoField {
  label: string;
  value: string;
}

interface WebhookEndpoint {
  endpoint: string;
  description: string;
}

const props = defineProps<{
  loading: boolean;
  serverError: string;
  settingsError: string;
  serverFields: InfoField[];
  storeFields: InfoField[];
  webhookEnabled: boolean;
  webhookEndpoints: WebhookEndpoint[];
  webhookExample: string;
  internetlessMode: boolean;
  updateMode: UpdateMode;
  updateModeLoaded: boolean;
  settingsLoading: boolean;
  cacheClearing: boolean;
  cacheCleared: number | null;
  debugDumpDownloading: boolean;
  debugDumpError: string;
}>();

const emit = defineEmits<{
  (e: 'toggle-internetless-mode'): void;
  (e: 'update-mode', mode: UpdateMode): void;
  (e: 'clear-icon-cache'): void;
  (e: 'download-debug-dump'): void;
}>();

const webhookColumns = computed<DataTableColumn[]>(() => [
  {
    key: 'endpoint',
    label: t('configView.general.webhookApi.table.endpoint'),
    sortable: false,
    size: 260,
    minSize: 180,
    maxSize: 420,
    align: 'text-left',
    overflow: 'truncate',
    px: 'px-3',
  },
  {
    key: 'description',
    label: t('configView.general.webhookApi.table.description'),
    sortable: false,
    size: 420,
    minSize: 260,
    maxSize: 720,
    flex: 1,
    align: 'text-left',
    overflow: 'clamp-2',
    px: 'px-3',
  },
]);

const updateModeOptions = computed<Array<{ id: UpdateMode; label: string; description: string }>>(
  () =>
    (['notify', 'manual', 'auto'] as const).map((id) => ({
      id,
      label: t(`configView.general.updateMode.options.${id}.label`),
      description: t(`configView.general.updateMode.options.${id}.description`),
    })),
);

function isStaticTableRow() {
  return false;
}
</script>

<template>
  <div class="space-y-6">
    <div
      v-if="props.serverError"
      class="px-3 py-2 dd-text-body dd-rounded"
      :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }"
    >
      {{ props.serverError }}
    </div>

    <div
      v-if="props.settingsError"
      class="px-3 py-2 dd-text-body dd-rounded"
      :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }"
    >
      {{ props.settingsError }}
    </div>

    <div
      class="dd-rounded overflow-hidden"
      :style="{ backgroundColor: 'var(--dd-bg-card)' }"
    >
      <div class="px-5 py-3.5 flex items-center gap-2">
        <AppIcon name="updates" :size="14" class="text-drydock-secondary" />
        <h2 class="dd-text-heading-section dd-text">{{ t('configView.general.updateMode.title') }}</h2>
      </div>
      <div class="p-4">
        <p class="dd-text-card-description mb-3">
          {{ t('configView.general.updateMode.description') }}
        </p>
        <div
          class="grid grid-cols-1 sm:grid-cols-3 gap-2"
          role="group"
          :aria-label="t('configView.general.updateMode.title')"
        >
          <AppButton
            v-for="option in updateModeOptions"
            :key="option.id"
            size="none"
            variant="plain"
            weight="none"
            class="flex flex-col items-start gap-1 px-4 py-3 min-h-11 dd-rounded text-left border transition-colors"
            :class="props.updateMode === option.id ? 'ring-2 ring-drydock-secondary' : ''"
            :style="{
              backgroundColor: props.updateMode === option.id ? 'var(--dd-primary-muted)' : 'var(--dd-bg-inset)',
              borderColor: props.updateMode === option.id ? 'var(--dd-primary)' : 'var(--dd-border)',
            }"
            :aria-pressed="String(props.updateMode === option.id)"
            :disabled="props.settingsLoading || !props.updateModeLoaded"
            :data-test="`update-mode-${option.id}`"
            @click="emit('update-mode', option.id)"
          >
            <span
              class="dd-text-choice-title"
              :class="props.updateMode === option.id ? 'text-drydock-secondary' : 'dd-text'"
            >
              {{ option.label }}
            </span>
            <span class="dd-text-choice-description dd-text-muted">{{ option.description }}</span>
          </AppButton>
        </div>
      </div>
    </div>

    <div
      class="dd-rounded overflow-hidden"
      :style="{
        backgroundColor: 'var(--dd-bg-card)',
      }"
    >
      <div
        class="px-5 py-3.5 flex items-center gap-2"
      >
        <AppIcon name="settings" :size="14" class="text-drydock-secondary" />
        <h2 class="dd-text-heading-section dd-text">{{ t('configView.general.application.title') }}</h2>
      </div>
      <div class="p-5 space-y-4">
        <div v-if="props.loading" class="flex items-center justify-center gap-2 dd-text-body dd-text-muted py-4">
          <AppIcon name="refresh" :size="12" class="animate-spin" />
          {{ t('configView.general.application.loadingServerInfo') }}
        </div>
        <template v-else>
          <div
            v-for="field in props.serverFields"
            :key="field.label"
            class="flex items-center justify-between py-2"
            :style="{ borderBottom: '1px solid var(--dd-border)' }"
          >
            <span class="dd-text-label dd-text-muted">{{ field.label }}</span>
            <span class="dd-text-value font-medium dd-text">{{ field.value }}</span>
          </div>
        </template>
      </div>
    </div>

    <div
      class="dd-rounded overflow-hidden"
      :style="{
        backgroundColor: 'var(--dd-bg-card)',
      }"
    >
      <div
        class="px-5 py-3.5 flex items-center gap-2"
      >
        <AppIcon name="server" :size="14" class="text-drydock-secondary" />
        <h2 class="dd-text-heading-section dd-text">{{ t('configView.general.store.title') }}</h2>
      </div>
      <div class="p-5 space-y-4">
        <div
          v-for="field in props.storeFields"
          :key="field.label"
          class="flex items-center justify-between py-2"
          :style="{ borderBottom: '1px solid var(--dd-border)' }"
        >
          <span class="dd-text-label dd-text-muted">{{ field.label }}</span>
          <span class="dd-text-value font-medium dd-text">{{ field.value }}</span>
        </div>
      </div>
    </div>

    <div
      v-if="!props.serverError"
      class="dd-rounded overflow-hidden"
      :style="{
        backgroundColor: 'var(--dd-bg-card)',
      }"
    >
      <div
        class="px-5 py-3.5 flex items-center justify-between gap-3"
      >
        <div class="flex items-center gap-2">
          <AppIcon name="bolt" :size="14" class="text-drydock-secondary" />
          <h2 class="dd-text-heading-section dd-text">{{ t('configView.general.webhookApi.title') }}</h2>
        </div>
        <AppBadge :tone="props.webhookEnabled ? 'success' : 'neutral'">
          {{ props.webhookEnabled ? t('configView.general.webhookApi.enabled') : t('configView.general.webhookApi.disabled') }}
        </AppBadge>
      </div>
      <div class="p-5 space-y-4">
        <p class="dd-text-body dd-text-muted">
          {{ t('configView.general.webhookApi.description') }}
        </p>
        <i18n-t v-if="!props.webhookEnabled" keypath="configView.general.webhookApi.disabledHint" tag="p" class="dd-text-body dd-text-muted">
          <template #envEnabled><code class="font-mono">DD_SERVER_WEBHOOK_ENABLED=true</code></template>
          <template #envToken><code class="font-mono">DD_SERVER_WEBHOOK_TOKEN</code></template>
          <template #envTokens><code class="font-mono">DD_SERVER_WEBHOOK_TOKENS_*</code></template>
        </i18n-t>
        <DataTable
          :columns="webhookColumns"
          :rows="props.webhookEndpoints"
          row-key="endpoint"
          storage-key="config-webhook-endpoints"
          :row-interactive="isStaticTableRow"
          fixed-layout
        >
          <template #cell-endpoint="{ value }">
            <code class="dd-text-code dd-text">{{ value }}</code>
          </template>
          <template #cell-description="{ value }">
            <span class="dd-text-secondary">{{ value }}</span>
          </template>
        </DataTable>
        <div>
          <div class="dd-text-label dd-text-muted mb-1.5">{{ t('configView.general.webhookApi.example') }}</div>
          <pre
            tabindex="0"
            class="px-3 py-2 dd-text-code dd-rounded overflow-x-auto"
            :style="{
              backgroundColor: 'var(--dd-bg-inset)',
              color: 'var(--dd-text)',
            }"
          >{{ props.webhookExample }}</pre>
        </div>
      </div>
    </div>

    <div
      class="dd-rounded overflow-hidden"
      :style="{
        backgroundColor: 'var(--dd-bg-card)',
      }"
    >
      <div
        class="px-5 py-3.5 flex items-center gap-2"
      >
        <AppIcon name="globe" :size="14" class="text-drydock-secondary" />
        <h2 class="dd-text-heading-section dd-text">{{ t('configView.general.network.title') }}</h2>
      </div>
      <div class="p-5">
        <div class="flex items-center justify-between">
          <div>
            <div class="dd-text-card-title dd-text">{{ t('configView.general.network.internetlessMode.label') }}</div>
            <div class="dd-text-card-description mt-0.5">
              {{ t('configView.general.network.internetlessMode.description') }}
            </div>
          </div>
          <ToggleSwitch
            data-test="internetless-mode-toggle"
            :aria-label="t('configView.general.network.internetlessMode.label')"
            :model-value="props.internetlessMode"
            :disabled="props.settingsLoading"
            @update:model-value="emit('toggle-internetless-mode')"
          />
        </div>
      </div>
    </div>

    <div
      class="dd-rounded overflow-hidden"
      :style="{
        backgroundColor: 'var(--dd-bg-card)',
      }"
    >
      <div
        class="px-5 py-3.5 flex items-center gap-2"
      >
        <AppIcon name="containers" :size="14" class="text-drydock-secondary" />
        <h2 class="dd-text-heading-section dd-text">{{ t('configView.general.iconCache.title') }}</h2>
      </div>
      <div class="p-5">
        <div class="flex items-center justify-between">
          <div>
            <div class="dd-text-card-title dd-text">{{ t('configView.general.iconCache.cachedIcons.label') }}</div>
            <div class="dd-text-card-description mt-0.5">
              {{ t('configView.general.iconCache.cachedIcons.description') }}
            </div>
          </div>
          <div class="flex items-center gap-2">
            <span v-if="props.cacheCleared !== null" class="dd-text-body-sm dd-text-success">
              {{ t('configView.general.iconCache.cleared', { count: props.cacheCleared }) }}
            </span>
            <AppButton size="none" variant="plain" weight="none"
              class="px-3 py-1.5 dd-rounded dd-text-button font-semibold transition-colors"
              :class="props.cacheClearing ? 'opacity-50 pointer-events-none' : ''"
              :style="{
                backgroundColor: 'var(--dd-danger-muted)',
                color: 'var(--dd-danger-badge)',
                border: '1px solid var(--dd-danger)',
              }"
              @click="emit('clear-icon-cache')"
            >
              <AppIcon name="trash" :size="10" class="mr-1" />
              {{ t('configView.general.iconCache.clearButton') }}
            </AppButton>
          </div>
        </div>
      </div>
    </div>

    <div
      class="dd-rounded overflow-hidden"
      :style="{
        backgroundColor: 'var(--dd-bg-card)',
      }"
    >
      <div
        class="px-5 py-3.5 flex items-center gap-2"
      >
        <AppIcon name="download" :size="14" class="text-drydock-secondary" />
        <h2 class="dd-text-heading-section dd-text">{{ t('configView.general.diagnostics.title') }}</h2>
      </div>
      <div class="p-5 space-y-3">
        <div class="flex items-center justify-between gap-3">
          <div>
            <div class="dd-text-card-title dd-text">{{ t('configView.general.diagnostics.debugDump.label') }}</div>
            <div class="dd-text-card-description mt-0.5">
              {{ t('configView.general.diagnostics.debugDump.description') }}
            </div>
          </div>
          <AppButton
            data-test="download-debug-dump"
            size="none"
            variant="plain"
            weight="none"
            class="px-3 py-1.5 dd-rounded dd-text-button font-semibold transition-colors"
            :class="props.debugDumpDownloading ? 'opacity-50 pointer-events-none' : ''"
            :style="{
              backgroundColor: 'var(--dd-bg-inset)',
              color: 'var(--dd-text)',
              border: '1px solid var(--dd-border-strong)',
            }"
            @click="emit('download-debug-dump')"
          >
            <AppIcon :name="props.debugDumpDownloading ? 'spinner' : 'download'" :size="10" class="mr-1" :class="props.debugDumpDownloading ? 'dd-spin' : ''" />
            {{ props.debugDumpDownloading ? t('configView.general.diagnostics.debugDump.preparing') : t('configView.general.diagnostics.debugDump.download') }}
          </AppButton>
        </div>
        <div v-if="props.debugDumpError" class="dd-text-body-sm" :style="{ color: 'var(--dd-danger-text)' }">
          {{ props.debugDumpError }}
        </div>
      </div>
    </div>
  </div>
</template>
