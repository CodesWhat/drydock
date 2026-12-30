<script setup lang="ts">
import { type ComponentPublicInstance, computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { useBuildDetail } from '../../composables/useBuildDetail';
import { useConfirmDialog } from '../../composables/useConfirmDialog';
import { useConnectivity } from '../../composables/useConnectivity';
import { useRebuild } from '../../composables/useRebuild';
import { ROUTES } from '../../router/routes';
import {
  type BuildCapabilities,
  type BuildSummary,
  cancelBuild,
  deleteBuild,
  getBuildCapabilities,
  listAllBuilds,
  tagBuild,
} from '../../services/builds';
import {
  dockerfileExcerpt,
  durationMs,
  errorTitle,
  exitCode,
  formatDuration,
  formatStarted,
  highlightLine,
  isActive,
  sourceLabel,
  stepProgress,
} from '../../utils/build-display';
import { buildSections, followedRow, rowContaining } from '../../utils/build-rows';
import { errorMessage } from '../../utils/error';
import AppButton from '../AppButton.vue';
import BuildLogPane from './BuildLogPane.vue';
import BuildRebuildForm from './BuildRebuildForm.vue';
import BuildResult from './BuildResult.vue';
import BuildStatusLabel from './BuildStatusLabel.vue';
import BuildSteps from './BuildSteps.vue';

const props = defineProps<{ id: string; compact?: boolean }>();
const route = useRoute();
const router = useRouter();
const { t, locale } = useI18n();
const confirm = useConfirmDialog();
const { isReadOnly } = useConnectivity();
const { build, lines, loading, error, missing, connected, now, lastOutputAt, running, reload } =
  useBuildDetail(props.id);
const capabilities = ref<BuildCapabilities>();
const history = ref<BuildSummary[]>([]);
const selected = ref('');
const follow = ref(true);
const matches = ref<Record<string, number>>({});
const actionError = ref('');
const actionBusy = ref(false);
const showRebuild = ref(route.query.rebuild === '1');
const allDockerfile = ref(false);
const stepOutput = ref<HTMLElement>();

function setStepOutput(element: Element | ComponentPublicInstance | null) {
  stepOutput.value = element instanceof HTMLElement ? element : undefined;
}

const {
  rebuild,
  busy: rebuilding,
  error: rebuildError,
} = useRebuild({
  started: ({ id }) => void router.push({ name: 'build-detail', params: { id } }),
  needsValues: () => {
    showRebuild.value = true;
  },
});

onMounted(async () => {
  await Promise.all([
    getBuildCapabilities()
      .then((result) => {
        capabilities.value = result;
      })
      .catch(() => undefined),
    listAllBuilds()
      .then((result) => {
        history.value = result;
      })
      .catch(() => undefined),
  ]);
});

const canAct = computed(
  () => !!capabilities.value?.enabled && connected.value && !isReadOnly.value,
);
const activeBuild = computed(() => !!build.value && isActive(build.value.status));
const sections = computed(() =>
  buildSections(
    build.value?.steps ?? [],
    build.value?.sourceType === 'git',
    t('buildsView.steps.final'),
  ),
);
const current = computed(() => {
  const row =
    rowContaining(sections.value, selected.value) ??
    sections.value.flatMap((section) => section.rows).find((entry) => entry.key === selected.value);
  if (follow.value || !row) return followedRow(sections.value);
  const step = row.steps.find((candidate) => candidate.id === selected.value);
  return step && row.kind === 'step' ? { ...row, key: step.id, steps: [step] } : row;
});
const failed = computed(() => build.value?.steps.find((step) => step.state === 'failed'));
const failureRange = computed(() => failed.value?.lines ?? build.value?.errorLines ?? null);
const failureCode = computed(() => exitCode(failed.value?.error ?? build.value?.error ?? null));
const failure = computed(() => {
  const detail = errorTitle(lines.value, failed.value, build.value?.error ?? null);
  if (detail) return detail;
  if (failureCode.value !== null) return t('buildsView.detail.exit', { code: failureCode.value });
  return failed.value?.error || build.value?.error || t('buildsView.status.failed');
});
const elapsed = computed(() =>
  formatDuration(
    durationMs(build.value?.startedAt ?? null, build.value?.finishedAt ?? null, now.value),
    activeBuild.value,
  ),
);
const status = computed(() => {
  const item = build.value;
  if (!item) return '';
  const progress = stepProgress(item.steps);
  if (item.status === 'running' && progress) return t('buildsView.status.progress', progress);
  if (item.status === 'succeeded') return t('buildsView.status.builtIn', { time: elapsed.value });
  if (item.status === 'failed') return t('buildsView.status.failedAfter', { time: elapsed.value });
  if (item.status === 'cancelled')
    return t('buildsView.status.cancelledAfter', { time: elapsed.value });
  return t(`buildsView.status.${item.status}`);
});
const baseChange = computed(() => build.value?.bases.find((base) => base.changed));
const previous = computed(() =>
  history.value.find(
    (entry) =>
      entry.id !== props.id &&
      entry.status === 'succeeded' &&
      entry.hostId === build.value?.hostId &&
      entry.tag === build.value?.tag &&
      Date.parse(entry.startedAt) < Date.parse(build.value.startedAt),
  ),
);
const excerpt = computed(() => {
  const dockerfile = build.value?.dockerfile;
  const range = failureRange.value;
  if (!dockerfile || !range) return [];
  if (!allDockerfile.value) return dockerfileExcerpt(dockerfile, range);
  return dockerfile.split('\n').map((text, index) => ({
    number: index + 1,
    text,
    failed: index + 1 >= range.start && index + 1 <= range.end,
  }));
});

function select(key: string) {
  follow.value = false;
  selected.value = key;
}

async function act(action: () => Promise<unknown>) {
  if (actionBusy.value) return;
  actionBusy.value = true;
  actionError.value = '';
  try {
    await action();
  } catch (failure) {
    actionError.value = errorMessage(failure);
  } finally {
    actionBusy.value = false;
  }
}

function cancel() {
  return act(async () => {
    await cancelBuild(props.id);
    await reload();
  });
}

function remove() {
  confirm.require({
    header: t('buildsView.detail.delete'),
    message: t('buildsView.detail.deleteBody', { host: build.value?.hostName }),
    severity: 'danger',
    acceptLabel: t('buildsView.detail.deleteConfirm'),
    rejectLabel: t('common.cancel'),
    accept: () =>
      act(async () => {
        await deleteBuild(props.id);
        await router.push(ROUTES.BUILDS);
      }),
  });
}

function replaceTag() {
  const tag = build.value?.tag;
  const imageId = build.value?.tagCurrentImageId;
  if (!tag || !imageId) return;
  confirm.require({
    header: t('buildsView.detail.replaceTitle', { tag }),
    message: t('buildsView.detail.conflict', { tag }),
    severity: 'warn',
    acceptLabel: t('buildsView.detail.replaceTag'),
    rejectLabel: t('common.cancel'),
    accept: () =>
      act(async () => {
        await tagBuild(props.id, imageId);
        await reload();
      }),
  });
}
</script>

<template>
  <section class="space-y-4 min-w-0" :class="compact && running ? 'pb-16' : ''">
    <RouterLink :to="ROUTES.BUILDS" class="inline-flex min-h-11 md:min-h-6 items-center text-sm font-medium dd-text-info">{{ t('buildsView.crumb') }}</RouterLink>
    <p v-if="loading" role="status" class="dd-text-muted">{{ t('buildsView.detail.loading') }}</p>
    <div v-else-if="missing || (!build && error)" class="flex flex-wrap items-center gap-3 dd-text-danger" role="alert">
      <span>{{ missing ? t('buildsView.detail.missing') : error }}</span>
      <AppButton size="sm" variant="outlined" @click="reload">{{ t('common.retry') }}</AppButton>
    </div>
    <template v-else-if="build">
      <div class="flex flex-wrap gap-3 justify-between">
        <div class="space-y-1 min-w-0">
          <h2 class="break-all text-xl font-semibold font-mono dd-text">{{ build.tag }}</h2>
          <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
            <BuildStatusLabel :status="build.status" :label="status" />
            <span v-if="activeBuild" class="dd-text-muted">{{ elapsed }}</span>
            <span v-if="activeBuild && previous" class="dd-text-muted">
              {{ t('buildsView.detail.lastTook', { time: formatDuration(durationMs(previous.startedAt, previous.finishedAt, now)) }) }}
            </span>
          </div>
          <p class="text-sm break-words dd-text-muted">
            {{ build.hostName }} · {{ t('buildsView.detail.by', {
              when: formatStarted(build.startedAt, locale, now, t('buildsView.list.justNow')), who: build.actor,
            }) }} · {{
              build.gitUrl ? (build.gitCommit ? t('buildsView.detail.commit', { source: sourceLabel(build.gitUrl), commit: build.gitCommit.slice(0, 12) }) : sourceLabel(build.gitUrl))
                : t('buildsView.detail.files', { count: build.files.length + 1 })
            }}
          </p>
        </div>
        <div class="flex flex-wrap items-start gap-2">
          <AppButton v-if="running && !compact" size="sm" variant="danger-subtle" :disabled="!canAct || !build.actions.cancel.allowed || actionBusy" @click="cancel">
            {{ t(activeBuild ? 'buildsView.detail.cancel' : 'buildsView.push.stop') }}
          </AppButton>
          <template v-else-if="!running">
            <AppButton v-if="build.actions.rebuild.allowed" size="sm" :variant="baseChange ? 'secondary' : 'outlined'"
                       :disabled="!canAct || rebuilding" @click="rebuild(id, build.tag)">{{ t('buildsView.detail.rebuild') }}</AppButton>
            <RouterLink v-if="canAct" :to="{ name: 'build-new', query: { from: id } }"
                        class="inline-flex min-h-11 md:min-h-8 items-center px-3 dd-rounded dd-border text-sm dd-text">
              {{ t('buildsView.detail.edit') }}
            </RouterLink>
            <AppButton v-if="build.actions.delete.allowed" size="sm" variant="text-danger" :disabled="!canAct || actionBusy" @click="remove">
              {{ t('buildsView.detail.delete') }}
            </AppButton>
          </template>
        </div>
      </div>
      <p v-if="actionError || rebuildError" class="dd-text-danger" role="alert">{{ actionError || rebuildError }}</p>
      <p v-if="!connected" class="dd-text-warning" role="status">{{ activeBuild ? t('buildsView.detail.lost', { host: build.hostName }) : error }}</p>
      <p v-else-if="build.status === 'cancelling'" class="dd-text-muted" role="status">{{ t('buildsView.detail.cancelSlow', { host: build.hostName }) }}</p>
      <p v-else-if="build.status === 'interrupted'" class="dd-text-warning">{{ t('buildsView.detail.interrupted') }}</p>
      <p v-else-if="activeBuild" class="dd-text-muted">{{ t('buildsView.detail.leaveNote') }}</p>

      <BuildRebuildForm v-if="showRebuild && canAct" :build="build" :busy="rebuilding" @submit="rebuild(id, build.tag, $event)" />

      <section v-if="build.status === 'failed'" class="dd-rounded dd-bg-card p-4 space-y-2" role="alert">
        <h3 class="font-semibold dd-text-danger break-words">{{ failure }}</h3>
        <p v-if="build.sourceType === 'git'" class="text-sm dd-text-muted">{{ t('buildsView.detail.gitFix') }}</p>
        <div v-if="excerpt.length" class="overflow-x-auto bg-[var(--dd-bg-code)] text-[var(--dd-log-text)] dd-rounded" dir="ltr">
          <pre class="my-2 text-xs"><code><span v-for="line in excerpt" :key="line.number" class="block px-3"
                :class="line.failed ? 'bg-[#552a31]' : ''"><span class="inline-block w-8 select-none tabular-nums text-[#b9c3d1]">{{ line.number }}</span><span
                v-for="(part, index) in highlightLine(line.text)" :key="index"
                :class="{ 'text-[#91c7fd]': part.kind === 'keyword', 'text-[#b9c3d1]': part.kind === 'comment' }">{{ part.text }}</span></span></code></pre>
        </div>
        <AppButton v-if="excerpt.length" size="sm" variant="outlined" @click="allDockerfile = !allDockerfile">
          {{ t(allDockerfile ? 'buildsView.detail.less' : 'buildsView.detail.whole') }}
        </AppButton>
      </section>

      <section v-if="baseChange" class="dd-rounded dd-bg-card p-4 space-y-1">
        <h3 class="font-semibold dd-text-warning">{{ t('buildsView.result.baseTitle', { reference: baseChange.reference }) }}</h3>
        <p v-if="baseChange.checkedAt" class="text-sm dd-text-muted">
          {{ t('buildsView.result.baseBody', { when: formatStarted(baseChange.checkedAt, locale, now, t('buildsView.list.justNow')) }) }}
        </p>
      </section>
      <div v-if="build.tagState === 'conflict'" class="flex flex-wrap items-center gap-2 dd-rounded dd-bg-card p-4">
        <span class="dd-text-warning">{{ t('buildsView.detail.conflict', { tag: build.tag }) }}</span>
        <AppButton size="sm" variant="outlined" :disabled="!canAct || !build.actions.tag.allowed || actionBusy" @click="replaceTag">
          {{ t('buildsView.detail.replaceTag') }}
        </AppButton>
      </div>

      <div class="grid min-w-0 gap-3" :class="compact ? '' : 'md:grid-cols-[minmax(0,17rem)_minmax(0,1fr)]'">
        <BuildSteps v-if="sections.length" :sections="sections" :selected="current?.key ?? ''" :now="now"
                    :finished="!activeBuild" :matches="matches" :accordion="compact"
                    :class="compact ? '' : 'md:max-h-[min(55vh,32rem)] overflow-y-auto'" @select="select">
          <template #output><div :ref="setStepOutput" /></template>
        </BuildSteps>
        <Teleport :to="stepOutput ?? 'body'" :disabled="!compact || !stepOutput">
          <BuildLogPane :build-id="id" :lines="lines" :sections="sections" :row="current" v-model:follow="follow" :running="running"
                        :connected="connected" :failed="build.status === 'failed'" :silent-for="now - lastOutputAt"
                        :compact="compact" :class="compact ? '' : 'h-[min(55vh,32rem)]'" @select="select" @matches="matches = $event" />
        </Teleport>
      </div>

      <BuildResult v-if="build.status === 'succeeded'" :build="build" :registries="capabilities?.registries ?? []"
                   :can-act="canAct" @pushed="reload" />
      <div v-if="compact && running" class="fixed bottom-0 inset-x-0 z-20 dd-border dd-bg-card p-3">
        <AppButton size="sm" variant="outlined" class="w-full" :disabled="!canAct || !build.actions.cancel.allowed || actionBusy" @click="cancel">
          {{ t(activeBuild ? 'buildsView.detail.cancel' : 'buildsView.push.stop') }}
        </AppButton>
      </div>
    </template>
  </section>
</template>
