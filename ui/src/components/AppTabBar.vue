<script setup lang="ts">
import { computed } from 'vue';
import AppIcon from './AppIcon.vue';
import { iconButtonIconSizes, iconButtonSizeClasses } from './appIconButtonSizes';

interface Tab {
  id: string;
  label: string;
  icon?: string;
  count?: number;
  disabled?: boolean;
}

interface Props {
  tabs: Tab[];
  modelValue: string;
  size?: 'compact' | 'default';
  iconOnly?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  size: 'default',
  iconOnly: false,
});

defineEmits<{
  'update:modelValue': [id: string];
}>();

const sizeClasses = computed(() =>
  props.iconOnly
    ? `inline-flex shrink-0 items-center justify-center ${iconButtonSizeClasses.sm} dd-text-tab-sm`
    : props.size === 'compact'
      ? 'px-2 py-1.5 dd-text-tab-sm'
      : 'px-3 py-2 dd-text-tab',
);

const iconSize = computed(() =>
  props.iconOnly ? iconButtonIconSizes.sm : props.size === 'compact' ? 10 : 12,
);

const countStyle = {
  backgroundColor: 'var(--dd-neutral-muted)',
  color: 'var(--dd-neutral-badge)',
};
</script>

<template>
  <div class="flex items-center gap-1 border-b" :style="{ borderColor: 'var(--dd-border)' }">
    <button
      v-for="tab in tabs"
      :key="tab.id"
      type="button"
      :disabled="tab.disabled"
      :aria-pressed="tab.id === modelValue"
      :aria-label="iconOnly ? tab.label : undefined"
      v-tooltip="iconOnly ? tab.label : undefined"
      class="relative transition-colors"
      :class="[
        sizeClasses,
        tab.id === modelValue ? 'dd-text' : 'dd-text-muted hover:dd-text',
        tab.disabled && 'opacity-40 cursor-not-allowed',
      ]"
      @click="!tab.disabled && $emit('update:modelValue', tab.id)"
    >
      <span class="inline-flex items-center">
        <AppIcon v-if="tab.icon" :name="tab.icon" :size="iconSize" :class="!iconOnly && 'me-1.5'" />
        <span v-if="!iconOnly">{{ tab.label }}</span>
        <span
          v-if="tab.count != null"
          class="ms-1.5 badge dd-text-badge-xs px-1.5 py-0"
          :style="countStyle"
        >
          {{ tab.count }}
        </span>
      </span>
      <div
        v-if="tab.id === modelValue"
        class="absolute bottom-0 start-0 end-0 h-[2px] rounded-t-full"
        style="background-color: var(--color-drydock-secondary)"
      />
    </button>
  </div>
</template>
