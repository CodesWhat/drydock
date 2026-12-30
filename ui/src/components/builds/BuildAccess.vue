<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { writeToClipboard } from '../../composables/useClipboard';
import { type BuildCapabilities, getBuildCapabilities } from '../../services/builds';
import { errorMessage } from '../../utils/error';
import AppButton from '../AppButton.vue';

defineSlots<{ default(props: { capabilities: BuildCapabilities }): unknown }>();

const { t } = useI18n();
const setting = 'DD_SERVER_FEATURE_IMAGEBUILDS=true';
const capabilities = ref<BuildCapabilities>();
const loading = ref(true);
const error = ref('');
const copied = ref(false);

async function load() {
  loading.value = true;
  error.value = '';
  try {
    capabilities.value = await getBuildCapabilities();
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    loading.value = false;
  }
}

async function copySetting() {
  copied.value = await writeToClipboard(setting);
}

onMounted(load);
</script>

<template>
  <p v-if="loading" class="px-4 py-3 text-sm dd-text-muted" role="status">{{ t('buildsView.list.loading') }}</p>
  <div v-else-if="error" class="flex flex-wrap items-center gap-2 p-4" role="alert">
    <span class="dd-text-danger">{{ error }}</span>
    <AppButton size="sm" @click="load">{{ t('common.retry') }}</AppButton>
  </div>
  <section v-else-if="capabilities && !capabilities.enabled" class="dd-rounded dd-bg-card space-y-3 p-4">
    <h2 class="text-base font-semibold dd-text">{{ t('buildsView.off.title') }}</h2>
    <p class="text-sm dd-text-muted">{{ t('buildsView.off.body') }}</p>
    <div class="flex flex-wrap items-center gap-3">
      <code class="break-all dd-text">{{ setting }}</code>
      <AppButton size="sm" variant="outlined" @click="copySetting">
        {{ t(copied ? 'buildsView.off.copied' : 'buildsView.off.copy') }}
      </AppButton>
      <a class="min-h-11 inline-flex items-center text-sm dd-text-info" href="https://getdrydock.com/docs/api/builds">
        {{ t('buildsView.off.docs') }}
      </a>
    </div>
  </section>
  <slot v-else-if="capabilities" :capabilities="capabilities" />
</template>
