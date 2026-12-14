const mocks = vi.hoisted(() => ({
  childArgs: [] as unknown[],
  getContainersRaw: vi.fn(),
  getContainerRaw: vi.fn(),
  updateContainer: vi.fn(),
  cloneContainer: vi.fn((c: unknown) => c),
  scanImageForVulnerabilities: vi.fn(),
  scanImageWithDedup: vi.fn(),
  getTrivyDatabaseStatus: vi.fn(),
  resolveImage: vi.fn(
    (_container: unknown, _registries: unknown, ref: string) => `repo/app@${ref}`,
  ),
  resolveAuth: vi.fn(async () => ({ auth: true })),
  getState: vi.fn((): { registry?: Record<string, unknown> } => ({ registry: {} })),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: (arg: unknown) => {
      mocks.childArgs.push(arg);
      return { info: mocks.info, warn: mocks.warn, debug: vi.fn(), error: vi.fn() };
    },
  },
}));
vi.mock('../store/container.js', () => ({
  getContainersRaw: mocks.getContainersRaw,
  getContainerRaw: mocks.getContainerRaw,
  updateContainer: mocks.updateContainer,
  cloneContainer: mocks.cloneContainer,
}));
vi.mock('../registry/index.js', () => ({ getState: mocks.getState }));
vi.mock('../api/container/shared.js', () => ({
  resolveContainerImageFullName: mocks.resolveImage,
  resolveContainerRegistryAuth: mocks.resolveAuth,
}));
vi.mock('./scan.js', () => ({
  scanImageForVulnerabilities: mocks.scanImageForVulnerabilities,
  scanImageWithDedup: mocks.scanImageWithDedup,
}));
vi.mock('./runtime.js', () => ({ getTrivyDatabaseStatus: mocks.getTrivyDatabaseStatus }));

import { resetFastLaneCandidateAttempts, scanFastLaneCandidates } from './fast-lane-candidates.js';
import { recordScannerProvenance, resetScannerProvenance } from './provenance.js';

const PROVENANCE = { scanner: 'trivy', version: '0.58.0', dbBuild: 'v2@2026-12-01' } as const;

// Captured at import time, before any beforeEach clears the mock call history.
const importTimeChildArgs = [...mocks.childArgs];

const RUN = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;

function digestFor(index: number): string {
  return `sha256:${index.toString(16).padStart(64, '0')}`;
}

function runningScanAt(scannedAt: string) {
  return {
    scanner: 'trivy',
    provenance: [PROVENANCE],
    status: 'blocked',
    image: `repo/app@${RUN}`,
    scannedRef: `repo/app@${RUN}`,
    imageDigest: RUN,
    scannedAt,
    vulnerabilities: [],
    severityIds: { critical: ['CVE-1'], high: [] },
  };
}

function candidate(id: string, digest = NEW, runningScannedAt = '2026-01-01T00:00:00.000Z'): never {
  return {
    id,
    labels: { 'dd.security.fastlane': 'true' },
    image: { tag: { value: '1.0.0' }, digest: { watch: false, value: RUN } },
    result: { tag: '2.0.0', digest },
    security: { scan: runningScanAt(runningScannedAt) },
  } as never;
}

function passedScanFor(image: string) {
  return {
    scanner: 'trivy',
    provenance: [PROVENANCE],
    status: 'passed',
    image,
    scannedRef: image,
    scannedAt: '2026-01-02T00:00:00.000Z',
    vulnerabilities: [],
    severityIds: { critical: [], high: [] },
  };
}

const options = (scanConcurrency = 2) => ({
  signal: new AbortController().signal,
  scanConcurrency,
});

function serveContainers(containers: Array<{ id: string }>) {
  const byId = new Map(containers.map((container) => [container.id, container]));
  mocks.getContainersRaw.mockImplementation(() => containers);
  mocks.getContainerRaw.mockImplementation((id: string) => byId.get(id));
}

