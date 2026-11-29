<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import DataTable, { type DataTableColumn } from '../DataTable.vue';
import { useConfirmDialog } from '../../composables/useConfirmDialog';
import {
  listPortwingEnrollmentCodes,
  mintPortwingEnrollmentCode,
  type MintedPortwingEnrollmentCode,
  type PortwingEnrollmentCode,
  revokePortwingEnrollmentCode,
} from '../../services/portwing-enrollment';
import { ApiError, errorMessage } from '../../utils/error';
import {
  buildComposeSnippet,
  buildDockerRunSnippet,
  isPlaintextControllerUrl,
} from '../../utils/portwing-edge';

const { t } = useI18n();
const { require: requireConfirm } = useConfirmDialog();

/** Lifetimes the form offers. The API accepts anything up to 7 days; these are the common cuts. */
const EXPIRY_OPTIONS = [
  { hours: 1, labelKey: 'agentsView.enrollment.form.expiry1h' },
  { hours: 24, labelKey: 'agentsView.enrollment.form.expiry24h' },
  { hours: 72, labelKey: 'agentsView.enrollment.form.expiry3d' },
  { hours: 168, labelKey: 'agentsView.enrollment.form.expiry7d' },
] as const;
const DEFAULT_EXPIRY_HOURS = 24;

const codes = ref<PortwingEnrollmentCode[]>([]);
const loading = ref(true);
const loadError = ref('');
const actionError = ref('');
/** The API refused this session (API key or recovery login): hide every control that would 403. */
const forbidden = ref(false);

const showForm = ref(false);
const submitting = ref(false);
const formLabel = ref('');
const formHours = ref<number>(DEFAULT_EXPIRY_HOURS);

/** The code just minted. Held in memory only, shown once, and dropped on dismiss. */
const minted = ref<MintedPortwingEnrollmentCode | null>(null);
const controllerUrl = ref(globalThis.location?.origin ?? '');
const agentName = ref('edge-host-01');
const copiedTarget = ref<'code' | 'compose' | 'dockerRun' | ''>('');

const snippetOptions = computed(() => ({ enrollCode: minted.value?.code }));
const composeSnippet = computed(() =>
  buildComposeSnippet(controllerUrl.value, agentName.value, snippetOptions.value),
);
const dockerRunSnippet = computed(() =>
  buildDockerRunSnippet(controllerUrl.value, agentName.value, snippetOptions.value),
);
const plaintextUrl = computed(() => isPlaintextControllerUrl(controllerUrl.value));

function column(key: string, label: string, size: number): DataTableColumn {
  return {
    key,
    label,
    sortable: false,
    size,
    minSize: 90,
    maxSize: 400,
    align: 'text-left',
    overflow: 'truncate',
    px: 'px-3',
  };
}

const columns = computed<DataTableColumn[]>(() => [
  column('label', t('agentsView.enrollment.columns.label'), 180),
  column('codeId', t('agentsView.enrollment.columns.codeId'), 150),
  column('expiresAt', t('agentsView.enrollment.columns.expires'), 180),
  column('status', t('agentsView.enrollment.columns.status'), 110),
  column('usedBy', t('agentsView.enrollment.columns.usedBy'), 220),
]);

/** Rows are informational; selecting one does nothing. */
function isStaticTableRow() {
  return false;
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function statusStyle(status: PortwingEnrollmentCode['status']) {
  if (status === 'pending') {
    return { backgroundColor: 'var(--dd-success-muted)', color: 'var(--dd-success-badge)' };
  }
  if (status === 'consumed') {
    return { backgroundColor: 'var(--dd-info-muted)', color: 'var(--dd-info-badge)' };
  }
  return { backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' };
}

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    codes.value = await listPortwingEnrollmentCodes();
    forbidden.value = false;
  } catch (e: unknown) {
    codes.value = [];
    if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
      forbidden.value = true;
    } else {
      loadError.value = errorMessage(e, t('agentsView.enrollment.loadError'));
    }
  } finally {
    loading.value = false;
  }
}

