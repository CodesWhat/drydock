import { computed, onScopeDispose, ref, watch } from 'vue';
import {
  getWatcherImages,
  saveWatcherImages,
  type WatcherImageChange,
  type WatcherImageEntry,
  type WatcherImageEntryInput,
  type WatcherImageProblem,
  WatcherImagesHttpError,
  type WatcherImagesOutcome,
} from '../services/watcher-images';

export interface ImageForm {
  mode: 'add' | 'edit';
  /** The name of the entry being edited. */
  original?: string;
  image: string;
  name: string;
  /** One `key=value` per line. */
  labels: string;
  /** The labels as written in the file, sent back as they were when the text is untouched. */
  initialLabels: string;
  rawLabels?: Record<string, unknown>;
  /** A `tag` block the form has no field for; it goes back unchanged. */
  tag?: unknown;
}

type FormErrorKey = 'imageRequired' | 'imageSpaces' | 'labelFormat';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function labelsText(labels: Record<string, unknown> | undefined) {
  return Object.entries(labels ?? {})
    .map(([key, value]) => `${key}=${String(value)}`)
    .join('\n');
}

function formFromEntry(entry: WatcherImageEntry): ImageForm {
  const raw = entry.raw;
  if (!isRecord(raw)) {
    return {
      mode: 'edit',
      original: entry.name,
      image: entry.image,
      name: '',
      labels: '',
      initialLabels: '',
    };
  }
  const rawLabels = isRecord(raw.labels) ? raw.labels : undefined;
  const text = labelsText(rawLabels);
  return {
    mode: 'edit',
    original: entry.name,
    image: typeof raw.image === 'string' ? raw.image : entry.image,
    name: typeof raw.name === 'string' ? raw.name : '',
    labels: text,
    initialLabels: text,
    rawLabels,
    tag: raw.tag,
  };
}

type Built = { entry: WatcherImageEntryInput } | { error: FormErrorKey };

/** `labels` is undefined when none were typed. */
function parseLabels(
  form: ImageForm,
): { labels?: Record<string, unknown> } | { error: FormErrorKey } {
  if (form.rawLabels && form.labels === form.initialLabels) return { labels: form.rawLabels };
  const labels: Record<string, unknown> = {};
  for (const line of form.labels.split('\n')) {
    const text = line.trim();
    if (text === '') continue;
    const at = text.indexOf('=');
    const key = at < 0 ? '' : text.slice(0, at).trim();
    if (key === '') return { error: 'labelFormat' };
    labels[key] = text.slice(at + 1).trim();
  }
  return Object.keys(labels).length > 0 ? { labels } : {};
}

function buildEntry(form: ImageForm): Built {
  const image = form.image.trim();
  if (image === '') return { error: 'imageRequired' };
  if (/\s/.test(image)) return { error: 'imageSpaces' };
  const parsed = parseLabels(form);
  if ('error' in parsed) return parsed;
  const { labels } = parsed;
  const name = form.name.trim();
  if (name === '' && labels === undefined && form.tag === undefined) return { entry: image };
  return {
    entry: {
      image,
      ...(name === '' ? {} : { name }),
      ...(labels === undefined ? {} : { labels: labels as Record<string, string> }),
      ...(form.tag === undefined ? {} : { tag: form.tag }),
    },
  };
}

