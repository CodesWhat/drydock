const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const running = vi.hoisted(
  () =>
    [] as Array<{
      command: string;
      image: string;
      kill: ReturnType<typeof vi.fn>;
      finish: (error?: Error) => void;
    }>,
);
const started = vi.hoisted(() => [] as string[]);

vi.mock('../configuration/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../configuration/index.js')>()),
  getSecurityConfiguration: () => mockGetSecurityConfiguration(),
}));

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));

vi.mock('./runtime.js', () => ({
  hasValidCommandPath: () => true,
  getTrivyDatabaseStatus: async () => ({ updatedAt: 'trivy:2026-01-01T00:00:00Z' }),
}));

vi.mock('./trivy-warmup.js', () => ({
  createTrivyDatabaseWarmup: () => async () => 'ready',
}));

vi.mock('./grype-warmup.js', () => ({
  createGrypeDatabaseWarmup: () => async () => 'ready',
}));

// Stands in for the scanner binaries: every run stays open until the test finishes it.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: (
    command: string,
    args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    const image = /img:[a-z0-9-]+/.exec(args.join(' '))?.[0] as string;
    const run = {
      command,
      image,
      kill: vi.fn(),
      finish: (error?: Error) => {
        running.splice(running.indexOf(run), 1);
        const report = command === 'trivy' ? { Results: [] } : { matches: [] };
        callback(error ?? null, JSON.stringify(report), '');
      },
    };
    running.push(run);
    started.push(`${command} ${image}`);
    return { kill: run.kill };
  },
}));

import {
  _resetTrivyQueueForTesting,
  clearDigestScanCache,
  generateImageSbom,
  scanImageForVulnerabilities,
  scanImageWithDedup,
} from './scan.js';

function configure(scanner: 'trivy' | 'grype' | 'both', concurrency: number) {
  const provider = { commandExplicit: true, timeout: 120_000, maxOutputBytes: 1024 * 1024 };
  mockGetSecurityConfiguration.mockReturnValue({
    enabled: true,
    scanner,
    backend: 'command',
    blockSeverities: ['CRITICAL'],
    trivy: { ...provider, command: 'trivy', server: '' },
    grype: { ...provider, command: 'grype' },
    syft: { ...provider, command: 'syft' },
    sbom: { enabled: true, formats: ['spdx-json'], generator: 'trivy' },
    signature: { verify: false, cosign: {} },
    scan: { concurrency },
  });
}

