<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useCan } from '../../composables/useCan';
import type { Container } from '../../types/container';
import { getNamedVolume } from '../../utils/volume-binding';
import AppButton from '../AppButton.vue';
import AppIcon from '../AppIcon.vue';
import VolumeBrowserDialog from './VolumeBrowserDialog.vue';

const props = defineProps<{
  /** The `source:destination[:ro]` string from the container's details. */
  volume: string;
  container: Pick<Container, 'watcher' | 'agent'>;
  /** The tighter row of the side panel. */
  compact?: boolean;
}>();

const { t } = useI18n();
const { isAdmin } = useCan();

/** The volume whose browser is open; null while it is closed. */
const browsing = ref<string | null>(null);
const volumeName = computed(() => getNamedVolume(props.volume));

/**
 * Which watcher's host holds the volume. A container on an agent is addressed
 * by the agent watcher's registry id, so a local watcher with the same name is
 * never browsed by mistake; the server answers those with a 501 that the
 * dialog explains.
 */
const watcher = computed(() => {
  if (!props.container.watcher) {
    return undefined;
  }
  return props.container.agent
    ? `${props.container.agent}.docker.${props.container.watcher}`
    : props.container.watcher;
});
</script>

<template>
  <div
    class="flex items-center gap-2 dd-rounded font-mono"
    :class="compact ? 'px-2.5 py-1.5 text-2xs-plus' : 'px-3 py-2 text-xs'"
    :style="{ backgroundColor: 'var(--dd-bg-inset)' }">
    <AppIcon name="hard-drive" :size="compact ? 11 : 10" class="dd-text-muted" />
    <span class="truncate dd-text">{{ volume }}</span>
    <AppButton
      v-if="volumeName && isAdmin"
      size="xs"
      variant="muted"
      class="ml-auto shrink-0"
      data-test="volume-browse"
      :title="t('containerComponents.volumeBrowser.browseTooltip', { name: volumeName })"
      @click="browsing = volumeName">
      {{ t('containerComponents.volumeBrowser.browse') }}
    </AppButton>
    <VolumeBrowserDialog
      v-if="browsing"
      :volume="browsing"
      :watcher="watcher"
      @close="browsing = null" />
  </div>
</template>
