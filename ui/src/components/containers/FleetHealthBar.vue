<script setup lang="ts">
import { computed, ref } from 'vue';
import type { Container } from '../../types/container';
import { formatAbsoluteTime } from '../../utils/audit-helpers';
import { useI18n } from 'vue-i18n';
import type { useFleetHealth } from '../../views/containers/useFleetHealth';
import AppButton from '../AppButton.vue';
import AppStatusIndicator from '../AppStatusIndicator.vue';

const props = defineProps<{
  health: ReturnType<typeof useFleetHealth>;
  containers?: Container[];
}>();
const expanded = ref(new Set<string>());
function toggle(key: string) {
  if (expanded.value.has(key)) expanded.value.delete(key);
  else expanded.value.add(key);
}
const inventory = computed(() => {
  const groups = new Map<string, Container[]>();
  for (const container of props.containers ?? []) {
    const key = container.agent || '';
    const members = groups.get(key) ?? [];
    members.push(container);
    groups.set(key, members);
  }
  return groups;
});
const { t } = useI18n();
</script>

<template>
  <section class="mb-3 min-w-0 dd-rounded dd-bg-elevated p-3" :aria-label="t('containerComponents.fleetHealth.title')" :aria-busy="health.loading.value">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-2xs-plus font-semibold">{{ t('containerComponents.fleetHealth.title') }}</h2>
      <AppButton size="sm" variant="secondary" data-test="fleet-health-reload" :disabled="health.loading.value || health.refreshing.value !== null" @click="health.load()">{{ t('containerComponents.fleetHealth.reload') }}</AppButton>
    </div>
    <p class="text-2xs-plus dd-text-muted mt-1">{{ t('containerComponents.fleetHealth.description') }}</p>
    <p v-if="health.agentError.value" role="status" class="text-2xs-plus dd-text-warning mt-2">{{ t('containerComponents.fleetHealth.agentUnavailable') }}</p>
    <p v-if="health.rosterError.value" role="status" class="text-2xs-plus dd-text-warning mt-2">{{ t('containerComponents.fleetHealth.rosterUnavailable') }}</p>
    <p v-if="health.watcherError.value" role="status" class="text-2xs-plus dd-text-warning mt-2">{{ t('containerComponents.fleetHealth.watcherUnavailable') }}</p>
    <div class="mt-3 overflow-hidden dd-rounded dd-border">
      <div class="fleet-columns hidden lg:grid px-3 py-2 dd-text-muted text-2xs font-medium">
        <span>{{ t('agentsView.list.columns.name') }}</span>
        <span>{{ t('agentsView.list.columns.status') }}</span>
        <span>{{ t('agentsView.list.columns.containers') }}</span>
        <span>{{ t('agentsView.list.columns.lastSeen') }}</span>
      </div>
      <article v-for="row in health.rows.value" :key="row.key" :data-source="row.key" data-test="fleet-health-row" class="min-w-0 p-3 dd-bg border-t border-[var(--dd-border)]" :aria-busy="health.refreshing.value === row.key">
        <div class="fleet-columns grid items-center text-2xs-plus">
          <h3 class="min-w-0">
            <AppButton size="sm" variant="plain" weight="semibold" class="flex gap-2 items-center text-start py-1 break-all" :aria-expanded="expanded.has(row.key)" data-test="fleet-source" @click="toggle(row.key)">
              <AppIcon :name="expanded.has(row.key) ? 'chevron-down' : 'chevron-right'" :size="12" />
              {{ row.agent ?? t('containerComponents.fleetDimensions.local') }}
            </AppButton>
          </h3>
          <AppStatusIndicator :tone="row.status === 'connected' ? 'success' : row.status === 'disconnected' ? 'danger' : 'neutral'" :label="t(`containerComponents.fleetHealth.${row.status}`)" />
          <span class="dd-text-secondary">
            {{ row.total === undefined ? t('containerComponents.fleetHealth.unavailable') : t('containerComponents.fleetHealth.total', { count: row.total }) }}
            <span v-if="row.lastKnown"> · {{ t('containerComponents.fleetHealth.lastKnown') }}</span>
          </span>
          <time v-if="row.lastSeen" class="dd-text-muted tabular-nums" :datetime="row.lastSeen">{{ formatAbsoluteTime(row.lastSeen) || row.lastSeen }}</time>
          <span v-else class="dd-text-muted">-</span>
          <AppButton size="sm" variant="secondary" data-test="fleet-inventory-refresh" :disabled="!row.canRefresh" @click="health.refresh(row.key)">{{ t('containerComponents.fleetHealth.refresh') }}</AppButton>
        </div>
        <div v-if="expanded.has(row.key)" class="mt-2 dd-rounded dd-bg-elevated px-3 py-1" data-test="fleet-members">
          <div v-for="member in inventory.get(row.agent ?? '')" :key="member.identityKey" class="flex flex-wrap items-center gap-2 py-1 text-xs">
            <ContainerIcon :icon="member.icon" :size="18" />
            <span class="break-all">{{ member.name }}</span>
            <span class="dd-text-muted break-all">{{ member.image }}</span>
          </div>
          <p v-if="!inventory.get(row.agent ?? '')?.length" class="text-xs dd-text-muted">
            {{ row.total === 0 ? t('containerComponents.fleetHealth.total', { count: 0 }) : t('containerComponents.fleetHealth.unavailable') }}
          </p>
        </div>
        <ul class="text-2xs-plus dd-text-muted mt-1">
          <li v-for="watcher in row.watchers" :key="watcher.id" class="break-all">{{ watcher.type }} · {{ watcher.name }}</li>
        </ul>
        <p v-if="!row.supported" class="text-2xs-plus dd-text-muted mt-1">{{ t('containerComponents.fleetHealth.unsupported') }}</p>
        <div v-if="health.outcomes.value[row.key]" role="status" class="mt-2 text-2xs-plus break-words">
          <p :class="health.outcomes.value[row.key]!.complete ? 'dd-text-success' : 'dd-text-warning'">{{ t(`containerComponents.fleetHealth.${health.outcomes.value[row.key]!.complete ? 'complete' : 'partial'}`) }}</p>
          <p v-if="health.outcomes.value[row.key]!.reloadFailed" class="dd-text-warning">{{ t('containerComponents.fleetHealth.reloadFailed') }}</p>
          <ul>
            <li v-for="result in health.outcomes.value[row.key]!.results" :key="result.id" class="mt-1 break-all">
              {{ result.name }}: {{ t(`containerComponents.fleetHealth.${result.authoritative && result.errors.length === 0 ? 'complete' : 'partial'}`) }}
              <ul><li v-for="(error, index) in result.errors" :key="index" class="dd-text-warning">{{ error.phase }}<template v-if="error.id"> · {{ error.id }}</template>: {{ error.message }}</li></ul>
            </li>
          </ul>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.fleet-columns {
  gap: 0.5rem;
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
@media (min-width: 1024px) {
  .fleet-columns {
    grid-template-columns: minmax(0, 1.5fr) 1fr 1fr 1.25fr 1fr;
  }
}
</style>