/** Let every queued continuation run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function images() {
  return running.map((run) => run.image);
}

async function finish(image: string, error?: Error) {
  for (const run of running.filter((candidate) => candidate.image === image)) {
    run.finish(error);
  }
  await settle();
}

beforeEach(() => {
  vi.stubEnv('TRIVY_SERVER', '');
  running.length = 0;
  started.length = 0;
  _resetTrivyQueueForTesting();
  clearDigestScanCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('one process-wide limit on running image scans', () => {
  test('runs no more image scans at once than the setting allows', async () => {
    configure('grype', 2);
    const scans = ['img:a', 'img:b', 'img:c'].map((image) =>
      scanImageForVulnerabilities({ image }),
    );
    await settle();

    expect(images()).toEqual(['img:a', 'img:b']);
    await finish('img:a');
    expect(images()).toEqual(['img:b', 'img:c']);
    await finish('img:b');
    await finish('img:c');
    await expect(Promise.all(scans)).resolves.toHaveLength(3);
  });

  test('starts waiting update and manual scans before background ones, each in order', async () => {
    configure('grype', 1);
    const scans = [
      scanImageForVulnerabilities({ image: 'img:first', background: true }),
      scanImageForVulnerabilities({ image: 'img:scheduled', background: true }),
      scanImageForVulnerabilities({ image: 'img:bulk', background: true }),
      scanImageForVulnerabilities({ image: 'img:update' }),
      scanImageForVulnerabilities({ image: 'img:manual' }),
    ];
    await settle();

    for (const image of ['img:first', 'img:update', 'img:manual', 'img:scheduled', 'img:bulk']) {
      expect(images()).toEqual([image]);
      await finish(image);
    }
    await Promise.all(scans);
  });

  test('counts one scan of both scanners once, so a limit of 1 cannot lock it up', async () => {
    configure('both', 1);
    const first = scanImageForVulnerabilities({ image: 'img:a' });
    const second = scanImageForVulnerabilities({ image: 'img:b' });
    await settle();

    expect([...started].sort()).toEqual(['grype img:a', 'trivy img:a']);
    await finish('img:a');
    expect(images()).toEqual(['img:b', 'img:b']);
    await finish('img:b');
    await expect(first).resolves.toMatchObject({ status: 'passed' });
    await expect(second).resolves.toMatchObject({ status: 'passed' });
  });

  test('frees the slot when a scan fails', async () => {
    configure('grype', 1);
    const failed = scanImageForVulnerabilities({ image: 'img:a' });
    const next = scanImageForVulnerabilities({ image: 'img:b' });
    await settle();

    await finish('img:a', new Error('boom'));
    await expect(failed).resolves.toMatchObject({ status: 'error' });
    expect(images()).toEqual(['img:b']);
    await finish('img:b');
    await next;
  });

  test('gives up a place in line at once when cancelled, without starting the scanner', async () => {
    configure('grype', 1);
    const holder = scanImageForVulnerabilities({ image: 'img:a' });
    const controller = new AbortController();
    const cancelled = scanImageForVulnerabilities({ image: 'img:b', signal: controller.signal });
    const next = scanImageForVulnerabilities({ image: 'img:c' });
    await settle();

    controller.abort(new Error('batch timed out'));
    await expect(cancelled).rejects.toThrow('batch timed out');
    expect(images()).toEqual(['img:a']);
    await finish('img:a');
    expect(images()).toEqual(['img:c']);
    await finish('img:c');
    await Promise.all([holder, next]);
  });

  test('frees the slot when a running scan is cancelled', async () => {
    configure('grype', 1);
    const controller = new AbortController();
    const cancelled = scanImageForVulnerabilities({ image: 'img:a', signal: controller.signal });
    const next = scanImageForVulnerabilities({ image: 'img:b' });
    await settle();

    const outcome = expect(cancelled).rejects.toThrow('stopped');
    controller.abort(new Error('stopped'));
    await finish('img:a', new Error('terminated'));
    await outcome;
    expect(images()).toEqual(['img:b']);
    await finish('img:b');
    await next;
  });

  test('lets callers that join a running scan do so without a slot', async () => {
    configure('grype', 1);
    const first = scanImageWithDedup({ image: 'img:a', digest: 'd1', background: true }, 60_000);
    const joined = scanImageWithDedup({ image: 'img:a', digest: 'd1' }, 60_000);
    await settle();

    expect(started).toEqual(['grype img:a']);
    await finish('img:a');
    await expect(Promise.all([first, joined])).resolves.toHaveLength(2);
  });

  test('moves a waiting background scan up when an update or manual scan joins it', async () => {
    configure('grype', 1);
    const holder = scanImageForVulnerabilities({ image: 'img:holder' });
    const ahead = scanImageForVulnerabilities({ image: 'img:ahead', background: true });
    await settle();
    const shared = scanImageWithDedup(
      { image: 'img:shared', digest: 'd2', background: true },
      60_000,
    );
    await settle();
    const joined = scanImageWithDedup({ image: 'img:shared', digest: 'd2' }, 60_000);

    await finish('img:holder');
    expect(images()).toEqual(['img:shared']);
    await finish('img:shared');
    await finish('img:ahead');
    await Promise.all([holder, ahead, shared, joined]);
  });

  test('keeps a shared scan in the background when only background callers join it', async () => {
    configure('grype', 1);
    const holder = scanImageForVulnerabilities({ image: 'img:holder' });
    await settle();
    const shared = scanImageWithDedup(
      { image: 'img:shared', digest: 'd3', background: true },
      60_000,
    );
    const joined = scanImageWithDedup(
      { image: 'img:shared', digest: 'd3', background: true },
      60_000,
    );
    const manual = scanImageForVulnerabilities({ image: 'img:manual' });

    await finish('img:holder');
    expect(images()).toEqual(['img:manual']);
    await finish('img:manual');
    await finish('img:shared');
    await Promise.all([holder, shared, joined, manual]);
  });

  test('runs waiting update Trivy commands before background ones', async () => {
    // With Grype as well, several scans hold slots and meet in the Trivy queue.
    configure('both', 4);
    const trivyImages = () =>
      running.filter((run) => run.command === 'trivy').map((run) => run.image);
    const scans = [
      scanImageForVulnerabilities({ image: 'img:first', background: true }),
      scanImageForVulnerabilities({ image: 'img:scheduled', background: true }),
      scanImageForVulnerabilities({ image: 'img:update' }),
    ];
    await settle();

    for (const image of ['img:first', 'img:update', 'img:scheduled']) {
      expect(trivyImages()).toEqual([image]);
      await finish(image);
    }
    await Promise.all(scans);
  });

  test('gives up a place in the Trivy queue at once when cancelled', async () => {
    configure('trivy', 4);
    const holder = scanImageForVulnerabilities({ image: 'img:a' });
    const controller = new AbortController();
    const cancelled = scanImageForVulnerabilities({ image: 'img:b', signal: controller.signal });
    const settled = vi.fn();
    cancelled.catch(settled);
    await settle();

    controller.abort(new Error('stopped'));
    await settle();
    expect(settled).toHaveBeenCalled();
    await finish('img:a');
    await holder;
  });

  test('does not hold SBOM generation behind the image scan limit', async () => {
    configure('grype', 1);
    const holder = scanImageForVulnerabilities({ image: 'img:a' });
    const sbom = generateImageSbom({ image: 'img:sbom' });
    await settle();

    expect(images().sort()).toEqual(['img:a', 'img:sbom']);
    await finish('img:sbom');
    await finish('img:a');
    await Promise.all([holder, sbom]);
  });

  test('keeps the slot until an aborted scanner has exited', async () => {
    configure('grype', 1);
    const controller = new AbortController();
    const aborted = scanImageForVulnerabilities({ image: 'img:a', signal: controller.signal });
    const outcome = expect(aborted).rejects.toThrow('cancelled');
    const next = scanImageForVulnerabilities({ image: 'img:b' });
    await settle();

    controller.abort(new Error('cancelled'));
    await settle();

    expect(running[0].kill).toHaveBeenCalledWith('SIGTERM');
    expect(images()).toEqual(['img:a']);
    await finish('img:a', new Error('terminated'));
    await outcome;
    expect(images()).toEqual(['img:b']);
    await finish('img:b');
    await next;
  });

  test('keeps the slot until both scanners of an aborted scan have exited', async () => {
    configure('both', 1);
    const controller = new AbortController();
    const aborted = scanImageForVulnerabilities({ image: 'img:a', signal: controller.signal });
    const outcome = expect(aborted).rejects.toThrow('cancelled');
    const next = scanImageForVulnerabilities({ image: 'img:b' });
    await settle();
    expect(running.map((run) => run.command).sort()).toEqual(['grype', 'trivy']);

    controller.abort(new Error('cancelled'));
    running.find((run) => run.command === 'grype')?.finish(new Error('terminated'));
    await settle();

    expect(running.map((run) => `${run.command} ${run.image}`)).toEqual(['trivy img:a']);
    await finish('img:a', new Error('terminated'));
    await outcome;
    expect(images()).toEqual(['img:b', 'img:b']);
    await finish('img:b');
    await next;
  });

  test('runs an urgent Trivy scan next when an SBOM holds Trivy', async () => {
    configure('trivy', 2);
    const sbom = generateImageSbom({ image: 'img:sbom' });
    await settle();
    expect(images()).toEqual(['img:sbom']);
    const scheduled = scanImageForVulnerabilities({ image: 'img:scheduled', background: true });
    await settle();
    const urgent = scanImageForVulnerabilities({ image: 'img:urgent' });
    await settle();

    for (const image of ['img:sbom', 'img:urgent', 'img:scheduled']) {
      expect(images()).toEqual([image]);
      await finish(image);
    }
    await Promise.all([sbom, urgent, scheduled]);
  });

  test('runs a waiting Trivy SBOM ahead of a scheduled scan', async () => {
    configure('trivy', 1);
    const runningScan = scanImageForVulnerabilities({ image: 'img:first' });
    await settle();
    const scheduled = scanImageForVulnerabilities({ image: 'img:scheduled', background: true });
    const sbom = generateImageSbom({ image: 'img:sbom' });
    await settle();

    for (const image of ['img:first', 'img:sbom', 'img:scheduled']) {
      expect(images()).toEqual([image]);
      await finish(image);
    }
    await Promise.all([runningScan, scheduled, sbom]);
  });

  test('lets an urgent Trivy scan pass a background one that has not started', async () => {
    configure('trivy', 2);
    const scans = [
      scanImageForVulnerabilities({ image: 'img:first', background: true }),
      scanImageForVulnerabilities({ image: 'img:scheduled', background: true }),
      scanImageForVulnerabilities({ image: 'img:update' }),
    ];
    await settle();

    for (const image of ['img:first', 'img:update', 'img:scheduled']) {
      expect(images()).toEqual([image]);
      await finish(image);
    }
    await Promise.all(scans);
  });

  describe('a scanner that does not exit', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    const flush = () => vi.advanceTimersByTimeAsync(0);

    test('is killed after an abort, and given up on so the slot frees', async () => {
      configure('grype', 1);
      const controller = new AbortController();
      const aborted = scanImageForVulnerabilities({ image: 'img:a', signal: controller.signal });
      const outcome = expect(aborted).rejects.toThrow('cancelled');
      const next = scanImageForVulnerabilities({ image: 'img:b' });
      await flush();
      const { kill } = running[0];

      controller.abort(new Error('cancelled'));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(kill.mock.calls).toEqual([['SIGTERM']]);
      await vi.advanceTimersByTimeAsync(1);
      expect(kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
      expect(images()).toEqual(['img:a']);
      await vi.advanceTimersByTimeAsync(5_000);

      await outcome;
      expect(images()).toEqual(['img:a', 'img:b']);
      // It exits long after being given up on, which changes nothing.
      running[0].finish(new Error('terminated'));
      running[0].finish();
      await next;
    });

    test('is killed after its timeout, and reported as timed out', async () => {
      configure('grype', 1);
      const scan = scanImageForVulnerabilities({ image: 'img:a' });
      await flush();
      const { kill } = running[0];

      await vi.advanceTimersByTimeAsync(125_000);
      expect(kill.mock.calls).toEqual([['SIGKILL']]);
      await vi.advanceTimersByTimeAsync(5_000);

      await expect(scan).resolves.toMatchObject({
        status: 'error',
        error: expect.stringContaining('Grype process timed out after 120000ms'),
      });
    });

    test('that exits on SIGKILL after its timeout is reported as timed out', async () => {
      configure('grype', 1);
      const scan = scanImageForVulnerabilities({ image: 'img:a' });
      await flush();

      await vi.advanceTimersByTimeAsync(125_000);
      running[0].finish(
        Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL', code: null }),
      );
      await flush();

      await expect(scan).resolves.toMatchObject({
        status: 'error',
        error: expect.stringContaining('Grype process timed out after 120000ms'),
      });
    });
  });
});
