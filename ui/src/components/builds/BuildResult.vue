<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useBuildRecreate } from '../../composables/useBuildRecreate';
import { writeToClipboard } from '../../composables/useClipboard';
import type { Build, BuildCapabilities } from '../../services/builds';
import { getAllContainers } from '../../services/container';
import { ROUTES } from '../../router/routes';
import { formatBytes } from '../../views/images/imagesViewHelpers';
import { imageParts, isActive } from '../../utils/build-display';
import { buildUsers } from '../../utils/build-users';
import type { ApiContainerInput } from '../../utils/container-mapper';
import AppButton from '../AppButton.vue';
import BuildPushForm from './BuildPushForm.vue';

const props = defineProps<{
  build: Build;
  registries: BuildCapabilities['registries'];
  canAct: boolean;
}>();
const emit = defineEmits<{ pushed: [] }>();
const { t } = useI18n();

const containers = ref<ApiContainerInput[]>([]);
const pushing = ref(false);
const copied = ref('');

const CONTAINER_EVENTS = [
  'dd:sse-connected',
  'dd:sse-container-added',
  'dd:sse-container-updated',
  'dd:sse-container-removed',
  'dd:sse-resync-required',
];
let loading = false;
let stale = false;

async function loadContainers() {
  if (loading) {
    stale = true;
    return;
  }
  loading = true;
  do {
    stale = false;
    containers.value = await getAllContainers().catch(() => containers.value);
    await reconcile();
  } while (stale);
  loading = false;
}

onMounted(() => {
  for (const event of CONTAINER_EVENTS) globalThis.addEventListener(event, loadContainers);
  void loadContainers();
});
onUnmounted(() => {
  for (const event of CONTAINER_EVENTS) globalThis.removeEventListener(event, loadContainers);
});

const users = computed(() => buildUsers(props.build, containers.value));
const usedByHeading = ref<HTMLElement>();
const {
  selected,
  chosen,
  eligibleIds,
  busy: recreating,
  error: recreateError,
  submitted,
  submittedId,
  outcome,
  ask,
  reconcile,
} = useBuildRecreate({
  build: () => props.build,
  users: () => users.value.same,
  canAct: () => props.canAct,
  sent: () => void nextTick().then(() => usedByHeading.value?.focus()),
});
/** Listed containers, then submitted ones that have left the list. */
const rows = computed(() => {
  const listed = users.value.same;
  // A result shows once: on the replacement when it's listed, else on the submitted container.
  const holders = new Map(
    submitted.value.map(({ containerId, newContainerId }) => [
      containerId,
      listed.some((user) => user.id === newContainerId) ? newContainerId : containerId,
    ]),
  );
  const present = listed.map((user) => {
    const request = submittedId(user.id);
    if (request && holders.get(request) === user.id) {
      return { ...user, key: request, listed: true, outcome: outcome(request) };
    }
    const key = holders.has(user.id) ? `${user.id}:original` : user.id;
    return { ...user, key, listed: true, outcome: undefined };
  });
  const gone = submitted.value
    .filter(({ containerId }) => !present.some((row) => row.key === containerId))
    .map(({ containerId, name }) => ({
      key: containerId,
      id: containerId,
      name,
      current: false,
      listed: false,
      outcome: outcome(containerId),
    }));
  return [...present, ...gone];
});
// Only these states have a message that carries the error inside it.
const hasErrorMessage = (state: string): state is 'failed' | 'rolledBack' =>
  state === 'failed' || state === 'rolledBack';
