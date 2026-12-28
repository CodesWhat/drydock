import { HttpResponse, http } from 'msw';
import type { Build, BuildCapabilities, BuildLogLine, BuildSummary } from '@/services/builds';
import { containers } from '../data/containers';
import { startOperation, updateRejection } from '../data/operations';
import { publishDemoEvent } from '../events';
import { readJsonRecord } from './json';

const root = '/api/v1/builds';
const allowed = { allowed: true, reason: null };
const disabled = { allowed: false, reason: 'Unavailable in the demo' };
const capabilities: BuildCapabilities = {
  enabled: true,
  reason: null,
  hosts: [
    {
      id: 'docker.local',
      name: 'local',
      agent: null,
      supported: true,
      reason: null,
      builder: 'buildkit',
      git: { ...disabled, supported: false },
      secrets: { ...disabled, supported: false },
    },
  ],
  registries: [],
};

function example(
  id: string,
  tag: string,
  status: 'succeeded' | 'failed' | 'running',
  age: number,
  { base, copy } = { base: 'nginx:alpine', copy: 'index.html /usr/share/nginx/html/' },
): Build {
  const startedAt = new Date(Date.now() - age).toISOString();
  const finishedAt = status === 'running' ? null : new Date(Date.now() - age + 3500).toISOString();
  const error =
    status === 'failed' ? 'COPY failed: index.html is missing from the build context' : null;
  const success = status === 'succeeded';
  const imageId = success ? `sha256:${id.replaceAll('-', '').padEnd(64, '0')}` : null;
  return {
    id,
    tag,
    status,
    startedAt,
    finishedAt,
    error,
    imageId,
    hostId: 'docker.local',
    hostName: 'local',
    actor: 'demo',
    builder: 'buildkit',
    parentId: null,
    tagState: success ? 'tagged' : null,
    tagCurrentImageId: imageId,
    imageSize: success ? 48332800 : null,
    sourceType: 'dockerfile',
    dockerfile: `FROM ${base}\nCOPY ${copy}`,
    files: error ? [] : [{ path: copy.split(' ')[0], content: 'Hello from Drydock' }],
    gitUrl: null,
    gitRef: null,
    gitSubdirectory: null,
    dockerfilePath: null,
    gitCommit: null,
    gitAuth: false,
    target: null,
    noCache: false,
    pull: false,
    argNames: [],
    rememberArgs: false,
    secretNames: [],
    errorLines: error ? { start: 2, end: 2 } : null,
    steps: [
      {
        id: '1',
        name: `[1/2] FROM ${base}`,
        state: 'cached',
        startedAt,
        finishedAt: startedAt,
        error: null,
        lines: { start: 1, end: 1 },
        warnings: [],
      },
      {
        id: '2',
        name: `[2/2] COPY ${copy}`,
        state: error ? 'failed' : success ? 'done' : 'running',
        startedAt,
        finishedAt,
        error,
        lines: { start: 2, end: 2 },
        warnings: [],
      },
    ],
    bases: [{ reference: base, digest: null, changed: id === 'abc1', checkedAt: finishedAt }],
    pushes: [],
    logTruncated: false,
    cursor: 2,
    oldestSeq: 1,
    actions: {
      cancel: finishedAt ? disabled : allowed,
      delete: finishedAt ? allowed : disabled,
      push: disabled,
      tag: disabled,
      rebuild: finishedAt ? allowed : disabled,
      recreate: success ? allowed : disabled,
    },
  };
}

const builds = [
  example('abc2', 'docs:preview', 'failed', 60000),
  // Tagged like a demo container, so there is something to recreate.
  example('abc1', 'searxng/searxng:2024.11.1', 'succeeded', 3600000, {
    base: 'searxng/searxng:latest',
    copy: 'settings.yml /etc/searxng/',
  }),
];
const missing = () => HttpResponse.json({ error: 'Build not found' }, { status: 404 });

/** Most demo containers have short IDs, so those pass where the server wants a full one. */
function isContainerId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (/^[a-f0-9]{64}$/.test(value) || containers.some((container) => container.id === value))
  );
}

/** The server's body rules: exactly an image ID and 1 to 100 different container IDs. */
function readRecreateBody(body: Record<string, unknown> | null | undefined) {
  const { imageId, containers: ids, ...extra } = body ?? {};
  const valid =
    Object.keys(extra).length === 0 &&
    typeof imageId === 'string' &&
    /^sha256:[a-f0-9]{64}$/.test(imageId) &&
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.length <= 100 &&
    ids.every(isContainerId) &&
    new Set(ids).size === ids.length;
  return valid ? { imageId, containers: ids as string[] } : undefined;
}

function logs(build: Build): BuildLogLine[] {
  return build.steps.map((step, index) => ({
    seq: index + 1,
    at: step.finishedAt ?? build.startedAt,
    step: step.id,
    stream: step.error ? 'stderr' : 'stdout',
    text: step.error ?? step.name,
  }));
}

function summary(build: Build): BuildSummary {
  const {
    id,
    tag,
    status,
    hostId,
    hostName,
    sourceType,
    gitUrl,
    actor,
    startedAt,
    finishedAt,
    tagState,
    imageId,
    parentId,
  } = build;
  return {
    id,
    tag,
    status,
    hostId,
    hostName,
    sourceType,
    gitUrl,
    actor,
    startedAt,
    finishedAt,
    tagState,
    imageId,
    parentId,
    baseChanged: build.bases.some((base) => base.changed),
    lastPush: null,
  };
}

