<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { formatBytes } from '@/views/images/imagesViewHelpers';
import { useFocusTrap } from '../../composables/useFocusTrap';
import {
  getVolumeDownloadUrl,
  listVolumeFiles,
  readUploadLimit,
  uploadVolumeFile,
  type VolumeEntry,
  VolumeApiError,
  type VolumeListing,
} from '../../services/volume';
import { errorMessage } from '../../utils/error';
import AppButton from '../AppButton.vue';
import AppIcon from '../AppIcon.vue';
import AppIconButton from '../AppIconButton.vue';

const props = defineProps<{
  volume: string;
  /** The Docker watcher whose host holds the volume; omitted when the server has only one. */
  watcher?: string;
}>();

const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();

const dialogRef = ref<HTMLElement | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
useFocusTrap(dialogRef, ref(true));

const path = ref('/');
const listing = ref<VolumeListing | null>(null);
const loading = ref(false);
const loadError = ref<string | null>(null);
const inUse = ref<boolean | null>(null);
const uploading = ref(false);
const uploadError = ref<string | null>(null);
const uploadNotice = ref<string | null>(null);
const pendingOverwrite = ref<File | null>(null);

let latestRequest = 0;
let retryTarget = '/';

const titleId = computed(() => `volume-browser-title-${props.volume}`);

const breadcrumbs = computed(() => {
  const segments = path.value.split('/').filter(Boolean);
  return segments.map((label, index) => ({
    label,
    path: `/${segments.slice(0, index + 1).join('/')}`,
  }));
});

const TYPE_LABEL_KEYS: Record<VolumeEntry['type'], string> = {
  file: 'containerComponents.volumeBrowser.typeFile',
  dir: 'containerComponents.volumeBrowser.typeDir',
  symlink: 'containerComponents.volumeBrowser.typeSymlink',
  other: 'containerComponents.volumeBrowser.typeOther',
};

function childPath(name: string): string {
  return path.value === '/' ? `/${name}` : `${path.value}/${name}`;
}

function typeLabel(entry: VolumeEntry): string {
  return t(TYPE_LABEL_KEYS[entry.type]);
}

function sizeLabel(entry: VolumeEntry): string {
  return entry.type === 'file' ? formatBytes(entry.size) : '—';
}

function modifiedLabel(entry: VolumeEntry): string {
  return entry.mtime ? new Date(entry.mtime).toLocaleString() : '—';
}

/** A listing entry the helper could not stat comes back as an empty "other" entry. */
function isUnreadable(entry: VolumeEntry): boolean {
  return entry.type === 'other' && entry.mode === 0 && entry.mtime === null;
}

function iconFor(entry: VolumeEntry): string {
  if (entry.type === 'dir') {
    return 'chevron-right';
  }
  if (entry.type === 'file') {
    return 'file-text';
  }
  return entry.type === 'symlink' ? 'external-link' : 'blocked';
}

function symlinkTooltip(entry: VolumeEntry): string {
  return t('containerComponents.volumeBrowser.symlinkTarget', { target: entry.target ?? '?' });
}

function downloadUrl(entry: VolumeEntry): string {
  return getVolumeDownloadUrl(
    props.volume,
    childPath(entry.name),
    entry.type === 'dir' ? 'tar' : 'raw',
    props.watcher,
  );
}

function downloadTooltip(entry: VolumeEntry): string {
  return t(
    entry.type === 'dir'
      ? 'containerComponents.volumeBrowser.downloadDir'
      : 'containerComponents.volumeBrowser.downloadFile',
    { name: entry.name },
  );
}

