<script setup lang="ts">
import { useId } from 'vue';
import { useI18n } from 'vue-i18n';
import AppButton from './AppButton.vue';
import { useCan } from '../composables/useCan';
import { useWatcherImages } from '../composables/useWatcherImages';

const props = defineProps<{ name: string }>();
const { t } = useI18n();
const { isAdmin } = useCan();
const id = useId();
const inputStyle = { backgroundColor: 'var(--dd-bg)', border: '1px solid var(--dd-border)' };
const bannerStyle = {
  backgroundColor: 'var(--dd-warning-muted)',
  color: 'var(--dd-warning-badge)',
};
const {
  active,
  loading,
  saving,
  loaded,
  path,
  entries,
  readOnlyReason,
  fileErrors,
  form,
  formError,
  pendingRemove,
  errorKey,
  result,
  conflict,
  needsReload,
  canEdit,
  notApplied,
  problems,
  open,
  cancel,
  startAdd,
  startEdit,
  cancelForm,
  askRemove,
  cancelRemove,
  submitForm,
  confirmRemove,
} = useWatcherImages(() => props.name);
const readOnlyKeys: Record<string, string> = {
  'read-only-filesystem': 'readOnlyFilesystem',
  'file-not-writable': 'fileNotWritable',
  'directory-not-writable': 'directoryNotWritable',
  'file-not-replaceable': 'fileNotReplaceable',
  'file-missing': 'fileMissing',
  'file-too-large': 'fileTooLarge',
  'file-invalid': 'fileInvalid',
};
function readOnlyText() {
  return t(`watcherImages.readOnly.${readOnlyKeys[readOnlyReason.value] ?? 'other'}`);
}
function describe(problem: { entry?: number; message: string }) {
  return problem.entry === undefined
    ? problem.message
    : t('watcherImages.entryProblem', { entry: problem.entry, message: problem.message });
}
function labelLines(labels: Record<string, string>) {
  return Object.entries(labels).map(([key, value]) => `${key}=${value}`);
}
</script>

