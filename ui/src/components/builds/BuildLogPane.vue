<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { writeToClipboard } from '../../composables/useClipboard';
import { buildLogFileUrl, type BuildLogLine } from '../../services/builds';
import type { AppLogEntry } from '../../types/log-entry';
import { findMatches, formatDuration } from '../../utils/build-display';
import { rowContaining, type StepRow, type StepSection } from '../../utils/build-rows';
import AppButton from '../AppButton.vue';
import AppIconButton from '../AppIconButton.vue';
import AppLogViewer from '../AppLogViewer.vue';

const props = defineProps<{
  buildId: string;
  lines: BuildLogLine[];
  sections: StepSection[];
  row: StepRow | undefined;
  follow: boolean;
  running: boolean;
  connected: boolean;
  failed: boolean;
  /** Milliseconds since the last output, while running. */
  silentFor: number;
  /** Phone: only the output, with a button to open it full screen. */
  compact?: boolean;
}>();
const emit = defineEmits<{
  'update:follow': [follow: boolean];
  select: [key: string];
  matches: [byStep: Record<string, number>];
}>();

const SILENT_AFTER_MS = 30_000;
const { t } = useI18n();

const scope = ref<'step' | 'all'>('step');
const query = ref('');
const index = ref(0);
const wrap = ref(true);
const full = ref(false);
const copied = ref('');
const viewer = useTemplateRef('viewer');
const seenWhenPaused = ref(0);

const stepIds = computed(() => new Set(props.row?.steps.map((step) => step.id)));
const shown = computed(() =>
  scope.value === 'all' || !props.row
    ? props.lines
    : props.lines.filter((line) => line.step && stepIds.value.has(line.step)),
);

function toEntry(line: BuildLogLine): AppLogEntry {
  const text = line.omitted ? t('buildsView.log.omitted', { count: line.omitted }) : line.text;
  return {
    id: line.seq,
    timestamp: '',
    line: text,
    plainLine: text,
    ansiSegments: [{ text, color: null, bold: false, dim: false }],
    json: null,
    level: line.omitted ? 'omitted' : null,
  };
}
const entries = computed(() => shown.value.map(toEntry));

function entryClass(entry: AppLogEntry): string {
  if (entry.level === 'omitted') {
    return 'build-log-omitted';
  }
  return /^\s*(error|fatal)\b/i.test(entry.plainLine) ? 'build-log-error' : '';
}

const found = computed(() => findMatches(props.lines, query.value));
const current = computed(() => found.value.seqs[index.value] ?? null);
const highlighted = computed(() => new Set(found.value.seqs));

watch(query, () => {
  index.value = 0;
});
watch(found, (next) => emit('matches', next.byStep));

async function show(seq: number) {
  const line = props.lines.find((candidate) => candidate.seq === seq) as BuildLogLine;
  const row = rowContaining(props.sections, line.step);
  if (row && !stepIds.value.has(line.step ?? '')) {
    emit(
      'select',
      row.steps.some((step) => step.id === line.step) && row.kind === 'step'
        ? (line.step as string)
        : row.key,
    );
  } else if (!row) {
    scope.value = 'all';
  }
  await nextTick();
  viewer.value?.scrollToEntry(seq);
}

function step(delta: number) {
  const count = found.value.seqs.length;
  if (count) {
    index.value = (index.value + delta + count) % count;
    void show(found.value.seqs[index.value]);
  }
}

function jumpToError() {
  const failedLine =
    shown.value.findLast((line) => entryClass(toEntry(line)) === 'build-log-error') ??
    shown.value.at(-1);
  if (failedLine) {
    viewer.value?.scrollToEntry(failedLine.seq);
  }
}