function openForm() {
  actionError.value = '';
  showForm.value = true;
}

function closeForm() {
  showForm.value = false;
  formLabel.value = '';
  formHours.value = DEFAULT_EXPIRY_HOURS;
}

const canSubmit = computed(() => formLabel.value.trim().length > 0 && !submitting.value);

async function submitForm() {
  submitting.value = true;
  actionError.value = '';
  try {
    minted.value = await mintPortwingEnrollmentCode({
      label: formLabel.value.trim(),
      expiresInHours: formHours.value,
    });
    copiedTarget.value = '';
    closeForm();
    await load();
  } catch (e: unknown) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
      forbidden.value = true;
      closeForm();
    }
    actionError.value = errorMessage(e, t('agentsView.enrollment.errors.mint'));
  } finally {
    submitting.value = false;
  }
}

function dismissMinted() {
  minted.value = null;
  copiedTarget.value = '';
}

async function performRevoke(code: PortwingEnrollmentCode) {
  actionError.value = '';
  try {
    await revokePortwingEnrollmentCode(code.codeId);
    await load();
  } catch (e: unknown) {
    actionError.value = errorMessage(e, t('agentsView.enrollment.errors.revoke'));
  }
}

function confirmRevoke(code: PortwingEnrollmentCode) {
  requireConfirm({
    header: t('agentsView.enrollment.revoke.header'),
    message: t('agentsView.enrollment.revoke.message', { label: code.label }),
    acceptLabel: t('agentsView.enrollment.revoke.accept'),
    rejectLabel: t('common.cancel'),
    severity: 'danger',
    accept: () => performRevoke(code),
  });
}

async function copy(target: 'code' | 'compose' | 'dockerRun') {
  const clipboard = globalThis.navigator?.clipboard;
  if (!clipboard || !minted.value) {
    return;
  }
  const text =
    target === 'code'
      ? minted.value.code
      : target === 'compose'
        ? composeSnippet.value
        : dockerRunSnippet.value;
  await clipboard.writeText(text);
  copiedTarget.value = target;
}

void load();
</script>

