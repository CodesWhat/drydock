<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useConfirmDialog } from '../../composables/useConfirmDialog';
import { clearAgentAudiencePin } from '../../services/agent';
import { errorMessage } from '../../utils/error';

const props = defineProps<{
  agentName: string;
  audiencePin?: { agentId: string; source: 'pin' | 'config' };
  authFailure?: { reason: string; message: string; at: string };
}>();

const emit = defineEmits<{ cleared: [] }>();

const { t } = useI18n();
const { require: requireConfirm } = useConfirmDialog();

const clearing = ref(false);
const actionError = ref('');
const notice = ref('');

async function performClear() {
  clearing.value = true;
  actionError.value = '';
  notice.value = '';
  try {
    await clearAgentAudiencePin(props.agentName);
    notice.value = t('agentsView.detail.signing.cleared', { name: props.agentName });
    emit('cleared');
  } catch (e: unknown) {
    actionError.value = errorMessage(e, t('agentsView.detail.signing.clearError'));
  } finally {
    clearing.value = false;
  }
}

function confirmClear() {
  requireConfirm({
    header: t('agentsView.detail.signing.clearHeader'),
    message: t('agentsView.detail.signing.clearMessage', { name: props.agentName }),
    acceptLabel: t('agentsView.detail.signing.clearButton'),
    rejectLabel: t('common.cancel'),
    severity: 'danger',
    accept: performClear,
  });
}
</script>

<template>
  <div data-testid="agent-signing-panel">
    <div class="text-2xs font-semibold uppercase tracking-wider mb-2 dd-text-muted">{{ t('agentsView.detail.signing.title') }}</div>

    <div
      v-if="props.authFailure"
      class="mb-2 px-2.5 py-2 dd-rounded text-2xs-plus"
      role="alert"
      data-testid="agent-signing-refused"
      :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }"
    >
      <div class="font-semibold">{{ t('agentsView.detail.signing.refused') }}</div>
      <div class="mt-1 break-words" data-testid="agent-signing-refused-message">{{ props.authFailure.message }}</div>
    </div>

    <div
      v-if="props.audiencePin"
      class="px-2.5 py-2 dd-rounded text-2xs-plus space-y-1.5"
      :style="{ backgroundColor: 'var(--dd-bg-inset)' }"
    >
      <div class="flex items-center justify-between gap-2">
        <span class="dd-text-muted">{{ t('agentsView.detail.signing.agentId') }}</span>
        <span class="font-mono font-semibold dd-text break-all text-right" data-testid="agent-signing-id">{{ props.audiencePin.agentId }}</span>
      </div>
      <div class="flex items-center justify-between gap-2">
        <span class="text-2xs dd-text-muted" data-testid="agent-signing-source">
          {{ props.audiencePin.source === 'pin' ? t('agentsView.detail.signing.sourcePin') : t('agentsView.detail.signing.sourceConfig') }}
        </span>
        <AppButton
          v-if="props.audiencePin.source === 'pin'"
          v-can="'admin'"
          size="sm"
          variant="outlined"
          :disabled="clearing"
          data-testid="agent-signing-clear"
          @click="confirmClear">
          {{ t('agentsView.detail.signing.clearButton') }}
        </AppButton>
      </div>
    </div>

    <div
      v-if="actionError"
      class="mt-2 px-2.5 py-2 dd-rounded text-2xs-plus"
      role="alert"
      data-testid="agent-signing-error"
      :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }"
    >
      {{ actionError }}
    </div>
    <div
      v-if="notice"
      class="mt-2 px-2.5 py-2 dd-rounded text-2xs-plus"
      role="status"
      data-testid="agent-signing-notice"
      :style="{ backgroundColor: 'var(--dd-success-muted)', color: 'var(--dd-success-badge)' }"
    >
      {{ notice }}
    </div>
  </div>
</template>