watch(
  () => props.follow,
  (follow) => {
    if (!follow) {
      seenWhenPaused.value = props.lines.length;
    }
  },
  { immediate: true },
);
const unseen = computed(() => Math.max(0, props.lines.length - seenWhenPaused.value));
const command = computed(() =>
  props.row?.steps.length === 1 ? props.row.steps[0].name.replace(/^\[[^\]]*\] /, '') : '',
);
const lostAt = computed(() => (props.connected ? null : (props.lines.at(-1)?.seq ?? null)));

async function copy(kind: string, text: string) {
  copied.value = (await writeToClipboard(text)) ? kind : '';
}

function onKey(event: KeyboardEvent) {
  if ((event.target as HTMLElement).tagName === 'INPUT') {
    return;
  }
  const actions: Record<string, () => void> = {
    '/': () => (event.currentTarget as HTMLElement).querySelector('input')?.focus(),
    n: () => step(1),
    N: () => step(-1),
    f: jumpToError,
    j: () => emit('update:follow', true),
    Escape: () => {
      full.value = false;
    },
  };
  const action = actions[event.key];
  if (action) {
    event.preventDefault();
    event.stopPropagation();
    action();
  }
}
</script>

<template>
  <section class="build-log flex flex-col min-h-0 min-w-0 dd-rounded overflow-hidden"
           :class="full ? 'fixed inset-0 z-50 !rounded-none' : ''" :aria-label="t('buildsView.log.view')" @keydown="onKey">
    <div v-if="command && (!compact || full)" class="flex items-start gap-2 px-4 py-2 build-log-divider">
      <code class="min-w-0 flex-1 break-words text-xs whitespace-pre-wrap">{{ command }}</code>
      <AppIconButton :icon="copied === 'command' ? 'check' : 'copy'" size="xs" :tooltip="t('buildsView.log.copyCommand')"
                     :aria-label="t('buildsView.log.copyCommand')" data-test="copy-command" @click="copy('command', command)" />
    </div>
    <div v-if="!compact || full" class="flex flex-wrap items-center gap-2 px-3 py-2 build-log-divider text-xs">
      <div class="flex dd-rounded build-log-group" role="group" :aria-label="t('buildsView.log.view')">
        <AppButton size="none" variant="plain" weight="none" v-for="option in (['step', 'all'] as const)" :key="option" type="button" class="min-h-11 md:min-h-8 px-3 dd-rounded"
                :class="scope === option ? 'build-log-on font-semibold' : ''" :aria-pressed="scope === option"
                :data-test="`scope-${option}`" @click="scope = option">
          {{ t(option === 'step' ? 'buildsView.log.thisStep' : 'buildsView.log.all') }}
        </AppButton>
      </div>
      <input v-model="query" type="search" data-test="log-search" class="build-log-input order-first w-full min-w-0 min-h-11 px-3 dd-rounded text-base md:order-none md:w-auto md:flex-1 md:basis-40 md:max-w-80 md:min-h-8 md:text-xs"
             :placeholder="t('buildsView.log.search')" :aria-label="t('buildsView.log.search')"
             @keydown.enter.prevent="step($event.shiftKey ? -1 : 1)" />
      <template v-if="query">
        <span role="status" data-test="log-found">{{ found.seqs.length ? t('buildsView.log.found', { index: index + 1, count: found.seqs.length, steps: found.steps }) : t('buildsView.log.none') }}</span>
        <AppIconButton icon="chevron-up" size="xs" :aria-label="t('buildsView.log.previous')" data-test="log-previous" @click="step(-1)" />
        <AppIconButton icon="chevron-down" size="xs" :aria-label="t('buildsView.log.next')" data-test="log-next" @click="step(1)" />
        <AppIconButton icon="xmark" size="xs" :aria-label="t('buildsView.log.clear')" data-test="log-clear" @click="query = ''" />
      </template>
      <span class="flex-1" />
      <label v-if="running" class="flex min-h-11 md:min-h-8 items-center gap-2 font-semibold">
        <input type="checkbox" data-test="log-follow" :checked="follow" @change="emit('update:follow', !follow)" />
        {{ t('buildsView.log.follow') }}
      </label>
      <AppButton size="none" variant="plain" weight="none" v-if="failed" type="button" class="build-log-action" data-test="log-jump" @click="jumpToError">{{ t('buildsView.log.jump') }}</AppButton>
      <AppButton size="none" variant="plain" weight="none" type="button" class="build-log-action" :aria-pressed="wrap" data-test="log-wrap" @click="wrap = !wrap">{{ t('buildsView.log.wrap') }}</AppButton>
      <AppButton size="none" variant="plain" weight="none" type="button" class="build-log-action" data-test="log-copy" @click="copy('log', entries.map((entry) => entry.plainLine).join('\n'))">
        {{ t(copied === 'log' ? 'buildsView.log.copied' : 'buildsView.log.copy') }}
      </AppButton>
      <a class="build-log-action inline-flex items-center" :href="buildLogFileUrl(buildId)" download>{{ t('buildsView.log.download') }}</a>
      <AppButton size="none" variant="plain" weight="none" v-if="full" type="button" class="build-log-action" data-test="log-close" @click="full = false">{{ t('buildsView.log.close') }}</AppButton>
    </div>
    <div class="flex flex-col min-h-0" :class="compact && !full ? 'h-72 max-h-[60vh]' : 'flex-1'">
      <AppLogViewer ref="viewer" bare :entries="entries" :show-timestamps="false" :wrap="wrap"
                    :highlighted-ids="highlighted" :current-id="current ?? lostAt" :entry-class="entryClass"
                    :auto-scroll-pinned="follow && running" :empty-message="t('buildsView.log.empty')"
                    @toggle-pin="running && emit('update:follow', !follow)" />
    </div>
    <p v-if="lostAt !== null" class="px-4 py-1.5 text-2xs">{{ t('buildsView.log.lastLine') }}</p>
    <p v-if="running && connected && silentFor > SILENT_AFTER_MS" role="status" class="px-4 py-1.5 text-2xs" data-test="log-silent">
      {{ t('buildsView.log.silent', { time: formatDuration(silentFor, true) }) }}
    </p>
    <div v-if="compact && !full" class="flex flex-wrap items-center justify-between gap-2 px-3">
      <label v-if="running" class="flex min-h-11 items-center gap-2 text-xs font-semibold">
        <input type="checkbox" :checked="follow" @change="emit('update:follow', !follow)" />
        {{ t('buildsView.log.follow') }}
      </label>
      <AppButton size="none" variant="plain" weight="none" type="button" class="build-log-action ms-auto" data-test="log-full" @click="full = true">{{ t('buildsView.log.full') }}</AppButton>
    </div>
    <div v-if="running && !follow && unseen > 0" class="px-3 py-2 text-center">
      <AppButton size="sm" data-test="log-follow-new" @click="emit('update:follow', true)">{{ t('buildsView.log.followNew', { count: unseen }) }}</AppButton>
    </div>
  </section>
</template>

<style>
/* Output stays dark in the light theme, with light-on-dark status colours. */
.build-log { background: var(--dd-bg-code); color: var(--dd-log-text); --dd-log-error: #e8848c; --dd-log-link: #8ab4f8; }
.build-log-divider { border-bottom: 1px solid var(--dd-log-divider); }
.build-log-group, .build-log-input { background: var(--dd-log-footer-bg); color: var(--dd-log-text); }
.build-log-on { background: color-mix(in srgb, var(--dd-log-text) 20%, transparent); }
.build-log-action { min-height: 2rem; padding: 0 0.5rem; font-weight: 600; color: var(--dd-log-link); }
@media (max-width: 767px) { .build-log-action { min-height: 2.75rem; } }
.build-log .build-log-error span, .build-log .build-log-error pre { color: var(--dd-log-error) !important; }
.build-log .build-log-omitted { border-block: 1px dashed var(--dd-log-divider); opacity: 0.75; }
</style>
