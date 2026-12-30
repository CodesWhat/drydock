<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useFocusTrap } from '../composables/useFocusTrap';
import AppIconButton from './AppIconButton.vue';

const { t } = useI18n();

const props = withDefaults(
  defineProps<{
    open: boolean;
    isMobile: boolean;
    size?: 'sm' | 'md' | 'lg';
    showSizeControls?: boolean;
    showFullPage?: boolean;
  }>(),
  {
    size: 'sm',
    showSizeControls: true,
    showFullPage: false,
  },
);

const emit = defineEmits<{
  'update:open': [val: boolean];
  'update:size': [size: 'sm' | 'md' | 'lg'];
  'full-page': [];
}>();

const panelDesktopWidth = computed(() =>
  props.size === 'sm'
    ? 'var(--dd-layout-panel-width-sm)'
    : props.size === 'md'
      ? 'var(--dd-layout-panel-width-md)'
      : 'var(--dd-layout-panel-width-lg)',
);

function closePanel() {
  emit('update:open', false);
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !props.open) {
    return;
  }
  event.preventDefault();
  closePanel();
}

onMounted(() => globalThis.addEventListener('keydown', handleKeydown));
onUnmounted(() => globalThis.removeEventListener('keydown', handleKeydown));

// Mobile panels are genuinely modal (full-screen overlay + backdrop), so they
// trap focus. Desktop is a non-modal sticky sidebar the user keeps open while
// clicking through rows — never trap or move focus there.
const panelRef = ref<HTMLElement | null>(null);
const trapActive = computed(() => props.open && props.isMobile);
useFocusTrap(panelRef, trapActive);
</script>

<template>
  <!-- Mobile overlay -->
  <div v-if="open && isMobile"
       class="fixed inset-0 bg-black/50 z-40"
       @click="closePanel" />

  <!--
    Panel — DO NOT touch the desktop sticky/mt-4/sm:mt-6 + height calc combo
    without reading the LOCKED test in tests/components/DetailPanel.spec.ts.
    This has regressed twice. The mt-4/sm:mt-6 and the
    `calc(100vh - var(--dd-layout-main-viewport-offset))` height are paired —
    removing either makes the panel misalign on Containers and Audit pages.
  -->
  <aside v-if="open"
         ref="panelRef"
         role="dialog"
         tabindex="-1"
         :aria-modal="isMobile ? 'true' : undefined"
         :aria-label="t('sharedComponents.detailPanel.ariaLabel')"
         class="detail-panel-inline flex flex-col min-w-0 overflow-clip transition-[flex-basis,width,max-width,color,background-color,border-color,opacity,transform,box-shadow] duration-300 ease-in-out"
         :class="isMobile ? 'fixed top-0 end-0 h-full z-50 dd-rounded' : 'sticky top-0 mt-4 sm:mt-6 me-[15px]'"
         :style="{
           flex: isMobile ? undefined : `0 0 ${panelDesktopWidth}`,
           width: isMobile ? '100%' : panelDesktopWidth,
           maxWidth: isMobile ? '100%' : 'min(calc(100vw - 32px), 920px)',
           backgroundColor: 'var(--dd-bg-card)',
           height: isMobile ? '100dvh' : 'calc(100vh - var(--dd-layout-main-viewport-offset))',
           maxHeight: isMobile ? undefined : 'calc(100% - 3rem)',
           minHeight: '0',
           borderTopLeftRadius: 'var(--dd-radius)',
           borderTopRightRadius: 'var(--dd-radius)',
           borderBottomLeftRadius: isMobile ? undefined : '0',
           borderBottomRightRadius: isMobile ? undefined : '0',
         }">

    <!-- Panel toolbar: size + full page + close -->
    <div
         data-test="detail-panel-toolbar"
         class="shrink-0 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2"
         :style="{ borderBottom: '1px solid var(--dd-border)' }">
      <div data-test="detail-panel-toolbar-leading" class="flex flex-1 flex-wrap items-center gap-2 min-w-0">
        <div v-if="(showSizeControls && !isMobile) || showFullPage" class="flex flex-wrap items-center dd-rounded">
          <AppIconButton v-if="showFullPage"
                  icon="frame-corners" size="sm" variant="muted"
                  :tooltip="t('sharedComponents.detailPanel.openFullPage')"
                  @click="$emit('full-page')" />
          <span v-if="showSizeControls && !isMobile" class="px-1 text-xs dd-text-muted">{{ t('sharedComponents.detailPanel.width') }}</span>
          <AppButton size="none" variant="plain" weight="none" v-if="showSizeControls && !isMobile"
                  v-for="s in (['lg', 'md', 'sm'] as const)" :key="s"
                  class="px-2 py-1 text-2xs font-semibold uppercase tracking-wide transition-colors"
                  :aria-pressed="size === s"
                  :class="size === s
                    ? 'dd-bg-elevated dd-text'
                    : 'dd-text-muted hover:dd-text hover:dd-bg-elevated'"
                  @click="$emit('update:size', s)">
            {{ t(`sharedComponents.detailPanel.size.${s}`) }}
          </AppButton>
        </div>
        <slot name="toolbar" />
      </div>
      <AppButton size="sm" variant="text-muted" class="min-h-11"
              :aria-label="t('sharedComponents.detailPanel.closePanel')"
              @click="closePanel">
        <AppIcon name="xmark" :size="14" />
        {{ t('common.close') }}
      </AppButton>
    </div>

    <!-- Header -->
    <div class="shrink-0 px-4 pt-3 pb-2">
      <slot name="header" />
    </div>

    <!-- Subtitle -->
    <div class="shrink-0 px-4 pb-3 flex flex-wrap items-center gap-2"
         :style="{ borderBottom: '1px solid var(--dd-border)' }">
      <slot name="subtitle" />
    </div>

    <!-- Tabs (if provided) -->
    <slot name="tabs" />

    <!-- Main scrollable content -->
    <div class="flex flex-col flex-1 min-w-0 min-h-0 overflow-y-auto overscroll-contain dd-scroll-stable dd-touch-scroll">
      <slot />
    </div>
  </aside>
</template>