<template>
  <section v-if="isAdmin" class="space-y-3 border-t dd-border pt-4" :aria-labelledby="`${id}-title`" data-testid="watcher-images">
    <h3 :id="`${id}-title`" class="dd-text-heading-section">{{ t('watcherImages.title') }}</h3>
    <p class="dd-text-card-description">{{ t('watcherImages.boundary') }}</p>
    <AppButton v-if="!active" data-testid="open-images" variant="outlined" @click="open">{{ t('watcherImages.open') }}</AppButton>
    <div v-else class="space-y-3">
      <p v-if="loading" role="status">{{ t('common.loading') }}</p>
      <p v-if="errorKey" role="alert" class="dd-text-danger">{{ t(`watcherImages.errors.${errorKey}`) }}</p>
      <template v-if="loaded">
        <p class="dd-text-muted text-xs break-all" data-testid="images-path">{{ t('watcherImages.path', { path }) }}</p>
        <div v-if="readOnlyReason" role="status" class="px-3 py-2 text-2xs-plus dd-rounded" :style="bannerStyle" data-testid="images-read-only">
          {{ readOnlyText() }}
        </div>
        <ul v-if="fileErrors.length" role="alert" class="list-disc pl-4 text-sm dd-text-danger break-words" data-testid="images-file-errors">
          <li v-for="(problem, index) in fileErrors" :key="index">{{ describe(problem) }}</li>
        </ul>
        <p v-if="!entries.length && !fileErrors.length" class="dd-text-muted text-xs" data-testid="images-empty">{{ t('watcherImages.empty') }}</p>
        <ul v-if="entries.length" class="space-y-2" :aria-label="t('watcherImages.listLabel')">
          <li v-for="entry in entries" :key="entry.name" class="space-y-1 break-words" data-testid="images-entry">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="min-w-0">
                <div class="dd-text-label font-mono" data-testid="images-entry-name">{{ entry.name }}</div>
                <div class="dd-text-value font-mono break-all" data-testid="images-entry-image">{{ entry.image }}</div>
              </div>
              <div class="flex gap-1">
                <AppButton :data-testid="`edit-image-${entry.name}`" size="xs" variant="text-secondary" :disabled="!canEdit" @click="startEdit(entry.name)">{{ t('watcherImages.edit') }}</AppButton>
                <AppButton :data-testid="`remove-image-${entry.name}`" size="xs" variant="text-danger" :disabled="!canEdit" @click="askRemove(entry.name)">{{ t('watcherImages.remove') }}</AppButton>
              </div>
            </div>
            <ul v-if="Object.keys(entry.labels).length" class="dd-text-muted text-xs font-mono break-all" data-testid="images-entry-labels">
              <li v-for="line in labelLines(entry.labels)" :key="line">{{ line }}</li>
            </ul>
            <div v-if="pendingRemove === entry.name" class="flex flex-wrap items-center gap-2" data-testid="images-confirm-remove">
              <span class="dd-text-warning text-xs">{{ t('watcherImages.confirmRemove', { name: entry.name }) }}</span>
              <AppButton data-testid="confirm-remove-image" size="xs" variant="danger" :disabled="!canEdit" @click="confirmRemove">{{ saving ? t('common.loading') : t('watcherImages.remove') }}</AppButton>
              <AppButton data-testid="cancel-remove-image" size="xs" variant="outlined" @click="cancelRemove">{{ t('common.cancel') }}</AppButton>
            </div>
          </li>
        </ul>
        <form v-if="form" class="space-y-3" data-testid="images-form" @submit.prevent="submitForm">
          <div class="space-y-1">
            <label :for="`${id}-image`" class="block dd-text-label">{{ t('watcherImages.fields.image') }}</label>
            <input :id="`${id}-image`" v-model="form.image" data-field="image" class="w-full min-w-0 px-3 py-2 dd-rounded dd-text-value font-mono disabled:opacity-60" :style="inputStyle" type="text" autocomplete="off" spellcheck="false" :disabled="saving" />
          </div>
          <div class="space-y-1">
            <label :for="`${id}-name`" class="block dd-text-label">{{ t('watcherImages.fields.name') }}</label>
            <input :id="`${id}-name`" v-model="form.name" data-field="name" class="w-full min-w-0 px-3 py-2 dd-rounded dd-text-value font-mono disabled:opacity-60" :style="inputStyle" type="text" autocomplete="off" spellcheck="false" :disabled="saving" />
            <p class="dd-text-muted text-xs">{{ t('watcherImages.fields.nameHelp') }}</p>
          </div>
          <div class="space-y-1">
            <label :for="`${id}-labels`" class="block dd-text-label">{{ t('watcherImages.fields.labels') }}</label>
            <textarea :id="`${id}-labels`" v-model="form.labels" data-field="labels" rows="3" class="w-full min-w-0 px-3 py-2 dd-rounded dd-text-value font-mono disabled:opacity-60" :style="inputStyle" autocomplete="off" spellcheck="false" :disabled="saving" />
            <p class="dd-text-muted text-xs">{{ t('watcherImages.fields.labelsHelp') }}</p>
          </div>
          <p v-if="formError" role="alert" class="dd-text-danger text-sm" data-testid="images-form-error">{{ t(`watcherImages.formErrors.${formError}`) }}</p>
          <div class="flex flex-wrap gap-2">
            <AppButton data-testid="save-image" type="submit" variant="success" :disabled="!canEdit">{{ saving ? t('common.loading') : t('common.save') }}</AppButton>
            <AppButton data-testid="cancel-image" variant="outlined" @click="cancelForm">{{ t('common.cancel') }}</AppButton>
          </div>
        </form>
        <ul v-if="problems.length" role="alert" class="list-disc pl-4 text-sm dd-text-danger break-words" data-testid="images-errors">
          <li v-for="(problem, index) in problems" :key="index">{{ describe(problem) }}</li>
        </ul>
      </template>
      <p v-if="conflict" role="alert" class="dd-text-warning" data-testid="images-conflict">{{ t('watcherImages.conflict') }}</p>
      <div v-if="result?.saved" :role="notApplied ? 'alert' : 'status'" :class="notApplied ? 'dd-text-warning' : 'dd-text-success'" class="space-y-1 text-sm break-words" data-testid="images-result">
        <p>{{ t(notApplied ? 'watcherImages.notApplied' : 'watcherImages.saved') }}</p>
        <ul v-if="notApplied && result.errors.length" class="list-disc pl-4">
          <li v-for="(problem, index) in result.errors" :key="index">{{ describe(problem) }}</li>
        </ul>
      </div>
      <div class="flex flex-wrap gap-2">
        <AppButton v-if="loaded && !form" data-testid="add-image" variant="outlined" :disabled="!canEdit" @click="startAdd">{{ t('watcherImages.add') }}</AppButton>
        <AppButton v-if="needsReload || errorKey" data-testid="reload-images" variant="warning" :disabled="saving || loading" @click="open">{{ t('watcherImages.reload') }}</AppButton>
        <AppButton data-testid="close-images" variant="outlined" @click="cancel">{{ t('common.close') }}</AppButton>
      </div>
    </div>
  </section>
</template>
