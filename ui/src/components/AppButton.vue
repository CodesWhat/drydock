<script setup lang="ts">
import { computed, useAttrs } from 'vue';

type ButtonSize =
  | 'none'
  | 'xs'
  | 'compact'
  | 'sm'
  | 'md'
  | 'icon-xs'
  | 'icon-sm'
  | 'icon-md'
  | 'icon-lg';
type ButtonVariant =
  | 'muted'
  | 'outlined'
  | 'secondary'
  | 'elevated'
  | 'plain'
  | 'text-muted'
  | 'text-secondary'
  | 'link-secondary'
  | 'text-danger'
  | 'text-success'
  | 'text-warning'
  | 'text-info'
  | 'danger'
  | 'success'
  | 'warning'
  | 'muted-subtle'
  | 'danger-subtle'
  | 'success-subtle'
  | 'warning-subtle'
  | 'info-subtle';
type ButtonWeight = 'none' | 'medium' | 'semibold' | 'bold';

// xs, compact, sm, icon-xs and icon-sm reach the 44 px touch minimum below `md` (touch layouts)
// and keep their compact desktop footprint at `md` and up, which is pointer-driven. Same pattern
// as appIconButtonSizes.ts.
//
// Accepted desktop risk (DR-94): at `md` and up xs/compact/sm keep their padding-only height
// (about 24-28 px) and icon-xs/icon-sm stay 36/40 px, below 44 px. The text sizes only gain
// height below `md`, never width, so dense rows (tables, chips, toolbars, action clusters,
// pagination) cannot overflow horizontally at phone width. icon-xs and icon-sm grow in both
// axes, but no call site uses them today. md keeps its padding-only height and is not part of
// this change. icon-md and icon-lg are already >= 44 px.
const sizeClasses: Record<ButtonSize, string> = {
  none: '',
  xs: 'px-2 py-1 dd-text-button-sm min-h-11 md:min-h-0',
  compact: 'px-2 py-1.5 dd-text-button-sm min-h-11 md:min-h-0',
  sm: 'px-2.5 py-1.5 dd-text-button-sm min-h-11 md:min-h-0',
  md: 'px-3 py-1.5 dd-text-button',
  'icon-xs': 'inline-flex items-center justify-center w-11 h-11 md:w-9 md:h-9',
  'icon-sm': 'inline-flex items-center justify-center w-11 h-11 md:w-10 md:h-10 dd-text-button',
  'icon-md': 'inline-flex items-center justify-center w-11 h-11 dd-text-button',
  'icon-lg': 'inline-flex items-center justify-center w-12 h-12 dd-text-button',
};

// Hover leaves text and fill alone, since fading them takes text under 4.5:1. The underline is
// repeated on children because an inline-flex label does not inherit it from the button.
const HOVER_RING = 'hover:inset-ring hover:inset-ring-current/40';
const HOVER_UNDERLINE = 'hover:underline hover:*:underline';

const variantClasses: Record<ButtonVariant, string> = {
  muted: 'dd-text-muted hover:dd-text hover:dd-bg-elevated',
  outlined: `dd-bg-button dd-text ${HOVER_RING}`,
  secondary: 'dd-text-secondary hover:dd-text hover:dd-bg-elevated',
  elevated: `dd-bg-elevated dd-text ${HOVER_RING}`,
  'text-muted': 'dd-text-muted hover:dd-text',
  'text-secondary': 'dd-text-secondary hover:dd-text',
  'link-secondary': 'text-drydock-secondary hover:underline',
  'text-danger': `dd-text-danger ${HOVER_UNDERLINE}`,
  'text-success': `dd-text-success ${HOVER_UNDERLINE}`,
  'text-warning': `dd-text-warning ${HOVER_UNDERLINE}`,
  'text-info': `dd-text-info ${HOVER_UNDERLINE}`,
  danger: `border dd-border-danger dd-bg-danger-muted dd-text-danger ${HOVER_RING}`,
  success: `border dd-border-success dd-bg-success-muted dd-text-success ${HOVER_RING}`,
  warning: `border dd-border-warning dd-bg-warning-muted dd-text-warning ${HOVER_RING}`,
  'muted-subtle': `dd-bg-button dd-text-muted ${HOVER_RING}`,
  'danger-subtle': `dd-bg-danger-muted dd-text-danger ${HOVER_RING}`,
  'success-subtle': `dd-bg-success-muted dd-text-success ${HOVER_RING}`,
  'warning-subtle': `dd-bg-warning-muted dd-text-warning ${HOVER_RING}`,
  'info-subtle': `dd-bg-info-muted dd-text-info ${HOVER_RING}`,
  plain: '',
};

