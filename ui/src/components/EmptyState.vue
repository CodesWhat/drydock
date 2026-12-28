<script setup lang="ts">
import { useI18n } from 'vue-i18n';

const { t } = useI18n();

withDefaults(
  defineProps<{
    icon?: string;
    message: string;
    showClear?: boolean;
  }>(),
  {
    icon: 'filter',
    showClear: false,
  },
);

defineEmits<{
  clear: [];
}>();
</script>

<template>
  <div class="flex items-center dd-rounded"
       :class="showClear ? 'flex-wrap gap-3 px-4 py-3' : 'flex-col justify-center py-16'"
       :style="{
         backgroundColor: 'var(--dd-bg-card)',
       }">
    <AppIcon :name="icon" :size="24" class="shrink-0 dd-text-muted" :class="{ 'mb-3': !showClear }" />
    <p class="text-sm font-medium dd-text-secondary" :class="{ 'mb-1': !showClear }">
      {{ message }}
    </p>
    <AppButton size="none" variant="plain" weight="none" v-if="showClear"
            class="text-xs font-medium min-h-11 md:min-h-0 px-3 py-1.5 dd-rounded transition-colors text-drydock-secondary bg-drydock-secondary/10 hover:bg-drydock-secondary/20"
            @click="$emit('clear')">
      {{ t('sharedComponents.emptyState.clearFilters') }}
    </AppButton>
  </div>
</template>
