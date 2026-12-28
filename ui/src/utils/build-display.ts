import type {
  BuildLogLine,
  BuildStatus,
  BuildStep,
  LineRange,
  StepState,
} from '../services/builds';

type BuildTone = 'success' | 'danger' | 'info' | 'warning' | 'neutral';

const STATUS_LOOK: Record<BuildStatus, { icon: string; tone: BuildTone }> = {
  queued: { icon: 'spinner', tone: 'info' },
  running: { icon: 'spinner', tone: 'info' },
  cancelling: { icon: 'spinner', tone: 'neutral' },
  succeeded: { icon: 'check', tone: 'success' },
  failed: { icon: 'xmark', tone: 'danger' },
  cancelled: { icon: 'blocked', tone: 'neutral' },
  interrupted: { icon: 'unlink', tone: 'warning' },
};

export const statusLook = (status: BuildStatus) => STATUS_LOOK[status];

const ACTIVE_STATUSES: readonly BuildStatus[] = ['queued', 'running', 'cancelling'];

export const isActive = (status: BuildStatus) => ACTIVE_STATUSES.includes(status);

export function durationMs(start: string | null, end: string | null, now: number): number {
  if (!start) {
    return 0;
  }
  return (end ? Date.parse(end) : now) - Date.parse(start);
}

