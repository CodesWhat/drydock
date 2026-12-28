import { readJsonResponse } from '../utils/api';
import { getBasePath } from '../utils/base-path';
import { ApiError } from '../utils/error';

const BUILDS = '/api/v1/builds';
const PAGE_SIZE = 200;

export type BuildStatus =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type StepState = 'pending' | 'running' | 'done' | 'cached' | 'failed';

export interface LineRange {
  start: number;
  end: number;
}

export interface BuildStep {
  id: string;
  name: string;
  state: StepState;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  lines: LineRange | null;
  warnings: { message: string; lines: LineRange | null }[];
}

export interface BuildLogLine {
  seq: number;
  at: string;
  step: string | null;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
  omitted?: number;
}

export interface BuildPush {
  id: string;
  registryId: string;
  destination: string;
  status: BuildStatus;
  digest: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface BuildSummary {
  id: string;
  hostId: string;
  hostName: string;
  sourceType: 'dockerfile' | 'git';
  gitUrl: string | null;
  tag: string;
  status: BuildStatus;
  tagState: 'tagged' | 'conflict' | null;
  imageId: string | null;
  parentId: string | null;
  actor: string;
  startedAt: string;
  finishedAt: string | null;
  baseChanged: boolean;
  lastPush: BuildPush | null;
}

interface Allowed {
  allowed: boolean;
  reason: string | null;
}

interface BuildFile {
  path: string;
  content: string;
}

export interface Build extends Omit<BuildSummary, 'baseChanged' | 'lastPush'> {
  builder: 'buildkit' | 'classic';
  dockerfile: string | null;
  files: BuildFile[];
  gitRef: string | null;
  gitSubdirectory: string | null;
  dockerfilePath: string | null;
  gitCommit: string | null;
  target: string | null;
  noCache: boolean;
  pull: boolean;
  argNames: string[];
  rememberArgs: boolean;
  secretNames: string[];
  gitAuth: boolean;
  error: string | null;
  errorLines: LineRange | null;
  imageSize: number | null;
  tagCurrentImageId: string | null;
  steps: BuildStep[];
  bases: {
    reference: string;
    digest: string | null;
    changed: boolean | null;
    checkedAt: string | null;
  }[];
  pushes: BuildPush[];
  logTruncated: boolean;
  actions: Record<'cancel' | 'push' | 'tag' | 'delete' | 'rebuild' | 'recreate', Allowed>;
  cursor: number;
  oldestSeq: number;
}

interface HostCapability {
  id: string;
  name: string;
  agent: string | null;
  supported: boolean;
  reason: string | null;
  builder: 'buildkit' | 'classic' | null;
  git: Allowed & { supported: boolean };
  secrets: Allowed & { supported: boolean };
}

export interface BuildCapabilities {
  enabled: boolean;
  reason: string | null;
  hosts: HostCapability[];
  registries: { id: string; name: string; host: string }[];
}

interface Secret {
  id: string;
  value: string;
}

interface GitAuth {
  username?: string;
  password: string;
}

export interface RecreateResult {
  containerId: string;
  name: string;
  operationId?: string;
  error?: string;
}

export interface Replace {
  imageId: string;
}

export interface CreateBuildRequest {
  hostId: string;
  source:
    | { type: 'dockerfile'; dockerfile: string; files?: BuildFile[] }
    | {
        type: 'git';
        url: string;
        ref?: string;
        subdirectory?: string;
        dockerfilePath?: string;
      };
  tag: string;
  buildArgs?: Record<string, string>;
  target?: string;
  noCache?: boolean;
  pull?: boolean;
  replace?: Replace;
  rememberArgs?: boolean;
  secrets?: Secret[];
  gitAuth?: GitAuth;
}

export interface RebuildRequest {
  argValues?: Record<string, string>;
  secrets?: Secret[];
  gitAuth?: GitAuth;
  replace?: Replace;
}

export class BuildApiError extends ApiError {
  constructor(
    message: string,
    status: number,
    readonly code: string,
    readonly details: Record<string, unknown>,
  ) {
    super(message, status);
  }
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(`${BUILDS}${path}`, { credentials: 'include', ...init });
  if (response.ok) {
    return response;
  }
  let body: { error?: string; code?: string; details?: Record<string, unknown> } | null = null;
  try {
    body = await response.json();
  } catch {
    // The status is all there is to say.
  }
  throw new BuildApiError(
    body?.error || `HTTP ${response.status}`,
    response.status,
    body?.code ?? '',
    body?.details ?? {},
  );
}

async function read<T>(path: string, init?: RequestInit): Promise<T> {
  return readJsonResponse<T>(await request(path, init), 'Builds API');
}

async function post<T>(path: string, body: unknown = {}): Promise<T> {
  const payload = await read<{ data: T }>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return payload.data;
}

const byId = (id: string) => `/${encodeURIComponent(id)}`;

export const getBuildCapabilities = () => read<BuildCapabilities>('/capabilities');

/** Every kept build, newest first. The server keeps a bounded history. */
export async function listAllBuilds(): Promise<BuildSummary[]> {
  const builds: BuildSummary[] = [];
  for (;;) {
    const page = await read<{ data: BuildSummary[]; hasMore: boolean }>(
      `?limit=${PAGE_SIZE}&offset=${builds.length}`,
    );
    builds.push(...page.data);
    if (!page.hasMore || page.data.length === 0) {
      return builds;
    }
  }
}

export const getBuild = async (id: string) => (await read<{ data: Build }>(byId(id))).data;

export const getBuildLog = (id: string) =>
  read<{ data: BuildLogLine[]; truncated: boolean }>(`${byId(id)}/log`);

export const createBuild = (body: CreateBuildRequest) => post<Build>('', body);
export const cancelBuild = (id: string) => post<Build>(`${byId(id)}/cancel`);
export const pushBuild = (
  id: string,
  body: { registryId: string; repository: string; tag: string; replace?: Replace },
) => post<BuildPush>(`${byId(id)}/push`, body);
export const recreateBuildContainers = (
  id: string,
  body: { imageId: string; containers: string[] },
) => post<RecreateResult[]>(`${byId(id)}/recreate`, body);
export const tagBuild = (id: string, imageId: string) =>
  post<Build>(`${byId(id)}/tag`, { replace: { imageId } });
export const rebuildBuild = (id: string, body: RebuildRequest) =>
  post<Build>(`${byId(id)}/rebuild`, body);

export async function deleteBuild(id: string): Promise<void> {
  await request(byId(id), { method: 'DELETE' });
}

export const buildLogFileUrl = (id: string) => `${getBasePath()}${BUILDS}${byId(id)}/log.txt`;

/** The event stream adds the base path itself. */
export const buildLogStreamUrl = (id: string, cursor: number) =>
  `${BUILDS}${byId(id)}/log/stream?cursor=${cursor}`;
