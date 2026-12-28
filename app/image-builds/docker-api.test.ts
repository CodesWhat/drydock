import { PassThrough } from 'node:stream';
import { inspect } from 'node:util';
import Dockerode from 'dockerode';
import {
  cancelBuild,
  DOCKER_REQUEST_MS,
  dockerEndpoint,
  inspectImage,
  listImageUsers,
  openSessionSocket,
  pingBuilder,
  pushImage,
  readDaemonId,
  removeImageName,
  startBuild,
  tagImage,
} from './docker-api.js';
import { BUILT_IMAGE_REFERENCE_LABEL } from './recreate-reference.js';

type Sent = { request: Record<string, any>; data: unknown; printed: string; path: string };

/** A real dockerode client whose modem never touches a socket. */
function client(answer: (sent: Sent) => [error: unknown, result?: unknown]) {
  const docker = new Dockerode({ socketPath: '/nowhere.sock' });
  const sent: Sent[] = [];
  const modem = docker.modem as any;
  modem.headers = { 'X-Watcher': 'kept' };
  modem.buildRequest = (request: any, _context: unknown, data: unknown, callback: any) => {
    const entry = { request, data, printed: inspect(request, { depth: null }), path: request.path };
    sent.push(entry);
    const [error, result] = answer(entry);
    callback(error, result);
  };
  return { docker, sent };
}

describe('docker build calls', () => {
  test.each([
    ['2', 'buildkit'],
    ['1', 'classic'],
    [undefined, 'classic'],
  ])('reads Builder-Version %s from the ping headers', async (version, builder) => {
    const resume = vi.fn();
    const { docker, sent } = client(() => [
      null,
      { headers: { 'builder-version': version }, resume },
    ]);

    await expect(pingBuilder(docker)).resolves.toBe(builder);
    expect(sent[0].path).toBe('/_ping');
    expect(resume).toHaveBeenCalled();
  });

  test('sends a build with its context and keeps the arguments out of debug output', async () => {
    const stream = new PassThrough();
    const { docker, sent } = client(() => [null, stream]);
    const context = Buffer.from('tar');

    await expect(
      startBuild(
        docker,
        { t: 'drydock-build:1', buildargs: { PASSWORD: 'hunter2!' } },
        context,
        new AbortController().signal,
      ),
    ).resolves.toBe(stream);

    expect(sent[0].path).toContain('hunter2');
    expect(sent[0].printed).not.toContain('hunter2');
    expect(sent[0].printed).not.toContain('kept');
    expect(sent[0].data).toBe(context);
    expect(sent[0].request.headers).toMatchObject({
      'X-Watcher': 'kept',
      'Content-Type': 'application/x-tar',
    });
    expect(sent[0].request.maxRedirects).toBe(0);
    sent[0].request.path = '/changed';
    expect(sent[0].request.path).toBe('/changed');
  });

  test('rejects when the daemon refuses', async () => {
    const { docker } = client(() => [new Error('(HTTP code 500) server error')]);

    await expect(cancelBuild(docker, 'b1')).rejects.toThrow('HTTP code 500');
  });

  test('cancels by build id', async () => {
    const { docker, sent } = client(() => [null, '']);

    await cancelBuild(docker, 'b1');

    expect(sent[0].path).toBe('/build/cancel?id=b1');
    expect(sent[0].request.method).toBe('POST');
  });

  test.each(['a', 'ab', 'abc'])(
    'pushes with padded URL-safe registry auth for %s without logging it',
    async (suffix) => {
      const stream = new PassThrough();
      const { docker, sent } = client(() => [null, stream]);
      const login = { username: 'bob', password: `ÿ?>${suffix}`, serveraddress: 'r.test' };

      await pushImage(docker, 'r.test/app', 'v1', login, new AbortController().signal);

      expect(sent[0].path).toBe('/images/r.test/app/push?tag=v1');
      const header = sent[0].request.headers['X-Registry-Auth'];
      expect(header.length % 4).toBe(0);
      expect(header).toMatch(/^[A-Za-z0-9_-]+={0,2}$/);
      expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual(login);
      expect(sent[0].printed).not.toContain(header);
    },
  );

  test('opens a session with no body framing and turns the socket timeout off', async () => {
    const socket = Object.assign(new PassThrough(), { setTimeout: vi.fn() });
    const { docker, sent } = client(() => [null, socket]);

    await expect(
      openSessionSocket(docker, { Upgrade: 'h2c', 'X-Method': ['a', 'b'] }),
    ).resolves.toBe(socket);

    expect(sent[0].request.headers).toMatchObject({
      Upgrade: 'h2c',
      Connection: 'Upgrade',
      'Content-Length': 0,
      'X-Method': ['a', 'b'],
      'X-Watcher': 'kept',
    });
    expect(sent[0].request.headers).not.toHaveProperty('Transfer-Encoding');
    expect(socket.setTimeout).toHaveBeenCalledWith(0);
  });

  test('fails a session the daemon does not upgrade', async () => {
    const { docker } = client(() => [new Error('(HTTP code 200) unexpected')]);

    await expect(openSessionSocket(docker, {})).rejects.toThrow('unexpected');
  });

  test('gives up on a session after the limit and destroys a late socket', async () => {
    vi.useFakeTimers();
    const docker = new Dockerode({ socketPath: '/nowhere.sock' });
    let answer: (error: unknown, result: unknown) => void = () => undefined;
    (docker.modem as any).buildRequest = (_r: unknown, _c: unknown, _d: unknown, callback: any) => {
      answer = callback;
    };
    const opening = openSessionSocket(docker, {});
    const failure = expect(opening).rejects.toThrow('in time');
    await vi.advanceTimersByTimeAsync(10_000);
    await failure;

    const late = new PassThrough();
    answer(null, late);
    await vi.advanceTimersByTimeAsync(0);

    expect(late.destroyed).toBe(true);
    vi.useRealTimers();
  });
});

