import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import * as configuration from '../../configuration/index.js';
import * as registry from '../../registry/index.js';
import * as storeContainer from '../../store/container.js';
import { _resetRegistryWebhookFreshStateForTests } from '../../watchers/registry-webhook-fresh.js';
import { requireJsonContentTypeForMutations } from '../json-content-type.js';
import { isJsonRequestBody } from './distribution-content-type.js';
import * as registryWebhookRouter from './registry.js';

const HMAC_SECRET = 'webhook-secret';
const STATIC_SECRET = 'static-secret-0123456789';
const DIGEST = 'sha256:5b0bcabd1ed22e9fb1310cf6c2dec7cdef19f0ad69efa1f392e94a4333501270';
const MANIFEST_V2 = 'application/vnd.docker.distribution.manifest.v2+json';
const EVENTS_V1 = 'application/vnd.docker.distribution.events.v1+json';
const EVENTS_V2 = 'application/vnd.docker.distribution.events.v2+json';

const hostMatcher = (host: string) => (image: { registry: { url: string } }) =>
  new URL(image.registry.url).host === host;

function pushEvent(target: Record<string, unknown>, host: string | undefined) {
  return {
    id: 'a3d2d8c8-3d4c-4b7e-9c1f-1d6a5d1d8c11',
    timestamp: '2026-12-01T10:00:00.000000000Z',
    action: 'push',
    target: { mediaType: MANIFEST_V2, size: 708, digest: DIGEST, length: 708, ...target },
    request: { id: 'f4a8', addr: '10.0.0.5:44312', ...(host ? { host } : {}), method: 'PUT' },
    actor: {},
    source: { addr: 'registry:5000', instanceID: 'b7f1f8e4' },
  };
}

const gitlabPush = (tag: string | undefined = 'v1.2.3') =>
  pushEvent(
    {
      repository: 'group/project/image',
      ...(tag ? { tag } : {}),
      url: `https://registry.gitlab.example.com/v2/group/project/image/manifests/${DIGEST}`,
    },
    'registry.gitlab.example.com',
  );

const registryPush = (repository: string, tag: string | undefined) =>
  pushEvent(
    {
      repository,
      ...(tag ? { tag } : {}),
      url: `http://registry.example.com:5000/v2/${repository}/manifests/${DIGEST}`,
    },
    'registry.example.com:5000',
  );

function sign(payload: string): string {
  return `sha256=${createHmac('sha256', HMAC_SECRET).update(payload).digest('hex')}`;
}

