<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { onBeforeRouteLeave, RouterLink, useRoute, useRouter } from 'vue-router';
import { useBuildList } from '../../composables/useBuildList';
import { writeToClipboard } from '../../composables/useClipboard';
import { useConfirmDialog } from '../../composables/useConfirmDialog';
import {
  type Build,
  BuildApiError,
  type BuildCapabilities,
  type CreateBuildRequest,
  createBuild,
  getBuild,
} from '../../services/builds';
import { getAllContainers } from '../../services/container';
import { getImages, type ImageInventoryItem } from '../../services/images';
import {
  imageParts,
  isActive,
  isValidImageName,
  missingArgNames,
  secretMount,
  unusedSecretIds,
} from '../../utils/build-display';
import { buildUsers } from '../../utils/build-users';
import type { ApiContainerInput } from '../../utils/container-mapper';
import { downloadTextFile } from '../../utils/download-text';
import { errorMessage } from '../../utils/error';
import { formatBytes } from '../../views/images/imagesViewHelpers';
import AppButton from '../AppButton.vue';
import BuildSourceEditor from './BuildSourceEditor.vue';

const props = defineProps<{ capabilities: BuildCapabilities }>();
const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const confirm = useConfirmDialog();
const { builds, refresh: refreshBuilds } = useBuildList();

const DEFAULT_SOURCE = 'FROM alpine:3.24\n\nCMD ["sh"]\n';
const FIELD =
  'w-full min-w-0 min-h-11 md:min-h-8 dd-rounded dd-border dd-bg px-3 text-base md:text-sm dd-text';
const LABEL = 'grid gap-1 text-sm font-medium dd-text';

const fields = reactive({
  source: 'dockerfile' as 'dockerfile' | 'git',
  dockerfile: DEFAULT_SOURCE,
  url: '',
  gitRef: '',
  subdirectory: '',
  dockerfilePath: '',
  gitUser: '',
  gitPassword: '',
  tag: '',
  hostId: props.capabilities.hosts.find((host) => host.supported)?.id ?? '',
  target: '',
  pull: true,
  noCache: false,
  rememberArgs: false,
});
interface Entry {
  key: number;
  name: string;
  value: string;
}
interface FileEntry {
  key: number;
  path: string;
  content: string;
}

const args = ref<Entry[]>([]);
const secrets = ref<Entry[]>([]);
const files = ref<FileEntry[]>([]);
const options = ref(false);
const fileKey = ref(0);
const error = ref('');
const downloadFailed = ref(false);
const loadingDraft = ref(!!route.query.from);
const submitting = ref(false);
const snapshot = ref('');
const images = ref<ImageInventoryItem[]>([]);
const containers = ref<ApiContainerInput[]>([]);
const conflict = ref<{ imageId: string; names: string[] }>();
let nextKey = 1;
let leavingApproved = false;

const host = computed(() =>
  props.capabilities.hosts.find((candidate) => fields.hostId === candidate.id),
);
const editorFile = computed(() => files.value.find((file) => file.key === fileKey.value));
const activeBuilds = computed(() => builds.value.filter((build) => isActive(build.status)));
const hostBusy = computed(() => activeBuilds.value.find((build) => build.hostId === fields.hostId));
const blocked = computed(() => !!hostBusy.value || activeBuilds.value.length >= 2);
const canonical = (reference: string) => {
  const item = imageParts(reference);
  return `${item.repository}:${item.tag}`;
};
const existingImage = computed(() =>
  images.value.find(
    (image) =>
      !image.agent &&
      image.watcher === host.value?.name &&
      image.repoTags.some((ref) => canonical(ref) === canonical(fields.tag.trim())),
  ),
);
const users = computed(() =>
  buildUsers(
    {
      tag: fields.tag.trim(),
      hostName: host.value?.name,
      imageId: existingImage.value?.id,
    } as Build,
    containers.value,
  ),
);
const replacement = computed(
  () =>
    conflict.value ??
    (existingImage.value
      ? { imageId: existingImage.value.id, names: users.value.same.map((user) => user.name) }
      : undefined),
);
const unmappedArgs = computed(() =>
  fields.source === 'dockerfile'
    ? missingArgNames(
        fields.dockerfile,
        args.value.map((entry) => entry.name),
      )
    : [],
);
const unmappedSecrets = computed(() =>
  fields.source === 'dockerfile'
    ? unusedSecretIds(
        fields.dockerfile,
        secrets.value.map((entry) => entry.name),
      )
    : [],
);
const totalBytes = computed(() => {
  const encoder = new TextEncoder();
  return [fields.dockerfile, ...files.value.map((file) => file.content)].reduce(
    (bytes, part) => bytes + encoder.encode(part).length,
    0,
  );
});
const dirty = computed(
  () => snapshot.value !== JSON.stringify([fields, args.value, secrets.value, files.value]),
);