describe('docker image calls', () => {
  test('tags and removes by name with bounded Docker requests', async () => {
    const { docker, sent } = client(() => [null, '']);
    await tagImage(docker, 'sha256:a', 'me/app', 'v1');
    await removeImageName(docker, 'drydock-build:1');
    expect(sent.map(({ path, request }) => [path, request.method])).toEqual([
      ['/images/sha256:a/tag?repo=me%2Fapp&tag=v1', 'POST'],
      ['/images/drydock-build:1', 'DELETE'],
    ]);
    expect(sent[0].request.signal).toBeInstanceOf(AbortSignal);
    expect(sent[1].request.signal).toBeInstanceOf(AbortSignal);
  });

  test('answers undefined only for a missing image', async () => {
    const found = client(() => [null, { Id: 'x' }]);
    const missing = client(() => [{ statusCode: 404 }]);
    const broken = client(() => [new Error('down')]);

    await expect(inspectImage(found.docker, 'a')).resolves.toEqual({ Id: 'x' });
    expect(found.sent[0].path).toBe('/images/a/json');
    await expect(inspectImage(missing.docker, 'a')).resolves.toBeUndefined();
    await expect(inspectImage(broken.docker, 'a')).rejects.toThrow('down');
  });

  test('lists containers configured with a name, ignoring a removed one', async () => {
    const { docker, sent } = client(({ path }) => {
      if (path.startsWith('/containers/json')) {
        return [
          null,
          [
            { Id: 'c1', Names: ['/web'], Image: 'docker.io/me/app:v1', State: 'running' },
            { Id: 'c2', Names: [], Image: 'sha256:old', State: 'exited' },
            { Id: 'c3', Names: ['/other'], Image: 'me/app:v2', State: 'running' },
            { Id: 'removed', Names: [], Image: 'sha256:gone', State: 'exited' },
          ],
        ];
      }
      return path.includes('removed')
        ? [{ statusCode: 404 }]
        : [null, { Config: { Image: 'me/app:v1' } }];
    });

    await expect(listImageUsers(docker, 'me/app:v1')).resolves.toEqual([
      { id: 'c1', name: 'web', running: true },
      { id: 'c2', name: 'c2', running: false },
    ]);
    expect(sent.map(({ path }) => path)).toEqual([
      '/containers/json?all=true',
      '/containers/c2/json',
      '/containers/removed/json',
    ]);
  });

  test.each(['container label', 'baked label', 'missing image'])(
    'lists pinned local builds only when their tag is supported by the %s case',
    async (source) => {
      const imageId = `sha256:${'a'.repeat(64)}`;
      const tag = 'me/app:v1';
      const labels = { [BUILT_IMAGE_REFERENCE_LABEL]: `${imageId} ${tag}` };
      const { docker, sent } = client(({ path }) => {
        if (path.startsWith('/containers/json')) {
          return [
            null,
            [
              {
                Id: 'c1',
                Names: ['/web'],
                Image: 'unrelated/alias:current',
                State: 'running',
                Labels: labels,
              },
            ],
          ];
        }
        if (path.startsWith('/containers/')) {
          return [null, { Image: imageId, Config: { Image: imageId, Labels: labels } }];
        }
        if (source === 'missing image') return [{ statusCode: 404 }];
        return [null, { Id: imageId, Config: { Labels: source === 'baked label' ? labels : {} } }];
      });

      await expect(listImageUsers(docker, tag)).resolves.toEqual(
        source === 'container label' ? [{ id: 'c1', name: 'web', running: true }] : [],
      );
      expect(sent.map(({ path }) => path)).toEqual([
        '/containers/json?all=true',
        '/containers/c1/json',
        `/images/${imageId}/json`,
      ]);
    },
  );

  test('propagates unexpected container lookup errors', async () => {
    const { docker } = client(({ path }) =>
      path.startsWith('/containers/json')
        ? [null, [{ Id: 'c2', Image: 'sha256:old' }]]
        : [new Error('down')],
    );
    await expect(listImageUsers(docker, 'me/app:v1')).rejects.toThrow('down');
  });

  test('aborts the transport if a Docker read never answers', async () => {
    vi.useFakeTimers();
    try {
      const docker = new Dockerode({ socketPath: '/nowhere.sock' });
      let signal: AbortSignal | undefined;
      (docker.modem as any).buildRequest = (request: { signal: AbortSignal }) => {
        signal = request.signal;
      };
      const checking = expect(inspectImage(docker, 'a')).rejects.toMatchObject({
        name: 'TimeoutError',
      });
      await vi.advanceTimersByTimeAsync(DOCKER_REQUEST_MS);
      await checking;
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test('honors cancellation from the operation on a Docker read', async () => {
    const docker = new Dockerode({ socketPath: '/nowhere.sock' });
    (docker.modem as any).buildRequest = () => undefined;
    const operation = new AbortController();
    const checking = expect(inspectImage(docker, 'a', operation.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    operation.abort();
    await checking;
  });

  test('reads daemon IDs and derives fallback endpoints', async () => {
    const { docker, sent } = client(() => [null, { ID: 'same-daemon' }]);
    await expect(readDaemonId(docker)).resolves.toBe('same-daemon');
    expect(sent[0].path).toBe('/info');
    expect(dockerEndpoint(docker)).toContain('/nowhere.sock');
    expect(dockerEndpoint(new Dockerode({ host: 'remote.host', port: 2375 }))).toContain(
      'remote.host',
    );
    expect(dockerEndpoint({} as Dockerode)).toBeUndefined();
    await expect(readDaemonId(client(() => [null, {}]).docker)).resolves.toBeUndefined();
  });
});
