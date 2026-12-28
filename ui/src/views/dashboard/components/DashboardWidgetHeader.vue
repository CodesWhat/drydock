<script setup lang="ts">
import { useI18n } from 'vue-i18n';

interface Props {
  title: string;
  icon: string;
  editMode: boolean;
  /** Shows the link to the full page. Narrow widgets draw it as an arrow with the same name. */
  viewAllLabel?: string;
}

defineProps<Props>();

const emit = defineEmits<{
  viewAll: [];
}>();

const { t } = useI18n();
</script>

<template>
  <div
    data-test="widget-header"
    class="dd-widget-header shrink-0 min-h-[42px] flex flex-wrap items-center gap-x-2 px-3.5"
    :style="{ backgroundColor: 'var(--dd-widget-band)', color: 'var(--dd-band-text)' }">
    <div class="flex grow basis-24 items-center gap-2 min-w-0 py-2">
      <div v-if="editMode" class="drag-handle dd-drag-handle" v-tooltip.top="t('dashboardView.dragToReorder')"><AppIcon name="ph:dots-six-vertical" :size="14" /></div>
      <AppIcon :name="icon" :size="14" class="shrink-0" :style="{ color: 'var(--dd-band-link)' }" />
      <h2 class="dd-text-heading-panel font-bold min-w-0">{{ title }}</h2>
    </div>
    <div v-if="$slots.default || viewAllLabel" class="flex shrink-0 items-center gap-1.5 ms-auto">
      <slot />
      <AppButton
        v-if="viewAllLabel"
        size="xs"
        variant="plain"
        weight="semibold"
        data-test="widget-view-all"
        class="inline-flex items-center justify-center gap-1 min-h-11 min-w-11 md:min-h-7 md:min-w-7 whitespace-nowrap hover:underline"
        :style="{ color: 'var(--dd-band-link)' }"
        :aria-label="viewAllLabel"
        :title="viewAllLabel"
        @click="emit('viewAll')">
        <span class="@max-[20rem]/widget:hidden">{{ viewAllLabel }}</span>
        <AppIcon name="arrow-right" :size="14" aria-hidden="true" class="shrink-0 rtl:-scale-x-100" />
      </AppButton>
    </div>
  </div>
</template>
