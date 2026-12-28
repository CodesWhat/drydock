<script setup lang="ts">
/**
 * ApiTryIt: send a read-only request from the API explorer.
 *
 * Renders nothing for an operation that is not a GET. It fills path and query
 * parameters, sends with the session's credentials, and shows the status and
 * pretty-printed body.
 */
import { computed, reactive, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { sendTryItRequest, type TryItResult } from '../services/openapi';
import { errorMessage } from '../utils/error';
import {
  type ApiOperation,
  buildTryItUrl,
  canTryIt,
  missingRequiredParameters,
  statusTone,
  tryItParameters,
} from '../utils/openapi-explorer';
import AppBadge from './AppBadge.vue';
import AppButton from './AppButton.vue';

const props = defineProps<{ operation: ApiOperation }>();

const { t } = useI18n();
const values = reactive<Record<string, string>>({});
const result = ref<TryItResult | null>(null);
const error = ref('');
const sending = ref(false);

const eligible = computed(() => canTryIt(props.operation));
const parameters = computed(() => tryItParameters(props.operation));
const requestUrl = computed(() => buildTryItUrl(props.operation, values));
const canSend = computed(
  () =>
    requestUrl.value !== null &&
    missingRequiredParameters(props.operation, values).length === 0 &&
    !sending.value,
);

async function send() {
  const url = requestUrl.value;
  if (url === null || !canSend.value) {
    return;
  }
  sending.value = true;
  error.value = '';
  result.value = null;
  try {
    result.value = await sendTryItRequest(url);
  } catch (e: unknown) {
    error.value = errorMessage(e, '') || t('apiExplorerView.tryIt.failed');
  } finally {
    sending.value = false;
  }
}
</script>

<template>
  <section v-if="eligible" data-testid="api-try-it" class="space-y-2">
    <h4 class="text-2xs-plus font-semibold uppercase tracking-wide dd-text-muted">{{ t('apiExplorerView.tryIt.heading') }}</h4>
    <p class="text-2xs dd-text-muted">{{ t('apiExplorerView.tryIt.hint') }}</p>
    <form class="space-y-2" @submit.prevent="send">
      <label v-for="parameter in parameters" :key="parameter.key" class="block space-y-1">
        <span class="text-2xs dd-text-secondary">
          <span class="font-mono font-semibold dd-text">{{ parameter.name }}</span>
          <span class="dd-text-muted"> ({{ parameter.in }}, {{ parameter.type }})</span>
          <span v-if="parameter.required" class="dd-text-warning"> {{ t('apiExplorerView.schema.required') }}</span>
        </span>
        <input
          v-model="values[parameter.key]"
          type="text"
          autocomplete="off"
          spellcheck="false"
          class="w-full px-3 py-1.5 dd-rounded font-mono text-2xs-plus dd-text dd-bg-inset outline-none"
          :data-testid="`try-it-input-${parameter.key}`"
        />
      </label>
      <p class="font-mono text-2xs dd-text-muted break-all" data-testid="try-it-request"><code>GET</code> {{ requestUrl }}</p>
      <AppButton
        type="submit"
        size="md"
        variant="elevated"
        weight="medium"
        :disabled="!canSend"
        data-testid="try-it-send"
      >
        {{ sending ? t('apiExplorerView.tryIt.sending') : t('apiExplorerView.tryIt.send') }}
      </AppButton>
    </form>

    <p v-if="error" class="px-3 py-2 text-2xs-plus dd-rounded dd-bg-danger-muted dd-text-danger" data-testid="try-it-error">{{ error }}</p>

    <div v-if="result" class="space-y-1" data-testid="try-it-result">
      <div class="flex items-center gap-2">
        <AppBadge :tone="statusTone(result.status)" size="sm" data-testid="try-it-status">{{ result.status }} {{ result.statusText }}</AppBadge>
      </div>
      <pre
        class="max-h-96 overflow-auto whitespace-pre-wrap break-words px-3 py-2 dd-rounded dd-bg-code font-mono text-2xs dd-text"
        data-testid="try-it-body"
      >{{ result.body }}</pre>
      <p v-if="result.truncated" class="text-2xs dd-text-muted">{{ t('apiExplorerView.tryIt.truncated') }}</p>
    </div>
  </section>
</template>
