<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useBuildList } from '../../composables/useBuildList';
import { isActive } from '../../utils/build-display';

const { t } = useI18n();
const { builds, error } = useBuildList({ summaryOnly: true });
const active = computed(() => builds.value.filter((build) => isActive(build.status)).length);
</script>

<template>
  <span v-if="active && !error" class="ms-1 badge px-1.5 py-0 tabular-nums dd-text-badge-xs"
        :title="t('buildsView.list.building')"
        style="background: var(--dd-info-muted); color: var(--dd-info-badge);">
    <span class="sr-only">{{ t('buildsView.list.building') }}</span>
    {{ active }}
  </span>
</template>
