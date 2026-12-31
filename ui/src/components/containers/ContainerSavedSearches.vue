<script setup lang="ts">
import { type DeepReadonly, nextTick, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  type ContainerSearchFilters,
  MAX_SEARCH_NAME_LENGTH,
  useContainerSavedSearches,
} from '../../composables/useContainerSavedSearches';
import { useHeaderPopover } from '../../composables/useHeaderPopover';
import AppButton from '../AppButton.vue';
import AppIconButton from '../AppIconButton.vue';

const props = defineProps<{
  canSave: boolean;
  readSearch: () => ContainerSearchFilters;
}>();

const emit = defineEmits<{
  apply: [filters: ContainerSearchFilters];
}>();

const { t } = useI18n();
const tr = (key: string) => t(`containerComponents.savedSearches.${key}`);
const name = ref('');
const input = ref<HTMLInputElement>();
const trigger = ref<{ $el: HTMLElement }>();
const error = ref('' as '' | 'invalid' | 'duplicate');
const panelId = useId();
const errorId = useId();
const { open, style, toggle, close } = useHeaderPopover('.container-saved-searches', 320, () => {
  name.value = '';
  error.value = '';
});
const { savedSearches, saveSearch, deleteSearch } = useContainerSavedSearches();

async function submit() {
  const submittedName = name.value;
  const result = await saveSearch(submittedName, props.readSearch());
  if (name.value !== submittedName) return;
  if (result === 'saved') {
    name.value = '';
    error.value = '';
  } else {
    error.value = result;
  }
}

function apply(filters: DeepReadonly<ContainerSearchFilters>) {
  close();
  emit('apply', { ...filters, kinds: [...filters.kinds] });
}

async function remove(name: string) {
  await deleteSearch(name);
  error.value = '';
  await nextTick();
  if (open.value) (input.value ?? trigger.value?.$el)?.focus();
}
</script>

<template>
  <div class="container-saved-searches shrink-0">
    <AppButton ref="trigger" type="button" size="sm" variant="secondary"
      data-test="saved-container-searches" :aria-controls="panelId"
      :aria-expanded="String(open)" @click="toggle">
      {{ tr('title') }}
    </AppButton>
    <section v-if="open" :id="panelId" :style="style" :aria-label="tr('title')"
      class="z-40 space-y-3 dd-rounded border dd-border dd-bg-elevated p-3 shadow-md">
      <p v-if="!savedSearches.length" class="text-xs dd-text-muted">{{ tr('empty') }}</p>
      <ul v-else class="space-y-0.5">
        <li v-for="search in savedSearches" :key="search.name" class="flex min-w-0 items-center gap-1">
          <AppButton type="button" size="sm" variant="secondary"
            class="min-w-0 grow text-start" data-test="apply-container-search"
            @click="apply(search.filters)">
            <span class="block break-words">{{ search.name }}</span>
          </AppButton>
          <AppIconButton icon="trash" size="toolbar" variant="danger" class="shrink-0"
            :aria-label="t('containerComponents.savedSearches.delete', { name: search.name })"
            data-test="delete-container-search" @click="remove(search.name)" />
        </li>
      </ul>
      <form v-if="canSave" @submit.prevent="submit">
        <label class="block text-xs dd-text">
          <span class="mb-1 block">{{ tr('name') }}</span>
          <input ref="input" v-model="name" type="text" autocomplete="off" :maxlength="MAX_SEARCH_NAME_LENGTH"
            :aria-invalid="error !== ''" :aria-describedby="error ? errorId : undefined"
            class="min-h-11 w-full dd-rounded border dd-border dd-bg px-2 py-1 text-sm dd-text focus:ring-2 focus:ring-[var(--dd-secondary)] md:min-h-8"
            data-test="container-search-name" @input="error = ''" />
        </label>
        <p v-if="error" :id="errorId" role="alert" class="mt-1 text-xs dd-text-danger">{{ tr(error) }}</p>
        <AppButton type="submit" size="sm" variant="outlined" class="mt-2" :disabled="!name.trim()"
          data-test="save-container-search">
          {{ t('common.save') }}
        </AppButton>
      </form>
      <p v-else class="text-xs dd-text-muted">{{ tr('addFilters') }}</p>
    </section>
  </div>
</template>
