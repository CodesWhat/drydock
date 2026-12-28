<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useConfirmDialog } from '../../composables/useConfirmDialog';
import {
  type Build,
  BuildApiError,
  type BuildCapabilities,
  pushBuild,
  type Replace,
} from '../../services/builds';
import { imageParts, parsePushDestination } from '../../utils/build-display';
import { errorMessage } from '../../utils/error';
import AppButton from '../AppButton.vue';

const props = defineProps<{ build: Build; registries: BuildCapabilities['registries'] }>();
const emit = defineEmits<{ pushed: []; close: [] }>();
const { t } = useI18n();
const confirm = useConfirmDialog();

const registryId = ref(props.registries[0]?.id ?? '');
const destination = ref('');
const error = ref('');
const busy = ref(false);

const registry = computed(() =>
  props.registries.find((candidate) => candidate.id === registryId.value),
);

watch(
  registry,
  (chosen) => {
    const { repository, tag } = imageParts(props.build.tag);
    const path = repository.replace(/^[^/]*[.:][^/]*\//, '');
    destination.value = `${chosen?.host ? `${chosen.host}/` : ''}${path}:${tag}`;
  },
  { immediate: true },
);

async function submit(replace?: Replace) {
  const parts = parsePushDestination(destination.value.trim());
  if (!parts) {
    error.value = t('buildsView.push.invalid');
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    await pushBuild(props.build.id, {
      registryId: registryId.value,
      ...parts,
      ...(replace ? { replace } : {}),
    });
    emit('pushed');
  } catch (failure: unknown) {
    if (failure instanceof BuildApiError && failure.code === 'image-tag-exists') {
      const users = (failure.details.containers ?? []) as { name: string }[];
      confirm.require({
        header: t('buildsView.detail.replaceTitle', { tag: destination.value }),
        message: users.length
          ? t('buildsView.detail.replaceBody', { names: users.map((user) => user.name).join(', ') })
          : t('buildsView.detail.replaceNone'),
        severity: 'warn',
        acceptLabel: t('buildsView.detail.replace'),
        rejectLabel: t('common.cancel'),
        accept: () => submit({ imageId: failure.details.imageId as string }),
      });
    } else {
      error.value = errorMessage(failure);
    }
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <form class="flex flex-col gap-3" :aria-label="t('buildsView.push.title')" @submit.prevent="submit()">
    <label class="flex flex-col gap-1 text-xs dd-text">
      {{ t('buildsView.push.registry') }}
      <select v-model="registryId" data-test="push-registry" class="min-h-11 md:min-h-8 px-3 dd-rounded dd-border dd-bg dd-text text-base md:text-xs">
        <option v-for="option in registries" :key="option.id" :value="option.id">{{ option.host ? `${option.name} (${option.host})` : option.name }}</option>
      </select>
    </label>
    <label class="flex flex-col gap-1 text-xs dd-text">
      {{ t('buildsView.push.destination') }}
      <input v-model="destination" type="text" spellcheck="false" data-test="push-destination" class="min-h-11 md:min-h-8 px-3 dd-rounded dd-border dd-bg dd-text font-mono text-base md:text-xs" />
    </label>
    <p class="text-2xs dd-text-muted break-all">{{ t('buildsView.push.will', { destination }) }}</p>
    <p v-if="error" role="alert" class="text-xs dd-text-danger">{{ error }}</p>
    <div class="flex gap-2">
      <AppButton type="submit" variant="secondary" :disabled="busy">{{ t('buildsView.push.button') }}</AppButton>
      <AppButton variant="outlined" @click="emit('close')">{{ t('buildsView.push.cancel') }}</AppButton>
    </div>
  </form>
</template>
