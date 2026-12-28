<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useConfirmDialog } from '../composables/useConfirmDialog';
import { useFocusTrap } from '../composables/useFocusTrap';

const { t } = useI18n();

const { visible, current, accept, reject, dismiss } = useConfirmDialog();
const dialogTitleId = 'confirm-dialog-title';
const dialogDescriptionId = 'confirm-dialog-description';

function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName.toLowerCase();
  if (tag === 'textarea') {
    return true;
  }
  if (tag !== 'input') {
    return false;
  }
  const input = target as HTMLInputElement;
  return input.type !== 'checkbox' && input.type !== 'radio' && input.type !== 'button';
}

const CONTROL_SELECTOR = [
  'a[href]',
  'button',
  'select',
  'summary',
  'input[type="button"]',
  'input[type="submit"]',
  'input[type="reset"]',
  'input[type="image"]',
  '[role="button"]',
  '[role="link"]',
].join(',');

function isControlTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(CONTROL_SELECTOR) !== null;
}

const dialogRef = ref<HTMLElement | null>(null);
const isOpen = computed(() => visible.value && !!current.value);

useFocusTrap(dialogRef, isOpen);

// A second confirm can replace the first while the trap stays engaged.
watch(
  current,
  (next, previous) => {
    if (next && previous) {
      dialogRef.value?.focus();
    }
  },
  { flush: 'post' },
);

// Capture phase, so an open panel underneath never sees the same Escape.
function handleEscape(e: KeyboardEvent) {
  if (e.key !== 'Escape' || !isOpen.value) {
    return;
  }
  e.preventDefault();
  e.stopImmediatePropagation();
  dismiss();
}

function handleEnter(e: KeyboardEvent) {
  if (e.key !== 'Enter' || !isOpen.value) {
    return;
  }
  // A held key must neither accept nor re-click a focused button.
  if (e.repeat) {
    e.preventDefault();
    return;
  }
  if (
    // Not rendered yet: this is the keypress that opened the dialog.
    !dialogRef.value ||
    e.defaultPrevented ||
    e.metaKey ||
    e.ctrlKey ||
    e.altKey ||
    e.shiftKey ||
    isTextEntryTarget(e.target) ||
    isControlTarget(e.target)
  ) {
    return;
  }
  e.preventDefault();
  void accept();
}

onMounted(() => {
  globalThis.addEventListener('keydown', handleEscape, true);
  globalThis.addEventListener('keydown', handleEnter);
});
onUnmounted(() => {
  globalThis.removeEventListener('keydown', handleEscape, true);
  globalThis.removeEventListener('keydown', handleEnter);
});
</script>

<template>
  <Teleport to="body">
    <Transition name="confirm-fade">
      <div v-if="visible && current"
           class="fixed inset-0 z-overlay bg-black/50 backdrop-blur-sm flex items-start justify-center pt-[20vh]"
           @pointerdown.self.prevent="dismiss">
        <div ref="dialogRef"
             class="relative w-full max-w-[var(--dd-layout-dialog-max-width)] min-w-[var(--dd-layout-dialog-min-width)] mx-4 dd-rounded-lg overflow-hidden outline-none"
             role="dialog"
             tabindex="-1"
             aria-modal="true"
             :aria-labelledby="dialogTitleId"
             :aria-describedby="dialogDescriptionId"
               :style="{
                 backgroundColor: 'var(--dd-bg-card)',
                 border: '1px solid var(--dd-border-strong)',
                 boxShadow: 'var(--dd-shadow-modal)',
               }">
          <!-- Header -->
          <div class="px-5 pt-4 pb-3"
               :style="{ borderBottom: '1px solid var(--dd-border)' }">
            <span :id="dialogTitleId" class="text-xs-plus font-semibold dd-text">{{ current.header }}</span>
          </div>

          <!-- Body -->
          <div :id="dialogDescriptionId" class="px-5 py-4.5 text-xs leading-relaxed dd-text-secondary whitespace-pre-line">
            {{ current.message }}
            <a
              v-if="current.link"
              :href="current.link.href"
              target="_blank"
              rel="noopener noreferrer"
              class="flex items-center mt-2 text-2xs font-semibold underline underline-offset-2 dd-text"
              data-test="confirm-dialog-link"
            >
              {{ current.link.label }}
            </a>
          </div>

          <!-- Footer -->
          <div class="px-5 pt-3 pb-4.5 flex items-center justify-end gap-2.5">
            <AppButton size="none" variant="plain" weight="none"
              class="px-4 py-1.5 dd-rounded text-2xs-plus font-semibold transition-colors cursor-pointer"
              :aria-label="current.rejectLabel || t('sharedComponents.confirmDialog.cancel')"
              :style="{
                backgroundColor: 'var(--dd-bg-inset)',
                border: '1px solid var(--dd-border-strong)',
                color: 'var(--dd-text)',
              }"
              @click="reject">
              {{ current.rejectLabel || t('sharedComponents.confirmDialog.cancel') }}
            </AppButton>
            <AppButton size="none" variant="plain" weight="none"
              class="px-4 py-1.5 dd-rounded text-2xs-plus font-semibold transition-colors flex items-center gap-1.5 cursor-pointer"
              :aria-label="current.acceptLabel || t('sharedComponents.confirmDialog.confirm')"
              :style="current.severity === 'danger'
                ? {
                    backgroundColor: 'var(--dd-danger-muted)',
                    border: '1px solid var(--dd-danger)',
                    color: 'var(--dd-danger-badge)',
                  }
                : {
                    backgroundColor: 'var(--dd-warning-muted)',
                    border: '1px solid var(--dd-warning)',
                    color: 'var(--dd-warning-badge)',
                  }"
              @click="accept">
              {{ current.acceptLabel || t('sharedComponents.confirmDialog.confirm') }}
            </AppButton>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.confirm-fade-enter-active,
.confirm-fade-leave-active {
  transition: opacity var(--dd-duration-fast) ease;
}
.confirm-fade-enter-from,
.confirm-fade-leave-to {
  opacity: 0;
}
</style>
