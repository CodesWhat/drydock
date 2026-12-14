<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import AppButton from '../AppButton.vue';

// Checkbox-popover multi-select for the update-kind filter. The popover shell
// (fixed positioning, flip-up, click-outside and Escape close) mirrors
// DataTableColumnPicker so both menus look and behave the same.
const props = defineProps<{
  modelValue: string[];
  options: { value: string; label: string }[];
  allLabel: string;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: string[]];
}>();

const selected = computed(() => new Set(props.modelValue));

const buttonLabel = computed(() => {
  if (props.modelValue.length === 0) {
    return props.allLabel;
  }
  const labels = props.options
    .filter((option) => selected.value.has(option.value))
    .map((option) => option.label);
  return labels.length > 0 ? labels.join(', ') : props.modelValue.join(', ');
});

function toggle(value: string): void {
  const next = selected.value.has(value)
    ? props.modelValue.filter((kind) => kind !== value)
    : [...props.modelValue, value];
  emit('update:modelValue', next);
}

function clear(): void {
  emit('update:modelValue', []);
}

const showPicker = ref(false);
const pickerStyle = ref<Record<string, string>>({});

const PICKER_ESTIMATED_HEIGHT_PX = 280;
const POPOVER_GAP_PX = 4;

function togglePicker(event: MouseEvent): void {
  showPicker.value = !showPicker.value;
  if (!showPicker.value) return;
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom;
  const flipUp = spaceBelow < PICKER_ESTIMATED_HEIGHT_PX && rect.top > spaceBelow;
  pickerStyle.value = {
    position: 'fixed',
    left: `${rect.left}px`,
    ...(flipUp
      ? { bottom: `${window.innerHeight - rect.top + POPOVER_GAP_PX}px` }
      : { top: `${rect.bottom + POPOVER_GAP_PX}px` }),
  };
}

function closePicker(): void {
  showPicker.value = false;
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && showPicker.value) closePicker();
}

onMounted(() => {
  document.addEventListener('click', closePicker);
  document.addEventListener('keydown', handleKeydown);
});
onUnmounted(() => {
  document.removeEventListener('click', closePicker);
  document.removeEventListener('keydown', handleKeydown);
});
</script>

<template>
  <div class="relative shrink-0" data-test="container-kind-filter">
    <AppButton
      size="compact"
      variant="plain"
      weight="none"
      class="text-2xs-plus font-semibold uppercase tracking-wide outline-none cursor-pointer dd-bg dd-text max-w-[220px] truncate"
      :aria-expanded="showPicker"
      aria-haspopup="true"
      data-test="container-kind-filter-button"
      @click.stop="togglePicker($event)">
      {{ buttonLabel }}
    </AppButton>

    <Teleport to="body">
      <div
        v-if="showPicker"
        data-test="container-kind-filter-panel"
        class="min-w-[180px] py-1.5 dd-rounded shadow-lg"
        :style="{
          ...pickerStyle,
          zIndex: 'var(--z-popover)',
          backgroundColor: 'var(--dd-bg-card)',
          border: '1px solid var(--dd-border-strong)',
          boxShadow: 'var(--dd-shadow-tooltip)',
        }"
        @click.stop>
        <AppButton
          size="md"
          variant="plain"
          weight="medium"
          class="w-full text-left flex items-center gap-2 hover:dd-bg-elevated"
          :class="modelValue.length === 0 ? 'dd-text' : 'dd-text-secondary'"
          data-test="container-kind-filter-all"
          @click="clear">
          <AppIcon
            :name="modelValue.length === 0 ? 'check' : 'square'"
            :size="13"
            :style="modelValue.length === 0 ? { color: 'var(--dd-primary)' } : {}" />
          <span>{{ allLabel }}</span>
        </AppButton>
        <AppButton
          v-for="option in options"
          :key="option.value"
          size="md"
          variant="plain"
          weight="medium"
          class="w-full text-left flex items-center gap-2 dd-text hover:dd-bg-elevated"
          :data-test="'container-kind-filter-option-' + option.value"
          @click="toggle(option.value)">
          <AppIcon
            :name="selected.has(option.value) ? 'check' : 'square'"
            :size="13"
            :style="selected.has(option.value) ? { color: 'var(--dd-primary)' } : {}" />
          <span>{{ option.label }}</span>
        </AppButton>
      </div>
    </Teleport>
  </div>
</template>