function start(tag: string, parentId: string | null, dockerfile: string | null) {
  const build = example(crypto.randomUUID(), tag, 'running', 0);
  build.parentId = parentId;
  if (dockerfile) {
    build.dockerfile = dockerfile;
    build.files = [];
    build.bases = [];
    build.steps[0].name = 'Load build context';
    build.steps[1].name = 'Simulate image build';
  }
  builds.unshift(build);
  setTimeout(() => {
    if (build.status !== 'running') return;
    const result = example(build.id, tag, 'succeeded', 3500);
    build.status = result.status;
    build.finishedAt = result.finishedAt;
    build.tagState = result.tagState;
    build.imageId = build.tagCurrentImageId = result.imageId;
    build.imageSize = result.imageSize;
    build.actions = result.actions;
    build.steps[1].state = 'done';
    build.steps[1].finishedAt = build.finishedAt;
    publishDemoEvent('build-ended', build.id);
  }, 3500);
  return HttpResponse.json({ data: build }, { status: 202 });
}

export const buildHandlers = [
  http.get(root, () => HttpResponse.json({ data: builds.map(summary), hasMore: false })),
  http.get(`${root}/capabilities`, () => HttpResponse.json(capabilities)),
  http.get(`${root}/:id`, ({ params }) => {
    const data = builds.find((item) => item.id === params.id);
    return data ? HttpResponse.json({ data }) : missing();
  }),
  http.get(`${root}/:id/log`, ({ params }) => {
    const build = builds.find((item) => item.id === params.id);
    return build ? HttpResponse.json({ data: logs(build), truncated: false }) : missing();
  }),
  http.get(`${root}/:id/log.txt`, ({ params }) => {
    const build = builds.find((item) => item.id === params.id);
    return build
      ? HttpResponse.text(
          logs(build)
            .map((line) => line.text)
            .join('\n'),
        )
      : missing();
  }),
  http.post(root, async ({ request }) => {
    const body = await readJsonRecord(request);
    if (typeof body?.tag !== 'string' || !body.tag.trim())
      return HttpResponse.json({ error: 'Missing tag' }, { status: 400 });
    const source = body.source;
    const isObject = source && typeof source === 'object';
    if (
      !isObject ||
      !('dockerfile' in source) ||
      typeof source.dockerfile !== 'string' ||
      !source.dockerfile.trim()
    ) {
      return HttpResponse.json({ error: 'A Dockerfile is required in the demo' }, { status: 400 });
    }
    return start(body.tag, null, source.dockerfile);
  }),
  http.post(`${root}/:id/rebuild`, ({ params }) => {
    const build = builds.find((item) => item.id === params.id);
    return build ? start(build.tag, build.id, build.dockerfile) : missing();
  }),
  http.post(`${root}/:id/recreate`, async ({ params, request }) => {
    // The server reads the body before it looks the build up.
    const body = readRecreateBody(await readJsonRecord(request));
    if (!body) return HttpResponse.json({ error: 'Invalid recreate request' }, { status: 400 });
    const build = builds.find((item) => item.id === params.id);
    if (!build) return missing();
    if (!build.actions.recreate.allowed || body.imageId !== build.imageId)
      return HttpResponse.json({ error: 'The built image is not available' }, { status: 409 });
    const selected = body.containers.flatMap(
      (containerId) => containers.find((candidate) => candidate.id === containerId) ?? [],
    );
    if (selected.length !== body.containers.length)
      return HttpResponse.json({ error: 'Selected container not found' }, { status: 404 });
    const data = selected.map((container) => {
      const { id: containerId, name } = container;
      const rejection = updateRejection(container, true);
      if (rejection) return { containerId, name, error: rejection.message };
      return { containerId, name, operationId: startOperation(container, true, build.imageId) };
    });
    const refusals = data.flatMap((result) => result.error ?? []);
    if (refusals.length === data.length)
      return HttpResponse.json({ error: refusals[0] }, { status: 409 });
    return HttpResponse.json({ data }, { status: 202 });
  }),
  http.post(`${root}/:id/cancel`, ({ params }) => {
    const build = builds.find((item) => item.id === params.id);
    if (!build) return missing();
    if (build.status !== 'running')
      return HttpResponse.json({ error: 'Build ended' }, { status: 409 });
    build.status = 'cancelled';
    build.finishedAt = new Date().toISOString();
    build.actions = { ...build.actions, cancel: disabled, rebuild: allowed, delete: allowed };
    build.steps.pop();
    build.cursor = 1;
    publishDemoEvent('build-ended', build.id);
    return HttpResponse.json({ data: build });
  }),
  http.delete(`${root}/:id`, ({ params }) => {
    const index = builds.findIndex((item) => item.id === params.id);
    if (index < 0) return missing();
    if (!builds[index].actions.delete.allowed)
      return HttpResponse.json({ error: 'Build running' }, { status: 409 });
    builds.splice(index, 1);
    return new HttpResponse(null, { status: 204 });
  }),
];
