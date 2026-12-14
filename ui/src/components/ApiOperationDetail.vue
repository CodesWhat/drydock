<script setup lang="ts">
/**
 * ApiOperationDetail: everything the API explorer shows for one operation.
 *
 * Summary and description are rendered as plain text with whitespace
 * preserved. Nothing from the OpenAPI document is rendered as HTML.
 */
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useClipboard } from '../composables/useClipboard';
import type { OpenApiDocument } from '../services/openapi';
import { getBasePath } from '../utils/base-path';
import {
  type ApiOperation,
  buildCurl,
  buildSchemaTree,
  methodTone,
  statusTone,
} from '../utils/openapi-explorer';
import ApiSchemaNode from './ApiSchemaNode.vue';
import ApiTryIt from './ApiTryIt.vue';
import AppBadge from './AppBadge.vue';
import AppButton from './AppButton.vue';
import AppIcon from './AppIcon.vue';
import DataTable, { type DataTableColumn } from './DataTable.vue';

const props = defineProps<{
  doc: OpenApiDocument;
  operation: ApiOperation;
}>();

const { t } = useI18n();

const parameterColumns = computed<DataTableColumn[]>(() => [
  {
    key: 'name',
    label: t('apiExplorerView.detail.columns.name'),
    align: 'text-left',
    size: 160,
    flex: 1,
  },
  { key: 'in', label: t('apiExplorerView.detail.columns.in'), align: 'text-left', size: 90 },
  { key: 'type', label: t('apiExplorerView.detail.columns.type'), align: 'text-left', size: 130 },
  {
    key: 'required',
    label: t('apiExplorerView.detail.columns.required'),
    align: 'text-left',
    size: 90,
  },
  {
    key: 'description',
    label: t('apiExplorerView.detail.columns.description'),
    align: 'text-left',
    size: 280,
    flex: 2,
  },
]);

/** Rows are informational; selecting one does nothing. */
function isStaticTableRow() {
  return false;
}
const { copyToClipboard, isCopied, isFailed } = useClipboard();

const CURL_COPY_KEY = 'api-explorer-curl';

const curl = computed(() =>
  buildCurl(props.doc, props.operation, `${globalThis.location.origin}${getBasePath()}`),
);
const bodyTree = computed(() =>
  props.operation.requestBody?.schema
    ? buildSchemaTree(props.doc, props.operation.requestBody.schema)
    : undefined,
);
const responseEntries = computed(() =>
  props.operation.responses.map((response) => ({
    ...response,
    tree: response.schema ? buildSchemaTree(props.doc, response.schema) : undefined,
  })),
);
</script>

