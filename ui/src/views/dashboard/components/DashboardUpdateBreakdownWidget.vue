<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { UPDATE_KIND_TEXT_COLORS, type UpdateBreakdownBucket } from '../dashboardTypes';
import DashboardWidgetHeader from './DashboardWidgetHeader.vue';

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

// The digest bucket's short name gives no hint of what it counts.
function bucketHint(kind: UpdateBreakdownBucket['kind']): string | undefined {
  return kind === 'digest' ? t('dashboardView.updateBreakdown.digestHint') : undefined;
}
</script>

<template>
  <div
    :aria-label="t('dashboardView.updateBreakdown.title')"
    class="dashboard-widget dd-rounded overflow-hidden flex flex-col"
    :style="{ backgroundColor: 'var(--dd-bg-card)' }">
    <DashboardWidgetHeader
      :title="t('dashboardView.updateBreakdown.title')"
      icon="chevron-up"
      :edit-mode="editMode"
      :view-all-label="t('dashboardView.viewAll')"
      @view-all="emit('viewAll')" />

    <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain dd-scroll-stable dd-touch-scroll px-3.5 py-2 tabular-nums">
      <div v-if="totalUpdates === 0" class="py-1.5 text-2xs-plus dd-text-muted">
        {{ t('dashboardView.updateBreakdown.noUpdates') }}
      </div>
      <ul v-else>
        <li
          v-for="bucket in updateBreakdownBuckets"
          :key="bucket.kind"
          data-test="breakdown-row"
          :title="bucketHint(bucket.kind)"
          class="flex items-center gap-3 py-1.5 text-2xs-plus">
          <span class="shrink-0 min-w-20 font-semibold" :style="{ color: UPDATE_KIND_TEXT_COLORS[bucket.kind] }">{{ bucket.label }}</span>
          <span v-if="!bucket.names?.length" class="dd-text-muted">{{ bucket.count === 0 ? '—' : '' }}</span>
          <span
            v-else
            data-test="breakdown-names"
            class="flex-1 min-w-0 truncate dd-text-muted @max-[24rem]/widget:hidden"
            :title="bucket.names.join(', ')">{{ bucket.names.join(', ') }}</span>
          <span class="ms-auto text-sm font-bold dd-text">{{ bucket.count }}</span>
        </li>
      </ul>
    </div>
  </div>
</template>
