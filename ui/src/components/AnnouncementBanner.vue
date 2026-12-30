<script setup lang="ts">
import { computed, ref, useAttrs } from 'vue';
import { useI18n } from 'vue-i18n';

type BannerTone = 'warning' | 'error' | 'info';

const props = withDefaults(
  defineProps<{
    title: string;
    collapsible?: boolean;
    icon?: string;
    tone?: BannerTone;
    dismissLabel?: string;
    permanentDismissLabel?: string;
    linkHref?: string;
    linkLabel?: string;
    actionLabel?: string;
  }>(),
  {
    tone: 'warning',
  },
);

const emit = defineEmits<{
  dismiss: [];
  'dismiss-permanent': [];
  action: [];
}>();

const { t } = useI18n();
const attrs = useAttrs();
const testIdPrefix = attrs['data-testid'] as string | undefined;

const expanded = ref(!props.collapsible);
const permanentDismissChecked = ref(false);

function handleDismiss() {
  if (permanentDismissChecked.value) {
    emit('dismiss-permanent');
  } else {
    emit('dismiss');
  }
}

const toneStyles = computed(() => {
  const cssVar =
    props.tone === 'error' ? '--dd-danger' : props.tone === 'info' ? '--dd-info' : '--dd-warning';
  return {
    backgroundColor: `color-mix(in srgb, var(${cssVar}) 7%, var(--dd-bg-card))`,
    borderColor: `color-mix(in srgb, var(${cssVar}) 32%, var(--dd-border))`,
    textColor: `var(${cssVar})`,
    iconName: props.icon ?? 'warning',
  };
});
</script>

<template>
  <div class="dd-rounded shrink-0 min-w-0 dd-text"
       :style="{ backgroundColor: toneStyles.backgroundColor, border: `1px solid ${toneStyles.borderColor}` }">
    <component :is="collapsible ? 'button' : 'div'"
               :type="collapsible ? 'button' : undefined"
               :aria-expanded="collapsible ? expanded : undefined"
               class="flex items-center gap-2 px-3 py-2 w-full text-start text-xs font-semibold"
               :class="{ 'cursor-pointer': collapsible }"
               @click="collapsible && (expanded = !expanded)">
      <AppIcon :name="toneStyles.iconName" :size="16" class="shrink-0" :style="{ color: toneStyles.textColor }" />
      <span class="flex-1 min-w-0 [overflow-wrap:anywhere]">{{ title }}</span>
      <AppIcon v-if="collapsible" :name="expanded ? 'chevron-up' : 'chevron-down'" :size="14" class="shrink-0" />
    </component>
    <div v-show="expanded" class="px-3 pb-2 text-xs leading-relaxed [overflow-wrap:anywhere]">
      <slot />
      <div class="mt-2 flex items-center flex-wrap gap-x-3 gap-y-1">
        <a v-if="linkHref" :href="linkHref" target="_blank" rel="noopener noreferrer"
           :data-testid="testIdPrefix ? `${testIdPrefix}-link` : undefined"
           class="inline-flex items-center gap-1 py-2 underline underline-offset-2">
          {{ linkLabel ?? t('appShell.announcementBanner.defaultLinkLabel') }}
          <AppIcon name="external-link" :size="12" />
        </a>
        <AppButton v-if="actionLabel" size="sm" variant="outlined"
          :data-testid="testIdPrefix ? `${testIdPrefix}-action` : undefined"
          @click="emit('action')">{{ actionLabel }}</AppButton>
        <label v-if="permanentDismissLabel !== undefined"
          :data-testid="testIdPrefix ? `${testIdPrefix}-dismiss-forever` : undefined"
          class="flex items-center gap-1.5 py-2 cursor-pointer sm:ms-auto">
          <input type="checkbox" v-model="permanentDismissChecked" class="shrink-0 size-4 cursor-pointer" />
          {{ permanentDismissLabel }}
        </label>
        <AppButton size="sm" variant="outlined"
          :data-testid="testIdPrefix ? `${testIdPrefix}-dismiss-session` : undefined"
          @click="handleDismiss">{{ dismissLabel ?? t('appShell.announcementBanner.defaultDismiss') }}</AppButton>
      </div>
    </div>
  </div>
</template>