describe('fast lane candidates mutant killers', () => {
  beforeEach(() => {
    resetScannerProvenance();
    recordScannerProvenance(PROVENANCE);
    vi.clearAllMocks();
    resetFastLaneCandidateAttempts();
    mocks.getState.mockImplementation(() => ({ registry: {} }));
    mocks.getTrivyDatabaseStatus.mockResolvedValue({ updatedAt: '2026-04-01T00:00:00.000Z' });
    mocks.scanImageWithDedup.mockImplementation(
      async (options: { image: string; signal?: AbortSignal }) => ({
        scanResult: await mocks.scanImageForVulnerabilities({
          image: options.image,
          signal: options.signal,
        }),
        fromCache: false,
      }),
    );
    mocks.scanImageForVulnerabilities.mockImplementation(async ({ image }: { image: string }) =>
      passedScanFor(image),
    );
  });

  test('creates its logger with the security.fast-lane component', () => {
    expect(importTimeChildArgs).toEqual([{ component: 'security.fast-lane' }]);
  });

  test('logs the group and container counts when scanning', async () => {
    serveContainers([candidate('a'), candidate('b')]);

    await scanFastLaneCandidates(options());

    expect(mocks.info).toHaveBeenCalledWith(
      'Scanning 1 fast lane update candidates for 2 containers',
    );
  });

  test('does nothing, and logs nothing, when there are no candidates', async () => {
    serveContainers([]);

    await expect(scanFastLaneCandidates(options())).resolves.toBe(0);

    expect(mocks.info).not.toHaveBeenCalled();
    expect(mocks.scanImageForVulnerabilities).not.toHaveBeenCalled();
  });

  test('passes the live registry state to image and auth resolution', async () => {
    const registries = { ghcr: { name: 'ghcr' } };
    mocks.getState.mockImplementation(() => ({ registry: registries }));
    serveContainers([candidate('a')]);

    await scanFastLaneCandidates(options());

    expect(mocks.resolveImage).toHaveBeenCalledWith(expect.anything(), registries, NEW);
    expect(mocks.resolveAuth).toHaveBeenCalledWith(
      expect.anything(),
      registries,
      expect.anything(),
    );
  });

  test('falls back to an empty registry map when the state has none', async () => {
    mocks.getState.mockImplementation(() => ({}));
    serveContainers([candidate('a')]);

    await scanFastLaneCandidates(options());

    expect(mocks.resolveImage).toHaveBeenCalledWith(expect.anything(), {}, NEW);
  });

  test('never runs more workers than the configured concurrency', async () => {
    let inFlight = 0;
    let peak = 0;
    mocks.scanImageForVulnerabilities.mockImplementation(async ({ image }: { image: string }) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return passedScanFor(image);
    });
    serveContainers([1, 2, 3, 4].map((index) => candidate(`c${index}`, digestFor(index))));

    await scanFastLaneCandidates(options(1));

    expect(mocks.scanImageForVulnerabilities).toHaveBeenCalledTimes(4);
    expect(peak).toBe(1);
  });

  test('does not rescan a digest already remembered for a comparable container', async () => {
    serveContainers([candidate('first')]);
    await scanFastLaneCandidates(options());
    expect(mocks.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);

    serveContainers([candidate('second')]);
    await scanFastLaneCandidates(options());

    expect(mocks.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
    expect(mocks.updateContainer).toHaveBeenCalledTimes(2);
  });

  test('a failed fresh scan does not displace the remembered scan for other members', async () => {
    serveContainers([candidate('first')]);
    await scanFastLaneCandidates(options());
    mocks.updateContainer.mockClear();

    mocks.scanImageForVulnerabilities.mockImplementation(async () => ({
      ...passedScanFor('x'),
      status: 'error',
    }));
    // "newer" has a running scan newer than the remembered candidate scan, so it needs a fresh one.
    serveContainers([candidate('second'), candidate('newer', NEW, '2026-01-03T00:00:00.000Z')]);

    const stored = await scanFastLaneCandidates(options());

    expect(mocks.scanImageForVulnerabilities).toHaveBeenCalledTimes(2);
    expect(stored).toBe(1);
    expect(mocks.updateContainer).toHaveBeenCalledTimes(1);
    expect(mocks.updateContainer.mock.calls[0][0].id).toBe('second');
  });

  test('keeps exactly 200 remembered digests and evicts the oldest only past that', async () => {
    const first = Array.from({ length: 200 }, (_, index) =>
      candidate(`a${index}`, digestFor(index)),
    );
    serveContainers(first);
    await scanFastLaneCandidates(options(1));
    expect(mocks.scanImageForVulnerabilities).toHaveBeenCalledTimes(200);
    mocks.scanImageForVulnerabilities.mockClear();

    // The oldest remembered digest (0) is still served from the cache at exactly 200 entries.
    serveContainers([candidate('again-0', digestFor(0))]);
    await scanFastLaneCandidates(options(1));
    expect(mocks.scanImageForVulnerabilities).not.toHaveBeenCalled();

    // One more distinct digest pushes the cache to 201 and evicts the oldest.
    serveContainers([candidate('extra', digestFor(500))]);
    await scanFastLaneCandidates(options(1));
    expect(mocks.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
  });
});
