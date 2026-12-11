<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import AppButton from '@/components/AppButton.vue';
import AppIconButton from '@/components/AppIconButton.vue';
import { STAR_REPO_URL, useStarNudge } from '@/composables/useStarNudge';

const { t } = useI18n();
const { visible, dismiss } = useStarNudge();
</script>

<template>
  <section
    v-if="visible"
    data-test="star-nudge"
    :aria-label="t('appShell.starNudge.title')"
    class="dd-rounded px-3 py-2.5 flex items-start gap-2.5 pointer-events-auto"
    :style="{
      backgroundColor: 'var(--dd-bg-card)',
      border: '1px solid var(--dd-border)',
      boxShadow: 'var(--dd-shadow-lg)',
    }">
    <AppIcon name="github" :size="14" class="shrink-0 mt-0.5 dd-text-muted" />
    <div class="min-w-0 flex-1">
      <p class="text-xs font-semibold dd-text">{{ t('appShell.starNudge.title') }}</p>
      <p class="text-xs mt-0.5 dd-text-secondary">{{ t('appShell.starNudge.body') }}</p>
      <div class="flex items-center gap-2 mt-2">
        <a
          :href="STAR_REPO_URL"
          target="_blank"
          rel="noopener noreferrer"
          data-test="star-nudge-star"
          class="dd-rounded px-2.5 py-1 text-xs font-semibold no-underline dd-bg-elevated dd-text hover:dd-text-secondary"
          @click="dismiss">
          {{ t('appShell.starNudge.star') }}
        </a>
        <AppButton
          size="xs"
          variant="text-muted"
          weight="medium"
          data-test="star-nudge-not-now"
          @click="dismiss">
          {{ t('appShell.starNudge.notNow') }}
        </AppButton>
      </div>
    </div>
    <AppIconButton
      icon="xmark"
      size="xs"
      variant="plain"
      class="shrink-0 mt-0.5"
      :aria-label="t('appShell.starNudge.dismiss')"
      @click="dismiss"
    />
  </section>
</template>
