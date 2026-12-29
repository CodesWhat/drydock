import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import Dockerode from 'dockerode';
import { exportDockerImage, type LocalImageSource } from './local-image-source.js';
import { scanImageForVulnerabilities } from './scan.js';

const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
vi.mock('../configuration/index.js', async () => ({
  ...(await vi.importActual<typeof import('../configuration/index.js')>(
    '../configuration/index.js',
  )),
  getSecurityConfiguration: () => mockGetSecurityConfiguration(),
}));

const mockExecFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async () => ({
  ...(await vi.importActual<typeof import('node:child_process')>('node:child_process')),
  execFile: mockExecFile,
}));

const imageId = ['sha256', '1'.repeat(64)].join(':');
const image = `app1@${imageId}`;
const LIMIT = 120_000;

/** An export stream the test feeds by hand. */
const manualStream = () => new Readable({ read() {} });

async function startScan(exportImage: LocalImageSource['exportImage'], signal?: AbortSignal) {
  const mkdtemp = vi.spyOn(fs.promises, 'mkdtemp');
  const source = { imageId, exportImage: vi.fn(exportImage) };
  const scan = scanImageForVulnerabilities({ image, localImage: source, signal });
  await until(() => source.exportImage.mock.calls.length > 0);
  const directory = (await mkdtemp.mock.results[0].value) as string;
  return { scan, directory, request: source.exportImage.mock.calls[0][0] as AbortSignal };
}

/** Let the file system catch up while the deadline clock stands still. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** `vi.waitFor` moves a faked clock, so wait on real I/O turns instead. */
async function until(condition: () => boolean) {
  while (!condition()) {
    await settle();
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  mockGetSecurityConfiguration.mockReturnValue({
    enabled: true,
    scanner: 'grype',
    blockSeverities: ['CRITICAL'],
    grype: { command: 'grype', commandExplicit: true, timeout: 600_000 },
    trivy: { command: 'trivy', timeout: 600_000, server: '' },
    signature: { verify: false },
    sbom: { enabled: false, formats: [] },
  });
  mockExecFile.mockImplementation((_command, _args, _options, callback) => {
    callback(null, JSON.stringify({ matches: [] }), '');
    return { exitCode: 0 };
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('local image export deadlines', () => {
  test('fails as a scan error when the engine never starts the export', async () => {
    const { scan, directory, request } = await startScan(() => new Promise<never>(() => {}));

    await vi.advanceTimersByTimeAsync(LIMIT);

    await expect(scan).resolves.toMatchObject({
      status: 'error',
      error: expect.stringContaining('did not start the export within 120000ms'),
    });
    expect(request.aborted).toBe(true);
    expect(fs.existsSync(directory)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('destroys a stream that arrives after the deadline', async () => {
    let answer!: (stream: Readable) => void;
    const late = manualStream();
    const { scan } = await startScan(
      () =>
        new Promise<Readable>((resolve) => {
          answer = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(LIMIT);
    await scan;

    answer(late);
    await settle();

    expect(late.destroyed).toBe(true);
    // A reset on the abandoned socket must not become an uncaught error.
    expect(() => late.emit('error', new Error('reset'))).not.toThrow();
  });

  test('ignores a refusal that arrives after the deadline', async () => {
    let refuse!: (error: Error) => void;
    const { scan } = await startScan(
      () =>
        new Promise<never>((_resolve, reject) => {
          refuse = reject;
        }),
    );
    await vi.advanceTimersByTimeAsync(LIMIT);
    await scan;

    refuse(new Error('too late'));

    await settle();
  });

  test('accepts an export that starts just before the deadline', async () => {
    let answer!: (stream: Readable) => void;
    const { scan } = await startScan(
      () =>
        new Promise<Readable>((resolve) => {
          answer = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(LIMIT - 1);
    answer(Readable.from([Buffer.from('archive')]));

    await expect(scan).resolves.toMatchObject({ status: 'passed' });
    expect(vi.getTimerCount()).toBe(0);
  });

  test('has no total limit while data keeps arriving', async () => {
    const stream = manualStream();
    const { scan } = await startScan(async () => stream);

    for (let chunk = 0; chunk < 4; chunk += 1) {
      stream.push(Buffer.from('chunk'));
      await until(() => stream.readableLength === 0 && vi.getTimerCount() === 1);
      await vi.advanceTimersByTimeAsync(LIMIT - 1);
    }
    stream.push(null);

    await expect(scan).resolves.toMatchObject({ status: 'passed' });
    expect(vi.getTimerCount()).toBe(0);
  });

  test('fails as a scan error when the stream goes quiet', async () => {
    const stream = manualStream();
    const { scan, directory, request } = await startScan(async () => stream);
    stream.push(Buffer.from('chunk'));
    await until(() => stream.readableLength === 0 && vi.getTimerCount() === 1);

    await vi.advanceTimersByTimeAsync(LIMIT);

    await expect(scan).resolves.toMatchObject({
      status: 'error',
      error: expect.stringContaining('sent no data for 120000ms'),
    });
    expect(stream.destroyed).toBe(true);
    expect(request.aborted).toBe(true);
    expect(fs.existsSync(directory)).toBe(false);
  });

  test('a scan aborted before the engine answers cancels the request and cleans up', async () => {
    const controller = new AbortController();
    const reason = new Error('scan cancelled');
    const { scan, directory, request } = await startScan(
      () => new Promise<never>(() => {}),
      controller.signal,
    );
    const refused = expect(scan).rejects.toBe(reason);

    controller.abort(reason);

    await refused;
    expect(request.aborted).toBe(true);
    expect(fs.existsSync(directory)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('exportDockerImage', () => {
  test('closes the request to an engine that never answers', async () => {
    vi.useRealTimers();
    let closed!: () => void;
    const connectionClosed = new Promise<void>((resolve) => {
      closed = resolve;
    });
    let received!: () => void;
    const requested = new Promise<void>((resolve) => {
      received = resolve;
    });
    const server = http.createServer((request) => {
      request.socket.on('close', closed);
      received();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const docker = new Dockerode({
      host: '127.0.0.1',
      port: (server.address() as AddressInfo).port,
      protocol: 'http',
    });
    const controller = new AbortController();

    const exported = exportDockerImage(docker.getImage(imageId), controller.signal);
    const refused = expect(exported).rejects.toThrow();
    await requested;
    controller.abort();

    await refused;
    await connectionClosed;
    server.close();
  });

  test('calls a handle with no modem of its own as it is', async () => {
    const get = vi.fn().mockResolvedValue('archive');

    await expect(exportDockerImage({ get }, undefined)).resolves.toBe('archive');
  });
});