watch(
  () => [fields.hostId, fields.tag],
  () => {
    conflict.value = undefined;
  },
);
watch(
  () => fields.source,
  () => {
    if (fields.source === 'git' && !host.value?.git.supported) {
      fields.hostId =
        props.capabilities.hosts.find((candidate) => candidate.git.supported)?.id ?? '';
    }
  },
);

async function loadDraft(id: string) {
  const build = await getBuild(id);
  Object.assign(fields, {
    hostId: build.hostId,
    source: build.sourceType,
    dockerfile: build.dockerfile ?? DEFAULT_SOURCE,
    url: build.gitUrl ?? '',
    gitRef: build.gitRef ?? '',
    subdirectory: build.gitSubdirectory ?? '',
    dockerfilePath: build.dockerfilePath ?? '',
    tag: build.tag,
    target: build.target ?? '',
    noCache: build.noCache,
    pull: build.pull,
    rememberArgs: build.rememberArgs,
  });
  files.value = build.files.map((file) => ({ ...file, key: nextKey++ }));
  args.value = build.argNames.map((name) => ({ key: nextKey++, name, value: '' }));
  secrets.value = build.secretNames.map((name) => ({ key: nextKey++, name, value: '' }));
  options.value = Boolean(args.value.length || secrets.value.length || build.target);
}

function leavePage(event: BeforeUnloadEvent) {
  if (dirty.value && !leavingApproved) {
    event.preventDefault();
    event.returnValue = '';
  }
}

onMounted(async () => {
  window.addEventListener('beforeunload', leavePage);
  const id = route.query.from;
  try {
    if (typeof id === 'string' && id) await loadDraft(id);
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    snapshot.value = JSON.stringify([fields, args.value, secrets.value, files.value]);
    loadingDraft.value = false;
  }
  void getImages()
    .then((result) => {
      images.value = result.images;
    })
    .catch(() => undefined);
  void getAllContainers()
    .then((result) => {
      containers.value = result;
    })
    .catch(() => undefined);
});

onUnmounted(() => window.removeEventListener('beforeunload', leavePage));
onBeforeRouteLeave(() => {
  if (leavingApproved || !dirty.value) return true;
  return new Promise<boolean>((resolve) => {
    // The dialog can also be closed by Escape or a click outside it.
    const stop = watch(confirm.visible, (visible) => {
      if (!visible) finish(false);
    });
    function finish(leave: boolean) {
      stop();
      resolve(leave);
    }
    confirm.require({
      header: t('buildsView.composer.leaveTitle'),
      message: t('buildsView.composer.leaveBody'),
      severity: 'warn',
      acceptLabel: t('buildsView.composer.leave'),
      rejectLabel: t('common.cancel'),
      accept: () => finish(true),
      reject: () => finish(false),
    });
  });
});

function newFile() {
  const key = nextKey++;
  files.value.push({ key, path: '', content: '' });
  fileKey.value = key;
}

function removeFile(key: number) {
  files.value = files.value.filter((file) => file.key !== key);
  fileKey.value = 0;
}

function download() {
  const current = editorFile.value;
  downloadFailed.value = !downloadTextFile(
    current?.path.split('/').at(-1) || 'Dockerfile',
    current?.content ?? fields.dockerfile,
  );
}