<template>
  <article class="space-y-5" data-testid="api-operation-detail">
    <header class="space-y-2">
      <div class="flex flex-wrap items-center gap-2">
        <AppBadge :tone="methodTone(operation.method)" size="sm" data-testid="operation-method">{{ operation.method }}</AppBadge>
        <code class="font-mono text-sm font-semibold dd-text break-all" data-testid="operation-path">{{ operation.path }}</code>
        <AppBadge v-if="operation.deprecated" tone="warning" size="xs">{{ t('apiExplorerView.detail.deprecated') }}</AppBadge>
        <AppBadge v-if="operation.scope" tone="neutral" size="xs" :uppercase="false" data-testid="operation-scope">{{ t('apiExplorerView.detail.scope', { scope: operation.scope }) }}</AppBadge>
        <AppBadge v-if="operation.minRole" tone="neutral" size="xs" :uppercase="false" data-testid="operation-min-role">{{ t('apiExplorerView.detail.minRole', { role: operation.minRole }) }}</AppBadge>
      </div>
      <h3 v-if="operation.summary" class="text-base font-semibold dd-text">{{ operation.summary }}</h3>
      <p v-if="operation.operationId" class="font-mono text-2xs dd-text-muted">{{ operation.operationId }}</p>
      <p v-if="operation.description" class="text-2xs-plus dd-text-secondary whitespace-pre-wrap break-words" data-testid="operation-description">{{ operation.description }}</p>
    </header>

    <section v-if="operation.parameters.length > 0" class="space-y-2" data-testid="operation-parameters">
      <h4 class="text-2xs-plus font-semibold uppercase tracking-wide dd-text-muted">{{ t('apiExplorerView.detail.parameters') }}</h4>
      <div class="overflow-x-auto">
        <DataTable
          :columns="parameterColumns"
          :rows="operation.parameters"
          row-key="key"
          storage-key="api-operation-parameters"
          :row-interactive="isStaticTableRow"
          fixed-layout>
          <template #cell-name="{ row }">
            <span class="font-mono font-semibold dd-text">{{ row.name }}</span>
          </template>
          <template #cell-in="{ row }">
            <span class="dd-text-secondary">{{ row.in }}</span>
          </template>
          <template #cell-type="{ row }">
            <span class="font-mono dd-text-secondary">{{ row.type }}</span>
          </template>
          <template #cell-required="{ row }">
            <span class="dd-text-secondary">{{ row.required ? t('apiExplorerView.detail.yes') : t('apiExplorerView.detail.no') }}</span>
          </template>
          <template #cell-description="{ row }">
            <span class="dd-text-muted whitespace-pre-wrap break-words">
              {{ row.description }}
              <span v-if="row.enumValues && row.enumValues.length > 0" class="block">
                {{ t('apiExplorerView.schema.values') }}
                <code v-for="value in row.enumValues" :key="value" class="font-mono dd-text-secondary me-1.5">{{ value }}</code>
              </span>
            </span>
          </template>
        </DataTable>
      </div>
    </section>

    <section v-if="operation.requestBody" class="space-y-2" data-testid="operation-request-body">
      <h4 class="text-2xs-plus font-semibold uppercase tracking-wide dd-text-muted">{{ t('apiExplorerView.detail.requestBody') }}</h4>
      <p class="text-2xs dd-text-muted">
        <span class="font-mono">{{ operation.requestBody.contentType }}</span>
        <span v-if="operation.requestBody.required"> · {{ t('apiExplorerView.schema.required') }}</span>
      </p>
      <p v-if="operation.requestBody.description" class="text-2xs-plus dd-text-secondary whitespace-pre-wrap break-words">{{ operation.requestBody.description }}</p>
      <ul v-if="bodyTree">
        <ApiSchemaNode :node="bodyTree" default-open />
      </ul>
    </section>

    <section v-if="responseEntries.length > 0" class="space-y-3" data-testid="operation-responses">
      <h4 class="text-2xs-plus font-semibold uppercase tracking-wide dd-text-muted">{{ t('apiExplorerView.detail.responses') }}</h4>
      <div v-for="response in responseEntries" :key="response.status" class="space-y-1" data-testid="operation-response">
        <div class="flex flex-wrap items-center gap-2">
          <AppBadge :tone="statusTone(response.status)" size="sm" data-testid="response-status">{{ response.status }}</AppBadge>
          <span class="text-2xs-plus dd-text-secondary">{{ response.description }}</span>
          <span v-if="response.contentType" class="font-mono text-2xs dd-text-muted">{{ response.contentType }}</span>
        </div>
        <ul v-if="response.tree">
          <ApiSchemaNode :node="response.tree" default-open />
        </ul>
      </div>
    </section>

    <section class="space-y-2" data-testid="operation-curl">
      <div class="flex items-center justify-between gap-2">
        <h4 class="text-2xs-plus font-semibold uppercase tracking-wide dd-text-muted">{{ t('apiExplorerView.detail.curl') }}</h4>
        <AppButton
          size="xs"
          variant="text-muted"
          weight="medium"
          data-testid="curl-copy"
          @click="copyToClipboard(curl, CURL_COPY_KEY)"
        >
          <AppIcon :name="isCopied(CURL_COPY_KEY) ? 'check' : 'copy'" :size="12" class="mr-1" />
          {{ isFailed(CURL_COPY_KEY) ? t('apiExplorerView.detail.copyFailed') : isCopied(CURL_COPY_KEY) ? t('apiExplorerView.detail.copied') : t('apiExplorerView.detail.copy') }}
        </AppButton>
      </div>
      <pre class="overflow-x-auto whitespace-pre px-3 py-2 dd-rounded dd-bg-code font-mono text-2xs dd-text" data-testid="curl-command">{{ curl }}</pre>
    </section>

    <ApiTryIt :key="operation.key" :operation="operation" />
  </article>
</template>
