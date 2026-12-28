<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { BuildStep, StepState } from '../../services/builds';
import { formatDuration, durationMs, stepLabel } from '../../utils/build-display';
import type { StepRow, StepSection } from '../../utils/build-rows';
import AppButton from '../AppButton.vue';
import AppIcon from '../AppIcon.vue';

const props = defineProps<{
  sections: StepSection[];
  selected: string;
  now: number;
  finished: boolean;
  matches?: Record<string, number>;
  /** Phone layout: the selected step carries its output inside it. */
  accordion?: boolean;
}>();
const emit = defineEmits<{ select: [key: string] }>();
defineSlots<{ output?(props: { row: StepRow }): unknown }>();

const { t } = useI18n();
const toggled = ref<Record<string, boolean>>({});
const unfolded = ref<Record<string, boolean>>({});
const root = ref<HTMLElement | null>(null);

const ICONS: Record<StepState, { icon: string; tone: string }> = {
  pending: { icon: 'circle', tone: 'dd-text-muted' },
  running: { icon: 'spinner', tone: 'dd-text-info' },
  done: { icon: 'check', tone: 'dd-text-success' },
  cached: { icon: 'check', tone: 'dd-text-muted' },
  failed: { icon: 'xmark', tone: 'dd-text-danger' },
};

function isOpen(section: StepSection): boolean {
  return (
    toggled.value[section.key] ??
    ((section.state !== 'done' && section.state !== 'cached') ||
      section.rows.some(
        (row) => row.key === props.selected || row.steps.some((step) => step.id === props.selected),
      ))
  );
}

function sectionNote(section: StepSection): string {
  if (props.finished && section.state === 'pending') {
    return t('buildsView.steps.notRun');
  }
  return section.cached
    ? t('buildsView.steps.countCached', { count: section.count, cached: section.cached })
    : t('buildsView.steps.count', { count: section.count });
}

function time(steps: readonly BuildStep[]): string {
  if (steps.every((step) => step.state === 'cached')) {
    return t('buildsView.steps.cached');
  }
  const running = steps.some((step) => step.state === 'running');
  if (!running && steps.every((step) => step.state === 'pending')) {
    return '';
  }
  const total = steps.reduce(
    (sum, step) =>
      sum + (step.startedAt ? durationMs(step.startedAt, step.finishedAt, props.now) : 0),
    0,
  );
  return formatDuration(total, running);
}

function label(row: StepRow): string {
  if (row.kind === 'setup') {
    return t(row.repository ? 'buildsView.steps.repository' : 'buildsView.steps.files');
  }
  if (row.kind === 'save') {
    return t('buildsView.steps.save');
  }
  if (row.steps.length > 1) {
    return t('buildsView.steps.cachedRun', { count: row.steps.length });
  }
  return stepLabel(row.steps[0].name).text;
}

const isFold = (row: StepRow) => row.kind === 'step' && row.steps.length > 1;
const visibleRows = (section: StepSection) =>
  section.rows.flatMap((row) =>
    isFold(row) && (unfolded.value[row.key] || row.steps.some((step) => step.id === props.selected))
      ? row.steps.map((step) => ({ key: step.id, kind: 'step' as const, steps: [step] }))
      : [row],
  );

function choose(row: StepRow) {
  if (isFold(row)) {
    unfolded.value[row.key] = true;
    return;
  }
  emit('select', row.key);
}

const matchCount = (row: StepRow) =>
  row.steps.reduce((sum, step) => sum + (props.matches?.[step.id] ?? 0), 0);

function move(event: KeyboardEvent, delta: number) {
  const buttons = [
    ...(root.value as HTMLElement).querySelectorAll<HTMLButtonElement>('button[data-step]'),
  ];
  const next = buttons[buttons.indexOf(event.currentTarget as HTMLButtonElement) + delta];
  next?.focus();
  next?.click();
}
</script>

<template>
  <nav ref="root" class="dd-rounded dd-bg-card py-2 min-w-0" :aria-label="t('buildsView.steps.title')">
    <ul>
      <template v-for="section in sections" :key="section.key">
        <li v-if="section.title !== null">
          <AppButton size="none" variant="plain" weight="none" type="button" class="flex w-full min-h-11 md:min-h-8 items-center gap-2 px-4 text-xs font-semibold dd-text"
                  :aria-expanded="isOpen(section)" data-test="step-section" @click="toggled[section.key] = !isOpen(section)">
            <AppIcon :name="isOpen(section) ? 'chevron-down' : 'chevron-right'" :size="11" aria-hidden="true" />
            <span class="truncate">{{ section.title }}</span>
            <span class="ms-auto text-2xs dd-text-muted font-normal">{{ sectionNote(section) }}</span>
          </AppButton>
        </li>
        <template v-if="section.title === null || isOpen(section)">
          <li v-for="row in visibleRows(section)" :key="row.key">
            <AppButton size="none" variant="plain" weight="none" type="button" data-step
                    class="flex w-full min-h-12 md:min-h-8 items-center gap-3 px-4 text-start text-xs dd-text"
                    :class="row.key === selected ? 'dd-bg-elevated font-semibold' : 'hover:dd-bg-elevated'"
                    :aria-current="row.key === selected ? 'step' : undefined"
                    @click="choose(row)" @keydown.down.prevent="move($event, 1)" @keydown.up.prevent="move($event, -1)">
              <AppIcon :name="ICONS[row.state ?? row.steps[0].state].icon" :size="13" class="shrink-0"
                       :class="[ICONS[row.state ?? row.steps[0].state].tone, (row.state ?? row.steps[0].state) === 'running' ? 'motion-safe:animate-spin' : '']"
                       aria-hidden="true" />
              <span class="sr-only">{{ t(`buildsView.steps.state.${row.state ?? row.steps[0].state}`) }}</span>
              <span class="min-w-0 flex-1 truncate">{{ label(row) }}</span>
              <span v-if="matchCount(row)" class="text-2xs dd-text-info">{{ t('buildsView.steps.matches', { count: matchCount(row) }) }}</span>
              <span class="shrink-0 text-2xs tabular-nums" :class="(row.state ?? row.steps[0].state) === 'running' ? 'dd-text-info' : 'dd-text-muted'">{{ time(row.steps) }}</span>
            </AppButton>
            <div v-if="accordion && row.key === selected" class="px-3 py-2">
              <slot name="output" :row="row" />
            </div>
          </li>
        </template>
      </template>
    </ul>
  </nav>
</template>
