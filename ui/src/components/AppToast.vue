<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { useToast, type ToastTone } from '@/composables/useToast';
import AppIconButton from '@/components/AppIconButton.vue';
import StarNudgeCard from '@/components/StarNudgeCard.vue';

const { t } = useI18n();

const { toasts, dismissToast } = useToast();

function toneStyles(tone: ToastTone) {
  switch (tone) {
    case 'error':
      return {
        bg: 'color-mix(in srgb, var(--dd-danger) 15%, var(--dd-bg-card))',
        border: 'var(--dd-danger)',
        text: 'var(--dd-danger-text)',
        iconName: 'warning',
      };
    case 'success':
      return {
        bg: 'color-mix(in srgb, var(--dd-success) 15%, var(--dd-bg-card))',
        border: 'var(--dd-success)',
        text: 'var(--dd-success-text)',
        iconName: 'up-to-date',
      };
    case 'warning':
      return {
        bg: 'color-mix(in srgb, var(--dd-warning) 15%, var(--dd-bg-card))',
        border: 'var(--dd-warning)',
        text: 'var(--dd-warning-text)',
        iconName: 'warning',
      };
    default:
      return {
        bg: 'color-mix(in srgb, var(--dd-primary) 15%, var(--dd-bg-card))',
        border: 'var(--dd-primary)',
        text: 'var(--dd-primary-text)',
        iconName: 'info',
      };
  }
}
</script>

<template>
  <Teleport to="body">
    <!-- Bottom edge keeps toasts off page and side panel headers; bottom-24 clears the selection bar. -->
    <div
      data-test="toast-stack"
      class="fixed bottom-24 left-1/2 -translate-x-1/2 sm:left-auto sm:right-4 sm:translate-x-0 z-[60] flex flex-col gap-2 w-[calc(100%-2rem)] max-w-lg sm:max-w-sm pointer-events-none">
      <TransitionGroup name="toast">
        <div
          v-for="toast in toasts"
          :key="toast.id"
          class="dd-rounded px-3 py-2.5 flex items-start gap-2.5 pointer-events-auto"
          :style="{
            backgroundColor: toneStyles(toast.tone).bg,
            border: `1px solid ${toneStyles(toast.tone).border}`,
            boxShadow: 'var(--dd-shadow-lg)',
          }">
          <AppIcon
            :name="toneStyles(toast.tone).iconName"
            :size="14"
            class="shrink-0 mt-0.5"
            :style="{ color: toneStyles(toast.tone).text }" />
          <div class="min-w-0 flex-1">
            <p class="text-xs font-semibold" :style="{ color: toneStyles(toast.tone).text }">
              {{ toast.title }}
            </p>
            <p v-if="toast.body" class="text-2xs-plus mt-0.5" :style="{ color: 'var(--dd-text)' }">
              {{ toast.body }}
            </p>
          </div>
          <AppIconButton
            icon="xmark"
            size="xs"
            variant="plain"
            class="shrink-0 mt-0.5"
            :style="{ color: toneStyles(toast.tone).text }"
            :aria-label="t('appShell.toast.dismiss')"
            @click="dismissToast(toast.id)"
          />
        </div>
      </TransitionGroup>
      <StarNudgeCard />
    </div>
  </Teleport>
</template>

<style scoped>
.toast-enter-active,
.toast-leave-active {
  transition: all 0.3s ease;
}
.toast-enter-from {
  opacity: 0;
  transform: translateY(1rem);
}
.toast-leave-to {
  opacity: 0;
  transform: translateY(0.5rem);
}
</style>
