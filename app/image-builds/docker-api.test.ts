import { PassThrough } from 'node:stream';
import { inspect } from 'node:util';
import Dockerode from 'dockerode';
import {
  cancelBuild,
  inspectImage,
  listImageUsers,
  openSessionSocket,
  pingBuilder,
  pushImage,
  removeImageName,
  startBuild,
  tagImage,
} from './docker-api.js';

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

  test('pushes with the login in a header debug output does not print', async () => {
    const stream = new PassThrough();
    const { docker, sent } = client(() => [null, stream]);
    const login = { username: 'bob', password: 'hunter2!', serveraddress: 'r.test' };

    await pushImage(docker, 'r.test/app', 'v1', login, new AbortController().signal);

    expect(sent[0].path).toBe('/images/r.test/app/push?tag=v1');
    const header = sent[0].request.headers['X-Registry-Auth'];
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual(login);
    expect(sent[0].printed).not.toContain(header);
  });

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
  function images(overrides: Record<string, unknown>) {
    const image = { tag: vi.fn(), inspect: vi.fn(), remove: vi.fn(), ...overrides };
    const getImage = vi.fn(() => image);
    return { docker: { getImage } as unknown as Dockerode, image, getImage };
  }

  test('tags and removes by name', async () => {
    const { docker, image, getImage } = images({});

    await tagImage(docker, 'sha256:a', 'me/app', 'v1');
    await removeImageName(docker, 'drydock-build:1');

    expect(getImage.mock.calls).toEqual([['sha256:a'], ['drydock-build:1']]);
    expect(image.tag).toHaveBeenCalledWith({ repo: 'me/app', tag: 'v1' });
    expect(image.remove).toHaveBeenCalledWith();
  });

  test('answers undefined only for a missing image', async () => {
    const found = images({ inspect: vi.fn().mockResolvedValue({ Id: 'x' }) });
    const missing = images({ inspect: vi.fn().mockRejectedValue({ statusCode: 404 }) });
    const broken = images({ inspect: vi.fn().mockRejectedValue(new Error('down')) });

    await expect(inspectImage(found.docker, 'a')).resolves.toEqual({ Id: 'x' });
    await expect(inspectImage(missing.docker, 'a')).resolves.toBeUndefined();
    await expect(inspectImage(broken.docker, 'a')).rejects.toThrow('down');
  });

  test('lists containers configured with a name, whatever spelling or state', async () => {
    const inspectContainer = vi.fn().mockResolvedValue({ Config: { Image: 'me/app:v1' } });
    const docker = {
      listContainers: vi.fn().mockResolvedValue([
        { Id: 'c1', Names: ['/web'], Image: 'docker.io/me/app:v1', State: 'running' },
        { Id: 'c2', Names: [], Image: 'sha256:old', State: 'exited' },
        { Id: 'c3', Names: ['/other'], Image: 'me/app:v2', State: 'running' },
      ]),
      getContainer: vi.fn(() => ({ inspect: inspectContainer })),
    } as unknown as Dockerode;

    await expect(listImageUsers(docker, 'me/app:v1')).resolves.toEqual([
      { id: 'c1', name: 'web', running: true },
      { id: 'c2', name: 'c2', running: false },
    ]);
    expect(inspectContainer).toHaveBeenCalledTimes(1);
  });
});