/** What an error means to the user, by `status:reason`; the status alone covers the rest. */
const REASON_KEYS: Record<string, string> = {
  '501:agent-watcher-unsupported': 'containerComponents.volumeBrowser.agentUnsupported',
  '501:not-containerized': 'containerComponents.volumeBrowser.notContainerized',
  '501:watcher-not-ready': 'containerComponents.volumeBrowser.notReady',
  '403:permission-denied': 'containerComponents.volumeBrowser.permissionDenied',
  '404:volume-not-found': 'containerComponents.volumeBrowser.volumeNotFound',
  '404:path-not-found': 'containerComponents.volumeBrowser.pathNotFound',
};
const STATUS_KEYS: Record<number, string> = {
  403: 'containerComponents.volumeBrowser.forbidden',
  429: 'containerComponents.volumeBrowser.rateLimited',
};
const FAILURE_KEYS = {
  load: 'containerComponents.volumeBrowser.failed',
  upload: 'containerComponents.volumeBrowser.uploadFailed',
};

function describeError(error: unknown, action: keyof typeof FAILURE_KEYS): string {
  if (error instanceof VolumeApiError) {
    if (error.status === 413) {
      const limit = readUploadLimit(error);
      return limit === undefined
        ? t('containerComponents.volumeBrowser.tooLargeUnknown')
        : t('containerComponents.volumeBrowser.tooLarge', { limit: formatBytes(limit) });
    }
    const key = REASON_KEYS[`${error.status}:${error.reason}`] ?? STATUS_KEYS[error.status];
    if (key) {
      return t(key);
    }
  }
  return t(FAILURE_KEYS[action], { message: errorMessage(error, '') });
}

async function load(target: string) {
  const request = ++latestRequest;
  retryTarget = target;
  loading.value = true;
  loadError.value = null;
  try {
    const result = await listVolumeFiles(props.volume, target, props.watcher);
    if (request !== latestRequest) {
      return;
    }
    listing.value = result;
    path.value = result.path;
    inUse.value = result.inUse;
  } catch (error) {
    if (request !== latestRequest) {
      return;
    }
    // The listing and path of the folder the user is in stay put, so a folder
    // that cannot be opened does not strand them.
    loadError.value = describeError(error, 'load');
  } finally {
    if (request === latestRequest) {
      loading.value = false;
    }
  }
}

async function sendUpload(file: File, overwrite: boolean) {
  uploading.value = true;
  uploadError.value = null;
  uploadNotice.value = null;
  pendingOverwrite.value = null;
  try {
    const result = await uploadVolumeFile(props.volume, childPath(file.name), file, {
      watcher: props.watcher,
      overwrite,
    });
    uploadNotice.value = t('containerComponents.volumeBrowser.uploaded', { name: file.name });
    inUse.value = result.inUse;
    await load(path.value);
  } catch (error) {
    if (error instanceof VolumeApiError && error.status === 409 && error.reason === 'exists') {
      pendingOverwrite.value = file;
    } else {
      uploadError.value = describeError(error, 'upload');
    }
  } finally {
    uploading.value = false;
  }
}

async function onFileSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  // Clearing the input lets the same file be chosen again after a failure.
  input.value = '';
  if (file) {
    await sendUpload(file, false);
  }
}

function confirmOverwrite() {
  const file = pendingOverwrite.value;
  if (file) {
    void sendUpload(file, true);
  }
}

onMounted(() => load('/'));
</script>

