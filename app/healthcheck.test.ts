import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  type HealthcheckDeps,
  isEntrypoint,
  PROBE_TIMEOUT_MS,
  type ProbeResponse,
  parsePort,
  probe,
  run,
} from './healthcheck.js';

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));

// Only the module-load tests reach the real default deps; keep them off the network.
vi.mock('node:https', () => ({ default: { get: mockGet } }));

const HEALTHCHECK_SOURCE = fileURLToPath(new URL('./healthcheck.ts', import.meta.url));

class FakeRequest extends EventEmitter {
  destroy = vi.fn();
}

type Scenario =
  | { statusCode: number | undefined }
  | { event: 'error' | 'timeout' }
  | { event: 'none' };

/** A fake `https.get` that plays one scenario and records the options it got. */
function createDeps(scenario: Scenario) {
  const request = new FakeRequest();
  const resume = vi.fn();
  const get = vi.fn((_options: unknown, callback: (response: ProbeResponse) => void) => {
    queueMicrotask(() => {
      if ('statusCode' in scenario) {
        callback({ statusCode: scenario.statusCode, resume });
      } else if (scenario.event !== 'none') {
        request.emit(scenario.event);
      }
    });
    return request;
  });
  return { deps: { get } as HealthcheckDeps, get, request, resume };
}

describe('parsePort', () => {
  test.each([
    ['3000', 3000],
    ['1', 1],
    ['65535', 65535],
    ['0443', 443],
  ])('accepts %s', (text, port) => {
    expect(parsePort(text)).toBe(port);
  });

  test.each([
    undefined,
    '',
    '0',
    '00000',
    '65536',
    '99999',
    '123456',
    '-1',
    '+80',
    ' 80',
    '80 ',
    '80abc',
    '8.0',
    '0x50',
  ])('rejects %s', (text) => {
    expect(parsePort(text)).toBeUndefined();
  });
});

describe('probe', () => {
  test.each([200, 204, 299])('resolves 0 for a %i', async (statusCode) => {
    const { deps, resume } = createDeps({ statusCode });
    expect(await probe(3000, deps)).toBe(0);
    expect(resume).toHaveBeenCalledOnce();
  });

  test.each([199, 301, 404, 503, undefined])('resolves 1 for a %s', async (statusCode) => {
    const { deps, resume } = createDeps({ statusCode });
    expect(await probe(3000, deps)).toBe(1);
    expect(resume).toHaveBeenCalledOnce();
  });

  test('asks for /health on loopback, skipping certificate verification', async () => {
    const { deps, get } = createDeps({ statusCode: 200 });
    await probe(8443, deps);
    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({
        host: '127.0.0.1',
        port: 8443,
        path: '/health',
        method: 'GET',
        rejectUnauthorized: false,
        agent: false,
        timeout: PROBE_TIMEOUT_MS,
      }),
      expect.any(Function),
    );
    expect(PROBE_TIMEOUT_MS).toBe(3000);
  });

  test('resolves 1 on a connection error', async () => {
    const { deps, request } = createDeps({ event: 'error' });
    expect(await probe(3000, deps)).toBe(1);
    expect(request.destroy).not.toHaveBeenCalled();
  });

  test('destroys the request and resolves 1 on a timeout', async () => {
    const { deps, request } = createDeps({ event: 'timeout' });
    expect(await probe(3000, deps)).toBe(1);
    expect(request.destroy).toHaveBeenCalledOnce();
  });
});

describe('run', () => {
  test('probes the port from argv[2]', async () => {
    const { deps, get } = createDeps({ statusCode: 200 });
    expect(await run(['node', 'healthcheck.js', '8443'], deps)).toBe(0);
    expect(get).toHaveBeenCalledWith(expect.objectContaining({ port: 8443 }), expect.any(Function));
  });

  test.each([[['node', 'healthcheck.js']], [['node', 'healthcheck.js', 'abc']]])(
    'fails without probing on argv %j',
    async (argv) => {
      const { deps, get } = createDeps({ statusCode: 200 });
      expect(await run(argv, deps)).toBe(1);
      expect(get).not.toHaveBeenCalled();
    },
  );

  test('passes through a failing probe', async () => {
    const { deps } = createDeps({ statusCode: 500 });
    expect(await run(['node', 'healthcheck.js', '3000'], deps)).toBe(1);
  });
});

describe('isEntrypoint', () => {
  const moduleUrl = new URL('./healthcheck.ts', import.meta.url).href;

  test('is true when argv[1] is this module', () => {
    expect(isEntrypoint(moduleUrl, HEALTHCHECK_SOURCE)).toBe(true);
  });

  test('resolves a relative argv[1]', () => {
    expect(isEntrypoint(moduleUrl, path.relative(process.cwd(), HEALTHCHECK_SOURCE))).toBe(true);
  });

  test('is false for another script or no script', () => {
    expect(isEntrypoint(moduleUrl, '/app/dist/index.js')).toBe(false);
    expect(isEntrypoint(moduleUrl, undefined)).toBe(false);
  });
});

describe('module load', () => {
  const originalArgv = [...process.argv];
  const originalExitCode = process.exitCode;

  afterEach(() => {
    process.argv = [...originalArgv];
    process.exitCode = originalExitCode;
    mockGet.mockReset();
    vi.resetModules();
  });

  test('does nothing when imported by another module', async () => {
    vi.resetModules();
    await import('./healthcheck.js');
    expect(mockGet).not.toHaveBeenCalled();
  });

  test('probes over https and sets the exit code when it is the process entry', async () => {
    vi.resetModules();
    const request = new FakeRequest();
    mockGet.mockImplementation((_options, callback) => {
      callback({ statusCode: 200, resume: vi.fn() });
      return request;
    });
    process.argv = ['node', HEALTHCHECK_SOURCE, '8443'];
    process.exitCode = undefined;
    await import('./healthcheck.js');
    expect(mockGet).toHaveBeenCalledWith(
      expect.objectContaining({ host: '127.0.0.1', port: 8443, path: '/health' }),
      expect.any(Function),
    );
    expect(process.exitCode).toBe(0);
  });

  test('exits 1 as the process entry when the probe fails', async () => {
    vi.resetModules();
    const request = new FakeRequest();
    mockGet.mockImplementation((_options, callback) => {
      callback({ statusCode: 503, resume: vi.fn() });
      return request;
    });
    process.argv = ['node', HEALTHCHECK_SOURCE, '8443'];
    process.exitCode = undefined;
    await import('./healthcheck.js');
    expect(process.exitCode).toBe(1);
  });
});
