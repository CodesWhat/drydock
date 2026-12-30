<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useGpuMonitoring } from '../../composables/useGpuMonitoring';
import type { GpuDevice, GpuRange } from '../../services/gpu';
import { formatGpuMemory } from '../../utils/gpu-display';
import GpuHistoryChart from './GpuHistoryChart.vue';

const props = defineProps<{ containerId: string }>();
const { t, locale } = useI18n();
const range = ref<GpuRange>('1h');
const { view, history, loading, failed, reload } = useGpuMonitoring({ range });
const devices = computed(
  () =>
    view.value?.data.filter((gpu) =>
      gpu.containers.some((container) => container.id === props.containerId),
    ) ?? [],
);
const unmatched = computed(() =>
  view.value?.unmatched.find((container) => container.id === props.containerId),
);
const selected = ref<string | null>(null);
const expanded = computed(
  () =>
    selected.value ??
    devices.value.find((gpu) => gpu.over.length && !gpu.stale)?.id ??
    devices.value[0]?.id,
);

const formatNumber = (value: number) =>
  value.toLocaleString(locale.value, { maximumFractionDigits: 1 });
const formatPercent = (value: number) => `${formatNumber(value)}%`;
const formatMemory = (value: number) => formatGpuMemory(value, locale.value);
const formatTemperature = (value: number) => `${formatNumber(value)} °C`;
const formatPower = (value: number) => `${formatNumber(value)} W`;
const formatTime = (value: string) =>
  new Date(value).toLocaleTimeString(locale.value, { hour: 'numeric', minute: '2-digit' });

function holding(gpu: GpuDevice): number | undefined {
  return gpu.stale
    ? undefined
    : gpu.containers.find((container) => container.id === props.containerId)?.memoryBytes;
}

function memoryParts(gpu: GpuDevice) {
  const own = holding(gpu);
  const used = gpu.memoryUsedBytes;
  const total = gpu.memoryTotalBytes;
  if (own === undefined || used === null || total === null || total <= 0) return [];
  const thisContainer = Math.min(total, own);
  const other = Math.max(0, Math.min(total, used) - thisContainer);
  return [
    { label: t('gpuView.thisContainer'), bytes: thisContainer, color: 'var(--dd-primary)' },
    { label: t('gpuView.other'), bytes: other, color: 'var(--dd-text-muted)' },
    { label: t('gpuView.free'), bytes: total - thisContainer - other, color: 'transparent' },
  ].map((part) => ({ ...part, pct: (part.bytes / total) * 100 }));
}

function measurements(gpu: GpuDevice) {
  const points = history.value.get(gpu.id) ?? [];
  const memoryTotal = gpu.memoryTotalBytes;
  return [
    {
      label: t('gpuView.utilization'),
      value: gpu.utilizationPercent,
      peak: gpu.peak24h.utilizationPercent,
      peakAt: gpu.peak24h.utilizationAt,
      format: formatPercent,
      maximum: 100,
      limit: gpu.limits.utilizationPercent,
      field: 'utilizationPercent',
      metric: 'utilization',
    },
    {
      label: t('gpuView.memory'),
      value: gpu.memoryUsedBytes,
      peak: gpu.peak24h.memoryUsedBytes,
      peakAt: gpu.peak24h.memoryUsedAt,
      format: formatMemory,
      maximum: memoryTotal ?? Math.max(1, gpu.peak24h.memoryUsedBytes ?? 0),
      limit:
        memoryTotal !== null && gpu.limits.memoryPercent !== null
          ? (memoryTotal * gpu.limits.memoryPercent) / 100
          : null,
      field: 'memoryUsedBytes',
      metric: 'memory',
    },
    {
      label: t(
        gpu.temperatureSensor === 'junction'
          ? 'gpuView.junction'
          : gpu.temperatureSensor === 'edge'
            ? 'gpuView.edge'
            : 'gpuView.temperature',
      ),
      value: gpu.temperatureCelsius,
      peak: gpu.peak24h.temperatureCelsius,
      peakAt: gpu.peak24h.temperatureAt,
      format: formatTemperature,
      maximum: Math.max(100, gpu.peak24h.temperatureCelsius ?? 0),
      limit: gpu.limits.temperatureCelsius,
      field: 'temperatureCelsius',
      metric: 'temperature',
    },
    {
      label: t('gpuView.power'),
      value: gpu.powerWatts,
      peak: gpu.peak24h.powerWatts,
      peakAt: gpu.peak24h.powerAt,
      format: formatPower,
      maximum: Math.max(1, gpu.powerLimitWatts ?? 0, gpu.peak24h.powerWatts ?? 0),
      limit: gpu.powerLimitWatts,
      field: 'powerWatts',
      metric: 'power',
    },
  ].map((metric) => ({
    ...metric,
    over: !gpu.stale && gpu.over.some((over) => over.metric === metric.metric),
    points: points.map((point) => ({
      at: point.at,
      value:
        point[
          metric.field as
            | 'utilizationPercent'
            | 'memoryUsedBytes'
            | 'temperatureCelsius'
            | 'powerWatts'
        ],
    })),
  }));
}
</script>

