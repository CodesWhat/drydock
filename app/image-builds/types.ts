export type BuilderKind = 'buildkit' | 'classic';

export type BuildStatus =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export const ACTIVE_STATUSES: readonly BuildStatus[] = ['queued', 'running', 'cancelling'];

export type TagState = 'tagged' | 'conflict';
export type SourceType = 'dockerfile' | 'git';
export type StepState = 'pending' | 'running' | 'done' | 'cached' | 'failed';
export type LogStream = 'stdout' | 'stderr' | 'system';

export interface LineRange {
  start: number;
  end: number;
}

export interface StepWarning {
  message: string;
  detail: string[];
  url: string | null;
  lines: LineRange | null;
}

export interface BuildStep {
  id: string;
  name: string;
  state: StepState;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  lines: LineRange | null;
  warnings: StepWarning[];
}

export interface LogLine {
  seq: number;
  at: string;
  step: string | null;
  stream: LogStream;
  text: string;
  /** Set on a "N lines left out" marker: how many lines it stands for. */
  omitted?: number;
}

export interface BuildBase {
  reference: string;
  digest: string | null;
  current: string | null;
  changed: boolean | null;
  checkedAt: string | null;
}

export interface BuildFile {
  path: string;
  content: string;
}

export interface BuildPush {
  id: string;
  buildId: string;
  registryId: string;
  destination: string;
  status: BuildStatus;
  digest: string | null;
  error: string | null;
  actor: string;
  startedAt: string;
  finishedAt: string | null;
}

/** A build as the store holds it. Never sent to a client as is: `argValues` stays here. */
export interface BuildRecord {
  id: string;
  hostId: string;
  hostName: string;
  builder: BuilderKind;
  sourceType: SourceType;
  dockerfile: string | null;
  files: BuildFile[];
  gitUrl: string | null;
  gitRef: string | null;
  gitSubdirectory: string | null;
  dockerfilePath: string | null;
  gitCommit: string | null;
  tag: string;
  target: string | null;
  noCache: boolean;
  pull: boolean;
  argNames: string[];
  /** Kept only when the request set `rememberArgs`. */
  argValues: Record<string, string> | null;
  rememberArgs: boolean;
  secretNames: string[];
  gitAuth: boolean;
  parentId: string | null;
  replaceImageId: string | null;
  status: BuildStatus;
  error: string | null;
  errorLines: LineRange | null;
  imageId: string | null;
  imageSize: number | null;
  tagState: TagState | null;
  tagCurrentImageId: string | null;
  steps: BuildStep[];
  bases: BuildBase[];
  actor: string;
  startedAt: string;
  finishedAt: string | null;
  lastSeq: number;
  trimmedSeq: number;
  logBytes: number;
  logLines: number;
  logTruncated: boolean;
}

export type JournalKind = 'log' | 'step' | 'status';

export interface JournalEvent {
  seq: number;
  at: string;
  kind: JournalKind;
  step: string | null;
  stream: LogStream | null;
  text: string | null;
  /** JSON payload for `step` and `status`, or `{"omitted":n}` on a marker line. */
  data: string | null;
}

export interface OperationRef {
  kind: 'build' | 'push';
  id: string;
  status: BuildStatus;
}

export const LIMITS = {
  dockerfileBytes: 128 * 1024,
  sourceBytes: 200 * 1024,
  sourceFiles: 20,
  buildArgs: 50,
  buildArgBytes: 64 * 1024,
  secrets: 10,
  secretBytes: 64 * 1024,
  logBytes: 2 * 1024 * 1024,
  logLines: 20_000,
  totalLogBytes: 64 * 1024 * 1024,
  lineBytes: 8 * 1024,
  steps: 500,
  pushes: 20,
  stepHeadLines: 200,
  stepTailLines: 200,
  flushMs: 500,
  activePerHost: 1,
  activeTotal: 2,
  viewersPerSession: 4,
  viewersTotal: 20,
} as const;