export function useWatcherImages(watcherName: () => string) {
  const active = ref(false),
    loading = ref(false),
    saving = ref(false);
  const loaded = ref(false);
  const path = ref('');
  const entries = ref<WatcherImageEntry[]>([]);
  const revision = ref('');
  const writable = ref(false);
  const readOnlyReason = ref('');
  const fileErrors = ref<WatcherImageProblem[]>([]);
  const form = ref<ImageForm>();
  const formError = ref<FormErrorKey | ''>('');
  const pendingRemove = ref('');
  const errorKey = ref('');
  const result = ref<WatcherImagesOutcome>();
  const conflict = ref(false),
    needsReload = ref(false);
  let requestId = 0;

  function cancel() {
    requestId += 1;
    active.value = false;
    loading.value = false;
    saving.value = false;
    loaded.value = false;
    path.value = '';
    entries.value = [];
    revision.value = '';
    writable.value = false;
    readOnlyReason.value = '';
    fileErrors.value = [];
    form.value = undefined;
    formError.value = '';
    pendingRemove.value = '';
    errorKey.value = '';
    result.value = undefined;
    conflict.value = false;
    needsReload.value = false;
  }

  watch(watcherName, cancel, { flush: 'sync' });
  onScopeDispose(cancel);

  function failureKey(error: unknown, fallback: string) {
    if (error instanceof WatcherImagesHttpError) {
      if (error.status === 403 && error.reason === 'recovery-assurance') return 'recoveryAssurance';
      if (error.status === 401 || error.status === 403) return 'accessDenied';
      if (error.status === 404) return 'notFound';
      if (error.status === 501) return 'apiUnavailable';
      if (error.status === 429) return 'rateLimited';
    }
    return fallback;
  }

  async function open() {
    if (loading.value || saving.value) return;
    cancel();
    active.value = true;
    loading.value = true;
    const current = ++requestId;
    try {
      const snapshot = await getWatcherImages(watcherName());
      if (current !== requestId) return;
      loaded.value = true;
      path.value = snapshot.path;
      entries.value = snapshot.entries;
      revision.value = snapshot.revision ?? '';
      writable.value = snapshot.writable;
      readOnlyReason.value = snapshot.readOnlyReason ?? '';
      fileErrors.value = snapshot.errors ?? [];
    } catch (error) {
      if (current === requestId) errorKey.value = failureKey(error, 'loadFailed');
    } finally {
      if (current === requestId) loading.value = false;
    }
  }

  const canEdit = computed(
    () =>
      active.value &&
      writable.value &&
      !!revision.value &&
      !loading.value &&
      !saving.value &&
      !needsReload.value,
  );

  function startAdd() {
    if (!canEdit.value) return;
    pendingRemove.value = '';
    result.value = undefined;
    formError.value = '';
    form.value = { mode: 'add', image: '', name: '', labels: '', initialLabels: '' };
  }

  function startEdit(name: string) {
    const entry = entries.value.find((item) => item.name === name);
    if (!canEdit.value || !entry) return;
    pendingRemove.value = '';
    result.value = undefined;
    formError.value = '';
    form.value = formFromEntry(entry);
  }

  function cancelForm() {
    form.value = undefined;
    formError.value = '';
    result.value = undefined;
  }

  function askRemove(name: string) {
    if (!canEdit.value) return;
    form.value = undefined;
    result.value = undefined;
    pendingRemove.value = name;
  }

  function cancelRemove() {
    pendingRemove.value = '';
    result.value = undefined;
  }

  async function send(change: WatcherImageChange) {
    const current = requestId;
    saving.value = true;
    errorKey.value = '';
    result.value = undefined;
    try {
      const outcome = await saveWatcherImages(watcherName(), {
        revision: revision.value,
        changes: [change],
      });
      if (current !== requestId) return;
      result.value = outcome;
      if (outcome.saved) {
        form.value = undefined;
        pendingRemove.value = '';
        if (outcome.entries && outcome.revision) {
          entries.value = outcome.entries;
          revision.value = outcome.revision;
        } else {
          needsReload.value = true;
        }
      } else if (outcome.status === 409) {
        if (outcome.readOnlyReason) {
          writable.value = false;
          readOnlyReason.value = outcome.readOnlyReason;
        } else {
          conflict.value = true;
        }
        needsReload.value = true;
      }
    } catch (error) {
      if (current === requestId) {
        errorKey.value = failureKey(error, 'saveUncertain');
        needsReload.value = true;
      }
    } finally {
      if (current === requestId) saving.value = false;
    }
  }

  async function submitForm() {
    if (!form.value || !canEdit.value) return;
    const built = buildEntry(form.value);
    if ('error' in built) {
      formError.value = built.error;
      return;
    }
    formError.value = '';
    const { mode, original } = form.value;
    await send(
      mode === 'add'
        ? { operation: 'add', entry: built.entry }
        : { operation: 'set', name: original as string, entry: built.entry },
    );
  }

  async function confirmRemove() {
    if (!pendingRemove.value || !canEdit.value) return;
    await send({ operation: 'remove', name: pendingRemove.value });
  }

  const notApplied = computed(() => !!result.value?.saved && !result.value.applied);
  const problems = computed(() => (result.value?.saved ? [] : (result.value?.errors ?? [])));

  return {
    active,
    loading,
    saving,
    loaded,
    path,
    entries,
    writable,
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
  };
}
