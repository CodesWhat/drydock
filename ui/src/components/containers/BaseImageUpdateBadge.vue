<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import AppBadge from '@/components/AppBadge.vue';

const { t } = useI18n();

const props = withDefaults(
  defineProps<{
    /** `icon` shows the glyph only (list rows); `inline` adds the label (detail). */
    variant?: 'icon' | 'inline';
  }>(),
  { variant: 'icon' },
);
</script>

<template>
  <span
    data-test="base-image-update-badge"
    v-tooltip.top="t('containerComponents.baseImageUpdate.tooltip')"
    :aria-label="t('containerComponents.baseImageUpdate.label')"
    class="inline-flex items-center shrink-0"
  >
    <AppBadge v-if="props.variant === 'inline'" tone="warning" size="xs" :uppercase="false">
      <span class="inline-flex items-center gap-1">
        <AppIcon name="restart" :size="11" class="shrink-0" />
        {{ t('containerComponents.baseImageUpdate.label') }}
      </span>
    </AppBadge>
    <AppIcon v-else name="restart" :size="14" class="shrink-0" style="color: var(--dd-warning);" />
  </span>
</template>
