<script setup lang="ts">
import { computed, useAttrs } from 'vue';
import AppIcon from './AppIcon.vue';
import {
  iconButtonIconSizes,
  iconButtonSizeClasses,
  type IconButtonSize,
} from './appIconButtonSizes';
type IconButtonVariant =
  | 'muted'
  | 'secondary'
  | 'danger'
  | 'success'
  | 'warning'
  | 'muted-subtle'
  | 'danger-subtle'
  | 'success-subtle'
  | 'warning-subtle'
  | 'plain';

const props = withDefaults(
  defineProps<{
    icon: string;
    size?: IconButtonSize;
    variant?: IconButtonVariant;
    disabled?: boolean;
    loading?: boolean;
    tooltip?: string | Record<string, unknown>;
    ariaLabel?: string;
    href?: string;
    target?: string;
    rel?: string;
  }>(),
  {
    size: 'sm',
    variant: 'muted',
    disabled: false,
    loading: false,
  },
);

defineOptions({
  inheritAttrs: false,
});

const attrs = useAttrs();

const variantClasses: Record<IconButtonVariant, string> = {
  muted: 'dd-text-muted hover:dd-text hover:dd-bg-elevated',
  secondary: 'dd-text-secondary hover:dd-text hover:dd-bg-elevated',
  danger: 'dd-text-muted hover:dd-text-danger hover:dd-bg-elevated',
  success: 'dd-text-muted hover:dd-text-success hover:dd-bg-elevated',
  warning: 'dd-text-warning hover:dd-text-warning hover:dd-bg-elevated',
  'muted-subtle': 'dd-bg-button dd-text-muted hover:opacity-90',
  'danger-subtle': 'dd-bg-danger-muted dd-text-danger hover:opacity-90',
  'success-subtle': 'dd-bg-success-muted dd-text-success hover:opacity-90',
  'warning-subtle': 'dd-bg-warning-muted dd-text-warning hover:opacity-90',
  plain: '',
};

const iconSize = computed(() => iconButtonIconSizes[props.size]);

const buttonClasses = computed(() => [
  'inline-flex items-center justify-center dd-rounded transition-colors min-w-8 min-h-8',
  iconButtonSizeClasses[props.size],
  variantClasses[props.variant],
  props.disabled ? 'opacity-40 cursor-not-allowed' : '',
]);

const resolvedAriaLabel = computed(() => {
  if (props.ariaLabel) return props.ariaLabel;
  // The tooltip's fallback title goes away while it is open, so it can't be the only name.
  const text = typeof props.tooltip === 'string' ? props.tooltip : props.tooltip?.value;
  return typeof text === 'string' && text ? text : undefined;
});
</script>

<template>
  <a
    v-if="href"
    v-bind="attrs"
    v-tooltip="tooltip"
    :href="href"
    :target="target"
    :rel="rel"
    :aria-label="resolvedAriaLabel"
    :class="buttonClasses"
  >
    <AppIcon v-if="loading" name="spinner" :size="iconSize" class="dd-spin" />
    <AppIcon v-else :name="icon" :size="iconSize" />
  </a>
  <button
    v-else
    v-bind="attrs"
    v-tooltip="tooltip"
    type="button"
    :aria-label="resolvedAriaLabel"
    :disabled="disabled"
    :class="buttonClasses"
  >
    <AppIcon v-if="loading" name="spinner" :size="iconSize" class="dd-spin" />
    <AppIcon v-else :name="icon" :size="iconSize" />
  </button>
</template>