describe('api/webhooks/registry Docker Distribution E2E', () => {
  const watchContainer = vi.fn().mockResolvedValue(undefined);
  let server: ReturnType<ReturnType<typeof express>['listen']>;
  let baseUrl: string;

  beforeAll(async () => {
    const auth = {
      distribution: { modes: ['bearer', 'path'], staticSecret: STATIC_SECRET },
      harbor: { modes: ['bearer'], staticSecret: STATIC_SECRET },
    };
    vi.spyOn(configuration, 'getWebhookConfiguration').mockReturnValue({
      enabled: true,
      secret: HMAC_SECRET,
      token: '',
      tokens: { watchall: '', watch: '', update: '' },
      staticsecret: STATIC_SECRET,
      registries: { distribution: { modes: 'bearer,path' }, harbor: { modes: 'bearer' } },
    } as never);
    vi.spyOn(configuration, 'getRegistryWebhookAuthConfiguration').mockReturnValue(auth as never);
    vi.spyOn(storeContainer, 'getContainers').mockReturnValue([
      {
        id: 'gitlab-image',
        watcher: 'local',
        image: {
          name: 'group/project/image',
          registry: { url: 'https://registry.gitlab.example.com/v2' },
        },
      },
      {
        id: 'nginx',
        watcher: 'local',
        image: { name: 'library/nginx', registry: { url: 'https://registry.example.com:5000/v2' } },
      },
      {
        id: 'redis',
        watcher: 'local',
        image: { name: 'library/redis', registry: { url: 'https://registry.example.com:5000/v2' } },
      },
      {
        id: 'hub-lookalike',
        watcher: 'local',
        image: {
          name: 'group/project/image',
          registry: { url: 'https://registry-1.docker.io/v2' },
        },
      },
    ] as never);
    vi.spyOn(registry, 'getState').mockReturnValue({
      watcher: { 'docker.local': { watchContainer } },
      registry: {
        gitlab: { type: 'gitlab', match: hostMatcher('registry.gitlab.example.com') },
        local: { type: 'custom', match: hostMatcher('registry.example.com:5000') },
        hub: { type: 'hub', match: () => true },
      },
    } as never);

    // Mirrors how api.ts mounts the content-type guard and the JSON body parser.
    const app = express();
    app.use(requireJsonContentTypeForMutations);
    app.use(
      express.json({
        limit: '256kb',
        type: isJsonRequestBody,
        verify: (req, _res, buffer) => {
          (req as { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
        },
      }),
    );
    app.use('/webhooks/registry', registryWebhookRouter.init());
    app.post('/other', (_req, res) => {
      res.status(200).json({ ok: true });
    });
    server = await new Promise((resolve) => {
      const started = app.listen(0, '127.0.0.1', () => resolve(started));
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error?: Error) => (error ? reject(error) : resolve()));
    });
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    watchContainer.mockClear();
    _resetRegistryWebhookFreshStateForTests();
  });

  const post = (
    path: string,
    body: unknown,
    contentType: string,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': contentType,
        authorization: `Bearer ${STATIC_SECRET}`,
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  const watchedIds = () => watchContainer.mock.calls.map(([container]) => container.id).sort();

  test('a GitLab envelope with the v1 events type checks the matching watched image', async () => {
    const response = await post(
      '/webhooks/registry/distribution',
      { events: [gitlabPush()] },
      EVENTS_V1,
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      message: 'Registry webhook processed',
      result: {
        provider: 'distribution',
        referencesMatched: 1,
      },
    });
    expect(watchedIds()).toEqual(['gitlab-image']);
  });

  test('the response is the same whether or not the envelope matched a watched image', async () => {
    const matched = await post(
      '/webhooks/registry/distribution',
      { events: [gitlabPush()] },
      EVENTS_V2,
    );
    const matchedBody = await matched.json();
    watchContainer.mockClear();

    const unknownRepository = await post(
      '/webhooks/registry/distribution',
      {
        events: [
          pushEvent(
            { repository: 'group/project/unwatched', tag: 'v1' },
            'registry.gitlab.example.com',
          ),
        ],
      },
      EVENTS_V2,
    );
    const unknownRepositoryBody = await unknownRepository.json();

    const unknownHost = await post(
      '/webhooks/registry/distribution',
      {
        events: [
          pushEvent({ repository: 'group/project/image', tag: 'v1' }, 'registry.elsewhere.example'),
        ],
      },
      EVENTS_V2,
    );
    const unknownHostBody = await unknownHost.json();

    expect([matched.status, unknownRepository.status, unknownHost.status]).toEqual([202, 202, 202]);
    expect(unknownRepositoryBody).toEqual(matchedBody);
    expect(unknownHostBody).toEqual(matchedBody);
    expect(watchContainer).not.toHaveBeenCalled();
  });

  test('a host-less event checks nothing while several distribution registries are configured', async () => {
    const response = await post(
      '/webhooks/registry/distribution',
      { events: [pushEvent({ repository: 'group/project/image', tag: 'v1' }, undefined)] },
      EVENTS_V2,
    );

    expect(response.status).toBe(202);
    expect(watchContainer).not.toHaveBeenCalled();
  });

  test('a registry:2 envelope with the v2 events type checks the matching image', async () => {
    const response = await post(
      '/webhooks/registry/distribution',
      { events: [registryPush('library/nginx', 'latest')] },
      EVENTS_V2,
    );

    expect(response.status).toBe(202);
    expect(watchedIds()).toEqual(['nginx']);
  });

  test('plain application/json with the envelope shape works too', async () => {
    const response = await post(
      '/webhooks/registry/distribution',
      { events: [registryPush('library/nginx', 'latest')] },
      'application/json',
    );

    expect(response.status).toBe(202);
    expect(watchedIds()).toEqual(['nginx']);
  });

  test('the path secret form works with the events type', async () => {
    const response = await post(
      `/webhooks/registry/distribution/${STATIC_SECRET}`,
      { events: [registryPush('library/nginx', 'latest')] },
      EVENTS_V1,
      { authorization: '' },
    );

    expect(response.status).toBe(202);
    expect(watchedIds()).toEqual(['nginx']);
  });

  test('the bare HMAC endpoint detects the envelope and keeps requiring a signature', async () => {
    const body = JSON.stringify({ events: [registryPush('library/nginx', 'latest')] });

    const unsigned = await post('/webhooks/registry', body, EVENTS_V2, { authorization: '' });
    expect(unsigned.status).toBe(401);

    const signed = await post('/webhooks/registry', body, EVENTS_V2, {
      authorization: '',
      'x-registry-signature': sign(body),
    });
    expect(signed.status).toBe(202);
    const json = (await signed.json()) as { result: { provider: string } };
    expect(json.result.provider).toBe('distribution');
    expect(watchedIds()).toEqual(['nginx']);
  });

  test('a digest-only manifest push still matches the watched image by repository', async () => {
    const response = await post(
      '/webhooks/registry/distribution',
      { events: [registryPush('library/redis', undefined)] },
      EVENTS_V2,
    );

    expect(response.status).toBe(202);
    expect(watchedIds()).toEqual(['redis']);
  });

  test('several events in one envelope each trigger their matching image', async () => {
    const response = await post(
      '/webhooks/registry/distribution',
      {
        events: [
          registryPush('library/nginx', 'latest'),
          registryPush('library/redis', '7'),
          gitlabPush('v2'),
          registryPush('library/unwatched', 'x'),
        ],
      },
      EVENTS_V2,
    );

    expect(response.status).toBe(202);
    const json = (await response.json()) as { result: Record<string, number> };
    expect(json.result).toEqual({ provider: 'distribution', referencesMatched: 4 });
    expect(watchedIds()).toEqual(['gitlab-image', 'nginx', 'redis']);
  });

  test('an envelope host nobody configured does not touch another registry with the same path', async () => {
    const event = pushEvent(
      { repository: 'group/project/image', tag: 'v1' },
      'registry.elsewhere.example',
    );
    const response = await post('/webhooks/registry/distribution', { events: [event] }, EVENTS_V2);

    expect(response.status).toBe(202);
    expect(watchContainer).not.toHaveBeenCalled();
  });

  test('pull events are ignored with a 2xx and no check', async () => {
    const response = await post(
      '/webhooks/registry/distribution',
      { events: [{ ...registryPush('library/nginx', 'latest'), action: 'pull' }] },
      EVENTS_V2,
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      message: 'Registry webhook processed',
      result: {
        provider: 'distribution',
        referencesMatched: 0,
      },
    });
    expect(watchContainer).not.toHaveBeenCalled();
  });

  test.each([
    ['events is not an array', { events: 'push' }],
    ['events is empty', { events: [] }],
    ['an event has no action', { events: [{ target: { repository: 'library/nginx' } }] }],
    ['an entry is not an object', { events: ['push'] }],
    ['there is no events key', { notEvents: true }],
  ])('a malformed envelope returns 400 when %s', async (_name, body) => {
    const response = await post('/webhooks/registry/distribution', body, EVENTS_V2);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      code: 'bad-request',
      error: 'Unsupported registry webhook payload',
    });
    expect(watchContainer).not.toHaveBeenCalled();
  });

  test('a body that is not JSON returns 400', async () => {
    const response = await post('/webhooks/registry/distribution', '{"events": [', EVENTS_V2);

    expect(response.status).toBe(400);
    expect(watchContainer).not.toHaveBeenCalled();
  });

  test('an envelope sent to another provider path is a provider mismatch', async () => {
    const response = await post(
      '/webhooks/registry/harbor',
      { events: [registryPush('library/nginx', 'latest')] },
      EVENTS_V2,
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      code: 'bad-request',
      error: 'Registry webhook payload does not match the provider in the URL',
    });
  });

  test('a wrong static secret is refused', async () => {
    const response = await post(
      '/webhooks/registry/distribution',
      { events: [registryPush('library/nginx', 'latest')] },
      EVENTS_V2,
      { authorization: 'Bearer nope-nope-nope-nope' },
    );

    expect(response.status).toBe(401);
    expect(watchContainer).not.toHaveBeenCalled();
  });

  test('the events media type stays rejected on every other route', async () => {
    const response = await post('/other', { events: [] }, EVENTS_V2);

    expect(response.status).toBe(415);
    await expect(response.json()).resolves.toEqual({
      code: 'unsupported-media-type',
      error: 'Content-Type must be application/json',
    });
  });

  test('an unrelated media type is still rejected on the registry webhook', async () => {
    const response = await post(
      '/webhooks/registry/distribution',
      JSON.stringify({ events: [registryPush('library/nginx', 'latest')] }),
      'text/plain',
    );

    expect(response.status).toBe(415);
  });
});
