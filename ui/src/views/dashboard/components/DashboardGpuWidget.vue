<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { ROUTES } from '../../../router/routes';
import type { GpuDevice, GpuView } from '../../../services/gpu';
import { timeAgo } from '../../../utils/audit-helpers';
import { formatGpuMemory, gpuHostLabel, gpuMemoryPercent } from '../../../utils/gpu-display';
import DashboardMeter from './DashboardMeter.vue';
import DashboardWidgetHeader from './DashboardWidgetHeader.vue';

const props = defineProps<{ view: GpuView; editMode: boolean; fitContent?: boolean }>();
const { t, locale } = useI18n();
const exceeded = computed(
  () => props.view.data.filter((gpu) => gpu.over.length && !gpu.stale).length,
);
const sourceErrors = computed(() =>
  props.view.sources.filter((source) => source.status === 'error'),
);
const matched = computed(
  () => new Set(props.view.data.flatMap((gpu) => gpu.containers.map(({ id }) => id))).size,
);
const latest = computed(() =>
  props.view.sources.reduce<string | null>((recent, source) => {
    return source.lastSuccessAt && (!recent || source.lastSuccessAt > recent)
      ? source.lastSuccessAt
      : recent;
  }, null),
);
const showHost = computed(() => new Set(props.view.sources.map(gpuHostLabel)).size > 1);
const compact = computed(() => props.view.data.length >= 3);
const time = (at: string) => timeAgo(at, locale.value, t);
const percent = (value: number) =>
  `${value.toLocaleString(locale.value, { maximumFractionDigits: 1 })}%`;
const temperature = (value: number) =>
  `${value.toLocaleString(locale.value, { maximumFractionDigits: 1 })} °C`;
const memory = (value: number) => formatGpuMemory(value, locale.value);
const memoryUsage = (gpu: GpuDevice) =>
  gpu.memoryUsedBytes === null
    ? null
    : gpu.memoryTotalBytes === null
      ? memory(gpu.memoryUsedBytes)
      : `${memory(gpu.memoryUsedBytes)} / ${memory(gpu.memoryTotalBytes)}`;

function readings(gpu: GpuDevice) {
  const peak = gpu.peak24h;
  const peakTime = (at: string | null) =>
    at && new Date(at).toLocaleTimeString(locale.value, { hour: 'numeric', minute: '2-digit' });
  return [
    {
      label: t('gpuView.utilization'),
      value: gpu.utilizationPercent === null ? null : percent(gpu.utilizationPercent),
      pct: gpu.utilizationPercent,
      limit: gpu.limits.utilizationPercent,
      over: gpu.over.some(({ metric }) => metric === 'utilization'),
      peak: peak.utilizationPercent === null ? null : percent(peak.utilizationPercent),
      peakTime: peakTime(peak.utilizationAt),
    },
    {
      label: t('gpuView.memory'),
      value: memoryUsage(gpu),
      pct: gpuMemoryPercent(gpu.memoryUsedBytes, gpu.memoryTotalBytes),
      limit: gpu.limits.memoryPercent,
      over: gpu.over.some(({ metric }) => metric === 'memory'),
      peak: peak.memoryUsedBytes === null ? null : memory(peak.memoryUsedBytes),
      peakTime: peakTime(peak.memoryUsedAt),
    },
    {
      label: t(
        gpu.temperatureSensor === 'junction'
          ? 'gpuView.junction'
          : gpu.temperatureSensor === 'edge'
            ? 'gpuView.edge'
            : 'gpuView.temperature',
      ),
      value: gpu.temperatureCelsius === null ? null : temperature(gpu.temperatureCelsius),
      pct: gpu.temperatureCelsius,
      limit: gpu.limits.temperatureCelsius,
      over: gpu.over.some(({ metric }) => metric === 'temperature'),
      peak: peak.temperatureCelsius === null ? null : temperature(peak.temperatureCelsius),
      peakTime: peakTime(peak.temperatureAt),
    },
  ];
}
</script>