<template>
  <section class="mt-4 space-y-3" data-test="container-gpus">
    <template v-if="devices.length">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="font-semibold">{{ t('gpuView.title') }}</h3>
        <div class="flex gap-1" role="group" :aria-label="t('gpuView.historyRange')">
          <AppButton
            v-for="option in (['1h', '24h'] as const)"
            :key="option"
            type="button"
            size="xs"
            :variant="range === option ? 'info-subtle' : 'outlined'"
            :aria-pressed="range === option"
            @click="range = option">
            {{ t(`gpuView.range.${option}`) }}
          </AppButton>
        </div>
      </div>
      <p v-if="failed" role="status" class="text-2xs-plus dd-text-muted">
        {{ t('gpuView.loadFailed') }}
        <AppButton size="xs" variant="outlined" @click="reload">{{ t('common.retry') }}</AppButton>
      </p>
      <article
        v-for="gpu in devices"
        :key="gpu.id"
        class="space-y-2 dd-rounded-lg dd-bg-inset p-3">
        <h4 class="text-sm font-semibold break-words">
          <AppButton
            v-if="devices.length > 1"
            type="button"
            variant="plain"
            size="xs"
            class="w-full justify-start text-start"
            :aria-expanded="expanded === gpu.id"
            @click="selected = expanded === gpu.id ? '' : gpu.id">
            {{ gpu.index === null ? gpu.model || gpu.vendor : t('gpuView.deviceModel', { index: gpu.index, model: gpu.model || gpu.vendor }) }}
            <span v-if="gpu.over.length && !gpu.stale" class="dd-text-danger"> · {{ t('gpuView.overLimit') }}</span>
          </AppButton>
          <template v-else>
            {{ gpu.index === null ? gpu.model || gpu.vendor : t('gpuView.deviceModel', { index: gpu.index, model: gpu.model || gpu.vendor }) }}
          </template>
        </h4>
        <template v-if="expanded === gpu.id">
          <p v-if="gpu.missing" class="text-2xs-plus dd-text-muted">{{ t('gpuView.missing') }}</p>
          <p v-else-if="gpu.stale" class="text-2xs-plus dd-text-muted">{{ t('gpuView.lastReading', { time: formatTime(gpu.sampledAt) }) }}</p>
          <p v-if="gpu.containers.length > 1" class="text-2xs-plus dd-text-muted">
            {{ t('gpuView.shared', gpu.containers.length - 1) }}
          </p>
          <template v-if="holding(gpu) !== undefined">
            <p class="text-2xs-plus font-semibold">{{ t('gpuView.holding', { memory: formatMemory(holding(gpu) ?? 0) }) }}</p>
            <p class="text-2xs-plus dd-text-muted">{{ t('gpuView.restartFreesMemory') }}</p>
          </template>
          <template v-if="memoryParts(gpu).length">
            <div class="flex h-2 overflow-hidden rounded-full dd-bg-elevated" aria-hidden="true">
              <div v-for="part in memoryParts(gpu)" :key="part.label" :style="{ width: `${part.pct}%`, backgroundColor: part.color }" />
            </div>
            <ul class="flex flex-wrap gap-x-3 gap-y-1 text-2xs dd-text-muted">
              <li v-for="part in memoryParts(gpu)" :key="part.label">{{ part.label }} {{ formatMemory(part.bytes) }}</li>
            </ul>
          </template>
          <div v-for="measurement in measurements(gpu)" :key="measurement.label" class="space-y-2">
            <div class="flex flex-wrap items-baseline justify-between gap-x-2 text-2xs-plus">
              <span class="font-semibold">{{ measurement.label }}</span>
              <span :class="{ 'dd-text-danger': measurement.over }">
                {{ measurement.value === null ? t('gpuView.notReported') : measurement.format(measurement.value) }}
                <template v-if="measurement.metric === 'memory' && gpu.memoryTotalBytes !== null"> / {{ formatMemory(gpu.memoryTotalBytes) }}</template>
                <template v-if="measurement.metric === 'power' && gpu.powerLimitWatts !== null"> / {{ formatPower(gpu.powerLimitWatts) }}</template>
                <template v-if="measurement.over"> · {{ t('gpuView.overLimit') }}</template>
              </span>
            </div>
            <GpuHistoryChart
              :label="measurement.label"
              :points="measurement.points"
              :maximum="measurement.maximum"
              :limit="measurement.limit"
              :format-value="measurement.format"
              :format-time="formatTime"
              :gap-label="t('gpuView.notReported')" />
            <p v-if="measurement.peak !== null && measurement.peakAt" class="text-2xs dd-text-muted">
              {{ t('gpuView.peak', { value: measurement.format(measurement.peak), time: formatTime(measurement.peakAt) }) }}
            </p>
          </div>
          <dl class="flex flex-wrap gap-3 text-2xs-plus">
            <div v-if="(gpu.encoderPercent ?? 0) > 0"><dt>{{ t('gpuView.encoder') }}</dt><dd>{{ formatPercent(gpu.encoderPercent ?? 0) }}</dd></div>
            <div v-if="(gpu.decoderPercent ?? 0) > 0"><dt>{{ t('gpuView.decoder') }}</dt><dd>{{ formatPercent(gpu.decoderPercent ?? 0) }}</dd></div>
          </dl>
        </template>
      </article>
    </template>
    <p v-else class="text-2xs-plus dd-text-muted">
      {{ t(loading ? 'common.loading' : failed ? 'gpuView.loadFailed' : `gpuView.unmatched.${unmatched?.reason ?? 'no-source'}`) }}
      <a v-if="!loading && !failed && (!unmatched || unmatched.reason === 'no-source')" class="dd-text-primary underline" href="https://getdrydock.com/docs/configuration/gpu">
        {{ t('gpuView.setupGuide') }}
      </a>
      <AppButton v-if="failed" size="xs" variant="outlined" @click="reload">{{ t('common.retry') }}</AppButton>
    </p>
  </section>
</template>
