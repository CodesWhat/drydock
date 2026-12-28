<script setup lang="ts">
import { computed, ref } from 'vue';

const props = defineProps<{
  label: string;
  points: { at: string; value: number | null }[];
  maximum: number;
  limit: number | null;
  formatValue: (value: number) => string;
  formatTime: (value: string) => string;
  gapLabel: string;
}>();

const WIDTH = 280;
const HEIGHT = 48;
const selected = ref<number | null>(null);
const active = computed(() => (selected.value === null ? null : props.points[selected.value]));
const activeText = computed(() => {
  const point = active.value;
  if (!point) return '';
  const value = point.value === null ? props.gapLabel : props.formatValue(point.value);
  return `${props.formatTime(point.at)} · ${value}`;
});

function x(index: number) {
  return (index * WIDTH) / Math.max(1, props.points.length - 1);
}

function y(value: number) {
  return HEIGHT - (Math.max(0, Math.min(value, props.maximum)) / props.maximum) * HEIGHT;
}

const path = computed(() => {
  let previous = false;
  return props.points
    .map(({ value }, index) => {
      if (value === null) {
        previous = false;
        return '';
      }
      const point = previous ? 'L' : 'M';
      previous = true;
      return `${point}${x(index).toFixed(1)} ${y(value).toFixed(1)}`;
    })
    .join(' ');
});

function inspect(event: PointerEvent) {
  const { left, width } = (event.currentTarget as SVGElement).getBoundingClientRect();
  if (width === 0) return;
  const fraction = Math.min(1, Math.max(0, (event.clientX - left) / width));
  selected.value = Math.round(fraction * (props.points.length - 1));
}

function inspectKeyboard(event: Event) {
  selected.value = Number((event.currentTarget as HTMLInputElement).value);
}
</script>

<template>
  <div v-if="points.length" class="flex items-start gap-2">
    <span class="flex h-12 flex-col justify-between text-2xs dd-text-muted">
      <span>{{ formatValue(maximum) }}</span>
      <span>{{ formatValue(0) }}</span>
    </span>
    <div class="relative min-w-0 flex-1">
      <svg
        :viewBox="`0 0 ${WIDTH} ${HEIGHT}`"
        preserveAspectRatio="none"
        class="h-12 w-full overflow-visible"
        aria-hidden="true"
        @pointermove="inspect"
        @pointerdown="inspect"
        @pointerleave="selected = null">
        <path :d="`M0 ${HEIGHT} H${WIDTH}`" stroke="var(--dd-border)" vector-effect="non-scaling-stroke" />
        <path
          v-if="limit !== null"
          :d="`M0 ${y(limit)} H${WIDTH}`"
          stroke="var(--dd-danger)"
          stroke-dasharray="3 3"
          vector-effect="non-scaling-stroke" />
        <path :d="path" fill="none" stroke="var(--dd-primary)" stroke-width="2" stroke-linecap="round" vector-effect="non-scaling-stroke" />
        <line
          v-if="active && selected !== null"
          :x1="x(selected)"
          :x2="x(selected)"
          y1="0"
          :y2="HEIGHT"
          stroke="var(--dd-text-muted)"
          vector-effect="non-scaling-stroke" />
      </svg>
      <input
        type="range"
        class="sr-only focus:not-sr-only focus:block focus:w-full"
        :aria-label="label"
        :aria-valuetext="activeText || undefined"
        min="0"
        :max="points.length - 1"
        :value="selected ?? points.length - 1"
        @input="inspectKeyboard"
        @focus="selected = points.length - 1"
        @blur="selected = null" />
      <output v-if="activeText" class="absolute top-0 end-0 pointer-events-none dd-bg-elevated dd-rounded px-1 text-2xs">
        {{ activeText }}
      </output>
    </div>
  </div>
</template>
