<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import ApiOperationDetail from '@/components/ApiOperationDetail.vue';
import AppBadge from '@/components/AppBadge.vue';
import AppButton from '@/components/AppButton.vue';
import AppIcon from '@/components/AppIcon.vue';
import DataViewLayout from '@/components/DataViewLayout.vue';
import EmptyState from '@/components/EmptyState.vue';
import { getOpenApiDocument, type OpenApiDocument } from '../services/openapi';
import { errorMessage } from '../utils/error';
import {
  type ApiOperation,
  filterOperations,
  groupOperations,
  listOperations,
  methodTone,
  UNTAGGED,
} from '../utils/openapi-explorer';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();

function firstQueryValue(value: unknown): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' ? raw : '';
}

const doc = ref<OpenApiDocument | null>(null);
const loading = ref(true);
const error = ref('');
const searchQuery = ref(firstQueryValue(route.query.q));
const selectedKey = ref(firstQueryValue(route.query.op));

const operations = computed<ApiOperation[]>(() => (doc.value ? listOperations(doc.value) : []));
const filtered = computed(() => filterOperations(operations.value, searchQuery.value));
const groups = computed(() => (doc.value ? groupOperations(doc.value, filtered.value) : []));
const selected = computed(() =>
  operations.value.find((operation) => operation.key === selectedKey.value),
);

function groupLabel(tag: string): string {
  return tag === UNTAGGED ? t('apiExplorerView.untagged') : tag;
}

function syncQuery(key: 'q' | 'op', value: string) {
  const query = { ...route.query };
  if (value) {
    query[key] = value;
  } else {
    delete query[key];
  }
  router.replace({ query });
}

function selectOperation(operation: ApiOperation) {
  selectedKey.value = operation.key;
  syncQuery('op', operation.key);
}

watch(searchQuery, (value) => syncQuery('q', value.trim()));

async function load() {
  loading.value = true;
  error.value = '';
  try {
    doc.value = await getOpenApiDocument();
  } catch (e: unknown) {
    error.value = errorMessage(e, '') || t('apiExplorerView.errors.fallback');
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>

<template>
  <DataViewLayout>
    <div class="mb-3 flex items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <h2 class="text-base font-semibold dd-text">{{ t('apiExplorerView.heading') }}</h2>
        <span v-if="doc" class="text-xs dd-text-muted" data-testid="api-explorer-count">{{ t('apiExplorerView.count', { shown: filtered.length, total: operations.length }) }}</span>
      </div>
      <AppButton size="xs" variant="text-muted" weight="medium" :disabled="loading" data-testid="api-explorer-refresh" @click="load">
        <AppIcon name="restart" :size="14" class="mr-1" /> {{ t('apiExplorerView.refresh') }}
      </AppButton>
    </div>

    <p v-if="doc" class="mb-3 text-2xs-plus dd-text-muted">{{ t('apiExplorerView.intro', { title: doc.info.title, version: doc.info.version }) }}</p>

    <div v-if="error" class="mb-3 px-3 py-2 text-2xs-plus dd-rounded dd-bg-danger-muted dd-text-danger" data-testid="api-explorer-error">{{ error }}</div>
    <div v-if="loading" class="py-3 px-1 text-2xs-plus dd-text-muted" data-testid="api-explorer-loading">{{ t('apiExplorerView.loading') }}</div>

    <div v-if="doc" class="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(260px,360px)_minmax(0,1fr)]">
      <div class="min-w-0 space-y-3 lg:max-h-[75vh] lg:overflow-y-auto">
        <div class="relative">
          <AppIcon name="search" :size="12" class="absolute left-2.5 top-1/2 -translate-y-1/2 dd-text-muted pointer-events-none" />
          <input
            v-model="searchQuery"
            type="text"
            autocomplete="off"
            spellcheck="false"
            class="w-full pl-8 pr-3 py-1.5 dd-rounded text-2xs-plus dd-text dd-bg-inset outline-none dd-placeholder"
            :placeholder="t('apiExplorerView.search.placeholder')"
            :aria-label="t('apiExplorerView.search.placeholder')"
            data-testid="api-explorer-search"
          />
        </div>

        <EmptyState
          v-if="groups.length === 0"
          icon="search"
          :message="t('apiExplorerView.search.empty')"
          show-clear
          @clear="searchQuery = ''"
        />

        <section v-for="group in groups" :key="group.tag" class="space-y-1" data-testid="api-operation-group">
          <h3 class="px-1 text-2xs-plus font-semibold uppercase tracking-wide dd-text-muted">{{ groupLabel(group.tag) }}</h3>
          <ul class="space-y-0.5">
            <li v-for="operation in group.operations" :key="operation.key">
              <AppButton
                size="none"
                variant="plain"
                weight="none"
                class="flex w-full items-start gap-2 px-2 py-1.5 text-start dd-rounded transition-colors"
                :class="operation.key === selectedKey ? 'dd-bg-elevated' : 'hover:dd-bg-elevated'"
                :aria-current="operation.key === selectedKey ? 'true' : undefined"
                data-testid="api-operation-item"
                :data-operation-key="operation.key"
                @click="selectOperation(operation)"
              >
                <AppBadge :tone="methodTone(operation.method)" size="xs" class="mt-0.5 w-14 shrink-0 justify-center">{{ operation.method }}</AppBadge>
                <span class="min-w-0">
                  <span class="block break-all font-mono text-2xs-plus dd-text">{{ operation.path }}</span>
                  <span v-if="operation.summary" class="block text-2xs dd-text-muted">{{ operation.summary }}</span>
                </span>
              </AppButton>
            </li>
          </ul>
        </section>
      </div>

      <div class="min-w-0">
        <ApiOperationDetail v-if="selected" :key="selected.key" :doc="doc" :operation="selected" />
        <p v-else class="py-6 text-2xs-plus dd-text-muted" data-testid="api-explorer-placeholder">{{ t('apiExplorerView.selectPrompt') }}</p>
      </div>
    </div>
  </DataViewLayout>
</template>