/** "18.3 s" under a minute, "1 min 57 s" above. A running timer counts whole seconds. */
export function formatDuration(milliseconds: number, live = false): string {
  const seconds = Math.max(0, milliseconds) / 1000;
  if (seconds < 59.95) {
    return `${live ? Math.floor(seconds) : seconds.toFixed(1)} s`;
  }
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)} min ${whole % 60} s`;
}

export function formatStarted(at: string, locale: string, now: number, justNow: string): string {
  if (now - Date.parse(at) < 60_000) {
    return justNow;
  }
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(at));
}

export function middleTruncate(name: string, max = 24): string {
  if (name.length <= max) {
    return name;
  }
  const colon = name.lastIndexOf(':');
  const tail = name.length - colon + 1;
  if (colon > 0 && tail < max - 4) {
    return `${name.slice(0, max - tail - 4)}…${name.slice(-tail)}`;
  }
  const end = Math.floor((max - 1) / 2);
  return `${name.slice(0, max - end - 1)}…${name.slice(-end)}`;
}

export function imageParts(reference: string): { repository: string; tag: string } {
  const named = reference.split('@')[0].replace(/^(?:(?:docker\.io|index\.docker\.io)\/)?/, '');
  const short = named.replace(/^library\//, '');
  const colon = short.lastIndexOf(':');
  return colon > short.lastIndexOf('/')
    ? { repository: short.slice(0, colon), tag: short.slice(colon + 1) }
    : { repository: short, tag: 'latest' };
}

const IMAGE_NAME =
  /^(?:(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+|localhost)(?::\d+)?\/|[a-zA-Z0-9-]+:\d+\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*:\w[\w.-]{0,127}$/;

/** A name with an explicit tag and no digest. The server has the last word. */
export const isValidImageName = (name: string) => IMAGE_NAME.test(name);

export const sourceLabel = (gitUrl: string | null) =>
  (gitUrl ?? '').replace(/^https:\/\//, '').replace(/\.git$/, '');

export interface StepLabel {
  /** The stage name, '' for a single unnamed stage, null outside any stage. */
  stage: string | null;
  text: string;
  kind: 'setup' | 'save' | 'step';
}

export function stepLabel(name: string): StepLabel {
  if (name.startsWith('[internal]')) {
    return { stage: null, text: name.slice(10).trim(), kind: 'setup' };
  }
  if (name.startsWith('exporting to')) {
    return { stage: null, text: name, kind: 'save' };
  }
  const match = /^\[(?:([^\]\s]+) +)?\d+\/\d+\] (.*)$/.exec(name);
  if (!match) {
    return { stage: null, text: name, kind: 'step' };
  }
  const text = match[2]
    .replace(/@sha256:[a-f0-9]+/, '')
    .replace(/^FROM docker\.io\/(?:library\/)?/, 'FROM ');
  return { stage: match[1] ?? '', text, kind: 'step' };
}

export function stepProgress(steps: readonly BuildStep[]) {
  const counted = steps.filter((step) => stepLabel(step.name).stage !== null);
  if (counted.length === 0) {
    return null;
  }
  const finished = counted.filter((step) => step.state === 'done' || step.state === 'cached');
  return { current: Math.min(finished.length + 1, counted.length), total: counted.length };
}

export interface StepGroup {
  key: string;
  kind: 'setup' | 'save' | 'stage' | 'other';
  stage: string | null;
  steps: BuildStep[];
  /** A single step, or a run of cached steps folded into one row. */
  items: { key: string; steps: BuildStep[] }[];
  cached: number;
  state: StepState;
}

const FOLD_AT = 4;

function groupState(steps: readonly BuildStep[]): StepState {
  const has = (state: StepState) => steps.some((step) => step.state === state);
  if (has('failed')) {
    return 'failed';
  }
  if (has('running') || (has('pending') && (has('done') || has('cached')))) {
    return 'running';
  }
  if (has('pending')) {
    return 'pending';
  }
  return has('done') ? 'done' : 'cached';
}

function foldCached(steps: readonly BuildStep[]) {
  const items: StepGroup['items'] = [];
  let run: BuildStep[] = [];
  const flush = () => {
    if (run.length >= FOLD_AT) {
      items.push({ key: `fold-${run[0].id}`, steps: run });
    } else {
      items.push(...run.map((step) => ({ key: step.id, steps: [step] })));
    }
    run = [];
  };
  for (const step of steps) {
    if (step.state === 'cached') {
      run.push(step);
      continue;
    }
    flush();
    items.push({ key: step.id, steps: [step] });
  }
  flush();
  return items;
}

export function groupSteps(steps: readonly BuildStep[]): StepGroup[] {
  const groups = new Map<string, StepGroup>();
  for (const step of steps) {
    const label = stepLabel(step.name);
    let kind: StepGroup['kind'] = label.kind === 'step' ? 'other' : label.kind;
    if (label.stage !== null) {
      kind = 'stage';
    }
    let key: string = kind;
    if (kind === 'stage') {
      key = `stage:${label.stage}`;
    } else if (kind === 'other') {
      key = step.id;
    }
    let group = groups.get(key);
    if (!group) {
      group = { key, kind, stage: label.stage, steps: [], items: [], cached: 0, state: 'pending' };
      groups.set(key, group);
    }
    group.steps.push(step);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    items: foldCached(group.steps),
    cached: group.steps.filter((step) => step.state === 'cached').length,
    state: groupState(group.steps),
  }));
}

export function exitCode(error: string | null): number | null {
  const match = /(?:exit code:?|non-zero code:) (\d+)/.exec(error ?? '');
  return match ? Number(match[1]) : null;
}

/** The last thing the failed step printed. Empty when only the exit code is left to say. */
export function errorTitle(
  lines: readonly BuildLogLine[],
  failed: BuildStep | undefined,
  error: string | null,
): string {
  if (!failed) {
    return error ?? '';
  }
  const last = lines.findLast(
    (line) => line.step === failed.id && line.stream !== 'system' && line.text.trim() !== '',
  );
  return last ? last.text.trim().replace(/^error:\s*/i, '') : '';
}

export function dockerfileExcerpt(dockerfile: string, range: LineRange) {
  return dockerfile
    .split('\n')
    .map((text, index) => ({
      number: index + 1,
      text,
      failed: index + 1 >= range.start && index + 1 <= range.end,
    }))
    .filter((line) => line.number >= range.start - 1 && line.number <= range.end + 1);
}

export interface CodePart {
  text: string;
  kind: 'keyword' | 'comment' | 'text';
}

const INSTRUCTION =
  /^(\s*)(FROM|RUN|COPY|ADD|ARG|ENV|WORKDIR|USER|CMD|ENTRYPOINT|EXPOSE|LABEL|VOLUME|HEALTHCHECK|SHELL|STOPSIGNAL|ONBUILD|MAINTAINER)\b(.*)$/i;

export function highlightLine(line: string): CodePart[] {
  if (line.trimStart().startsWith('#')) {
    return [{ text: line, kind: 'comment' }];
  }
  const match = INSTRUCTION.exec(line);
  if (!match) {
    return line ? [{ text: line, kind: 'text' }] : [];
  }
  const [, indent, word, rest] = match;
  const parts: CodePart[] = [
    { text: indent, kind: 'text' },
    { text: word, kind: 'keyword' },
  ];
  const stage = word.toUpperCase() === 'FROM' ? /^(.*\s)(AS)(\s+\S+\s*)$/i.exec(rest) : null;
  if (stage) {
    parts.push(
      { text: stage[1], kind: 'text' },
      { text: stage[2], kind: 'keyword' },
      { text: stage[3], kind: 'text' },
    );
  } else {
    parts.push({ text: rest, kind: 'text' });
  }
  return parts.filter((part) => part.text !== '');
}

/** Arg names with no matching ARG instruction. A warning, never a block. */
export function missingArgNames(dockerfile: string, names: readonly string[]): string[] {
  const declared = new Set(
    dockerfile
      .split('\n')
      .flatMap((line) => /^\s*ARG\s+([A-Za-z_]\w*)/i.exec(line)?.slice(1) ?? []),
  );
  return names.filter((name) => name !== '' && !declared.has(name));
}

export function unusedSecretIds(dockerfile: string, ids: readonly string[]): string[] {
  const mounted = new Set(
    [...dockerfile.matchAll(/--mount=type=secret[^\s]*?[,]id=([\w.-]+)/g)].map((match) => match[1]),
  );
  return ids.filter((id) => id !== '' && !mounted.has(id));
}

export const secretMount = (id: string) => `--mount=type=secret,id=${id}`;

export function parsePushDestination(destination: string) {
  const colon = destination.lastIndexOf(':');
  if (colon <= destination.lastIndexOf('/') || colon === destination.length - 1) {
    return null;
  }
  return { repository: destination.slice(0, colon), tag: destination.slice(colon + 1) };
}

export function findMatches(lines: readonly BuildLogLine[], query: string) {
  const needle = query.toLowerCase();
  const seqs: number[] = [];
  const byStep: Record<string, number> = {};
  if (needle) {
    for (const line of lines) {
      if (line.text.toLowerCase().includes(needle)) {
        seqs.push(line.seq);
        const key = line.step ?? '';
        byStep[key] = (byStep[key] ?? 0) + 1;
      }
    }
  }
  return { seqs, byStep, steps: Object.keys(byStep).length };
}
