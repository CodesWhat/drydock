<script setup lang="ts">
import { computed } from 'vue';

export type MeterState = 'normal' | 'warning' | 'over';

interface Props {
  percent: number;
  /** Position of the limit tick, in percent. No tick when absent. */
  limit?: number;
  state?: MeterState;
  /** Fill color for a meter whose color names a category, such as a severity. */
  color?: string;
  /** Accessible name. Without it the bar is decoration next to the printed value. */
  label?: string;
}

const props = withDefaults(defineProps<Props>(), { state: 'normal' });

const STATE_COLORS: Record<MeterState, string> = {
  normal: 'var(--dd-primary)',
  warning: 'var(--dd-warning)',
  over: 'var(--dd-danger)',
};

function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
}

const width = computed(() => clampPercent(props.percent));
const fill = computed(() => props.color ?? STATE_COLORS[props.state]);
</script>

<template>
  <div
    class="relative h-2 w-full min-w-0"
    :data-state="state"
    :role="label ? 'meter' : undefined"
    :aria-label="label"
    :aria-hidden="label ? undefined : 'true'"
    :aria-valuemin="label ? 0 : undefined"
    :aria-valuemax="label ? 100 : undefined"
    :aria-valuenow="label ? Math.round(width) : undefined">
    <div
      data-test="meter-track"
      class="absolute inset-0 dd-rounded-sm overflow-hidden"
      :style="{ backgroundColor: 'color-mix(in srgb, var(--dd-text) 18%, transparent)' }">
      <div
        data-test="meter-fill"
        class="h-full dd-rounded-sm transition-[width,background-color]"
        :style="{ width: `${width}%`, backgroundColor: fill }" />
    </div>
    <div
      v-if="limit !== undefined"
      data-test="meter-limit"
      class="absolute -top-0.5 -bottom-0.5 w-0.5"
      :style="{ insetInlineStart: `${clampPercent(limit)}%`, backgroundColor: 'var(--dd-text)' }" />
  </div>
</template>