<template>
  <section class="min-w-0 flex flex-col overflow-hidden dd-rounded-lg @container/widget" :class="{ 'h-full': !fitContent }" style="background: var(--dd-bg-card)">
    <DashboardWidgetHeader :title="t('gpuView.title')" icon="gpu" :edit-mode="editMode">
      <span v-if="exceeded" class="inline-flex items-center gap-1 text-2xs-plus" style="color: var(--dd-danger-badge)">
        <AppIcon name="warning" :size="14" />
        {{ t('gpuView.overCount', { count: exceeded, total: view.data.length }) }}
      </span>
      <span v-else-if="view.data.some(gpu => !gpu.stale) && !sourceErrors.length" class="text-2xs-plus">
        {{ t('gpuView.withinLimits') }}
      </span>
    </DashboardWidgetHeader>
    <div class="min-h-0 grow overflow-y-auto">
      <div
        v-for="source in sourceErrors"
        :key="source.name"
        class="px-3.5 py-2 text-2xs-plus"
        style="color: var(--dd-danger-badge); background: var(--dd-danger-muted)">
        <span class="font-semibold">{{ source.name }}</span> · {{ source.error || t('gpuView.sourceError') }}
        <RouterLink :to="ROUTES.WATCHERS" class="underline">{{ t('gpuView.checkSource') }}</RouterLink>
      </div>
      <p v-if="view.data.length === 0 && !sourceErrors.length" class="px-3.5 py-3 text-2xs-plus dd-text-muted">
        {{ t(view.sources.some(source => source.status === 'ok') ? 'gpuView.noDevices' : 'common.loading') }}
      </p>
      <ul>
        <li
          v-for="gpu in view.data"
          :key="gpu.id"
          class="border-b dd-border px-3.5 py-2"
          :class="compact ? 'min-h-10' : 'space-y-2'"
          data-test="dashboard-gpu">
          <div class="flex flex-wrap items-baseline justify-between gap-x-3">
            <div class="min-w-0 text-2xs-plus break-words">
              <span class="font-semibold">{{ gpu.model || gpu.vendor }}</span>
              <span class="dd-text-muted">
                <template v-if="gpu.index !== null"> · {{ t('gpuView.device', { index: gpu.index }) }}</template>
                <template v-if="showHost"> · {{ gpuHostLabel(gpu.host) }}</template>
              </span>
            </div>
            <p v-if="gpu.missing || gpu.stale" class="text-2xs dd-text-muted">
              {{ gpu.missing ? t('gpuView.missing') : t('gpuView.lastReading', { time: time(gpu.sampledAt) }) }}
            </p>
          </div>
          <div class="grid gap-x-3 gap-y-2 @min-[26rem]/widget:grid-cols-3" :class="compact ? 'grid-cols-3' : ''">
            <div v-for="reading in readings(gpu)" :key="reading.label" class="min-w-0">
              <div
                class="flex flex-wrap items-baseline justify-between gap-x-2"
                :class="compact ? 'text-2xs' : 'text-2xs-plus'">
                <span class="dd-text-muted">{{ reading.label }}</span>
                <span :style="reading.over && !gpu.stale ? { color: 'var(--dd-danger-badge)' } : undefined">
                  {{ reading.value ?? t('gpuView.notReported') }}
                  <template v-if="reading.over && !gpu.stale"> · {{ t('gpuView.overLimit') }}</template>
                </span>
              </div>
              <DashboardMeter
                v-if="!compact && reading.pct !== null"
                class="mt-1"
                :percent="reading.pct"
                :limit="reading.limit ?? undefined"
                :state="reading.over && !gpu.stale ? 'over' : 'normal'" />
              <p v-if="!compact && reading.peak && reading.peakTime" class="mt-1 text-2xs dd-text-muted">
                {{ t('gpuView.peak', { value: reading.peak, time: reading.peakTime }) }}
              </p>
            </div>
          </div>
          <div v-if="!compact && (gpu.powerWatts !== null || (gpu.encoderPercent ?? 0) > 0 || (gpu.decoderPercent ?? 0) > 0)" class="flex flex-wrap gap-x-3 text-2xs dd-text-muted">
            <span v-if="gpu.powerWatts !== null">
              {{ t('gpuView.power') }} {{ gpu.powerWatts }} W<template v-if="gpu.powerLimitWatts !== null"> / {{ gpu.powerLimitWatts }} W</template>
            </span>
            <span v-if="(gpu.encoderPercent ?? 0) > 0">{{ t('gpuView.encoder') }} {{ percent(gpu.encoderPercent ?? 0) }}</span>
            <span v-if="(gpu.decoderPercent ?? 0) > 0">{{ t('gpuView.decoder') }} {{ percent(gpu.decoderPercent ?? 0) }}</span>
          </div>
          <details v-if="compact && gpu.containers.length" class="text-2xs">
            <summary class="cursor-pointer dd-text-muted">{{ t('gpuView.matched', gpu.containers.length) }}</summary>
            <ul class="flex flex-wrap gap-x-3 gap-y-1">
              <li v-for="container in gpu.containers" :key="container.id">
                <RouterLink :to="{ path: ROUTES.CONTAINERS, query: { containerIds: container.id } }" class="break-words dd-text-primary underline hover:no-underline">
                  {{ container.name }}
                </RouterLink>
                <span v-if="!gpu.stale && container.memoryBytes !== undefined" class="dd-text-muted"> · {{ memory(container.memoryBytes) }}</span>
              </li>
            </ul>
          </details>
          <ul v-else-if="gpu.containers.length" class="flex flex-wrap gap-x-3 gap-y-1 text-2xs-plus">
            <li v-for="container in gpu.containers" :key="container.id">
              <RouterLink :to="{ path: ROUTES.CONTAINERS, query: { containerIds: container.id } }" class="break-words dd-text-primary underline hover:no-underline">
                {{ container.name }}
              </RouterLink>
              <span v-if="!gpu.stale && container.memoryBytes !== undefined" class="dd-text-muted"> · {{ t('gpuView.holding', { memory: memory(container.memoryBytes) }) }}</span>
            </li>
          </ul>
        </li>
      </ul>
    </div>
    <footer class="max-h-[40%] shrink-0 overflow-y-auto border-t dd-border px-3.5 py-2 text-2xs dd-text-muted">
      <div class="flex flex-wrap justify-between gap-x-3">
        <span>{{ t('gpuView.found', view.data.length) }} · {{ t('gpuView.matched', matched) }}</span>
        <span v-if="latest">{{ t('gpuView.updated', { time: time(latest) }) }}</span>
      </div>
      <details v-if="view.unmatched.length">
        <summary class="cursor-pointer">{{ t('gpuView.notMatched', { count: view.unmatched.length }) }}</summary>
        <ul class="space-y-1 ps-3">
          <li v-for="container in view.unmatched" :key="container.id">
            <span class="font-semibold">{{ container.name }}</span> · {{ t(`gpuView.unmatched.${container.reason}`) }}
          </li>
        </ul>
      </details>
    </footer>
  </section>
</template>