<template>
  <div class="dd-rounded overflow-hidden mt-4" :style="{ backgroundColor: 'var(--dd-bg-card)' }" data-testid="enrollment-panel">
    <div class="px-5 py-4 flex items-start justify-between gap-4">
      <div class="min-w-0">
        <div class="dd-text-heading-section dd-text">{{ t('agentsView.enrollment.title') }}</div>
        <div class="dd-text-card-description">{{ t('agentsView.enrollment.description') }}</div>
      </div>
      <div class="flex items-center gap-2 shrink-0">
        <AppButton v-if="!forbidden" variant="secondary" size="sm" data-testid="enrollment-mint" @click="openForm">
          {{ t('agentsView.enrollment.mintButton') }}
        </AppButton>
      </div>
    </div>

    <div class="p-5 space-y-4">
      <div
        v-if="forbidden"
        class="dd-text-body px-3 py-2 dd-rounded"
        role="status"
        data-testid="enrollment-forbidden"
        :style="{ backgroundColor: 'var(--dd-warning-muted)', color: 'var(--dd-warning-badge)' }"
      >
        {{ t('agentsView.enrollment.forbidden') }}
      </div>

      <div
        v-if="loadError || actionError"
        class="dd-text-body px-3 py-2 dd-rounded"
        role="alert"
        :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }"
      >
        {{ loadError || actionError }}
      </div>

      <div v-if="showForm" class="dd-rounded p-4 space-y-3" :style="{ border: '1px solid var(--dd-border)' }" data-testid="enrollment-form">
        <div class="dd-text-label font-medium dd-text">{{ t('agentsView.enrollment.form.title') }}</div>

        <label class="block space-y-1">
          <span class="dd-text-label dd-text-muted">{{ t('agentsView.enrollment.form.label') }}</span>
          <input
            v-model="formLabel"
            type="text"
            maxlength="64"
            data-testid="enrollment-label"
            class="w-full px-3 py-2 dd-rounded dd-text-value"
            :placeholder="t('agentsView.enrollment.form.labelPlaceholder')"
            :style="{ backgroundColor: 'var(--dd-bg)', border: '1px solid var(--dd-border)' }"
          />
        </label>

        <label class="block space-y-1">
          <span class="dd-text-label dd-text-muted">{{ t('agentsView.enrollment.form.expiry') }}</span>
          <select
            v-model.number="formHours"
            data-testid="enrollment-expiry"
            class="w-full px-3 py-2 dd-rounded dd-text-value"
            :style="{ backgroundColor: 'var(--dd-bg)', border: '1px solid var(--dd-border)' }"
          >
            <option v-for="option in EXPIRY_OPTIONS" :key="option.hours" :value="option.hours">
              {{ t(option.labelKey) }}
            </option>
          </select>
        </label>

        <div class="flex items-center gap-2">
          <AppButton variant="secondary" size="sm" :disabled="!canSubmit" data-testid="enrollment-submit" @click="submitForm">
            {{ t('agentsView.enrollment.form.submit') }}
          </AppButton>
          <AppButton variant="plain" size="sm" @click="closeForm">
            {{ t('common.cancel') }}
          </AppButton>
        </div>
      </div>

      <div v-if="minted" class="dd-rounded p-4 space-y-3" :style="{ border: '1px solid var(--dd-border)' }" data-testid="enrollment-reveal">
        <div class="dd-text-label font-medium dd-text">{{ t('agentsView.enrollment.reveal.title') }}</div>
        <div
          class="dd-text-body px-3 py-2 dd-rounded"
          role="status"
          :style="{ backgroundColor: 'var(--dd-warning-muted)', color: 'var(--dd-warning-badge)' }"
        >
          {{ t('agentsView.enrollment.reveal.warning') }}
        </div>
        <div class="flex items-center justify-between gap-2">
          <code class="dd-text-code p-3 dd-rounded overflow-x-auto flex-1" data-testid="enrollment-code" :style="{ backgroundColor: 'var(--dd-bg)' }">{{ minted.code }}</code>
          <AppButton variant="outlined" size="xs" data-testid="copy-enrollment-code" @click="copy('code')">
            {{ copiedTarget === 'code' ? t('agentsView.enrollment.reveal.copied') : t('agentsView.enrollment.reveal.copy') }}
          </AppButton>
        </div>

        <div class="dd-text-label font-medium dd-text">{{ t('agentsView.enrollment.snippet.title') }}</div>
        <div class="dd-text-card-description">{{ t('agentsView.enrollment.snippet.description') }}</div>

        <label class="block space-y-1">
          <span class="dd-text-label dd-text-muted">{{ t('agentsView.enrollment.snippet.controllerUrl') }}</span>
          <input
            v-model="controllerUrl"
            type="text"
            data-testid="enrollment-controller-url"
            class="w-full px-3 py-2 dd-rounded dd-text-value"
            :style="{ backgroundColor: 'var(--dd-bg)', border: '1px solid var(--dd-border)' }"
          />
        </label>

        <label class="block space-y-1">
          <span class="dd-text-label dd-text-muted">{{ t('agentsView.enrollment.snippet.agentName') }}</span>
          <input
            v-model="agentName"
            type="text"
            data-testid="enrollment-agent-name"
            class="w-full px-3 py-2 dd-rounded dd-text-value"
            :style="{ backgroundColor: 'var(--dd-bg)', border: '1px solid var(--dd-border)' }"
          />
        </label>

        <div
          v-if="plaintextUrl"
          class="dd-text-body px-3 py-2 dd-rounded"
          role="alert"
          data-testid="enrollment-plaintext-warning"
          :style="{ backgroundColor: 'var(--dd-warning-muted)', color: 'var(--dd-warning-badge)' }"
        >
          {{ t('agentsView.enrollment.snippet.plaintext') }}
        </div>

        <div class="space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="dd-text-label dd-text-muted">{{ t('agentsView.enrollment.snippet.compose') }}</span>
            <AppButton variant="outlined" size="xs" data-testid="copy-enrollment-compose" @click="copy('compose')">
              {{ copiedTarget === 'compose' ? t('agentsView.enrollment.reveal.copied') : t('agentsView.enrollment.reveal.copy') }}
            </AppButton>
          </div>
          <pre class="dd-text-code p-3 dd-rounded overflow-x-auto" data-testid="enrollment-snippet-compose" :style="{ backgroundColor: 'var(--dd-bg)' }">{{ composeSnippet }}</pre>
        </div>

        <div class="space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="dd-text-label dd-text-muted">{{ t('agentsView.enrollment.snippet.dockerRun') }}</span>
            <AppButton variant="outlined" size="xs" data-testid="copy-enrollment-docker-run" @click="copy('dockerRun')">
              {{ copiedTarget === 'dockerRun' ? t('agentsView.enrollment.reveal.copied') : t('agentsView.enrollment.reveal.copy') }}
            </AppButton>
          </div>
          <pre class="dd-text-code p-3 dd-rounded overflow-x-auto" data-testid="enrollment-snippet-docker-run" :style="{ backgroundColor: 'var(--dd-bg)' }">{{ dockerRunSnippet }}</pre>
        </div>

        <AppButton variant="secondary" size="sm" data-testid="enrollment-dismiss" @click="dismissMinted">
          {{ t('agentsView.enrollment.reveal.dismiss') }}
        </AppButton>
      </div>

      <div v-if="loading" class="flex items-center justify-center gap-2 dd-text-body dd-text-muted py-4">
        <AppIcon name="refresh" :size="12" class="animate-spin" />
        {{ t('agentsView.enrollment.loading') }}
      </div>

      <div v-else-if="codes.length === 0 && !loadError && !forbidden" class="dd-text-body dd-text-muted py-4">
        {{ t('agentsView.enrollment.empty') }}
      </div>

      <DataTable
        v-else-if="codes.length > 0"
        :columns="columns"
        :rows="codes"
        row-key="codeId"
        storage-key="agent-enrollment-codes"
        :row-interactive="isStaticTableRow"
        show-actions
        fixed-layout
      >
        <template #cell-label="{ value }">
          <span class="dd-text-value dd-text">{{ value }}</span>
        </template>
        <template #cell-codeId="{ value }">
          <code class="dd-text-code dd-text-muted">{{ value }}</code>
        </template>
        <template #cell-expiresAt="{ row }">
          <span class="dd-text-body dd-text-muted">{{ formatTimestamp(row.expiresAt) }}</span>
        </template>
        <template #cell-status="{ row }">
          <span
            class="badge dd-text-badge-xs inline-flex"
            :data-testid="`enrollment-code-${row.codeId}`"
            :style="statusStyle(row.status)"
          >
            {{ t(`agentsView.enrollment.status.${row.status}`) }}
          </span>
        </template>
        <template #cell-usedBy="{ row }">
          <span v-if="row.consumedAgentName" class="dd-text-body dd-text-muted">
            {{ row.consumedAgentName }}
            <code class="dd-text-code">{{ row.consumedKeyId }}</code>
          </span>
        </template>
        <template #actions="{ row }">
          <AppButton
            v-if="row.status === 'pending' && !forbidden"
            variant="text-danger"
            size="xs"
            @click="confirmRevoke(row)"
          >
            {{ t('agentsView.enrollment.revokeButton') }}
          </AppButton>
        </template>
      </DataTable>
    </div>
  </div>
</template>