<template>
  <Teleport to="body">
    <div
      class="fixed inset-0 z-overlay bg-black/50 backdrop-blur-sm flex items-start justify-center pt-[8vh]"
      data-test="volume-browser"
      @pointerdown.self="emit('close')"
      @keydown.escape.stop.prevent="emit('close')">
      <div
        ref="dialogRef"
        tabindex="-1"
        class="relative w-full max-w-[var(--dd-layout-panel-width-lg)] mx-4 max-h-[80vh] flex flex-col dd-rounded-lg overflow-hidden outline-none"
        role="dialog"
        aria-modal="true"
        :aria-labelledby="titleId"
        :style="{
          backgroundColor: 'var(--dd-bg-card)',
          border: '1px solid var(--dd-border-strong)',
          boxShadow: 'var(--dd-shadow-modal)',
        }">
        <div
          class="px-5 pt-4 pb-3 flex items-center gap-2"
          :style="{ borderBottom: '1px solid var(--dd-border)' }">
          <AppIcon name="hard-drive" :size="12" class="dd-text-muted" />
          <h2 :id="titleId" class="text-xs-plus font-semibold dd-text truncate">
            {{ t('containerComponents.volumeBrowser.title', { name: volume }) }}
          </h2>
          <AppIconButton
            icon="xmark"
            size="sm"
            class="ml-auto"
            data-test="volume-browser-close"
            :tooltip="t('containerComponents.volumeBrowser.close')"
            :aria-label="t('containerComponents.volumeBrowser.close')"
            @click="emit('close')" />
        </div>

        <div class="px-5 pt-3 flex items-center gap-3">
          <nav
            class="flex items-center flex-wrap gap-1 text-xs font-mono min-w-0"
            data-test="volume-breadcrumb"
            :aria-label="t('containerComponents.volumeBrowser.pathLabel')">
            <AppButton
              size="xs"
              variant="text-secondary"
              data-test="volume-breadcrumb-root"
              :disabled="loading"
              @click="load('/')">
              {{ t('containerComponents.volumeBrowser.root') }}
            </AppButton>
            <template v-for="crumb in breadcrumbs" :key="crumb.path">
              <AppIcon name="chevron-right" :size="10" class="dd-text-muted" />
              <AppButton
                size="xs"
                variant="text-secondary"
                data-test="volume-breadcrumb-segment"
                :disabled="loading"
                @click="load(crumb.path)">
                {{ crumb.label }}
              </AppButton>
            </template>
          </nav>
          <input
            ref="fileInput"
            type="file"
            class="hidden"
            data-test="volume-upload-input"
            @change="onFileSelected" />
          <AppButton
            size="sm"
            variant="outlined"
            weight="semibold"
            class="ml-auto shrink-0"
            data-test="volume-upload-button"
            :disabled="uploading || listing === null"
            :title="t('containerComponents.volumeBrowser.uploadTooltip')"
            @click="fileInput?.click()">
            {{ t('containerComponents.volumeBrowser.upload') }}
          </AppButton>
        </div>

        <div class="px-5 pt-3 space-y-2" aria-live="polite">
          <p
            v-if="inUse === true"
            class="px-3 py-2 dd-rounded text-xs dd-bg-warning-muted dd-text-warning"
            data-test="volume-in-use">
            {{ t('containerComponents.volumeBrowser.inUse') }}
          </p>
          <p
            v-if="loadError"
            class="px-3 py-2 dd-rounded text-xs dd-bg-danger-muted dd-text-danger flex items-center gap-2"
            data-test="volume-load-error">
            <span class="min-w-0">{{ loadError }}</span>
            <AppButton
              size="xs"
              variant="text-danger"
              weight="semibold"
              class="ml-auto shrink-0"
              data-test="volume-retry"
              @click="load(retryTarget)">
              {{ t('containerComponents.volumeBrowser.retry') }}
            </AppButton>
          </p>
          <p
            v-if="uploadError"
            class="px-3 py-2 dd-rounded text-xs dd-bg-danger-muted dd-text-danger"
            data-test="volume-upload-error">
            {{ uploadError }}
          </p>
          <p
            v-if="uploading"
            class="px-3 py-2 dd-rounded text-xs dd-bg-elevated dd-text-muted"
            data-test="volume-uploading">
            {{ t('containerComponents.volumeBrowser.uploading') }}
          </p>
          <p
            v-if="uploadNotice"
            class="px-3 py-2 dd-rounded text-xs dd-bg-success-muted dd-text-success"
            data-test="volume-upload-notice">
            {{ uploadNotice }}
          </p>
          <div
            v-if="pendingOverwrite"
            class="px-3 py-2 dd-rounded text-xs dd-bg-warning-muted dd-text-warning flex items-center gap-2"
            role="alertdialog"
            data-test="volume-overwrite-confirm">
            <span class="min-w-0">
              <strong>{{ t('containerComponents.volumeBrowser.overwriteTitle') }}</strong>
              {{ t('containerComponents.volumeBrowser.overwriteMessage', { name: pendingOverwrite.name }) }}
            </span>
            <AppButton
              size="xs"
              variant="outlined"
              class="ml-auto shrink-0"
              data-test="volume-overwrite-cancel"
              @click="pendingOverwrite = null">
              {{ t('common.cancel') }}
            </AppButton>
            <AppButton
              size="xs"
              variant="warning"
              weight="semibold"
              class="shrink-0"
              data-test="volume-overwrite-accept"
              @click="confirmOverwrite">
              {{ t('containerComponents.volumeBrowser.overwrite') }}
            </AppButton>
          </div>
        </div>

        <div class="p-5 overflow-auto min-h-[120px]">
          <p v-if="loading && listing === null" class="text-xs dd-text-muted" data-test="volume-loading">
            {{ t('containerComponents.volumeBrowser.loading') }}
          </p>
          <template v-else-if="listing">
            <p
              v-if="listing.entries.length === 0"
              class="text-xs dd-text-muted italic"
              data-test="volume-empty">
              {{ t('containerComponents.volumeBrowser.empty') }}
            </p>
            <table v-else class="w-full text-xs" data-test="volume-entries">
              <thead>
                <tr class="dd-text-label dd-text-muted text-left">
                  <th class="pb-2 pr-3 font-semibold">{{ t('containerComponents.volumeBrowser.columnName') }}</th>
                  <th class="pb-2 pr-3 font-semibold">{{ t('containerComponents.volumeBrowser.columnType') }}</th>
                  <th class="pb-2 pr-3 font-semibold text-right">{{ t('containerComponents.volumeBrowser.columnSize') }}</th>
                  <th class="pb-2 pr-3 font-semibold">{{ t('containerComponents.volumeBrowser.columnModified') }}</th>
                  <th class="pb-2 w-8" />
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="entry in listing.entries"
                  :key="entry.name"
                  class="dd-text"
                  data-test="volume-entry">
                  <td class="py-1 pr-3 font-mono">
                    <button
                      v-if="entry.type === 'dir'"
                      type="button"
                      class="inline-flex items-center gap-1.5 cursor-pointer hover:underline text-left"
                      data-test="volume-open-dir"
                      @click="load(childPath(entry.name))">
                      <AppIcon :name="iconFor(entry)" :size="10" class="dd-text-muted" />
                      <span class="break-all">{{ entry.name }}</span>
                    </button>
                    <span
                      v-else
                      class="inline-flex items-center gap-1.5"
                      :class="{ 'dd-text-muted': entry.type !== 'file' }"
                      :title="entry.type === 'symlink' ? symlinkTooltip(entry) : undefined"
                      :data-test="entry.type === 'symlink' ? 'volume-symlink' : 'volume-file'">
                      <AppIcon :name="iconFor(entry)" :size="10" class="dd-text-muted" />
                      <span class="break-all">{{ entry.name }}</span>
                      <span v-if="isUnreadable(entry)" class="dd-text-warning" data-test="volume-unreadable">
                        {{ t('containerComponents.volumeBrowser.unreadable') }}
                      </span>
                    </span>
                  </td>
                  <td class="py-1 pr-3 dd-text-secondary">{{ typeLabel(entry) }}</td>
                  <td class="py-1 pr-3 text-right tabular-nums dd-text-secondary">{{ sizeLabel(entry) }}</td>
                  <td class="py-1 pr-3 dd-text-secondary whitespace-nowrap">{{ modifiedLabel(entry) }}</td>
                  <td class="py-1 text-right">
                    <AppIconButton
                      v-if="entry.type === 'file' || entry.type === 'dir'"
                      icon="cloud-download"
                      size="sm"
                      data-test="volume-download"
                      :href="downloadUrl(entry)"
                      :tooltip="downloadTooltip(entry)"
                      :aria-label="downloadTooltip(entry)" />
                  </td>
                </tr>
              </tbody>
            </table>
            <p
              v-if="listing.truncated"
              class="mt-3 text-2xs dd-text-muted"
              data-test="volume-truncated">
              {{ t('containerComponents.volumeBrowser.truncated', { count: listing.entries.length }) }}
            </p>
          </template>
        </div>
      </div>
    </div>
  </Teleport>
</template>
