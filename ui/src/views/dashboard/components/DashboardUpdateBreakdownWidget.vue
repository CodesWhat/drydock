<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { UpdateBreakdownBucket } from '../dashboardTypes';

interface Props {
  editMode: boolean;
  totalUpdates: number;
  updateBreakdownBuckets: UpdateBreakdownBucket[];
}

defineProps<Props>();

const { t } = useI18n();

const emit = defineEmits<{
  viewAll: [];
}>();

// "Image update" (digest) buckets read as "0 / IMAGE UPDATE" with no hint of what they count.
function bucketHint(kind: UpdateBreakdownBucket['kind']): string | undefined {
  return kind === 'digest' ? t('dashboardView.updateBreakdown.digestHint') : undefined;
}

function handleViewAll() {
  emit('viewAll');
}

const rootEl = ref<HTMLElement | null>(null);
const containerHeight = ref(0);
const containerWidth = ref(0);

// full: header + big icon grid
// medium: header + compact inline row
// compact: no header, just inline row
const mode = ref<'full' | 'medium' | 'compact'>('full');

let observer: ResizeObserver | null = null;

onMounted(() => {
  if (!rootEl.value) return;
  observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const h = entry.contentRect.height;
      containerHeight.value = h;
      containerWidth.value = entry.contentRect.width;
      // full = header + icon grid (needs ~250px for header + cards)
      // medium = icon grid only, no header (fits any reasonable size)
      // compact = tiny inline row (truly tiny widgets only)
      if (h >= 250) mode.value = 'full';
      else if (h >= 60) mode.value = 'medium';
      else mode.value = 'compact';
    }
  });
  observer.observe(rootEl.value);
});

onBeforeUnmount(() => {
  observer?.disconnect();
});
</script>

<template>
  <div
    ref="rootEl"
    :aria-label="t('dashboardView.updateBreakdown.title')"
    class="dashboard-widget dd-rounded overflow-hidden flex flex-col"
    :style="{ backgroundColor: 'var(--dd-bg-card)' }">

    <!-- Header — shown in full mode only -->
    <div v-if="mode === 'full'" class="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2" :style="{ borderBottom: '1px solid var(--dd-border)' }">
      <div class="flex items-center gap-2">
        <div v-if="editMode" class="drag-handle dd-drag-handle" v-tooltip.top="t('dashboardView.dragToReorder')"><AppIcon name="ph:dots-six-vertical" :size="14" /></div>
        <AppIcon name="updates" :size="14" class="text-drydock-secondary" />
        <h2 class="dd-text-heading-section dd-text">{{ t('dashboardView.updateBreakdown.title') }}</h2>
      </div>
      <AppButton size="compact" variant="link-secondary" weight="medium" class="text-2xs-plus whitespace-nowrap" @click="handleViewAll">{{ t('dashboardView.viewAll') }}</AppButton>
    </div>

    <!-- Icon grid — shown in full and medium modes (medium = no header) -->
    <div v-if="mode !== 'compact'" class="flex-1 min-h-0 flex items-center justify-center p-4 relative">
      <div v-if="mode === 'medium' && editMode" class="drag-handle dd-drag-handle absolute top-2 left-2 z-10" v-tooltip.top="t('dashboardView.dragToReorder')"><AppIcon name="ph:dots-six-vertical" :size="14" /></div>
      <div
        v-if="totalUpdates === 0"
        class="p-3 dd-rounded text-2xs-plus text-center dd-text-muted"
        :style="{ backgroundColor: 'var(--dd-bg-inset)' }">
        {{ t('dashboardView.updateBreakdown.noUpdates') }}
      </div>
      <div v-else class="grid grid-cols-4 gap-2 w-full max-h-full overflow-y-auto">
        <div
          v-for="kind in updateBreakdownBuckets"
          :key="kind.label"
          :title="bucketHint(kind.kind)"
          class="min-w-0 text-center p-1.5 dd-rounded [overflow-wrap:anywhere]"
          :style="{ backgroundColor: 'var(--dd-bg-inset)' }">
          <div v-if="containerHeight >= 140" class="w-8 h-8 mx-auto dd-rounded flex items-center justify-center mb-1.5"
            :style="{ backgroundColor: kind.colorMuted, color: kind.color }">
            <AppIcon :name="kind.icon" :size="18" />
          </div>
          <div class="text-lg font-bold dd-text">{{ kind.count }}</div>
          <div class="text-3xs font-medium uppercase tracking-wider mt-0.5 dd-text-muted">{{ kind.label }}</div>
          <div v-if="containerWidth >= 400" data-kind-bar class="mt-1.5 h-1 dd-rounded-sm overflow-hidden" style="background: var(--dd-bg-elevated);">
            <div
              class="h-full dd-rounded-sm"
              :style="{ width: kind.count / totalUpdates * 100 + '%', backgroundColor: kind.color }" />
          </div>
          <ul v-if="containerHeight >= 320 && kind.names?.length" class="mt-2 text-xs dd-text-secondary">
            <li v-for="(name, index) in kind.names" :key="index" :title="name" class="truncate">{{ name }}</li>
          </ul>
        </div>
      </div>
    </div>

    <!-- Compact: tiny inline row for extremely small widgets -->
    <div v-else class="flex items-center flex-1 min-h-0 px-4 gap-3 relative">
      <div v-if="editMode" class="drag-handle dd-drag-handle absolute top-2 left-2 z-10" v-tooltip.top="t('dashboardView.dragToReorder')"><AppIcon name="ph:dots-six" :size="14" /></div>
      <div
        v-for="kind in updateBreakdownBuckets"
        :key="kind.label"
        :title="bucketHint(kind.kind)"
        class="flex items-center gap-2 flex-1 min-w-0 px-2 py-1.5 dd-rounded"
        :style="{ backgroundColor: 'var(--dd-bg-inset)' }">
        <div class="w-6 h-6 shrink-0 dd-rounded flex items-center justify-center"
          :style="{ backgroundColor: kind.colorMuted, color: kind.color }">
          <AppIcon :name="kind.icon" :size="14" />
        </div>
        <div class="min-w-0">
          <div class="text-sm font-bold dd-text leading-none">{{ kind.count }}</div>
          <div class="text-3xs font-medium uppercase tracking-wider dd-text-muted leading-none mt-0.5">{{ kind.label }}</div>
        </div>
      </div>
    </div>
  </div>
</template>