type Result = NonNullable<ReturnType<typeof outcome>>;
function outcomeLabel(name: string, { state, error }: Result) {
  if (state === 'dryRun') return t('buildsView.recreate.dryRun', { name });
  return error && hasErrorMessage(state)
    ? t(`buildsView.recreate.${state}With`, { error })
    : t(`buildsView.recreate.${state}`);
}
function outcomeError({ outcome }: (typeof rows.value)[number]) {
  return outcome && !hasErrorMessage(outcome.state) ? outcome.error : undefined;
}
const recreateReason = computed(() => {
  const { allowed, reason } = props.build.actions.recreate;
  return !allowed && users.value.same.some((user) => !user.current) ? reason : null;
});
const repository = computed(() => imageParts(props.build.tag).repository);
const lastPush = computed(() => props.build.pushes.at(-1));
const pushDisabled = computed(() => !props.canAct || !props.build.actions.push.allowed);
const shortId = computed(() => props.build.imageId?.slice(0, 19) ?? '');

async function copy(kind: string, text: string) {
  copied.value = (await writeToClipboard(text)) ? kind : '';
}

const link = (name: string) => ({ path: ROUTES.CONTAINERS, query: { q: name } });
</script>

<template>
  <div class="grid gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] items-start">
    <section class="min-w-0 dd-rounded dd-bg-card" data-test="used-by" :aria-label="t('buildsView.result.usedBy', { count: users.same.length })">
      <h2 ref="usedByHeading" tabindex="-1" class="px-4 py-3 text-sm font-semibold dd-text border-b dd-border">
        {{ users.same.length ? t('buildsView.result.usedBy', { count: users.same.length }) : t('buildsView.result.usedByNone', { tag: build.tag }) }}
      </h2>
      <ul>
        <li v-for="user in rows" :key="user.key" class="flex flex-wrap items-center justify-between gap-2 px-4 min-h-12 border-b dd-border text-xs">
          <span class="flex min-w-0 items-center gap-1">
            <label v-if="eligibleIds.has(user.id)" class="inline-flex shrink-0 min-h-11 min-w-11 md:min-h-8 md:min-w-8 items-center justify-center cursor-pointer">
              <input v-model="selected" type="checkbox" class="size-4" :value="user.id" :disabled="recreating"
                     :aria-label="t('buildsView.recreate.select', { name: user.name })" data-test="recreate-select" />
            </label>
            <RouterLink v-if="user.listed" class="min-w-0 break-all font-semibold dd-text-info" :to="link(user.name)">{{ user.name }}</RouterLink>
            <span v-else class="min-w-0 break-all font-semibold dd-text">{{ user.name }}</span>
          </span>
          <span class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <span class="min-w-0 break-words font-semibold empty:-me-3" role="status" data-test="recreate-state"
                  :class="{ 'dd-text-danger': user.outcome?.state === 'failed' || user.outcome?.state === 'rolledBack', 'dd-text-info': user.outcome?.state === 'running' }"><span v-if="user.outcome" data-test="recreate-label">{{ outcomeLabel(user.name, user.outcome) }}</span><span v-if="outcomeError(user)" class="block font-normal dd-text-muted" data-test="recreate-error">{{ outcomeError(user) }}</span></span>
            <span v-if="user.listed" class="font-semibold" :class="user.current ? 'dd-text-success' : 'dd-text-warning'">
              {{ t(user.current ? 'buildsView.result.current' : 'buildsView.result.older') }}
            </span>
          </span>
        </li>
      </ul>
      <p v-if="recreateReason" class="px-4 py-3 text-xs dd-text-muted" data-test="recreate-reason">{{ recreateReason }}</p>
      <p v-if="recreateError" role="alert" class="px-4 pt-3 text-xs break-words dd-text-danger">{{ recreateError }}</p>
      <div v-if="chosen.length" class="px-4 py-3">
        <AppButton variant="secondary" class="min-h-11 md:min-h-8" data-test="recreate" :disabled="recreating" @click="ask">
          {{ t('buildsView.recreate.button', chosen.length) }}
        </AppButton>
      </div>
      <template v-if="!users.same.length && users.other.length">
        <h3 class="px-4 pt-3 text-xs font-semibold dd-text-muted">{{ t('buildsView.result.otherTags', { repository }) }}</h3>
        <ul>
          <li v-for="user in users.other" :key="user.id" class="flex flex-wrap items-center justify-between gap-2 px-4 min-h-12 text-xs">
            <span class="dd-text">{{ user.name }} <span class="font-mono dd-text-muted">:{{ user.tag }}</span></span>
            <RouterLink class="inline-flex min-h-11 items-center font-semibold dd-text-info" :to="link(user.name)">{{ t('buildsView.result.open') }}</RouterLink>
          </li>
        </ul>
      </template>
    </section>

    <section class="dd-rounded dd-bg-card p-4 text-xs" data-test="image-panel" :aria-label="t('buildsView.result.image')">
      <h2 class="mb-2 text-sm font-semibold dd-text">{{ t('buildsView.result.image') }}</h2>
      <dl class="grid grid-cols-[7rem_minmax(0,1fr)] gap-y-3">
        <dt class="dd-text-muted">{{ t('buildsView.result.size') }}</dt>
        <dd class="dd-text">{{ build.imageSize === null ? t('buildsView.result.none') : formatBytes(build.imageSize) }}</dd>
        <dt class="dd-text-muted">{{ t('buildsView.result.id') }}</dt>
        <dd class="dd-text font-mono break-all">{{ shortId }}
          <AppButton size="none" variant="plain" weight="none" type="button" class="ms-2 min-h-11 md:min-h-0 font-sans font-semibold dd-text-info" data-test="copy-id" @click="copy('id', build.imageId ?? '')">{{ t(copied === 'id' ? 'buildsView.result.copied' : 'buildsView.result.copy') }}</AppButton>
        </dd>
        <dt class="dd-text-muted">{{ t('buildsView.result.base') }}</dt>
        <dd class="dd-text break-all">{{ build.bases.map((base) => base.reference).join(', ') || t('buildsView.result.none') }}</dd>
        <dt class="dd-text-muted">{{ t('buildsView.result.args') }}</dt>
        <dd class="dd-text break-all">{{ build.argNames.join(', ') || t('buildsView.result.none') }}</dd>
        <dt class="dd-text-muted">{{ t('buildsView.result.registry') }}</dt>
        <dd class="dd-text flex flex-col gap-1" data-test="push-state">
          <span v-if="!lastPush">{{ t('buildsView.result.notPushed') }}</span>
          <span v-else-if="isActive(lastPush.status)" role="status" class="dd-text-info break-all">{{ t('buildsView.push.pushing', { destination: lastPush.destination }) }}</span>
          <span v-else-if="lastPush.status === 'succeeded'" class="break-all">{{ t('buildsView.push.done', { destination: lastPush.destination }) }}</span>
          <span v-else role="alert" class="dd-text-danger break-all">{{ t('buildsView.push.failed', { destination: lastPush.destination, error: lastPush.error ?? '' }) }}</span>
          <span v-if="lastPush?.digest" class="font-mono break-all">
            <span class="sr-only">{{ t('buildsView.push.digest') }}</span>{{ lastPush.digest.slice(0, 19) }}
            <AppButton size="none" variant="plain" weight="none" type="button" class="ms-2 min-h-11 md:min-h-0 font-sans font-semibold dd-text-info" data-test="copy-digest" @click="copy('digest', lastPush.digest)">{{ t(copied === 'digest' ? 'buildsView.result.copied' : 'buildsView.result.copy') }}</AppButton>
          </span>
          <span v-if="!pushing">
            <AppButton size="none" variant="plain" weight="semibold" class="dd-text-info min-h-11 md:min-h-6" data-test="push-open" :disabled="pushDisabled" @click="pushing = true">{{ t('buildsView.result.push') }}</AppButton>
          </span>
          <span v-if="pushDisabled && build.actions.push.reason" class="dd-text-muted">{{ build.actions.push.reason }}</span>
        </dd>
      </dl>
      <BuildPushForm v-if="pushing" class="mt-3" :build="build" :registries="registries" @close="pushing = false" @pushed="pushing = false; emit('pushed')" />
    </section>
  </div>
</template>