const disabledVariantClasses: Record<ButtonVariant, string> = {
  muted: 'dd-text-muted',
  outlined: 'dd-bg-button dd-text',
  secondary: 'dd-text-secondary',
  elevated: 'dd-bg-elevated dd-text',
  'text-muted': 'dd-text-muted',
  'text-secondary': 'dd-text-secondary',
  'link-secondary': 'text-drydock-secondary',
  'text-danger': 'dd-text-danger',
  'text-success': 'dd-text-success',
  'text-warning': 'dd-text-warning',
  'text-info': 'dd-text-info',
  danger: 'border dd-border-danger dd-bg-danger-muted dd-text-danger',
  success: 'border dd-border-success dd-bg-success-muted dd-text-success',
  warning: 'border dd-border-warning dd-bg-warning-muted dd-text-warning',
  'muted-subtle': 'dd-bg-button dd-text-muted',
  'danger-subtle': 'dd-bg-danger-muted dd-text-danger',
  'success-subtle': 'dd-bg-success-muted dd-text-success',
  'warning-subtle': 'dd-bg-warning-muted dd-text-warning',
  'info-subtle': 'dd-bg-info-muted dd-text-info',
  plain: '',
};

const weightClasses: Record<ButtonWeight, string> = {
  none: '',
  medium: 'font-medium',
  semibold: 'font-semibold',
  bold: 'font-bold',
};

const props = withDefaults(
  defineProps<{
    size?: ButtonSize;
    variant?: ButtonVariant;
    weight?: ButtonWeight;
    type?: 'button' | 'submit' | 'reset';
    tooltip?: string | Record<string, unknown>;
    ariaLabel?: string;
  }>(),
  {
    size: 'md',
    variant: 'muted',
    weight: 'semibold',
    type: 'button',
  },
);

defineOptions({
  inheritAttrs: false,
});

const attrs = useAttrs();

const resolvedAriaLabel = computed(() => {
  if (props.ariaLabel) {
    return props.ariaLabel;
  }
  if (typeof props.tooltip === 'string') {
    return props.tooltip;
  }
  if (typeof attrs['aria-label'] === 'string') {
    return attrs['aria-label'];
  }
  return undefined;
});

const resolvedTitle = computed(() => {
  if (typeof props.tooltip === 'string') {
    return props.tooltip;
  }
  if (typeof attrs.title === 'string') {
    return attrs.title;
  }
  return undefined;
});

const isDisabled = computed(() => {
  const disabled = attrs.disabled;
  return disabled === '' || disabled === true || disabled === 'true' || disabled === 'disabled';
});

const buttonClasses = computed(() => [
  'dd-rounded transition-colors disabled:cursor-not-allowed disabled:opacity-60',
  sizeClasses[props.size],
  weightClasses[props.weight],
  isDisabled.value ? disabledVariantClasses[props.variant] : variantClasses[props.variant],
]);
</script>

<template>
  <button
    v-bind="attrs"
    v-tooltip="tooltip"
    :type="type"
    :aria-label="resolvedAriaLabel"
    :title="resolvedTitle"
    :class="buttonClasses"
  >
    <slot />
  </button>
</template>
