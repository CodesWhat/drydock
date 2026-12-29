import type { BuildLogLine, BuildStep } from '@/services/builds';
import {
  dockerfileExcerpt,
  durationMs,
  errorTitle,
  exitCode,
  findMatches,
  formatDuration,
  formatStarted,
  groupSteps,
  highlightLine,
  imageParts,
  isValidImageName,
  middleTruncate,
  missingArgNames,
  parsePushDestination,
  secretMount,
  sourceLabel,
  statusLook,
  stepLabel,
  stepProgress,
  unusedSecretIds,
} from '@/utils/build-display';

function step(id: string, name: string, state: BuildStep['state'] = 'done'): BuildStep {
  return {
    id,
    name,
    state,
    startedAt: null,
    finishedAt: null,
    error: null,
    lines: null,
    warnings: [],
  };
}

const line = (seq: number, id: string | null, text: string): BuildLogLine => ({
  seq,
  at: '',
  step: id,
  stream: 'stdout',
  text,
});

describe('build display', () => {
  it('formats durations', () => {
    expect(formatDuration(400)).toBe('0.4 s');
    expect(formatDuration(18_300)).toBe('18.3 s');
    expect(formatDuration(59_990)).toBe('1 min 0 s');
    expect(formatDuration(117_000)).toBe('1 min 57 s');
    expect(formatDuration(48_900, true)).toBe('48 s');
    expect(formatDuration(-5)).toBe('0.0 s');
  });

  it('measures durations against now when unfinished', () => {
    const start = '2026-01-01T00:00:00.000Z';
    expect(durationMs(start, '2026-01-01T00:00:02.000Z', 0)).toBe(2000);
    expect(durationMs(start, null, Date.parse(start) + 500)).toBe(500);
    expect(durationMs(null, null, 500)).toBe(0);
  });

  it('formats start times and treats the last minute as now', () => {
    const at = '2026-01-01T12:00:00.000Z';
    expect(formatStarted(at, 'en-US', Date.parse(at) + 1000, 'Just now')).toBe('Just now');
    expect(formatStarted(at, 'en-US', Date.parse(at) + 3_600_000, 'Just now')).toContain('Jan');
  });

  it('gives each status an icon', () => {
    expect(statusLook('succeeded')).toEqual({ icon: 'check', tone: 'success' });
    expect(statusLook('interrupted').icon).toBe('unlink');
    expect(statusLook('queued').icon).toBe('spinner');
  });

  it('cuts long names in the middle so the tag shows', () => {
    expect(middleTruncate('a:1', 10)).toBe('a:1');
    expect(middleTruncate('registry.home.lan/media/subtitle-worker:2026.12.1', 24)).toBe(
      'registry.…r:2026.12.1',
    );
    expect(middleTruncate('abcdefghijklmnopqrstuvwxyz', 11)).toBe('abcde…vwxyz');
    expect(middleTruncate(`r:${'t'.repeat(40)}`, 20)).toContain('…');
  });

  it('splits image references and drops Docker Hub noise', () => {
    expect(imageParts('homelab/backup:3')).toEqual({ repository: 'homelab/backup', tag: '3' });
    expect(imageParts('docker.io/library/nginx')).toEqual({ repository: 'nginx', tag: 'latest' });
    expect(imageParts('host:5000/a/b:v1@sha256:ab')).toEqual({
      repository: 'host:5000/a/b',
      tag: 'v1',
    });
  });

  it('validates image names', () => {
    expect(isValidImageName('homelab/backup:3')).toBe(true);
    expect(isValidImageName('localhost:5000/a:1')).toBe(true);
    expect(isValidImageName('homelab/backup')).toBe(false);
    expect(isValidImageName('Home/backup:1')).toBe(false);
    expect(isValidImageName('a@sha256:1')).toBe(false);
  });

  it('labels a source', () => {
    expect(sourceLabel('https://github.com/homelab/blog.git')).toBe('github.com/homelab/blog');
    expect(sourceLabel(null)).toBe('');
  });

  it('reads step names', () => {
    expect(stepLabel('[build 2/4] RUN npm ci')).toEqual({
      stage: 'build',
      text: 'RUN npm ci',
      kind: 'step',
    });
    expect(stepLabel('[2/4] FROM docker.io/library/node:24@sha256:abc')).toEqual({
      stage: '',
      text: 'FROM node:24',
      kind: 'step',
    });
    expect(stepLabel('[internal] load build context').kind).toBe('setup');
    expect(stepLabel('exporting to image').kind).toBe('save');
    expect(stepLabel('Push x').stage).toBeNull();
  });

  it('counts progress over Dockerfile steps only', () => {
    const steps = [
      step('a', '[internal] x'),
      step('b', '[1/3] FROM a', 'cached'),
      step('c', '[2/3] RUN b', 'running'),
      step('d', '[3/3] RUN c', 'pending'),
    ];
    expect(stepProgress(steps)).toEqual({ current: 2, total: 3 });
    expect(stepProgress(steps.slice(3))).toEqual({ current: 1, total: 1 });
    expect(stepProgress([steps[1]])).toEqual({ current: 1, total: 1 });
    expect(stepProgress([])).toBeNull();
  });

  it('groups steps by stage, merges setup and folds cached runs', () => {
    const groups = groupSteps([
      step('i1', '[internal] a'),
      step('i2', '[internal] b'),
      step('1', '[build 1/5] FROM x', 'cached'),
      step('2', '[build 2/5] RUN a', 'cached'),
      step('3', '[build 3/5] RUN b', 'cached'),
      step('4', '[build 4/5] RUN c', 'cached'),
      step('5', '[build 5/5] RUN d', 'running'),
      step('6', '[stage-1 1/1] COPY y', 'pending'),
      step('7', 'exporting to image', 'pending'),
    ]);
    expect(groups.map((group) => [group.kind, group.stage])).toEqual([
      ['setup', null],
      ['stage', 'build'],
      ['stage', 'stage-1'],
      ['save', null],
    ]);
    expect(groups[0].steps).toHaveLength(2);
    expect(groups[1].items.map((item) => item.steps.length)).toEqual([4, 1]);
    expect(groups[1].cached).toBe(4);
    expect(groups[1].state).toBe('running');
    expect(groups[2].state).toBe('pending');
  });

  it('summarises group states', () => {
    const state = (...states: BuildStep['state'][]) =>
      groupSteps(states.map((s, i) => step(`${i}`, `[a ${i}/9] RUN x`, s)))[0].state;
    expect(state('done', 'failed')).toBe('failed');
    expect(state('done', 'cached')).toBe('done');
    expect(state('cached')).toBe('cached');
    expect(state('done', 'pending')).toBe('running');
    expect(groupSteps([step('1', '[a 1/2] x', 'cached')])[0].items[0].steps).toHaveLength(1);
  });

  it('takes the failure title from the last error line', () => {
    const failed = step('f', '[2/2] RUN x', 'failed');
    const lines = [line(1, 'f', 'ok'), line(2, 'f', 'ERROR: nope'), line(3, 'f', '  ')];
    expect(errorTitle(lines, failed, 'exit code: 1')).toBe('nope');
    expect(errorTitle([], failed, 'process: exit code: 2')).toBe('');
    expect(errorTitle([], undefined, 'pull failed')).toBe('pull failed');
    expect(errorTitle([], undefined, null)).toBe('');
    expect(exitCode('did not complete: exit code: 127')).toBe(127);
    expect(exitCode('returned a non-zero code: 2')).toBe(2);
    expect(exitCode(null)).toBeNull();
  });

  it('cuts an excerpt with one line of context', () => {
    expect(dockerfileExcerpt('a\nb\nc\nd\ne', { start: 3, end: 4 })).toEqual([
      { number: 2, text: 'b', failed: false },
      { number: 3, text: 'c', failed: true },
      { number: 4, text: 'd', failed: true },
      { number: 5, text: 'e', failed: false },
    ]);
    expect(dockerfileExcerpt('a', { start: 1, end: 1 })).toHaveLength(1);
  });

  it('highlights instruction words and comments', () => {
    expect(highlightLine('FROM node AS build')).toEqual([
      { text: 'FROM', kind: 'keyword' },
      { text: ' node ', kind: 'text' },
      { text: 'AS', kind: 'keyword' },
      { text: ' build', kind: 'text' },
    ]);
    expect(highlightLine('# hi')).toEqual([{ text: '# hi', kind: 'comment' }]);
    expect(highlightLine('    pip install')).toEqual([{ text: '    pip install', kind: 'text' }]);
    expect(highlightLine('')).toEqual([]);
  });

  it('warns about args without ARG and secrets without a mount', () => {
    const file = 'ARG TZ\nRUN --mount=type=secret,id=pip,target=/x true';
    expect(missingArgNames(file, ['TZ', 'OTHER', ''])).toEqual(['OTHER']);
    expect(unusedSecretIds(file, ['pip', 'npm', ''])).toEqual(['npm']);
    expect(secretMount('npm')).toBe('--mount=type=secret,id=npm');
  });

  it('splits a push destination', () => {
    expect(parsePushDestination('ghcr.io/a/b:1')).toEqual({ repository: 'ghcr.io/a/b', tag: '1' });
    expect(parsePushDestination('ghcr.io:443/a')).toBeNull();
    expect(parsePushDestination('a:')).toBeNull();
  });

  it('searches every line, counting steps', () => {
    const lines = [line(1, 'a', 'Error here'), line(2, 'b', 'fine'), line(3, 'b', 'error')];
    const found = findMatches(lines, 'ERROR');
    expect(found.seqs).toEqual([1, 3]);
    expect(found.steps).toBe(2);
    expect(found.byStep).toEqual({ a: 1, b: 1 });
    expect(findMatches([line(1, null, 'x')], 'x').byStep).toEqual({ '': 1 });
    expect(findMatches(lines, '').seqs).toEqual([]);
  });
});