function validateFiles() {
  const paths = ['dockerfile', ...files.value.map((file) => file.path.toLowerCase())];
  return paths.every((path, index) => {
    const segments = path.split('/');
    return (
      segments.every((part) => part && part !== '.' && part !== '..') &&
      !/[\\:?#]/.test(path) &&
      new TextEncoder().encode(path).length <= 100 &&
      paths.every((other, at) => at === index || (other !== path && !other.startsWith(`${path}/`)))
    );
  });
}

function validation() {
  if (!host.value?.supported || (fields.source === 'git' && !host.value.git.supported))
    return 'errorHost';
  if (!isValidImageName(fields.tag.trim())) return 'errorName';
  if (fields.source === 'dockerfile') {
    if (!fields.dockerfile.trim()) return 'errorDockerfile';
    if (!validateFiles()) return 'errorPath';
    if (
      totalBytes.value > 200 * 1024 ||
      new TextEncoder().encode(fields.dockerfile).length > 128 * 1024
    )
      return 'errorSize';
  } else {
    const parsed = URL.canParse(fields.url.trim()) ? new URL(fields.url.trim()) : null;
    if (
      parsed?.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      !parsed.pathname.endsWith('.git') ||
      /[\\?#\s]/.test(fields.url.trim())
    )
      return 'errorUrl';
  }
  const argNames = args.value.map((entry) => entry.name);
  if (
    argNames.some((name) => !/^[A-Za-z_]\w*$/.test(name)) ||
    new Set(argNames).size !== argNames.length
  )
    return 'errorArgs';
  const secretNames = secrets.value.map((entry) => entry.name);
  if (
    secrets.value.some(
      ({ name, value }) => !/^[\w.-]+$/.test(name) || name.startsWith('GIT_AUTH_') || !value,
    ) ||
    new Set(secretNames).size !== secretNames.length ||
    (secrets.value.length && !host.value.secrets.supported)
  )
    return 'errorSecrets';
  return '';
}

function request() {
  const body: CreateBuildRequest = {
    hostId: fields.hostId,
    source:
      fields.source === 'dockerfile'
        ? {
            type: 'dockerfile',
            dockerfile: fields.dockerfile,
            files: files.value.map(({ path, content }) => ({ path, content })),
          }
        : {
            type: 'git',
            url: fields.url.trim(),
            ref: fields.gitRef || undefined,
            subdirectory: fields.subdirectory || undefined,
            dockerfilePath: fields.dockerfilePath || undefined,
          },
    tag: fields.tag.trim(),
    target: fields.target || undefined,
    buildArgs: Object.fromEntries(args.value.map(({ name, value }) => [name, value])),
    rememberArgs: fields.rememberArgs,
    pull: fields.pull,
    noCache: fields.noCache,
  };
  if (replacement.value) body.replace = { imageId: replacement.value.imageId };
  if (secrets.value.length)
    body.secrets = secrets.value.map(({ name, value }) => ({ id: name, value }));
  if (fields.source === 'git' && fields.gitPassword) {
    body.gitAuth = { username: fields.gitUser || undefined, password: fields.gitPassword };
  }
  return body;
}

async function submit() {
  if (submitting.value || blocked.value) return;
  const invalid = validation();
  error.value = invalid ? t(`buildsView.composer.${invalid}`) : '';
  if (invalid) return;
  submitting.value = true;
  try {
    const build = await createBuild(request());
    leavingApproved = true;
    fields.gitPassword = '';
    secrets.value = [];
    await router.push({ name: 'build-detail', params: { id: build.id } });
  } catch (failure) {
    if (failure instanceof BuildApiError && failure.code === 'image-tag-exists') {
      const names =
        (failure.details.containers as { name: string }[] | undefined)?.map((user) => user.name) ??
        [];
      conflict.value = { imageId: String(failure.details.imageId), names };
    } else {
      error.value = errorMessage(failure);
      if (failure instanceof BuildApiError && failure.code === 'image-build-busy')
        void refreshBuilds();
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <section class="max-w-6xl">
    <h2 class="mb-4 text-xl font-semibold dd-text">{{ t('buildsView.composer.title') }}</h2>
    <p v-if="loadingDraft" class="dd-text-muted" role="status">{{ t('buildsView.detail.loading') }}</p>
    <form v-else class="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1.6fr)_minmax(16rem,1fr)]" @submit.prevent="submit" novalidate>
      <div class="space-y-3 min-w-0">
        <fieldset class="flex flex-wrap gap-2 dd-rounded dd-bg-card p-3">
          <legend class="sr-only">{{ t('buildsView.composer.source') }}</legend>
          <AppButton v-for="source in (['dockerfile', 'git'] as const)" :key="source" type="button" size="sm"
                     :variant="source === fields.source ? 'info-subtle' : 'outlined'" :aria-pressed="source === fields.source" @click="fields.source = source">
            {{ t(`buildsView.composer.${source}`) }}
          </AppButton>
        </fieldset>

        <div v-if="fields.source === 'dockerfile'" class="dd-rounded build-editor min-w-0">
          <div class="flex flex-wrap items-center gap-1 px-3 pt-2">
            <AppButton size="sm" :variant="fileKey === 0 ? 'info-subtle' : 'outlined'" :aria-pressed="fileKey === 0" @click="fileKey = 0; downloadFailed = false">{{ t('buildsView.composer.dockerfile') }}</AppButton>
            <AppButton v-for="file in files" :key="file.key" size="sm" :variant="fileKey === file.key ? 'info-subtle' : 'outlined'"
                       :aria-pressed="fileKey === file.key" class="max-w-44 truncate" @click="fileKey = file.key; downloadFailed = false">
              {{ file.path || t('buildsView.composer.untitled') }}
            </AppButton>
            <AppButton size="sm" variant="plain" :disabled="files.length >= 20" @click="newFile">{{ t('buildsView.composer.addFile') }}</AppButton>
            <AppButton size="sm" variant="plain" class="ms-auto" :disabled="!(editorFile?.content ?? fields.dockerfile).trim()" @click="download">{{ t('buildsView.composer.download') }}</AppButton>
          </div>
          <div v-if="editorFile" class="px-3 pt-3 flex flex-wrap items-end gap-2">
            <label class="grid min-w-0 flex-1 gap-1 text-xs">
              {{ t('buildsView.composer.filePath') }}
              <input v-model="editorFile.path" :class="FIELD" spellcheck="false" placeholder="scripts/setup.sh" />
            </label>
            <AppButton size="sm" variant="danger-subtle" :aria-label="t('buildsView.composer.remove', { name: editorFile.path })" @click="removeFile(editorFile.key)">
              {{ t('buildsView.composer.removeAction') }}
            </AppButton>
          </div>
          <div class="p-3">
            <BuildSourceEditor v-if="editorFile" :key="editorFile.key" v-model="editorFile.content"
                               :label="t('buildsView.composer.editor', { name: editorFile.path || t('buildsView.composer.untitled') })"
                               @input="downloadFailed = false" />
            <BuildSourceEditor v-else id="new-dockerfile" v-model="fields.dockerfile" :label="t('buildsView.composer.dockerfile')"
                               dockerfile @input="downloadFailed = false" />
            <p v-if="downloadFailed" role="alert" class="text-sm text-[#f5aab1]">{{ t('composeTemplates.downloadFailed') }}</p>
            <p class="text-xs">{{ t('buildsView.composer.fileCount', { count: files.length + 1, size: formatBytes(totalBytes) }) }}</p>
          </div>
        </div>

        <div v-else class="dd-rounded dd-bg-card p-4 space-y-3">
          <label :class="LABEL">{{ t('buildsView.composer.url') }}
            <input v-model="fields.url" type="url" :class="FIELD" placeholder="https://example.com/project.git" autocomplete="off" />
            <span class="text-xs font-normal dd-text-muted">{{ t('buildsView.composer.urlHint') }}</span>
          </label>
          <label :class="LABEL">{{ t('buildsView.composer.ref') }}<input v-model="fields.gitRef" :class="FIELD" /></label>
          <label :class="LABEL">{{ t('buildsView.composer.folder') }}<input v-model="fields.subdirectory" :class="FIELD" /></label>
          <label :class="LABEL">{{ t('buildsView.composer.dockerfilePath') }}<input v-model="fields.dockerfilePath" :class="FIELD" placeholder="Dockerfile" /></label>
          <label :class="LABEL">{{ t('buildsView.composer.gitUser') }}<input v-model="fields.gitUser" :class="FIELD" autocomplete="off" /></label>
          <label :class="LABEL">{{ t('buildsView.composer.gitPassword') }}<input v-model="fields.gitPassword" :class="FIELD" type="password" autocomplete="new-password" /></label>
          <p class="text-xs dd-text-muted">{{ t('buildsView.composer.once') }}</p>
        </div>
      </div>

      <div class="space-y-3 min-w-0">
        <div class="dd-rounded dd-bg-card p-4 space-y-3">
          <label :class="LABEL">{{ t('buildsView.composer.imageName') }}
            <input v-model="fields.tag" :class="FIELD" placeholder="homelab/backup:3" spellcheck="false" autocomplete="off" />
          </label>
          <label :class="LABEL">{{ t('buildsView.composer.buildOn') }}
            <select v-model="fields.hostId" :class="FIELD">
              <option value="" disabled>{{ t('buildsView.composer.errorHost') }}</option>
              <option v-for="item in capabilities.hosts" :key="item.id" :value="item.id"
                      :disabled="!item.supported || (fields.source === 'git' && !item.git.supported)">
                {{ item.agent ? `${item.name} (${item.agent})` : item.name }}{{ item.reason ? ` · ${item.reason}` : '' }}
              </option>
            </select>
          </label>
          <p v-if="!capabilities.hosts.some((item) => item.supported)" class="text-sm dd-text-warning">{{ t('buildsView.composer.noHosts') }}</p>
          <p v-if="replacement" class="text-sm dd-text-warning">
            {{ t('buildsView.composer.replaces', { tag: fields.tag }) }}
            <span v-if="replacement.names.length" class="block">{{ t('buildsView.composer.usedBy', { names: replacement.names.join(', ') }) }}</span>
          </p>
          <p v-else-if="fields.tag && users.other.length" class="text-sm dd-text-muted">
            {{ t('buildsView.composer.newTag', { names: users.other.map((user) => user.name).join(', '), tag: users.other[0].tag }) }}
          </p>
          <p v-if="hostBusy" class="text-sm dd-text-warning" role="status">
            {{ t('buildsView.composer.busy', { host: hostBusy.hostName, tag: hostBusy.tag }) }}
            <RouterLink :to="{ name: 'build-detail', params: { id: hostBusy.id } }" class="ms-1 underline">{{ t('buildsView.composer.view') }}</RouterLink>
          </p>
          <p v-else-if="blocked" class="text-sm dd-text-warning" role="status">{{ t('buildsView.composer.busyAll') }}</p>
        </div>

        <details :open="options || undefined" class="dd-rounded dd-bg-card p-4">
          <summary class="cursor-pointer text-sm font-semibold dd-text">{{ t('buildsView.composer.options') }}</summary>
          <div class="mt-3 space-y-4">
            <label :class="LABEL">{{ t('buildsView.composer.target') }}<input v-model="fields.target" :class="FIELD" /></label>
            <label class="flex items-center gap-2 text-sm dd-text"><input v-model="fields.pull" type="checkbox" />{{ t('buildsView.composer.pull') }}</label>
            <label class="flex items-center gap-2 text-sm dd-text"><input v-model="fields.noCache" type="checkbox" />{{ t('buildsView.composer.noCache') }}</label>
            <fieldset class="space-y-2">
              <legend class="text-sm font-semibold dd-text">{{ t('buildsView.composer.args') }}</legend>
              <p class="text-xs dd-text-muted">{{ t('buildsView.composer.argsHint') }}</p>
              <div v-for="row in args" :key="row.key" class="space-y-1">
                <div class="flex flex-wrap gap-1">
                  <input v-model="row.name" :class="[FIELD, 'flex-1 basis-24']" :aria-label="t('buildsView.composer.argName')" :placeholder="t('buildsView.composer.argName')" />
                  <input v-model="row.value" :class="[FIELD, 'flex-1 basis-24']" :aria-label="t('buildsView.composer.argValue')" :placeholder="t('buildsView.composer.argValue')" />
                  <AppButton size="sm" variant="outlined" :aria-label="t('buildsView.composer.removeRow', { name: row.name })" @click="args = args.filter((entry) => entry.key !== row.key)">{{ t('buildsView.composer.removeAction') }}</AppButton>
                </div>
                <p v-if="unmappedArgs.includes(row.name)" class="text-xs dd-text-warning">{{ t('buildsView.composer.noArg', { name: row.name }) }}</p>
              </div>
              <AppButton size="sm" variant="outlined" :disabled="args.length >= 50" @click="args.push({ key: nextKey++, name: '', value: '' })">{{ t('buildsView.composer.addArg') }}</AppButton>
              <label v-if="args.length" class="flex items-center gap-2 text-sm dd-text"><input v-model="fields.rememberArgs" type="checkbox" />{{ t('buildsView.composer.remember') }}</label>
            </fieldset>
            <fieldset v-if="host?.secrets.supported || secrets.length" class="space-y-2">
              <legend class="text-sm font-semibold dd-text">{{ t('buildsView.composer.secrets') }}</legend>
              <p class="text-xs dd-text-muted">{{ t('buildsView.composer.once') }}</p>
              <p v-if="!host?.secrets.supported" class="text-xs dd-text-warning">{{ host?.secrets.reason }}</p>
              <div v-for="row in secrets" :key="row.key" class="space-y-1">
                <div class="flex flex-wrap gap-1">
                  <input v-model="row.name" :class="[FIELD, 'flex-1 basis-24']" :aria-label="t('buildsView.composer.secretName')" :placeholder="t('buildsView.composer.secretName')" />
                  <input v-model="row.value" type="password" autocomplete="new-password" :class="[FIELD, 'flex-1 basis-24']" :aria-label="t('buildsView.composer.secretValue')" :placeholder="t('buildsView.composer.secretValue')" />
                  <AppButton size="sm" variant="outlined" :aria-label="t('buildsView.composer.removeRow', { name: row.name })" @click="secrets = secrets.filter((entry) => entry.key !== row.key)">{{ t('buildsView.composer.removeAction') }}</AppButton>
                </div>
                <div v-if="unmappedSecrets.includes(row.name)" class="flex flex-wrap items-center gap-2 text-xs dd-text-warning">
                  {{ t('buildsView.composer.noMount', { name: row.name }) }}
                  <AppButton size="sm" variant="outlined" @click="writeToClipboard(secretMount(row.name))">{{ t('buildsView.composer.copyMount') }}</AppButton>
                </div>
              </div>
              <AppButton v-if="host?.secrets.supported" size="sm" variant="outlined" :disabled="secrets.length >= 10"
                         @click="secrets.push({ key: nextKey++, name: '', value: '' })">{{ t('buildsView.composer.addSecret') }}</AppButton>
            </fieldset>
          </div>
        </details>

        <div class="sticky bottom-0 z-10 dd-bg p-2 lg:static lg:p-0">
          <p v-if="error" role="alert" class="mb-2 text-sm dd-text-danger">{{ error }}</p>
          <AppButton type="submit" size="sm" variant="secondary" class="w-full"
                     :disabled="submitting || blocked || !host?.supported">
            {{ t(submitting ? 'buildsView.composer.starting' : replacement ? 'buildsView.composer.buildReplace' : 'buildsView.composer.build') }}
          </AppButton>
        </div>
      </div>
    </form>
  </section>
</template>

<style scoped>
.build-editor { background: var(--dd-bg-code); color: var(--dd-log-text); }
</style>
