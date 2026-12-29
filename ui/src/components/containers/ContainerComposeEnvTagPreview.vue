<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ContainerComposeEnvTagPreview } from '../../services/preview';

const props = defineProps<{
  envTag: ContainerComposeEnvTagPreview;
}>();

const { t } = useI18n();

type ResolvedEnvTag = Extract<ContainerComposeEnvTagPreview, { ok: true }>;
type RefusedEnvTag = Extract<ContainerComposeEnvTagPreview, { ok: false }>;

const resolved = computed(() => (props.envTag.ok ? (props.envTag as ResolvedEnvTag) : undefined));
const refusal = computed(() => (props.envTag.ok ? undefined : (props.envTag as RefusedEnvTag)));
</script>

<template>
  <div v-if="resolved" class="space-y-1" data-test="compose-env-tag">
    <div class="dd-text-muted">
      {{ t('containerComponents.fullPageActions.envTagLabel') }}
      <span class="dd-text font-mono" data-test="compose-env-tag-summary">{{ resolved.summary }}</span>
    </div>
    <div v-if="resolved.services.length > 0" class="dd-text-muted">
      {{ t('containerComponents.fullPageActions.envTagServicesLabel') }}
      <span class="dd-text font-mono" data-test="compose-env-tag-services">{{ resolved.services.join(', ') }}</span>
    </div>
    <div class="dd-text-muted">{{ t('containerComponents.fullPageActions.envTagStageOnlyHint') }}</div>
  </div>
  <div v-else-if="refusal" class="dd-text-muted" data-test="compose-env-tag">
    {{ t('containerComponents.fullPageActions.envTagRefusedLabel') }}
    <span data-test="compose-env-tag-refusal" :data-code="refusal.code" style="color: var(--dd-danger-text);">{{ refusal.reason }}</span>
  </div>
</template>
