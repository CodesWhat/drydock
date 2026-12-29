import type { Build, BuildLogLine, BuildStep, BuildSummary } from '@/services/builds';

export function makeStep(overrides: Partial<BuildStep> = {}): BuildStep {
  return {
    id: 's1',
    name: '[1/2] FROM alpine',
    state: 'done',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:02.000Z',
    error: null,
    lines: null,
    warnings: [],
    ...overrides,
  };
}

export const makeLine = (seq: number, overrides: Partial<BuildLogLine> = {}): BuildLogLine => ({
  seq,
  at: '2026-01-01T00:00:00.000Z',
  step: 's1',
  stream: 'stdout',
  text: `line ${seq}`,
  ...overrides,
});

export function makeSummary(overrides: Partial<BuildSummary> = {}): BuildSummary {
  return {
    id: 'b1',
    hostId: 'docker.local',
    hostName: 'local',
    sourceType: 'dockerfile',
    gitUrl: null,
    tag: 'homelab/backup:3',
    status: 'succeeded',
    tagState: 'tagged',
    imageId: `sha256:${'a'.repeat(64)}`,
    parentId: null,
    actor: 'admin',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:18.300Z',
    baseChanged: false,
    lastPush: null,
    ...overrides,
  };
}

const yes = { allowed: true, reason: null };

export function makeBuild(overrides: Partial<Build> = {}): Build {
  const { baseChanged: _base, lastPush: _push, ...summary } = makeSummary();
  return {
    ...summary,
    builder: 'buildkit',
    dockerfile: 'FROM alpine\nRUN true\n',
    files: [],
    gitRef: null,
    gitSubdirectory: null,
    dockerfilePath: null,
    gitCommit: null,
    target: null,
    noCache: false,
    pull: true,
    argNames: [],
    rememberArgs: false,
    secretNames: [],
    gitAuth: false,
    error: null,
    errorLines: null,
    imageSize: 412_000_000,
    tagCurrentImageId: null,
    steps: [makeStep()],
    bases: [],
    pushes: [],
    logTruncated: false,
    actions: { cancel: yes, push: yes, tag: yes, delete: yes, rebuild: yes, recreate: yes },
    cursor: 5,
    oldestSeq: 1,
    ...overrides,
  };
}

/** Stands in for the EventSource the stream opens. */
export class FakeStream {
  readyState = 0;
  closed = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, (event: { data: string }) => void>();

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (event: { data: string }) => void) {
    this.listeners.set(type, listener);
  }

  emit(type: string, data: unknown = {}) {
    this.listeners.get(type)?.({ data: JSON.stringify(data) });
  }

  close() {
    this.closed = true;
  }
}
