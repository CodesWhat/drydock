<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useGpuMonitoring } from '../../composables/useGpuMonitoring';
import { formatGpuMemory } from '../../utils/gpu-display';

const props = defineProps<{ containerId: string }>();
const { t, locale } = useI18n();
const { view } = useGpuMonitoring({ live: false });
const gpuMemory = computed(() => {
  return (
    view.value?.data.reduce((bytes, gpu) => {
      const held = gpu.stale
        ? undefined
        : gpu.containers.find((container) => container.id === props.containerId)?.memoryBytes;
      return bytes + (held ?? 0);
    }, 0) ?? 0
  );
});
</script>

<template>
  <p v-if="gpuMemory > 0" class="mt-2" data-test="gpu-update-warning">
    <strong>{{ t('gpuView.holding', { memory: formatGpuMemory(gpuMemory, locale) }) }}.</strong>
    {{ t('gpuView.restartFreesMemory') }}
  </p>
</template>
