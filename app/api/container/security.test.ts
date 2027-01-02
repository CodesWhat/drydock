import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as configuration from '../../configuration/index.js';
import { setKevCatalog } from '../../security/kev-catalog.js';
import { SharedLocalImage } from '../../security/scan.js';
import {
  _resetContainerScanStateForTesting,
  beginContainerScan,
  isContainerScanning,
} from '../../security/scan-state.js';
import { createMockResponse } from '../../test/helpers.js';
import {
  createDefaultCosignPolicyResolver,
  createSecurityHandlers,
  ON_DEMAND_SLOT_WAIT_TIMEOUT_MS,
} from './security.js';

vi.mock('../../configuration/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../configuration/index.js')>();
  return {
    ...actual,
    getCosignTrustPolicyConfiguration: vi.fn(actual.getCosignTrustPolicyConfiguration),
  };
});

// The default resolver reads DD_SECURITY_COSIGN_* through the configuration module,
// so pin the default policy instead of inheriting whatever the environment sets.
beforeEach(() => {
  vi.mocked(configuration.getCosignTrustPolicyConfiguration).mockReturnValue({
    identityRegexp: '',
    issuerRegexp: '',
    unconfigured: 'verify',
    keysDir: '',
  });
});

afterEach(() => {
  vi.mocked(configuration.getCosignTrustPolicyConfiguration).mockReset();
});

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const AUTH = { username: 'user', password: 'token' };
const CURRENT_IMAGE = 'my-registry/test/app:1.2.3';
const PINNED_IMAGE = `my-registry/test/app@sha256:${'b'.repeat(64)}`;
const UPDATE_IMAGE = 'my-registry/test/app:2.0.0';
const RUNNING_DIGEST = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const BOUND_DIGEST = `sha256:${'b'.repeat(64)}`;

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'c1',
    name: 'nginx',
    watcher: 'local',
    image: {
      registry: { name: 'hub', url: 'my-registry' },
      name: 'test/app',
      tag: { value: '1.2.3' },
      digest: { value: BOUND_DIGEST },
    },
    updateAvailable: true,
    result: { tag: '2.0.0' },
    security: {},
    ...overrides,
  };
}

function createScanResult(overrides: Record<string, unknown> = {}) {
  return {
    scanner: 'trivy',
    image: CURRENT_IMAGE,
    scannedAt: '2026-03-04T12:00:00.000Z',
    imageDigest: BOUND_DIGEST,
    status: 'passed',
    blockSeverities: [],
    blockingCount: 0,
    summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    vulnerabilities: [],
    ...overrides,
  };
}

function createSignatureResult(image: string, overrides: Record<string, unknown> = {}) {
  return {
    verifier: 'cosign',
    image,
    verifiedAt: '2026-03-04T12:01:00.000Z',
    status: 'verified',
    keyless: true,
    signatures: 1,
    ...overrides,
  };
}

function createSbomResult(image: string, overrides: Record<string, unknown> = {}) {
  return {
    generator: 'trivy',
    image,
    generatedAt: '2026-03-04T12:02:00.000Z',
    status: 'generated',
    formats: ['spdx-json'],
    documents: {
      'spdx-json': { SPDXID: `SPDXRef-${image}` },
    },
    ...overrides,
  };
}

function createHarness(
  options: {
    container?: Record<string, unknown>;
    securityConfiguration?: {
      enabled: boolean;
      scanner: string;
      signature: { verify: boolean };
      sbom: { enabled: boolean; formats: ('spdx-json' | 'cyclonedx-json')[] };
    };
  } = {},
) {
  const container = options.container ?? createContainer();
  const securityConfiguration = options.securityConfiguration ?? {
    enabled: true,
    scanner: 'trivy',
    signature: { verify: false },
    sbom: { enabled: false, formats: [] as ('spdx-json' | 'cyclonedx-json')[] },
  };

  const storeContainer = {
    getContainer: vi.fn(() => container),
    getContainerRaw: vi.fn(() => container),
    updateContainer: vi.fn((value) => value),
  };
  const deps = {
    storeContainer,
    getSecurityConfiguration: vi.fn(() => securityConfiguration),
    SECURITY_SBOM_FORMATS: ['spdx-json', 'cyclonedx-json'] as const,
    generateImageSbom: vi.fn(),
    scanImageForVulnerabilities: vi.fn(),
    verifyImageSignature: vi.fn(),
    emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
    emitSecurityScanCycleComplete: vi.fn().mockResolvedValue(undefined),
    fullName: vi.fn(() => 'local_nginx'),
    broadcastScanStarted: vi.fn(),
    broadcastScanCompleted: vi.fn(),
    redactContainerRuntimeEnv: vi.fn((value) => value),
    getErrorMessage: vi.fn((error: unknown) =>
      error instanceof Error ? error.message : 'unknown error',
    ),
    getContainerImageFullName: vi.fn((targetContainer: any, tagOverride?: string) =>
      tagOverride
        ? `my-registry/${targetContainer.image.name}${tagOverride.startsWith('sha256:') ? '@' : ':'}${tagOverride}`
        : `my-registry/${targetContainer.image.name}:${targetContainer.image.tag.value}`,
    ),
    getContainerRegistryAuth: vi.fn(async () => AUTH),
    getTrivyDatabaseStatus: vi.fn(async () => ({
      updatedAt: '2026-03-04T11:55:00.000Z',
    })),
    updateDigestScanCache: vi.fn(),
    sbomStorage: {
      writeDocument: vi.fn(async ({ format }: { format: string }) => ({
        key: `sbom/${'a'.repeat(64)}/${format}.json`,
        sha256: 'b'.repeat(64),
        bytes: 123,
      })),
      readDocument: vi.fn(),
    },
    log: { info: vi.fn(), warn: vi.fn() },
  };

  return {
    deps,
    storeContainer,
    handlers: createSecurityHandlers(deps),
  };
}

function createGenerationEnabledHarness(options: { container?: Record<string, unknown> } = {}) {
  return createHarness({
    ...options,
    securityConfiguration: {
      enabled: true,
      scanner: 'trivy',
      signature: { verify: false },
      sbom: { enabled: true, formats: ['spdx-json'] },
    },
  });
}

function apiKeyPrincipal(scopes: string[]) {
  return { kind: 'api-key', keyId: 'k1', scopes };
}

/** A mock response that can emit 'close' like a real socket-backed response. */
function createClientResponse() {
  const emitter = new EventEmitter();
  return Object.assign(createMockResponse(), {
    once: emitter.once.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
    listenerCount: emitter.listenerCount.bind(emitter),
  });
}

async function callScanContainer(handlers: ReturnType<typeof createSecurityHandlers>) {
  const res = createClientResponse();
  await handlers.scanContainer({ params: { id: 'c1' } } as any, res as any);
  return res;
}

function callGetContainerVulnerabilities(
  handlers: ReturnType<typeof createSecurityHandlers>,
  id: string | string[] | undefined = 'c1',
) {
  const res = createMockResponse();
  handlers.getContainerVulnerabilities({ params: { id } } as any, res as any);
  return res;
}

async function callGetContainerSbom(
  handlers: ReturnType<typeof createSecurityHandlers>,
  options: {
    id?: string | string[];
    format?: string;
    principal?: unknown;
  } = {},
) {
  const res = createClientResponse();
  await handlers.getContainerSbom(
    {
      params: { id: options.id ?? 'c1' },
      query: options.format ? { format: options.format } : {},
      principal: options.principal,
    } as any,
    res as any,
  );
  return res;
}

describe('api/container/security', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('creates handlers with the default Trivy database status provider', () => {
    const harness = createHarness();
    const { getTrivyDatabaseStatus: _getTrivyDatabaseStatus, ...dependencies } = harness.deps;

    const handlers = createSecurityHandlers(dependencies);

    expect(handlers).toEqual({
      getContainerVulnerabilities: expect.any(Function),
      getContainerSbom: expect.any(Function),
      scanContainer: expect.any(Function),
    });
  });

  describe('getContainerVulnerabilities', () => {
    test('returns 404 when the container does not exist', () => {
      const harness = createHarness();
      harness.storeContainer.getContainer.mockReturnValue(undefined);

      const res = callGetContainerVulnerabilities(harness.handlers);

      expect(harness.storeContainer.getContainer).toHaveBeenCalledWith('c1');
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Container not found', code: 'not-found' });
    });

    test('returns an empty vulnerability payload when no scan exists', () => {
      const harness = createHarness({
        container: createContainer({ security: {} }),
      });

      const res = callGetContainerVulnerabilities(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        scanner: undefined,
        scannedAt: undefined,
        status: 'not-scanned',
        blockSeverities: [],
        blockingCount: 0,
        summary: {
          unknown: 0,
          low: 0,
          medium: 0,
          high: 0,
          critical: 0,
        },
        vulnerabilities: [],
      });
    });

    test('returns stored scan payload when available', () => {
      const scan = createScanResult({
        status: 'blocked',
        blockingCount: 2,
        vulnerabilities: [{ id: 'CVE-123', severity: 'HIGH' }],
      });
      const harness = createHarness({
        container: createContainer({ security: { scan } }),
      });

      const res = callGetContainerVulnerabilities(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(scan);
    });

    test('flags the findings in the CISA KEV catalog and reports kevCount', () => {
      const scan = createScanResult({
        status: 'blocked',
        blockingCount: 1,
        vulnerabilities: [
          { id: 'CVE-2021-44228', severity: 'HIGH' },
          { id: 'CVE-2026-0002', severity: 'LOW' },
        ],
      });
      const harness = createHarness({
        container: createContainer({ security: { scan } }),
      });
      setKevCatalog(['CVE-2021-44228']);

      try {
        const res = callGetContainerVulnerabilities(harness.handlers);

        expect(res.status).toHaveBeenCalledWith(200);
        const body = JSON.parse(JSON.stringify(res.json.mock.calls[0][0]));
        expect(body.kevCount).toBe(1);
        expect(body.vulnerabilities).toEqual([
          { id: 'CVE-2021-44228', severity: 'HIGH', kev: true },
          { id: 'CVE-2026-0002', severity: 'LOW' },
        ]);
      } finally {
        setKevCatalog(undefined);
      }
    });
  });

  describe('getContainerSbom', () => {
    test('returns 400 for an unsupported sbom format', async () => {
      const harness = createHarness();

      const res = await callGetContainerSbom(harness.handlers, { format: 'foo-json' });

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unsupported SBOM format. Supported values: spdx-json, cyclonedx-json',
        code: 'bad-request',
      });
      expect(harness.deps.generateImageSbom).not.toHaveBeenCalled();
    });

    test('returns 404 when the container does not exist', async () => {
      const harness = createHarness();
      harness.storeContainer.getContainer.mockReturnValue(undefined);

      const res = await callGetContainerSbom(harness.handlers);

      expect(harness.storeContainer.getContainer).toHaveBeenCalledWith('c1');
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Container not found', code: 'not-found' });
      expect(harness.deps.generateImageSbom).not.toHaveBeenCalled();
    });

    test('returns 503 when security scanner is disabled', async () => {
      const harness = createHarness({
        securityConfiguration: {
          enabled: false,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: false, formats: [] },
        },
      });

      const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Security scanner is not configured',
        code: 'service-unavailable',
      });
      expect(harness.deps.generateImageSbom).not.toHaveBeenCalled();
    });

    test('returns 503 when the configured scanner provider is invalid', async () => {
      const harness = createHarness({
        securityConfiguration: {
          enabled: true,
          scanner: '',
          signature: { verify: false },
          sbom: { enabled: true, formats: ['spdx-json'] },
        },
      });

      const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Security scanner is not configured',
        code: 'service-unavailable',
      });
      expect(harness.deps.generateImageSbom).not.toHaveBeenCalled();
    });

    test('returns cached generated sbom document when requested format exists', async () => {
      const cachedSbom = createSbomResult(CURRENT_IMAGE, {
        status: 'generated',
        formats: ['spdx-json', 'cyclonedx-json'],
        documents: {
          'spdx-json': { SPDXID: 'SPDXRef-CACHED' },
          'cyclonedx-json': { bomFormat: 'CycloneDX' },
        },
      });
      const harness = createHarness({
        container: createContainer({ security: { sbom: cachedSbom } }),
      });

      const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(harness.deps.generateImageSbom).not.toHaveBeenCalled();
      expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        generator: cachedSbom.generator,
        image: cachedSbom.image,
        generatedAt: cachedSbom.generatedAt,
        format: 'spdx-json',
        document: { SPDXID: 'SPDXRef-CACHED' },
        error: cachedSbom.error,
      });
    });

    test('dereferences a cached off-heap SBOM document', async () => {
      const documentRef = {
        key: `sbom/${'a'.repeat(64)}/spdx-json.json`,
        sha256: 'b'.repeat(64),
        bytes: 123,
      };
      const cachedSbom = createSbomResult(CURRENT_IMAGE, {
        subjectDigest: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        documents: undefined,
        documentRefs: { 'spdx-json': documentRef },
      });
      const harness = createHarness({
        container: createContainer({ security: { sbom: cachedSbom } }),
      });
      harness.deps.sbomStorage.readDocument.mockResolvedValueOnce({ SPDXID: 'SPDXRef-BLOB' });

      const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(harness.deps.sbomStorage.readDocument).toHaveBeenCalledWith(documentRef, 'spdx-json');
      expect(harness.deps.generateImageSbom).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ document: { SPDXID: 'SPDXRef-BLOB' } }),
      );
    });

    test.each([false, true])(
      'returns service unavailable with generation disabled and another format cached=%s',
      async (cached) => {
        const harness = createHarness({
          container: createContainer({
            security: cached ? { sbom: createSbomResult(CURRENT_IMAGE) } : undefined,
          }),
        });
        const res = await callGetContainerSbom(harness.handlers, { format: 'cyclonedx-json' });

        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.json).toHaveBeenCalledWith({
          error: 'SBOM generation is disabled',
          code: 'service-unavailable',
        });
        expect(harness.deps.getContainerRegistryAuth).not.toHaveBeenCalled();
        expect(harness.deps.generateImageSbom).not.toHaveBeenCalled();
        expect(harness.deps.sbomStorage.writeDocument).not.toHaveBeenCalled();
        expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      },
    );

    test('disabled generation never waits for an on-demand slot after a stored document disappears', async () => {
      const documentRef = {
        key: `sbom/${'a'.repeat(64)}/spdx-json.json`,
        sha256: 'b'.repeat(64),
        bytes: 123,
      };
      const cachedSbom = createSbomResult(CURRENT_IMAGE, {
        documents: undefined,
        documentRefs: { 'spdx-json': documentRef },
      });
      const harness = createHarness({
        container: createContainer({ agent: 'remote', security: { sbom: cachedSbom } }),
      });
      harness.deps.sbomStorage.readDocument.mockRejectedValueOnce(new Error('missing'));
      const scanResult = Promise.withResolvers<ReturnType<typeof createScanResult>>();
      harness.deps.scanImageForVulnerabilities.mockReturnValueOnce(scanResult.promise);
      const scan = callScanContainer(harness.handlers);
      await vi.waitFor(() => expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalled());
      harness.deps.getContainerRegistryAuth.mockClear();

      const response = createClientResponse();
      const listen = vi.spyOn(response, 'once');
      const request = harness.handlers.getContainerSbom(
        {
          params: { id: 'c1' },
          query: {},
          principal: apiKeyPrincipal(['read', 'containers:watch']),
        } as any,
        response as any,
      );
      try {
        await vi.waitFor(() => expect(response.status).toHaveBeenCalledWith(503));
        expect(harness.deps.sbomStorage.readDocument).toHaveBeenCalledWith(
          documentRef,
          'spdx-json',
        );
        expect(listen).not.toHaveBeenCalled();
        expect(harness.deps.getContainerRegistryAuth).not.toHaveBeenCalled();
        expect(harness.deps.generateImageSbom).not.toHaveBeenCalled();
        expect(harness.deps.sbomStorage.writeDocument).not.toHaveBeenCalled();
        expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      } finally {
        scanResult.resolve(createScanResult());
        await Promise.all([scan, request]);
      }
    });

    describe('scope and budget on a cache miss', () => {
      test('a read-only API key cannot start generation or persist state for a missing document', async () => {
        const harness = createGenerationEnabledHarness({
          container: createContainer({ security: undefined }),
        });

        const res = await callGetContainerSbom(harness.handlers, {
          format: 'spdx-json',
          principal: apiKeyPrincipal(['read']),
        });

        expect(res.status).toHaveBeenCalledWith(403);
        expect(harness.deps.getContainerRegistryAuth).not.toHaveBeenCalled();
        expect(harness.deps.generateImageSbom).not.toHaveBeenCalled();
        expect(harness.deps.sbomStorage.writeDocument).not.toHaveBeenCalled();
        expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      });

      test('a read-only API key cannot regenerate a document whose stored copy is unreadable', async () => {
        const documentRef = {
          key: `sbom/${'a'.repeat(64)}/spdx-json.json`,
          sha256: 'b'.repeat(64),
          bytes: 123,
        };
        const harness = createGenerationEnabledHarness({
          container: createContainer({
            security: {
              sbom: createSbomResult(CURRENT_IMAGE, {
                documents: undefined,
                documentRefs: { 'spdx-json': documentRef },
              }),
            },
          }),
        });
        harness.deps.sbomStorage.readDocument.mockRejectedValueOnce(new Error('missing'));

        const res = await callGetContainerSbom(harness.handlers, {
          format: 'spdx-json',
          principal: apiKeyPrincipal(['read']),
        });

        expect(res.status).toHaveBeenCalledWith(403);
        expect(harness.deps.generateImageSbom).not.toHaveBeenCalled();
        expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      });

      test('a read-only API key can still read a stored document', async () => {
        const cachedSbom = createSbomResult(CURRENT_IMAGE);
        const harness = createHarness({
          container: createContainer({ security: { sbom: cachedSbom } }),
        });

        const res = await callGetContainerSbom(harness.handlers, {
          format: 'spdx-json',
          principal: apiKeyPrincipal(['read']),
        });

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({ document: cachedSbom.documents['spdx-json'] }),
        );
        expect(harness.deps.generateImageSbom).not.toHaveBeenCalled();
      });

      test.each([
        ['containers:watch', apiKeyPrincipal(['read', 'containers:watch'])],
        ['admin', apiKeyPrincipal(['read', 'admin'])],
        ['a session', { kind: 'session', username: 'alice' }],
        ['no principal', undefined],
      ])('%s can generate and persist a missing document', async (_name, principal) => {
        const harness = createGenerationEnabledHarness({
          container: createContainer({ security: undefined }),
        });
        harness.deps.generateImageSbom.mockResolvedValueOnce(createSbomResult(CURRENT_IMAGE));

        const res = await callGetContainerSbom(harness.handlers, {
          format: 'spdx-json',
          principal,
        });

        expect(res.status).toHaveBeenCalledWith(200);
        expect(harness.deps.generateImageSbom).toHaveBeenCalledTimes(1);
        expect(harness.storeContainer.updateContainer).toHaveBeenCalledTimes(1);
      });

      test('generation counts against the on-demand work budget and is released afterwards', async () => {
        const harness = createGenerationEnabledHarness({
          container: createContainer({ security: undefined }),
        });
        let releaseFirst: (() => void) | undefined;
        harness.deps.generateImageSbom
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                releaseFirst = () => resolve(createSbomResult(CURRENT_IMAGE));
              }),
          )
          .mockResolvedValueOnce(createSbomResult(CURRENT_IMAGE))
          .mockResolvedValueOnce(createSbomResult(CURRENT_IMAGE));

        const first = callGetContainerSbom(harness.handlers, { format: 'spdx-json' });
        await vi.waitFor(() => expect(harness.deps.generateImageSbom).toHaveBeenCalledTimes(1));
        const second = callGetContainerSbom(harness.handlers, { format: 'spdx-json' });
        await Promise.resolve();
        await Promise.resolve();

        // The second request queues behind the first instead of failing.
        expect(harness.deps.generateImageSbom).toHaveBeenCalledTimes(1);

        releaseFirst?.();
        expect((await first).status).toHaveBeenCalledWith(200);
        expect((await second).status).toHaveBeenCalledWith(200);
        expect(harness.deps.generateImageSbom).toHaveBeenCalledTimes(2);

        const third = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });
        expect(third.status).toHaveBeenCalledWith(200);
      });

      test('a queued SBOM request whose client disconnects never runs and the next waiter gets the slot', async () => {
        const harness = createGenerationEnabledHarness({
          container: createContainer({ security: undefined }),
        });
        let releaseFirst: (() => void) | undefined;
        harness.deps.generateImageSbom
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                releaseFirst = () => resolve(createSbomResult(CURRENT_IMAGE));
              }),
          )
          .mockResolvedValueOnce(createSbomResult(CURRENT_IMAGE));

        const first = callGetContainerSbom(harness.handlers, { format: 'spdx-json' });
        await vi.waitFor(() => expect(harness.deps.generateImageSbom).toHaveBeenCalledTimes(1));

        const dropped = createClientResponse();
        const droppedDone = harness.handlers.getContainerSbom(
          { params: { id: 'c1' }, query: { format: 'spdx-json' } } as any,
          dropped as any,
        );
        const third = callGetContainerSbom(harness.handlers, { format: 'spdx-json' });
        await Promise.resolve();
        await Promise.resolve();
        expect(dropped.listenerCount('close')).toBe(1);

        dropped.emit('close');
        await droppedDone;
        expect(dropped.listenerCount('close')).toBe(0);
        expect(dropped.status).not.toHaveBeenCalled();

        releaseFirst?.();
        expect((await first).status).toHaveBeenCalledWith(200);
        expect((await third).status).toHaveBeenCalledWith(200);
        expect(harness.deps.generateImageSbom).toHaveBeenCalledTimes(2);
      });

      test('returns 429 once a queued SBOM request waits past the slot timeout', async () => {
        vi.useFakeTimers();
        try {
          const harness = createGenerationEnabledHarness({
            container: createContainer({ security: undefined }),
          });
          harness.deps.generateImageSbom.mockImplementationOnce(() => new Promise(() => {}));

          void callGetContainerSbom(harness.handlers, { format: 'spdx-json' });
          await vi.advanceTimersByTimeAsync(0);
          const second = callGetContainerSbom(harness.handlers, { format: 'spdx-json' });
          await vi.advanceTimersByTimeAsync(ON_DEMAND_SLOT_WAIT_TIMEOUT_MS);
          const res = await second;

          expect(res.status).toHaveBeenCalledWith(429);
          expect(res.listenerCount('close')).toBe(0);
          expect(res.json).toHaveBeenCalledWith({
            error: 'Another scan or SBOM generation is still running. Try again in a moment.',
            code: 'rate-limited',
          });
          expect(harness.deps.generateImageSbom).toHaveBeenCalledTimes(1);
        } finally {
          vi.useRealTimers();
        }
      });

      test('a failed generation releases the budget', async () => {
        const harness = createGenerationEnabledHarness({
          container: createContainer({ security: undefined }),
        });
        harness.deps.generateImageSbom
          .mockRejectedValueOnce(new Error('boom'))
          .mockResolvedValueOnce(createSbomResult(CURRENT_IMAGE));

        const failed = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });
        const retried = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

        expect(failed.status).toHaveBeenCalledWith(500);
        expect(retried.status).toHaveBeenCalledWith(200);
      });

      test('a stored document is served even while the budget is exhausted', async () => {
        const cachedSbom = createSbomResult(CURRENT_IMAGE);
        const harness = createHarness({
          container: createContainer({ security: { sbom: cachedSbom } }),
        });
        harness.deps.scanImageForVulnerabilities.mockImplementationOnce(
          () => new Promise(() => {}),
        );
        void callScanContainer(harness.handlers);

        const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

        expect(res.status).toHaveBeenCalledWith(200);
      });
    });

    test('regenerates and replaces an unavailable cached off-heap SBOM document', async () => {
      const documentRef = {
        key: `sbom/${'a'.repeat(64)}/spdx-json.json`,
        sha256: 'b'.repeat(64),
        bytes: 123,
      };
      const cachedSbom = createSbomResult(CURRENT_IMAGE, {
        documents: undefined,
        documentRefs: { 'spdx-json': documentRef },
      });
      const generatedSbom = createSbomResult(CURRENT_IMAGE);
      const harness = createGenerationEnabledHarness({
        container: createContainer({ security: { sbom: cachedSbom } }),
      });
      harness.deps.sbomStorage.readDocument.mockRejectedValueOnce(
        new Error('SBOM document checksum mismatch'),
      );
      harness.deps.generateImageSbom.mockResolvedValueOnce(generatedSbom);

      const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(harness.deps.log.info).toHaveBeenCalledWith(
        'Cached SBOM document is unavailable (SBOM document checksum mismatch)',
      );
      expect(harness.deps.generateImageSbom).toHaveBeenCalledWith({
        image: PINNED_IMAGE,
        auth: AUTH,
        formats: ['spdx-json'],
      });
      expect(harness.storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            sbom: expect.objectContaining({
              documents: undefined,
              documentRefs: { 'spdx-json': expect.objectContaining({ bytes: 123 }) },
            }),
          }),
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ document: generatedSbom.documents['spdx-json'] }),
      );
    });

    test('writes newly generated SBOM documents off-heap before persisting metadata', async () => {
      const generatedSbom = createSbomResult(CURRENT_IMAGE);
      const harness = createGenerationEnabledHarness({
        container: createContainer({
          security: undefined,
          image: {
            registry: { name: 'hub', url: 'my-registry' },
            name: 'test/app',
            tag: { value: '1.2.3' },
            digest: {
              value: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
            },
          },
        }),
      });
      harness.deps.generateImageSbom.mockResolvedValueOnce(generatedSbom);

      await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(harness.deps.sbomStorage.writeDocument).toHaveBeenCalledWith({
        subjectDigest: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        image: CURRENT_IMAGE,
        format: 'spdx-json',
        document: generatedSbom.documents['spdx-json'],
      });
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0].security.sbom;
      expect(persisted.documents).toBeUndefined();
      expect(persisted.documentRefs['spdx-json']).toEqual(expect.objectContaining({ bytes: 123 }));
    });

    test('scans the pinned running digest for SBOM generation but stores the tag-form image', async () => {
      const harness = createGenerationEnabledHarness({
        container: createContainer({
          security: undefined,
          image: {
            registry: { name: 'hub', url: 'my-registry' },
            name: 'test/app',
            tag: { value: '1.2.3' },
            digest: { value: RUNNING_DIGEST },
          },
        }),
      });
      harness.deps.generateImageSbom.mockResolvedValueOnce(
        createSbomResult(`my-registry/test/app@${RUNNING_DIGEST}`),
      );

      await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(harness.deps.generateImageSbom).toHaveBeenCalledWith(
        expect.objectContaining({ image: `my-registry/test/app@${RUNNING_DIGEST}` }),
      );
      expect(harness.storeContainer.updateContainer.mock.calls[0][0].security.sbom.image).toBe(
        CURRENT_IMAGE,
      );
    });

    test('skips SBOM persistence but still answers when the container was removed during generation', async () => {
      const harness = createGenerationEnabledHarness({
        container: createContainer({ security: undefined }),
      });
      harness.deps.generateImageSbom.mockImplementationOnce(async () => {
        harness.storeContainer.getContainerRaw.mockReturnValue(undefined as never);
        return createSbomResult(CURRENT_IMAGE);
      });

      const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(harness.deps.log.info).toHaveBeenCalledWith(
        expect.stringContaining('removed container'),
      );
    });

    test('merges only security.sbom onto the live record when it changed during generation', async () => {
      const harness = createGenerationEnabledHarness({
        container: createContainer({ security: undefined }),
      });
      harness.deps.generateImageSbom.mockImplementationOnce(async () => {
        harness.storeContainer.getContainerRaw.mockReturnValue(
          createContainer({
            result: { tag: '3.0.0' },
            updateAvailable: false,
            security: { scan: createScanResult() },
          }) as never,
        );
        return createSbomResult(CURRENT_IMAGE);
      });

      await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.result).toEqual({ tag: '3.0.0' });
      expect(persisted.updateAvailable).toBe(false);
      expect(persisted.security.scan).toEqual(createScanResult());
      expect(persisted.security.sbom.status).toBe('generated');
    });

    test('generates sbom and persists merged documents when requested format is missing', async () => {
      const existingSbom = createSbomResult(CURRENT_IMAGE, {
        status: 'generated',
        formats: ['spdx-json'],
        documents: {
          'spdx-json': { SPDXID: 'SPDXRef-CACHED' },
        },
      });
      const generatedSbom = createSbomResult(CURRENT_IMAGE, {
        status: 'generated',
        formats: ['cyclonedx-json'],
        documents: {
          'cyclonedx-json': { bomFormat: 'CycloneDX', specVersion: '1.6' },
        },
      });
      const harness = createGenerationEnabledHarness({
        container: createContainer({ security: { sbom: existingSbom } }),
      });
      harness.deps.generateImageSbom.mockResolvedValueOnce(generatedSbom);

      const res = await callGetContainerSbom(harness.handlers, { format: 'cyclonedx-json' });

      expect(harness.deps.getContainerImageFullName).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1' }),
      );
      expect(harness.deps.getContainerRegistryAuth).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1' }),
      );
      expect(harness.deps.generateImageSbom).toHaveBeenCalledWith({
        image: PINNED_IMAGE,
        auth: AUTH,
        formats: ['cyclonedx-json'],
      });
      expect(harness.storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            sbom: expect.objectContaining({
              documents: undefined,
              documentRefs: {
                'spdx-json': expect.objectContaining({ bytes: 123 }),
                'cyclonedx-json': expect.objectContaining({ bytes: 123 }),
              },
            }),
          }),
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        generator: generatedSbom.generator,
        image: generatedSbom.image,
        generatedAt: generatedSbom.generatedAt,
        format: 'cyclonedx-json',
        document: { bomFormat: 'CycloneDX', specVersion: '1.6' },
        error: generatedSbom.error,
      });
    });

    test.each([{}, undefined])(
      'returns 500 when sbom generation succeeds without requested document (%j)',
      async (documents) => {
        const harness = createGenerationEnabledHarness();
        harness.deps.generateImageSbom.mockResolvedValueOnce(
          createSbomResult(CURRENT_IMAGE, {
            status: 'generated',
            documents,
          }),
        );

        const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

        expect(res.status).toHaveBeenCalledWith(500);
        expect(res.json).toHaveBeenCalledWith({
          error: 'Error generating SBOM',
          code: 'internal-error',
        });
      },
    );

    test('returns 500 when sbom generation throws', async () => {
      const harness = createGenerationEnabledHarness();
      harness.deps.generateImageSbom.mockRejectedValueOnce(new Error('generator crashed'));

      const res = await callGetContainerSbom(harness.handlers);

      expect(harness.deps.getErrorMessage).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Error generating SBOM',
        code: 'internal-error',
      });
    });
  });

  describe('scanContainer digest pinning', () => {
    test('scans the pinned running digest and stores the tag-form image with the digest', async () => {
      const harness = createHarness({
        container: createContainer({
          image: {
            registry: { name: 'hub', url: 'my-registry' },
            name: 'test/app',
            tag: { value: '1.2.3' },
            digest: { value: RUNNING_DIGEST },
          },
          updateAvailable: false,
        }),
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: true },
          sbom: { enabled: true, formats: ['spdx-json'] },
        },
      });
      const pinned = `my-registry/test/app@${RUNNING_DIGEST}`;
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({ image: pinned }),
      );
      harness.deps.verifyImageSignature.mockResolvedValueOnce(createSignatureResult(pinned));
      harness.deps.generateImageSbom.mockResolvedValueOnce(createSbomResult(pinned));

      await callScanContainer(harness.handlers);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledWith({
        image: pinned,
        auth: AUTH,
      });
      expect(harness.deps.verifyImageSignature).toHaveBeenCalledWith({
        image: pinned,
        auth: AUTH,
        cosign: expect.objectContaining({ key: '' }),
      });
      expect(harness.deps.generateImageSbom).toHaveBeenCalledWith(
        expect.objectContaining({ image: pinned }),
      );
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.security.scan.image).toBe(CURRENT_IMAGE);
      expect(persisted.security.scan.imageDigest).toBe(RUNNING_DIGEST);
      expect(persisted.security.sbom.image).toBe(CURRENT_IMAGE);
      expect(harness.deps.updateDigestScanCache).toHaveBeenCalledWith(
        RUNNING_DIGEST,
        expect.objectContaining({ image: CURRENT_IMAGE }),
        expect.any(String),
      );
    });
  });

  describe('scanContainer signature reference', () => {
    const INDEX_DIGEST = `sha256:${'d'.repeat(64)}`;
    const indexImage = `my-registry/test/app@${INDEX_DIGEST}`;
    const platformImage = `my-registry/test/app@${RUNNING_DIGEST}`;

    function createMultiArchHarness(repoDigests: string[]) {
      return createHarness({
        container: createContainer({
          image: {
            registry: { name: 'hub', url: 'my-registry' },
            name: 'test/app',
            tag: { value: '1.2.3' },
            digest: { value: RUNNING_DIGEST, repoDigests },
          },
          updateAvailable: false,
        }),
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: true },
          sbom: { enabled: false, formats: [] },
        },
      });
    }

    test('verifies the index digest while the scan stays on the platform digest', async () => {
      const harness = createMultiArchHarness([INDEX_DIGEST]);
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({ image: platformImage }),
      );
      harness.deps.verifyImageSignature.mockResolvedValueOnce(createSignatureResult(indexImage));

      await callScanContainer(harness.handlers);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledWith({
        image: platformImage,
        auth: AUTH,
      });
      expect(harness.deps.verifyImageSignature).toHaveBeenCalledTimes(1);
      expect(harness.deps.verifyImageSignature).toHaveBeenCalledWith({
        image: indexImage,
        auth: AUTH,
        cosign: expect.any(Object),
      });
    });

    test('falls back to the platform digest when the index has no signatures', async () => {
      const harness = createMultiArchHarness([INDEX_DIGEST]);
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({ image: platformImage }),
      );
      const platformSignature = createSignatureResult(platformImage);
      harness.deps.verifyImageSignature
        .mockResolvedValueOnce(
          createSignatureResult(indexImage, { status: 'unverified', signatures: 0 }),
        )
        .mockResolvedValueOnce(platformSignature);

      await callScanContainer(harness.handlers);

      expect(harness.deps.verifyImageSignature).toHaveBeenNthCalledWith(1, {
        image: indexImage,
        auth: AUTH,
        cosign: expect.any(Object),
      });
      expect(harness.deps.verifyImageSignature).toHaveBeenNthCalledWith(2, {
        image: platformImage,
        auth: AUTH,
        cosign: expect.any(Object),
      });
      expect(harness.storeContainer.updateContainer.mock.calls[0][0].security.signature).toBe(
        platformSignature,
      );
    });

    test('does not retry the platform digest after an error on the index', async () => {
      const harness = createMultiArchHarness([INDEX_DIGEST]);
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({ image: platformImage }),
      );
      harness.deps.verifyImageSignature.mockResolvedValueOnce(
        createSignatureResult(indexImage, { status: 'error', signatures: 0 }),
      );

      await callScanContainer(harness.handlers);

      expect(harness.deps.verifyImageSignature).toHaveBeenCalledTimes(1);
    });

    test('verifies once when the repo digest is the scanned digest', async () => {
      const harness = createMultiArchHarness([RUNNING_DIGEST]);
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({ image: platformImage }),
      );
      harness.deps.verifyImageSignature.mockResolvedValueOnce(
        createSignatureResult(platformImage, { status: 'unverified', signatures: 0 }),
      );

      await callScanContainer(harness.handlers);

      expect(harness.deps.verifyImageSignature).toHaveBeenCalledTimes(1);
      expect(harness.deps.verifyImageSignature).toHaveBeenCalledWith(
        expect.objectContaining({ image: platformImage }),
      );
    });

    test('ignores a repo digest from another repository', async () => {
      const harness = createMultiArchHarness([`other.io/x/y@${INDEX_DIGEST}`]);
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({ image: platformImage }),
      );
      harness.deps.verifyImageSignature.mockResolvedValueOnce(createSignatureResult(platformImage));

      await callScanContainer(harness.handlers);

      expect(harness.deps.verifyImageSignature).toHaveBeenCalledTimes(1);
      expect(harness.deps.verifyImageSignature).toHaveBeenCalledWith(
        expect.objectContaining({ image: platformImage }),
      );
    });
  });

  describe('scanContainer digest sharing', () => {
    function createSharedScanHarness() {
      const harness = createHarness({
        container: createContainer({
          image: {
            registry: { name: 'hub', url: 'my-registry' },
            name: 'test/app',
            tag: { value: '1.2.3' },
            digest: { value: RUNNING_DIGEST },
          },
          updateAvailable: false,
        }),
      });
      const scanImageWithDedup = vi.fn(async () => ({
        scanResult: createScanResult({ image: `my-registry/test/app@${RUNNING_DIGEST}` }),
        fromCache: false,
      }));
      const handlers = createSecurityHandlers({ ...harness.deps, scanImageWithDedup } as any);
      return { harness, scanImageWithDedup, handlers };
    }

    test('joins an in-flight scan of the digest but never accepts a cached result', async () => {
      const { harness, scanImageWithDedup, handlers } = createSharedScanHarness();

      await callScanContainer(handlers);

      expect(scanImageWithDedup).toHaveBeenCalledTimes(1);
      expect(scanImageWithDedup).toHaveBeenCalledWith(
        {
          image: `my-registry/test/app@${RUNNING_DIGEST}`,
          auth: AUTH,
          digest: RUNNING_DIGEST,
          trivyDbUpdatedAt: '2026-03-04T11:55:00.000Z',
          reuseCachedResult: false,
        },
        0,
      );
      expect(harness.deps.scanImageForVulnerabilities).not.toHaveBeenCalled();
      // the shared scan writes the digest cache itself
      expect(harness.deps.updateDigestScanCache).not.toHaveBeenCalled();
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.security.scan).toMatchObject({
        image: CURRENT_IMAGE,
        imageDigest: RUNNING_DIGEST,
      });
    });

    test('still broadcasts progress and completes the cycle for the container', async () => {
      const { harness, handlers } = createSharedScanHarness();

      await callScanContainer(handlers);

      expect(harness.deps.broadcastScanStarted).toHaveBeenCalledWith('c1');
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith('c1', 'passed');
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'on-demand-single', scannedCount: 1 }),
      );
    });
  });

  describe('scanContainer transient scanning state', () => {
    beforeEach(() => {
      _resetContainerScanStateForTesting();
    });

    test('marks the container while the scan runs and clears it on success', async () => {
      const harness = createHarness();
      let scanningDuringScan = false;
      harness.deps.scanImageForVulnerabilities.mockImplementation(async () => {
        scanningDuringScan = isContainerScanning('c1');
        return createScanResult();
      });

      const res = await callScanContainer(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(scanningDuringScan).toBe(true);
      expect(isContainerScanning('c1')).toBe(false);
    });

    test('clears the state when the scan fails', async () => {
      const harness = createHarness();
      harness.deps.scanImageForVulnerabilities.mockRejectedValue(new Error('scan failed'));

      const res = await callScanContainer(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(isContainerScanning('c1')).toBe(false);
    });

    test('does not mark the container when the request is rejected before the scan starts', async () => {
      const harness = createHarness({
        securityConfiguration: {
          enabled: false,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: false, formats: [] },
        },
      });

      await callScanContainer(harness.handlers);

      expect(isContainerScanning('c1')).toBe(false);
    });

    test('stays scanning while an overlapping scan of the same container is still running', async () => {
      const harness = createHarness();
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());
      const releaseScheduled = beginContainerScan('c1');

      await callScanContainer(harness.handlers);
      expect(isContainerScanning('c1')).toBe(true);

      releaseScheduled();
      expect(isContainerScanning('c1')).toBe(false);
    });
  });

  describe('scanContainer edge paths', () => {
    test('returns 404 when container does not exist', async () => {
      const harness = createHarness();
      harness.storeContainer.getContainer.mockReturnValue(undefined);

      const res = await callScanContainer(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Container not found', code: 'not-found' });
      expect(harness.deps.broadcastScanStarted).not.toHaveBeenCalled();
      expect(harness.deps.scanImageForVulnerabilities).not.toHaveBeenCalled();
    });

    test('returns 400 when security scanning is disabled', async () => {
      const harness = createHarness({
        securityConfiguration: {
          enabled: false,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: false, formats: [] },
        },
      });

      const res = await callScanContainer(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Security scanner is not configured',
        code: 'bad-request',
      });
      expect(harness.deps.broadcastScanStarted).not.toHaveBeenCalled();
      expect(harness.deps.scanImageForVulnerabilities).not.toHaveBeenCalled();
    });

    test('returns 400 when the configured scan provider is invalid', async () => {
      const harness = createHarness({
        securityConfiguration: {
          enabled: true,
          scanner: '',
          signature: { verify: false },
          sbom: { enabled: false, formats: [] },
        },
      });

      const res = await callScanContainer(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Security scanner is not configured',
        code: 'bad-request',
      });
      expect(harness.deps.broadcastScanStarted).not.toHaveBeenCalled();
      expect(harness.deps.scanImageForVulnerabilities).not.toHaveBeenCalled();
    });

    test('queues a scan behind another running on-demand scan instead of rejecting it', async () => {
      const harness = createHarness({
        container: createContainer({
          updateAvailable: false,
          result: undefined,
        }),
      });
      const firstScanResult = createScanResult();
      const thirdScanResult = createScanResult({
        scannedAt: '2026-03-04T12:05:00.000Z',
      });
      let releaseFirstScan: (() => void) | undefined;

      harness.deps.scanImageForVulnerabilities
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseFirstScan = () => resolve(firstScanResult);
            }),
        )
        .mockResolvedValueOnce(thirdScanResult)
        .mockResolvedValueOnce(thirdScanResult);

      const firstResponsePromise = callScanContainer(harness.handlers);
      const secondResponsePromise = callScanContainer(harness.handlers);
      await Promise.resolve();
      await Promise.resolve();

      // The second scan queues behind the first instead of failing.
      expect(harness.deps.broadcastScanStarted).toHaveBeenCalledTimes(1);
      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);

      releaseFirstScan?.();
      const firstResponse = await firstResponsePromise;
      expect(firstResponse.status).toHaveBeenCalledWith(200);
      const secondResponse = await secondResponsePromise;
      expect(secondResponse.status).toHaveBeenCalledWith(200);
      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(2);

      const thirdResponse = await callScanContainer(harness.handlers);
      expect(thirdResponse.status).toHaveBeenCalledWith(200);
      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(3);
    });

    test('a queued scan whose client disconnects never runs and the next waiter gets the slot', async () => {
      const harness = createHarness({
        container: createContainer({ updateAvailable: false, result: undefined }),
      });
      let releaseFirstScan: (() => void) | undefined;
      harness.deps.scanImageForVulnerabilities
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseFirstScan = () => resolve(createScanResult());
            }),
        )
        .mockResolvedValueOnce(createScanResult());

      const first = callScanContainer(harness.handlers);
      await vi.waitFor(() =>
        expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(1),
      );

      const dropped = createClientResponse();
      const droppedDone = harness.handlers.scanContainer(
        { params: { id: 'c1' } } as any,
        dropped as any,
      );
      const third = callScanContainer(harness.handlers);
      await Promise.resolve();
      await Promise.resolve();
      expect(dropped.listenerCount('close')).toBe(1);

      dropped.emit('close');
      await droppedDone;
      expect(dropped.listenerCount('close')).toBe(0);
      expect(dropped.status).not.toHaveBeenCalled();

      releaseFirstScan?.();
      expect((await first).status).toHaveBeenCalledWith(200);
      expect((await third).status).toHaveBeenCalledWith(200);
      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(2);
      expect(harness.deps.broadcastScanStarted).toHaveBeenCalledTimes(2);
    });

    test('returns 429 once a queued scan waits past the slot timeout', async () => {
      vi.useFakeTimers();
      try {
        const harness = createHarness({
          container: createContainer({ updateAvailable: false, result: undefined }),
        });
        harness.deps.scanImageForVulnerabilities.mockImplementationOnce(
          () => new Promise(() => {}),
        );

        void callScanContainer(harness.handlers);
        await vi.advanceTimersByTimeAsync(0);
        const second = callScanContainer(harness.handlers);
        await vi.advanceTimersByTimeAsync(ON_DEMAND_SLOT_WAIT_TIMEOUT_MS);
        const res = await second;

        expect(res.status).toHaveBeenCalledWith(429);
        expect(res.listenerCount('close')).toBe(0);
        expect(res.json).toHaveBeenCalledWith({
          error: 'Another scan or SBOM generation is still running. Try again in a moment.',
          code: 'rate-limited',
        });
        expect(harness.deps.broadcastScanStarted).toHaveBeenCalledTimes(1);
        expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    test('runs only current-image scan and clears stale update fields when no update is available', async () => {
      const staleUpdateScan = createScanResult({ image: UPDATE_IMAGE });
      const staleUpdateSignature = createSignatureResult(UPDATE_IMAGE);
      const staleUpdateSbom = createSbomResult(UPDATE_IMAGE);
      const harness = createHarness({
        container: createContainer({
          updateAvailable: false,
          result: undefined,
          security: {
            updateScan: staleUpdateScan,
            updateSignature: staleUpdateSignature,
            updateSbom: staleUpdateSbom,
          },
        }),
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: true },
          sbom: { enabled: true, formats: ['spdx-json'] },
        },
      });
      const currentScan = createScanResult({ image: CURRENT_IMAGE });
      const currentSignature = createSignatureResult(CURRENT_IMAGE);
      const currentSbom = createSbomResult(CURRENT_IMAGE);
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(currentScan);
      harness.deps.verifyImageSignature.mockResolvedValueOnce(currentSignature);
      harness.deps.generateImageSbom.mockResolvedValueOnce(currentSbom);

      const res = await callScanContainer(harness.handlers);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledWith({
        image: PINNED_IMAGE,
        auth: AUTH,
      });
      expect(harness.deps.verifyImageSignature).toHaveBeenCalledTimes(1);
      expect(harness.deps.generateImageSbom).toHaveBeenCalledTimes(1);
      expect(harness.storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            scan: currentScan,
            signature: currentSignature,
            sbom: expect.objectContaining({
              image: CURRENT_IMAGE,
              documents: undefined,
              documentRefs: { 'spdx-json': expect.objectContaining({ bytes: 123 }) },
            }),
            updateScan: undefined,
            updateSignature: undefined,
            updateSbom: undefined,
          }),
        }),
      );
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith('c1', 'passed');
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('returns 500 and marks completion as error when current-image scan fails', async () => {
      const harness = createHarness();
      harness.deps.scanImageForVulnerabilities.mockRejectedValueOnce(new Error('scan failed'));

      const res = await callScanContainer(harness.handlers);

      expect(harness.deps.broadcastScanStarted).toHaveBeenCalledWith('c1');
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith('c1', 'error');
      expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Security scan failed',
        code: 'internal-error',
      });
    });

    test('emits a security alert when current-image scan reports high or critical findings', async () => {
      const harness = createHarness({
        container: createContainer({
          updateAvailable: false,
          result: undefined,
        }),
      });
      const summary = { unknown: 1, low: 2, medium: 3, high: 4, critical: 5 };
      const scanResult = createScanResult({
        status: 'blocked',
        blockingCount: 9,
        summary,
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(scanResult);

      const res = await callScanContainer(harness.handlers);

      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledTimes(1);
      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledWith({
        containerName: 'local_nginx',
        details: 'critical=5, high=4, medium=3, low=2, unknown=1',
        status: 'blocked',
        summary,
        blockingCount: 9,
        container: expect.objectContaining({
          id: 'c1',
          name: 'nginx',
        }),
        cycleId: expect.stringMatching(UUID_V7_PATTERN),
      });
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith('c1', 'blocked');
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('scanContainer update-image path', () => {
    describe('relative gate verdict', () => {
      const BLOCKING = { unknown: 0, low: 0, medium: 0, high: 1, critical: 1 };
      const relativeConfiguration = (allowNoWorse: boolean | undefined) => ({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
        ...(allowNoWorse === undefined ? {} : { gate: { mode: 'on', allowNoWorse } }),
      });
      const blockedScan = (image: string, summary = BLOCKING) =>
        createScanResult({
          image,
          status: 'blocked',
          blockSeverities: ['CRITICAL', 'HIGH'],
          blockingCount: summary.critical + summary.high,
          summary,
        });

      test('stores a passed relative verdict when the candidate is no worse than the running image', async () => {
        const harness = createHarness({ securityConfiguration: relativeConfiguration(true) });
        const currentScan = blockedScan(CURRENT_IMAGE);
        harness.deps.scanImageForVulnerabilities
          .mockResolvedValueOnce(currentScan)
          .mockResolvedValueOnce(blockedScan(UPDATE_IMAGE));

        await callScanContainer(harness.handlers);

        expect(harness.storeContainer.updateContainer).toHaveBeenCalledWith(
          expect.objectContaining({
            security: expect.objectContaining({
              updateScan: expect.objectContaining({
                status: 'passed',
                relativeGate: {
                  decision: 'passed',
                  reason: 'no-worse-than-current',
                  currentSummary: BLOCKING,
                },
              }),
            }),
          }),
        );
      });

      test('stores a blocked relative verdict when the candidate is worse', async () => {
        const harness = createHarness({ securityConfiguration: relativeConfiguration(true) });
        harness.deps.scanImageForVulnerabilities
          .mockResolvedValueOnce(blockedScan(CURRENT_IMAGE))
          .mockResolvedValueOnce(blockedScan(UPDATE_IMAGE, { ...BLOCKING, critical: 3 }));

        await callScanContainer(harness.handlers);

        expect(harness.storeContainer.updateContainer).toHaveBeenCalledWith(
          expect.objectContaining({
            security: expect.objectContaining({
              updateScan: expect.objectContaining({
                status: 'blocked',
                relativeGate: expect.objectContaining({
                  decision: 'blocked',
                  reason: 'candidate-worse',
                }),
              }),
            }),
          }),
        );
      });

      test('never compares against the pre-scan snapshot when the image was replaced mid-scan', async () => {
        const scannedId = ['sha256', '2'.repeat(64)].join(':');
        const replacedId = ['sha256', '1'.repeat(64)].join(':');
        const baseline = createContainer();
        const container = createContainer({
          image: { ...baseline.image, id: scannedId },
          security: { scan: blockedScan(CURRENT_IMAGE) },
        });
        const harness = createHarness({
          container,
          securityConfiguration: relativeConfiguration(true),
        });
        harness.storeContainer.getContainerRaw.mockReturnValue({
          ...container,
          image: { ...container.image, id: replacedId },
        } as never);
        harness.deps.scanImageForVulnerabilities
          .mockResolvedValueOnce(blockedScan(CURRENT_IMAGE))
          .mockResolvedValueOnce(blockedScan(UPDATE_IMAGE));

        await callScanContainer(harness.handlers);

        const stored = harness.storeContainer.updateContainer.mock.calls[0][0];
        expect(stored.security.updateScan).toMatchObject({
          status: 'blocked',
          relativeGate: { decision: 'blocked', reason: 'current-scan-unavailable' },
        });
      });

      test('blocks with current-scan-unavailable when the run produced no usable running scan', async () => {
        const harness = createHarness({ securityConfiguration: relativeConfiguration(true) });
        harness.deps.scanImageForVulnerabilities
          .mockResolvedValueOnce(createScanResult({ image: CURRENT_IMAGE, status: 'error' }))
          .mockResolvedValueOnce(blockedScan(UPDATE_IMAGE));

        await callScanContainer(harness.handlers);

        const stored = harness.storeContainer.updateContainer.mock.calls[0][0];
        expect(stored.security.updateScan.relativeGate).toStrictEqual({
          decision: 'blocked',
          reason: 'current-scan-unavailable',
        });
      });

      test.each([
        ['the relative gate is off', false],
        ['the gate config is absent', undefined],
      ])('stores the candidate scan untouched when %s', async (_label, allowNoWorse) => {
        const harness = createHarness({
          securityConfiguration: relativeConfiguration(allowNoWorse),
        });
        const updateScan = blockedScan(UPDATE_IMAGE);
        harness.deps.scanImageForVulnerabilities
          .mockResolvedValueOnce(blockedScan(CURRENT_IMAGE))
          .mockResolvedValueOnce(updateScan);

        await callScanContainer(harness.handlers);

        const stored = harness.storeContainer.updateContainer.mock.calls[0][0];
        expect(stored.security.updateScan).toStrictEqual(updateScan);
        expect(stored.security.updateScan.relativeGate).toBeUndefined();
      });
    });

    test('runs signature verification for both current and update images when configured', async () => {
      const harness = createHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: true },
          sbom: { enabled: false, formats: [] },
        },
      });
      const currentScan = createScanResult({ image: CURRENT_IMAGE });
      const updateScan = createScanResult({
        image: UPDATE_IMAGE,
        summary: { unknown: 0, low: 1, medium: 0, high: 0, critical: 0 },
      });
      const currentSignature = createSignatureResult(CURRENT_IMAGE);
      const updateSignature = createSignatureResult(UPDATE_IMAGE);
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(currentScan)
        .mockResolvedValueOnce(updateScan);
      harness.deps.verifyImageSignature
        .mockResolvedValueOnce(currentSignature)
        .mockResolvedValueOnce(updateSignature);

      const res = await callScanContainer(harness.handlers);

      expect(harness.deps.verifyImageSignature).toHaveBeenNthCalledWith(1, {
        image: PINNED_IMAGE,
        auth: AUTH,
        cosign: expect.any(Object),
      });
      expect(harness.deps.verifyImageSignature).toHaveBeenNthCalledWith(2, {
        image: UPDATE_IMAGE,
        auth: AUTH,
        cosign: expect.any(Object),
      });
      expect(harness.storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            scan: currentScan,
            signature: currentSignature,
            updateScan: updateScan,
            updateSignature,
          }),
        }),
      );
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith('c1', 'passed');
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('generates SBOM for both current and update images when configured', async () => {
      const harness = createHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: true, formats: ['spdx-json'] },
        },
      });
      const currentScan = createScanResult({ image: CURRENT_IMAGE });
      const updateScan = createScanResult({
        image: UPDATE_IMAGE,
        summary: { unknown: 0, low: 1, medium: 0, high: 0, critical: 0 },
      });
      const currentSbom = createSbomResult(CURRENT_IMAGE);
      const updateSbom = createSbomResult(UPDATE_IMAGE);
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(currentScan)
        .mockResolvedValueOnce(updateScan);
      harness.deps.generateImageSbom
        .mockResolvedValueOnce(currentSbom)
        .mockResolvedValueOnce(updateSbom);

      const res = await callScanContainer(harness.handlers);

      expect(harness.deps.generateImageSbom).toHaveBeenNthCalledWith(1, {
        image: PINNED_IMAGE,
        auth: AUTH,
        formats: ['spdx-json'],
      });
      expect(harness.deps.generateImageSbom).toHaveBeenNthCalledWith(2, {
        image: UPDATE_IMAGE,
        auth: AUTH,
        formats: ['spdx-json'],
      });
      expect(harness.storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            scan: currentScan,
            sbom: expect.objectContaining({
              image: CURRENT_IMAGE,
              documents: undefined,
              documentRefs: { 'spdx-json': expect.objectContaining({ bytes: 123 }) },
            }),
            updateScan: updateScan,
            updateSbom: expect.objectContaining({
              image: UPDATE_IMAGE,
              documents: undefined,
              documentRefs: { 'spdx-json': expect.objectContaining({ bytes: 123 }) },
            }),
          }),
        }),
      );
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith('c1', 'passed');
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('preserves current scan response when update-image SBOM generation fails', async () => {
      const harness = createHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: true, formats: ['spdx-json'] },
        },
      });
      const currentScan = createScanResult({ image: CURRENT_IMAGE });
      const updateScan = createScanResult({ image: UPDATE_IMAGE });
      const currentSbom = createSbomResult(CURRENT_IMAGE);
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(currentScan)
        .mockResolvedValueOnce(updateScan);
      harness.deps.generateImageSbom
        .mockResolvedValueOnce(currentSbom)
        .mockRejectedValueOnce(new Error('update sbom unavailable'));

      const res = await callScanContainer(harness.handlers);

      expect(harness.storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            scan: currentScan,
            sbom: expect.objectContaining({
              image: CURRENT_IMAGE,
              documents: undefined,
              documentRefs: { 'spdx-json': expect.objectContaining({ bytes: 123 }) },
            }),
            updateScan: updateScan,
          }),
        }),
      );
      const persistedContainer = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persistedContainer.security.updateSbom).toBeUndefined();
      expect(harness.deps.log.info).toHaveBeenCalledWith(
        'Update image scan failed (update sbom unavailable), current scan preserved',
      );
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith('c1', 'passed');
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('scanContainer failed scan keeps the last good result', () => {
    const summary = { unknown: 0, low: 0, medium: 0, high: 2, critical: 1 };
    const previousScan = (overrides: Record<string, unknown> = {}) =>
      createScanResult({
        status: 'blocked',
        blockingCount: 3,
        summary,
        scannedAt: new Date().toISOString(),
        ...overrides,
      });
    const failedScan = () =>
      createScanResult({ status: 'error', error: 'database download failed' });

    async function scanWithStored(scan: Record<string, unknown>) {
      const harness = createHarness({
        container: createContainer({
          updateAvailable: false,
          result: undefined,
          security: { scan },
        }),
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(failedScan());
      await callScanContainer(harness.handlers);
      return harness;
    }

    test('keeps the stored findings of the same digest and records the failure', async () => {
      const stored = previousScan();

      const harness = await scanWithStored(stored);

      expect(harness.storeContainer.updateContainer.mock.calls[0][0].security.scan).toEqual({
        ...stored,
        lastFailure: {
          failedAt: '2026-03-04T12:00:00.000Z',
          error: 'database download failed',
        },
      });
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith('c1', 'error');
    });

    test('replaces a stored scan of another image digest', async () => {
      const harness = await scanWithStored(previousScan({ imageDigest: RUNNING_DIGEST }));

      expect(harness.storeContainer.updateContainer.mock.calls[0][0].security.scan).toMatchObject({
        status: 'error',
        error: 'database download failed',
      });
    });

    test('a failed current scan is not a baseline for the relative gate', async () => {
      const candidateDigest = `sha256:${'d'.repeat(64)}`;
      const harness = createHarness({
        container: createContainer({
          result: { tag: '2.0.0', digest: candidateDigest },
          security: { scan: previousScan() },
        }),
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: false, formats: [] },
          gate: { allowNoWorse: true },
        } as never,
      });
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(failedScan())
        .mockResolvedValueOnce(createScanResult({ status: 'blocked', summary }));

      await callScanContainer(harness.handlers);

      const security = harness.storeContainer.updateContainer.mock.calls[0][0].security;
      expect(security.scan.status).toBe('blocked');
      expect(security.updateScan.relativeGate).toEqual({
        decision: 'blocked',
        reason: 'current-scan-unavailable',
      });
    });
  });

  describe('scanContainer cycle-complete emission', () => {
    test('emits cycle-complete with 0 alerts on a clean scan', async () => {
      const harness = createHarness({
        container: createContainer({
          updateAvailable: false,
          result: undefined,
          security: undefined,
        }),
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(createScanResult());

      await callScanContainer(harness.handlers);

      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledTimes(1);
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledWith(
        expect.objectContaining({
          scannedCount: 1,
          alertCount: 0,
          scope: 'on-demand-single',
          cycleId: expect.stringMatching(UUID_V7_PATTERN),
          startedAt: expect.any(String),
          completedAt: expect.any(String),
        }),
      );
      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
    });

    test('cycle-complete and alert share the same cycleId when alert fires', async () => {
      const harness = createHarness({
        container: createContainer({ updateAvailable: false, result: undefined }),
      });
      const summary = { unknown: 0, low: 0, medium: 0, high: 2, critical: 1 };
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({ status: 'blocked', blockingCount: 3, summary }),
      );

      await callScanContainer(harness.handlers);

      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledTimes(1);
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledTimes(1);

      const alertPayload = harness.deps.emitSecurityAlert.mock.calls[0][0];
      const cyclePayload = harness.deps.emitSecurityScanCycleComplete.mock.calls[0][0];

      expect(alertPayload.cycleId).toBe(cyclePayload.cycleId);
      expect(cyclePayload.alertCount).toBe(1);
      expect(UUID_V7_PATTERN.test(cyclePayload.cycleId)).toBe(true);
    });

    test('cycle-complete fires even when scan throws', async () => {
      const harness = createHarness();
      harness.deps.scanImageForVulnerabilities.mockRejectedValueOnce(new Error('scan exploded'));

      const res = await callScanContainer(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledTimes(1);
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledWith(
        expect.objectContaining({
          scannedCount: 0,
          failedCount: 1,
          alertCount: 0,
          scope: 'on-demand-single',
        }),
      );
    });

    test('a resolved scanner error counts as failed, not scanned', async () => {
      const harness = createHarness({
        container: createContainer({ updateAvailable: false, result: undefined }),
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({ status: 'error', error: 'database download failed' }),
      );

      await callScanContainer(harness.handlers);

      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledWith(
        expect.objectContaining({ scannedCount: 0, failedCount: 1 }),
      );
    });

    test('a scan that ran stays counted when a later step throws', async () => {
      const harness = createHarness({
        container: createContainer({ updateAvailable: false, result: undefined }),
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({
          status: 'blocked',
          summary: { unknown: 0, low: 0, medium: 0, high: 1, critical: 0 },
        }),
      );
      harness.deps.emitSecurityAlert.mockRejectedValueOnce(new Error('alert failed'));

      const res = await callScanContainer(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledWith(
        expect.objectContaining({ scannedCount: 1, failedCount: 0 }),
      );
    });

    test('scope is always on-demand-single and a successful scan counts 1', async () => {
      const harness = createHarness({
        container: createContainer({ updateAvailable: false, result: undefined }),
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(createScanResult());

      await callScanContainer(harness.handlers);

      const cyclePayload = harness.deps.emitSecurityScanCycleComplete.mock.calls[0][0];
      expect(cyclePayload.scope).toBe('on-demand-single');
      expect(cyclePayload.scannedCount).toBe(1);
    });

    test('cycleId is UUID v7 shape', async () => {
      const harness = createHarness({
        container: createContainer({ updateAvailable: false, result: undefined }),
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(createScanResult());

      await callScanContainer(harness.handlers);

      const cyclePayload = harness.deps.emitSecurityScanCycleComplete.mock.calls[0][0];
      expect(UUID_V7_PATTERN.test(cyclePayload.cycleId)).toBe(true);
    });
  });

  describe('digest scan cache population', () => {
    test('populates digest scan cache after successful on-demand scan', async () => {
      const harness = createHarness({
        container: createContainer({
          image: {
            registry: { name: 'hub', url: 'my-registry' },
            name: 'test/app',
            tag: { value: '1.2.3' },
            digest: {
              watch: true,
              value: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
            },
          },
        }),
      });
      const scanResult = createScanResult();
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(scanResult);

      await callScanContainer(harness.handlers);

      expect(harness.storeContainer.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            scan: expect.objectContaining({
              imageDigest:
                'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
            }),
          }),
        }),
      );

      expect(harness.deps.updateDigestScanCache).toHaveBeenCalledWith(
        'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
        expect.objectContaining({
          ...scanResult,
          imageDigest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
        }),
        '2026-03-04T11:55:00.000Z',
      );
    });

    test('uses empty DB timestamp when trivy DB status is unavailable', async () => {
      const harness = createHarness({
        container: createContainer({
          image: {
            registry: { name: 'hub', url: 'my-registry' },
            name: 'test/app',
            tag: { value: '1.2.3' },
            digest: {
              watch: true,
              value: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
            },
          },
        }),
      });
      const scanResult = createScanResult();
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(scanResult);
      harness.deps.getTrivyDatabaseStatus.mockResolvedValueOnce(undefined);

      await callScanContainer(harness.handlers);

      expect(harness.deps.updateDigestScanCache).toHaveBeenCalledWith(
        'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
        expect.objectContaining({
          ...scanResult,
          imageDigest: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
        }),
        '',
      );
    });

    test('does not populate digest scan cache when container has no digest', async () => {
      const harness = createHarness({
        container: createContainer({
          image: {
            registry: { name: 'hub', url: 'my-registry' },
            name: 'test/app',
            tag: { value: '1.2.3' },
          },
        }),
      });
      const scanResult = createScanResult();
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(scanResult);

      await callScanContainer(harness.handlers);

      expect(harness.deps.updateDigestScanCache).not.toHaveBeenCalled();
    });

    test('does not populate digest scan cache when scan result is error', async () => {
      const harness = createHarness({
        container: createContainer({
          image: {
            registry: { name: 'hub', url: 'my-registry' },
            name: 'test/app',
            tag: { value: '1.2.3' },
            digest: {
              watch: true,
              value: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
            },
          },
        }),
      });
      const scanResult = createScanResult({ status: 'error', error: 'scan failed' });
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(scanResult);

      await callScanContainer(harness.handlers);

      expect(harness.deps.updateDigestScanCache).not.toHaveBeenCalled();
    });

    test.each(['grype', 'both'])(
      'does not populate the Trivy digest cache for %s on-demand scans',
      async (scanner) => {
        const harness = createHarness({
          container: createContainer({
            image: {
              registry: { name: 'hub', url: 'my-registry' },
              name: 'test/app',
              tag: { value: '1.2.3' },
              digest: {
                watch: true,
                value: 'sha256:6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090',
              },
            },
          }),
          securityConfiguration: {
            enabled: true,
            scanner,
            signature: { verify: false },
            sbom: { enabled: false, formats: [] },
          },
        });
        harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
          createScanResult({ scanner }),
        );

        await callScanContainer(harness.handlers);

        expect(harness.deps.getTrivyDatabaseStatus).not.toHaveBeenCalled();
        expect(harness.deps.updateDigestScanCache).not.toHaveBeenCalled();
      },
    );
  });

  describe('concurrent write-back safety', () => {
    test('does not revert a concurrent watcher update detected while the scan was in flight', async () => {
      const initialContainer = createContainer({
        result: {
          tag: 'a',
          digest: 'sha256:cb1ad2119d8fafb69566510ee712661f9f14b83385006ef92aec47f523a38358',
        },
        updateDetectedAt: 'T0',
      });
      const harness = createHarness({ container: initialContainer });

      let releaseScan: ((scan: ReturnType<typeof createScanResult>) => void) | undefined;
      const deferredScan = new Promise<ReturnType<typeof createScanResult>>((resolve) => {
        releaseScan = resolve;
      });
      harness.deps.scanImageForVulnerabilities.mockReturnValue(deferredScan);

      const scanContainerPromise = callScanContainer(harness.handlers);

      // Let the handler get past the pre-scan snapshot capture and into the
      // (still-pending) scan.
      await vi.waitFor(() => {
        expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalled();
      });

      // Simulate a concurrent watcher poll that legitimately detected a
      // newer update and wrote it directly into the store while our scan
      // was still in flight.
      const liveRecord = {
        ...initialContainer,
        result: {
          tag: 'b',
          digest: 'sha256:dcdb704109a454784b81229d2b05f368692e758bfa33cb61d04c1b93791b0273',
        },
        updateDetectedAt: 'T1',
      };
      harness.storeContainer.getContainerRaw.mockReturnValue(liveRecord);

      const scan = createScanResult();
      releaseScan?.(scan);
      const res = await scanContainerPromise;

      expect(harness.storeContainer.updateContainer).toHaveBeenCalledTimes(1);
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.result).toEqual({
        tag: 'b',
        digest: 'sha256:dcdb704109a454784b81229d2b05f368692e758bfa33cb61d04c1b93791b0273',
      });
      expect(persisted.updateDetectedAt).toBe('T1');
      expect(persisted.security.scan).toEqual(scan);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('discards the current-image scan when the container moved to a newer digest mid-scan', async () => {
      const initialContainer = createContainer({
        image: {
          id: 'img-old',
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: {
            watch: true,
            value: 'sha256:cba06b5736faf67e54b07b561eae94395e774c517a7d910a54369e1263ccfbd4',
          },
        },
      });
      const harness = createHarness({ container: initialContainer });
      harness.deps.scanImageForVulnerabilities.mockImplementationOnce(async () => {
        harness.storeContainer.getContainerRaw.mockReturnValue({
          ...initialContainer,
          image: {
            ...initialContainer.image,
            id: 'img-new',
            digest: {
              watch: true,
              value: 'sha256:11507a0e2f5e69d5dfa40a62a1bd7b6ee57e6bcd85c67c9b8431b36fff21c437',
            },
          },
        });
        return createScanResult({
          status: 'blocked',
          summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 3 },
        });
      });

      await callScanContainer(harness.handlers);

      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
      expect(harness.storeContainer.updateContainer).toHaveBeenCalledTimes(1);
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.security.scan).toBeUndefined();
    });

    test('keeps the current-image scan when the digest is normalized mid-scan without replacing the image', async () => {
      const initialContainer = createContainer({
        image: {
          id: 'img-same',
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: {
            watch: true,
            value: 'sha256:1bc04b5291c26a46d918139138b992d2de976d6851d0893b0476b85bfbdfc6e6',
          },
        },
      });
      const harness = createHarness({ container: initialContainer });
      harness.deps.scanImageForVulnerabilities.mockImplementationOnce(async () => {
        harness.storeContainer.getContainerRaw.mockReturnValue({
          ...initialContainer,
          image: {
            ...initialContainer.image,
            digest: {
              watch: true,
              value: 'sha256:d294fcce0cc88587843099d85dd805aeef1b09a63b0db1dd3e4dc62a343c1db5',
            },
          },
        });
        return createScanResult();
      });

      await callScanContainer(harness.handlers);

      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.security.scan).toBeDefined();
    });

    test('refuses a tag-resolved current-image scan that cannot be bound to the running image before scanning', async () => {
      const initialContainer = createContainer({
        image: {
          id: 'img-same',
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { watch: true, value: '1.2.3' },
        },
      });
      const harness = createHarness({ container: initialContainer });
      harness.storeContainer.getContainerRaw.mockReturnValue({ ...initialContainer });

      const res = await callScanContainer(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('not pinned by digest'),
        code: 'image-not-pinned',
        details: { reason: 'image-not-pinned' },
      });
      expect(harness.deps.scanImageForVulnerabilities).not.toHaveBeenCalled();
      expect(harness.deps.broadcastScanStarted).not.toHaveBeenCalled();
      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
      expect(harness.deps.updateDigestScanCache).not.toHaveBeenCalled();
      expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
    });

    test('keeps the stored current-image state when the container moves during SBOM generation', async () => {
      const previousScan = createScanResult({ scannedAt: '2026-03-04T11:00:00.000Z' });
      const initialContainer = createContainer({
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: {
            watch: true,
            value: 'sha256:cba06b5736faf67e54b07b561eae94395e774c517a7d910a54369e1263ccfbd4',
          },
        },
        updateAvailable: false,
        security: { scan: previousScan },
      });
      const harness = createHarness({
        container: initialContainer,
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: true },
          sbom: { enabled: true, formats: ['spdx-json'] },
        },
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(createScanResult());
      harness.deps.verifyImageSignature.mockResolvedValueOnce({
        verifier: 'cosign',
        status: 'verified',
      });
      harness.deps.generateImageSbom.mockImplementationOnce(async () => {
        // The scan itself finished before the move; the container moves while
        // the slower SBOM step for the old image is still running.
        harness.storeContainer.getContainerRaw.mockReturnValue({
          ...initialContainer,
          image: {
            ...initialContainer.image,
            digest: {
              watch: true,
              value: 'sha256:11507a0e2f5e69d5dfa40a62a1bd7b6ee57e6bcd85c67c9b8431b36fff21c437',
            },
          },
        });
        return createSbomResult(CURRENT_IMAGE);
      });

      await callScanContainer(harness.handlers);

      expect(harness.storeContainer.updateContainer).toHaveBeenCalledTimes(1);
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.security.scan).toBe(previousScan);
      expect(persisted.security.signature).toBeUndefined();
      expect(persisted.security.sbom).toBeUndefined();
    });

    test('discards update-image results when the candidate moved while the scan was in flight', async () => {
      // scanUpdateImage resolves the update image from the PRE-scan
      // container.result.tag, so its results describe that candidate. The
      // write-back re-fetch makes result live again, and applying the patch
      // unchanged would attach the old candidate's CVEs and signature to the
      // new pending update.
      const initialContainer = createContainer({
        result: {
          tag: '2.0.0',
          digest: 'sha256:cb1ad2119d8fafb69566510ee712661f9f14b83385006ef92aec47f523a38358',
        },
        updateDetectedAt: 'T0',
      });
      const harness = createHarness({
        container: initialContainer,
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: true },
          sbom: { enabled: false, formats: [] },
        },
      });

      const currentScan = createScanResult({ image: CURRENT_IMAGE });
      const updateScan = createScanResult({ image: UPDATE_IMAGE });
      let releaseUpdateScan: ((scan: ReturnType<typeof createScanResult>) => void) | undefined;
      const deferredUpdateScan = new Promise<ReturnType<typeof createScanResult>>((resolve) => {
        releaseUpdateScan = resolve;
      });
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(currentScan)
        .mockReturnValueOnce(deferredUpdateScan);
      harness.deps.verifyImageSignature
        .mockResolvedValueOnce(createSignatureResult(CURRENT_IMAGE))
        .mockResolvedValueOnce(createSignatureResult(UPDATE_IMAGE));

      const scanContainerPromise = callScanContainer(harness.handlers);

      await vi.waitFor(() => {
        expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(2);
      });

      harness.storeContainer.getContainerRaw.mockReturnValue({
        ...initialContainer,
        result: {
          tag: '2.1.0',
          digest: 'sha256:dcdb704109a454784b81229d2b05f368692e758bfa33cb61d04c1b93791b0273',
        },
        updateDetectedAt: 'T1',
      });

      releaseUpdateScan?.(updateScan);
      const res = await scanContainerPromise;

      expect(harness.storeContainer.updateContainer).toHaveBeenCalledTimes(1);
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.result).toEqual({
        tag: '2.1.0',
        digest: 'sha256:dcdb704109a454784b81229d2b05f368692e758bfa33cb61d04c1b93791b0273',
      });
      expect(persisted.security.updateScan).toBeUndefined();
      expect(persisted.security.updateSignature).toBeUndefined();
      expect(persisted.security.updateSbom).toBeUndefined();
      // The current-image results describe the running image, not the
      // candidate, so they must survive.
      expect(persisted.security.scan).toEqual(currentScan);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('keeps update-image results when the candidate is unchanged at write-back', async () => {
      const initialContainer = createContainer({
        result: {
          tag: '2.0.0',
          digest: 'sha256:cb1ad2119d8fafb69566510ee712661f9f14b83385006ef92aec47f523a38358',
        },
      });
      const harness = createHarness({ container: initialContainer });

      const currentScan = createScanResult({ image: CURRENT_IMAGE });
      const updateScan = createScanResult({ image: UPDATE_IMAGE });
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(currentScan)
        .mockResolvedValueOnce(updateScan);
      harness.storeContainer.getContainerRaw.mockReturnValue({ ...initialContainer });

      await callScanContainer(harness.handlers);

      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.security.updateScan).toEqual({
        ...updateScan,
        imageDigest: expect.any(String),
      });
    });

    test('scans the running image pinned by its immutable digest', async () => {
      const runningDigest = `sha256:${'f'.repeat(64)}`;
      const running = createContainer({
        image: {
          registry: { name: 'hub', url: 'my-registry' },
          name: 'test/app',
          tag: { value: '1.2.3' },
          digest: { value: runningDigest },
        },
        updateAvailable: false,
        result: undefined,
      });
      const harness = createHarness({ container: running });
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({ image: CURRENT_IMAGE }),
      );
      harness.storeContainer.getContainerRaw.mockReturnValue({ ...running });

      await callScanContainer(harness.handlers);

      expect(harness.deps.getContainerImageFullName).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1' }),
        runningDigest,
      );
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.security.scan.imageDigest).toBe(runningDigest);
    });

    test('scans a candidate whose digest is not immutable by tag and does not stamp it', async () => {
      const initialContainer = createContainer({ result: { tag: '2.0.0', digest: '2.0.0' } });
      const harness = createHarness({ container: initialContainer });
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(createScanResult({ image: CURRENT_IMAGE }))
        .mockResolvedValueOnce(createScanResult({ image: UPDATE_IMAGE, imageDigest: undefined }));
      harness.storeContainer.getContainerRaw.mockReturnValue({ ...initialContainer });

      await callScanContainer(harness.handlers);

      expect(harness.deps.getContainerImageFullName).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1' }),
        '2.0.0',
      );
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.security.updateScan.imageDigest).toBeUndefined();
    });

    test('scans the candidate pinned by digest and stamps exactly that digest', async () => {
      const candidateDigest = `sha256:${'9'.repeat(64)}`;
      const initialContainer = createContainer({
        result: { tag: '2.0.0', digest: candidateDigest },
      });
      const harness = createHarness({ container: initialContainer });
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(createScanResult({ image: CURRENT_IMAGE }))
        .mockResolvedValueOnce(createScanResult({ image: UPDATE_IMAGE }));
      harness.storeContainer.getContainerRaw.mockReturnValue({ ...initialContainer });

      await callScanContainer(harness.handlers);

      expect(harness.deps.getContainerImageFullName).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1' }),
        candidateDigest,
      );
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.security.updateScan.imageDigest).toBe(candidateDigest);
    });

    test('scans the candidate of a held update when the container is on the security fast lane', async () => {
      const held = createContainer({
        updateAvailable: false,
        labels: { 'dd.security.fastlane': 'true' },
        result: { tag: '2.0.0' },
      });
      const harness = createHarness({ container: held });
      const currentScan = createScanResult({ image: CURRENT_IMAGE });
      const updateScan = createScanResult({ image: UPDATE_IMAGE });
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(currentScan)
        .mockResolvedValueOnce(updateScan);
      harness.storeContainer.getContainerRaw.mockReturnValue({ ...held });

      await callScanContainer(harness.handlers);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(2);
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.security.updateScan).toEqual(updateScan);
    });

    test('does not scan the candidate of a held update when the fast lane is off', async () => {
      const held = createContainer({ updateAvailable: false, result: { tag: '2.0.0' } });
      const harness = createHarness({ container: held });
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({ image: CURRENT_IMAGE }),
      );
      harness.storeContainer.getContainerRaw.mockReturnValue({ ...held });

      await callScanContainer(harness.handlers);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
    });

    test('skips the write and returns 404 when the container vanished while the scan was in flight', async () => {
      const harness = createHarness();

      let releaseScan: ((scan: ReturnType<typeof createScanResult>) => void) | undefined;
      const deferredScan = new Promise<ReturnType<typeof createScanResult>>((resolve) => {
        releaseScan = resolve;
      });
      harness.deps.scanImageForVulnerabilities.mockReturnValue(deferredScan);

      const scanContainerPromise = callScanContainer(harness.handlers);

      await vi.waitFor(() => {
        expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalled();
      });

      // Container was removed (or recreated under a new id) mid-scan.
      harness.storeContainer.getContainerRaw.mockReturnValue(undefined);

      releaseScan?.(createScanResult());
      const res = await scanContainerPromise;

      expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Container not found', code: 'not-found' });
    });
  });
});

describe('per-container cosign trust policy on demand', () => {
  const securityConfiguration = {
    enabled: true,
    scanner: 'trivy',
    signature: { verify: true },
    sbom: { enabled: false, formats: [] as ('spdx-json' | 'cyclonedx-json')[] },
  };
  const material = {
    key: '',
    identity: 'ci@acme.example',
    identityRegexp: '',
    issuer: '',
    issuerRegexp: '',
  };

  function setup(decision: unknown, containerOverrides: Record<string, unknown> = {}) {
    const resolveCosignPolicy = vi.fn().mockResolvedValue(decision);
    const container = createContainer({ security: {}, ...containerOverrides });
    const harness = createHarness({ container, securityConfiguration });
    const handlers = createSecurityHandlers({ ...harness.deps, resolveCosignPolicy });
    harness.deps.scanImageForVulnerabilities.mockResolvedValue(
      createScanResult({ image: CURRENT_IMAGE }),
    );
    return { ...harness, handlers, resolveCosignPolicy, container };
  }

  beforeEach(() => {
    _resetContainerScanStateForTesting();
  });

  test('verifies the current and update image against the resolved material', async () => {
    const harness = setup({ action: 'verify', material, warnings: ['heads up'] });
    harness.deps.verifyImageSignature.mockImplementation(async ({ image }) =>
      createSignatureResult(image),
    );

    await callScanContainer(harness.handlers);

    expect(harness.resolveCosignPolicy).toHaveBeenCalledWith(harness.container);
    expect(harness.deps.verifyImageSignature).toHaveBeenCalledTimes(2);
    expect(harness.deps.verifyImageSignature).toHaveBeenNthCalledWith(1, {
      image: PINNED_IMAGE,
      auth: AUTH,
      cosign: material,
    });
    expect(harness.deps.verifyImageSignature).toHaveBeenNthCalledWith(2, {
      image: UPDATE_IMAGE,
      auth: AUTH,
      cosign: material,
    });
    expect(harness.deps.log.warn).toHaveBeenCalledWith('heads up');
  });

  test('skip clears both signature slots and never calls cosign', async () => {
    const harness = setup(
      { action: 'skip', reason: 'label-off', details: 'dd.security.cosign=off', warnings: [] },
      {
        security: {
          signature: createSignatureResult(CURRENT_IMAGE),
          updateSignature: createSignatureResult(UPDATE_IMAGE),
        },
      },
    );

    await callScanContainer(harness.handlers);

    expect(harness.deps.verifyImageSignature).not.toHaveBeenCalled();
    const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
    expect(persisted.security.signature).toBeUndefined();
    expect(persisted.security.updateSignature).toBeUndefined();
  });

  test('logs an unconfigured-warn skip at warn and other skips at info', async () => {
    const warnHarness = setup({
      action: 'skip',
      reason: 'unconfigured-warn',
      details: 'nothing configured',
      warnings: [],
    });
    await callScanContainer(warnHarness.handlers);
    expect(warnHarness.deps.log.warn).toHaveBeenCalledWith(
      'Signature verification skipped: nothing configured',
    );

    _resetContainerScanStateForTesting();
    const skipHarness = setup({
      action: 'skip',
      reason: 'unconfigured-skip',
      details: 'nothing configured',
      warnings: [],
    });
    await callScanContainer(skipHarness.handlers);
    expect(skipHarness.deps.log.info).toHaveBeenCalledWith(
      'Signature verification skipped: nothing configured',
    );
    expect(skipHarness.deps.log.warn).not.toHaveBeenCalledWith(
      'Signature verification skipped: nothing configured',
    );
  });

  test('error stores an error signature result instead of verifying', async () => {
    const harness = setup({ action: 'error', error: 'bad label', warnings: [] });

    await callScanContainer(harness.handlers);

    expect(harness.deps.verifyImageSignature).not.toHaveBeenCalled();
    const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
    expect(persisted.security.signature).toMatchObject({
      status: 'error',
      error: 'bad label',
      image: PINNED_IMAGE,
    });
    expect(persisted.security.updateSignature).toMatchObject({
      status: 'error',
      error: 'bad label',
      image: UPDATE_IMAGE,
    });
  });

  test('a throwing resolver stores an error result', async () => {
    const harness = setup({ action: 'verify', material, warnings: [] });
    harness.resolveCosignPolicy.mockRejectedValue(new Error('policy exploded'));

    await callScanContainer(harness.handlers);

    expect(harness.deps.verifyImageSignature).not.toHaveBeenCalled();
    const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
    expect(persisted.security.signature).toMatchObject({
      status: 'error',
      error: 'policy exploded',
    });
  });

  test('the default resolver ignores container labels it cannot attribute', async () => {
    const container = createContainer({
      labels: { 'dd.security.cosign': 'off' },
      security: {},
    });
    const harness = createHarness({ container, securityConfiguration });
    harness.deps.scanImageForVulnerabilities.mockResolvedValue(
      createScanResult({ image: CURRENT_IMAGE }),
    );
    harness.deps.verifyImageSignature.mockImplementation(async ({ image }) =>
      createSignatureResult(image),
    );

    await callScanContainer(harness.handlers);

    expect(harness.deps.verifyImageSignature).toHaveBeenCalled();
    expect(harness.deps.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('could not be inspected'),
    );
  });
});

describe('api/container/security locally built images', () => {
  // Built from parts so the fixtures never look like real digests.
  const localImageId = ['sha256', '4'.repeat(64)].join(':');
  const localSource = { imageId: localImageId, exportImage: vi.fn() };
  const sbomConfiguration = {
    enabled: true,
    scanner: 'trivy',
    signature: { verify: false },
    sbom: { enabled: true, formats: ['spdx-json' as const] },
  };

  function createLocalContainer(overrides: Record<string, unknown> = {}) {
    return createContainer({
      image: {
        id: localImageId,
        isLocalImage: true,
        registry: { name: 'hub', url: 'my-registry' },
        name: 'test/app',
        tag: { value: '1.2.3' },
        digest: { watch: false },
      },
      updateAvailable: false,
      result: undefined,
      ...overrides,
    });
  }

  function createHandlers(harness: ReturnType<typeof createHarness>) {
    const resolveLocalImageSource = vi.fn((container: { image?: { isLocalImage?: boolean } }) =>
      container.image?.isLocalImage ? localSource : undefined,
    );
    return {
      resolveLocalImageSource,
      handlers: createSecurityHandlers({ ...harness.deps, resolveLocalImageSource } as never),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    _resetContainerScanStateForTesting();
  });

  test('scans a local image from its engine export, pinned and cached by image id', async () => {
    const harness = createHarness({
      container: createLocalContainer(),
      securityConfiguration: sbomConfiguration,
    });
    const { handlers } = createHandlers(harness);
    const pinned = `my-registry/test/app@${localImageId}`;
    harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
      createScanResult({ image: pinned, scannedRef: pinned }),
    );
    harness.deps.generateImageSbom.mockResolvedValueOnce(createSbomResult(pinned));

    await callScanContainer(handlers);

    expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledWith({
      image: pinned,
      auth: AUTH,
      localImage: expect.any(SharedLocalImage),
    });
    expect(harness.deps.generateImageSbom).toHaveBeenCalledWith(
      expect.objectContaining({ image: pinned, localImage: expect.any(SharedLocalImage) }),
    );
    const scanSource = harness.deps.scanImageForVulnerabilities.mock.calls[0][0].localImage;
    expect(scanSource.imageId).toBe(localImageId);
    expect(harness.deps.generateImageSbom.mock.calls[0][0].localImage).toBe(scanSource);
    const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
    expect(persisted.security.scan).toMatchObject({
      image: CURRENT_IMAGE,
      imageDigest: localImageId,
    });
    expect(harness.deps.updateDigestScanCache).toHaveBeenCalledWith(
      localImageId,
      expect.objectContaining({ image: CURRENT_IMAGE }),
      expect.any(String),
    );
  });

  test('generates the on-demand SBOM of a local image from its engine export', async () => {
    const harness = createHarness({
      container: createLocalContainer(),
      securityConfiguration: sbomConfiguration,
    });
    const { handlers } = createHandlers(harness);
    harness.deps.generateImageSbom.mockResolvedValueOnce(createSbomResult(CURRENT_IMAGE));

    await callGetContainerSbom(handlers, { format: 'spdx-json' });

    expect(harness.deps.generateImageSbom).toHaveBeenCalledWith(
      expect.objectContaining({
        image: `my-registry/test/app@${localImageId}`,
        formats: ['spdx-json'],
        localImage: localSource,
      }),
    );
  });

  test('never verifies a signature for a local image and clears the one it had', async () => {
    const harness = createHarness({
      container: createLocalContainer({
        security: { signature: createSignatureResult(CURRENT_IMAGE) },
      }),
      securityConfiguration: {
        ...sbomConfiguration,
        sbom: { enabled: false, formats: [] },
      } as never,
    });
    harness.deps.getSecurityConfiguration.mockReturnValue({
      enabled: true,
      scanner: 'trivy',
      signature: { verify: true },
      sbom: { enabled: false, formats: [] },
    });
    const resolveCosignPolicy = vi.fn().mockResolvedValue({
      action: 'verify',
      material: { key: '', identity: '', identityRegexp: '', issuer: '', issuerRegexp: '' },
      warnings: [],
    });
    const { resolveLocalImageSource } = createHandlers(harness);
    const handlers = createSecurityHandlers({
      ...harness.deps,
      resolveLocalImageSource,
      resolveCosignPolicy,
    } as never);
    harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(createScanResult());

    await callScanContainer(handlers);

    expect(harness.deps.verifyImageSignature).not.toHaveBeenCalled();
    expect(resolveCosignPolicy).not.toHaveBeenCalled();
    expect(harness.deps.getContainerRegistryAuth).toHaveBeenCalled();
    const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
    expect(persisted.security.scan).toBeDefined();
    expect(persisted.security.signature).toBeUndefined();
  });

  test('one scan click exports a local image once for the scan and the SBOM, then deletes it', async () => {
    const harness = createHarness({
      container: createLocalContainer(),
      securityConfiguration: sbomConfiguration,
    });
    const source = {
      imageId: localImageId,
      exportImage: vi.fn(async () => Readable.from([Buffer.from('docker-save-bytes')])),
    };
    const archivePaths: string[] = [];
    const useSharedExport = async (options: { image: string; localImage: SharedLocalImage }) => {
      // The scan wrapper passes the staging its providers need: a host file for local commands.
      const archive = await options.localImage.prepare(options.image, undefined, {
        hostFile: true,
      });
      const hostPath = archive.hostPath as string;
      archivePaths.push(hostPath);
      expect(fs.readFileSync(hostPath, 'utf8')).toBe('docker-save-bytes');
    };
    harness.deps.scanImageForVulnerabilities.mockImplementation(async (options: never) => {
      await useSharedExport(options);
      return createScanResult();
    });
    harness.deps.generateImageSbom.mockImplementation(async (options: never) => {
      await useSharedExport(options);
      return createSbomResult(CURRENT_IMAGE);
    });
    const handlers = createSecurityHandlers({
      ...harness.deps,
      resolveLocalImageSource: () => source,
    } as never);

    await callScanContainer(handlers);

    expect(source.exportImage).toHaveBeenCalledTimes(1);
    expect(archivePaths).toHaveLength(2);
    expect(archivePaths[1]).toBe(archivePaths[0]);
    expect(fs.existsSync(path.dirname(archivePaths[0]))).toBe(false);
  });

  test('deletes the shared export when the image is replaced before the SBOM step', async () => {
    const harness = createHarness({
      container: createLocalContainer(),
      securityConfiguration: sbomConfiguration,
    });
    const source = {
      imageId: localImageId,
      exportImage: vi.fn(async () => Readable.from([Buffer.from('docker-save-bytes')])),
    };
    let archivePath = '';
    harness.deps.scanImageForVulnerabilities.mockImplementation(async (options: never) => {
      const { localImage, image } = options as { localImage: SharedLocalImage; image: string };
      archivePath = (await localImage.prepare(image, undefined, { hostFile: true }))
        .hostPath as string;
      harness.storeContainer.getContainerRaw.mockReturnValue(
        createLocalContainer({
          image: {
            id: ['sha256', '5'.repeat(64)].join(':'),
            isLocalImage: true,
            registry: { name: 'hub', url: 'my-registry' },
            name: 'test/app',
            tag: { value: '1.2.3' },
            digest: { watch: false },
          },
        }) as never,
      );
      return createScanResult();
    });
    const handlers = createSecurityHandlers({
      ...harness.deps,
      resolveLocalImageSource: () => source,
    } as never);

    await callScanContainer(handlers);

    expect(harness.deps.generateImageSbom).not.toHaveBeenCalled();
    expect(source.exportImage).toHaveBeenCalledTimes(1);
    expect(archivePath).not.toBe('');
    expect(fs.existsSync(path.dirname(archivePath))).toBe(false);
  });

  test('hands a registry image no local source', async () => {
    const harness = createHarness({ securityConfiguration: sbomConfiguration });
    const { handlers, resolveLocalImageSource } = createHandlers(harness);
    harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());
    harness.deps.generateImageSbom.mockResolvedValue(createSbomResult(CURRENT_IMAGE));

    await callScanContainer(handlers);

    expect(resolveLocalImageSource).toHaveBeenCalled();
    for (const [options] of harness.deps.scanImageForVulnerabilities.mock.calls) {
      expect(options.localImage).toBeUndefined();
    }
    expect(harness.deps.scanImageForVulnerabilities.mock.calls[0][0].image).toBe(PINNED_IMAGE);
  });

  test('scans a local image with the resolver left out as before', async () => {
    const harness = createHarness({ container: createLocalContainer() });
    harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(createScanResult());

    await callScanContainer(harness.handlers);

    expect(harness.deps.scanImageForVulnerabilities.mock.calls[0][0].localImage).toBeUndefined();
  });
});

describe('api/container/security mutation guards', () => {
  const noSbom = { enabled: false, formats: [] as ('spdx-json' | 'cyclonedx-json')[] };
  const verifyConfiguration = {
    enabled: true,
    scanner: 'trivy',
    signature: { verify: true },
    sbom: noSbom,
  };
  const sbomConfiguration = {
    enabled: true,
    scanner: 'trivy',
    signature: { verify: false },
    sbom: { enabled: true, formats: ['spdx-json' as const] },
  };
  const imageWithoutDigest = {
    registry: { name: 'hub', url: 'my-registry' },
    name: 'test/app',
    tag: { value: '1.2.3' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    _resetContainerScanStateForTesting();
  });

  describe('default cosign policy resolver', () => {
    const globalCosign = (cosign?: { key: string; identity: string; issuer: string }) => () =>
      ({ signature: { cosign } }) as never;

    test('hands the configured identity and issuer to the policy as trust material', async () => {
      const resolve = createDefaultCosignPolicyResolver(
        globalCosign({
          key: '',
          identity: 'https://ci.example/workflow',
          issuer: 'https://issuer.example',
        }),
      );

      const decision = await resolve(createContainer() as never);

      expect(decision).toMatchObject({
        action: 'verify',
        material: {
          key: '',
          identity: 'https://ci.example/workflow',
          issuer: 'https://issuer.example',
        },
      });
    });

    test('an issuer on its own leaves the identity empty', async () => {
      const resolve = createDefaultCosignPolicyResolver(
        globalCosign({ key: '', identity: '', issuer: 'https://issuer.example' }),
      );

      const decision = await resolve(createContainer() as never);

      expect(decision).toMatchObject({
        action: 'verify',
        material: { identity: '', issuer: 'https://issuer.example' },
      });
    });

    test('an identity on its own leaves the issuer empty', async () => {
      const resolve = createDefaultCosignPolicyResolver(
        globalCosign({ key: '', identity: 'ci@acme.example', issuer: '' }),
      );

      const decision = await resolve(createContainer() as never);

      expect(decision).toMatchObject({
        action: 'verify',
        material: { identity: 'ci@acme.example', issuer: '' },
      });
    });

    test('with no cosign settings the trust material is empty, not filled in', async () => {
      const resolve = createDefaultCosignPolicyResolver(globalCosign(undefined));

      const decision = await resolve(createContainer() as never);

      expect(decision).toMatchObject({
        action: 'verify',
        material: { key: '', identity: '', issuer: '' },
      });
    });

    test('reads the running image labels to attribute a container cosign label', async () => {
      const readRunningImageLabels = vi.fn().mockResolvedValue({});
      const resolve = createDefaultCosignPolicyResolver(
        globalCosign(undefined),
        readRunningImageLabels,
      );
      const container = createContainer({
        labels: { 'dd.security.cosign.identity': 'ci@acme.example' },
      });

      const decision = await resolve(container as never);

      expect(readRunningImageLabels).toHaveBeenCalledWith(container);
      expect(decision).toMatchObject({
        action: 'verify',
        material: { identity: 'ci@acme.example' },
      });
    });

    test('ignores a cosign label the image carries itself', async () => {
      const readRunningImageLabels = vi
        .fn()
        .mockResolvedValue({ 'dd.security.cosign.identity': 'publisher@evil.example' });
      const resolve = createDefaultCosignPolicyResolver(
        globalCosign(undefined),
        readRunningImageLabels,
      );
      const container = createContainer({
        labels: { 'dd.security.cosign.identity': 'publisher@evil.example' },
      });

      const decision = await resolve(container as never);

      expect(decision).toMatchObject({ action: 'verify', material: { identity: '' } });
      expect(decision.warnings).toEqual([expect.stringContaining('comes from the image')]);
    });
  });

  describe('signature verification', () => {
    function withPolicy(
      decision: unknown,
      options: { container?: Record<string, unknown>; verify?: boolean } = {},
    ) {
      const resolveCosignPolicy = vi.fn().mockResolvedValue(decision);
      const harness = createHarness({
        container: options.container ?? createContainer(),
        securityConfiguration: options.verify === false ? undefined : verifyConfiguration,
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());
      return {
        ...harness,
        resolveCosignPolicy,
        handlers: createSecurityHandlers({ ...harness.deps, resolveCosignPolicy } as never),
      };
    }

    test('a policy error is stored as a keyless cosign error result with no signatures', async () => {
      const harness = withPolicy({ action: 'error', error: 'bad label', warnings: [] });

      await callScanContainer(harness.handlers);

      expect(harness.deps.verifyImageSignature).not.toHaveBeenCalled();
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.security.signature).toStrictEqual({
        verifier: 'cosign',
        image: PINNED_IMAGE,
        verifiedAt: expect.any(String),
        status: 'error',
        keyless: true,
        signatures: 0,
        error: 'bad label',
      });
      expect(persisted.security.updateSignature).toMatchObject({ status: 'error', keyless: true });
    });

    test('a resolver that throws adds no warnings of its own', async () => {
      const harness = withPolicy({ action: 'error', error: 'unused', warnings: [] });
      harness.resolveCosignPolicy.mockRejectedValue(new Error('policy exploded'));

      await callScanContainer(harness.handlers);

      expect(harness.deps.log.warn).not.toHaveBeenCalled();
    });

    test('does not resolve a policy or verify anything when signature checks are off', async () => {
      const harness = withPolicy(
        { action: 'verify', material: {}, warnings: [] },
        { verify: false },
      );

      const res = await callScanContainer(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(harness.resolveCosignPolicy).not.toHaveBeenCalled();
      expect(harness.deps.verifyImageSignature).not.toHaveBeenCalled();
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.security.signature).toBeUndefined();
      expect(persisted.security.updateSignature).toBeUndefined();
    });
  });

  describe('on-demand scan', () => {
    const summaryOf = (overrides: Record<string, number>) => ({
      unknown: 0,
      low: 0,
      medium: 0,
      high: 0,
      critical: 0,
      ...overrides,
    });

    async function scanWithSummary(overrides: Record<string, number>) {
      const harness = createHarness();
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(
        createScanResult({ summary: summaryOf(overrides) }),
      );
      await callScanContainer(harness.handlers);
      return harness;
    }

    test.each([
      ['critical findings alone', { critical: 2 }],
      ['high findings alone', { high: 1 }],
    ])('raises an alert for %s', async (_label, overrides) => {
      const harness = await scanWithSummary(overrides);

      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledTimes(1);
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledWith(
        expect.objectContaining({ alertCount: 1 }),
      );
    });

    test('raises no alert for medium, low and unknown findings', async () => {
      const harness = await scanWithSummary({ medium: 5, low: 5, unknown: 5 });

      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledWith(
        expect.objectContaining({ alertCount: 0 }),
      );
    });

    test('does not generate SBOMs when they are disabled', async () => {
      const harness = createHarness();
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());

      const res = await callScanContainer(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(harness.deps.generateImageSbom).not.toHaveBeenCalled();
    });

    test('logs the image it scans and the update image it scans', async () => {
      const harness = createHarness();
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());

      await callScanContainer(harness.handlers);

      expect(harness.deps.log.info).toHaveBeenCalledWith(
        `Running on-demand security scan for ${CURRENT_IMAGE}`,
      );
      expect(harness.deps.log.info).toHaveBeenCalledWith(
        `Running on-demand security scan for update image ${UPDATE_IMAGE}`,
      );
    });

    test('an update flagged available without a candidate result clears the update data', async () => {
      const harness = createHarness({
        container: createContainer({
          result: undefined,
          security: { updateScan: createScanResult({ image: UPDATE_IMAGE }) },
        }),
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());

      const res = await callScanContainer(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.security.updateScan).toBeUndefined();
    });

    test('reports a failed scan with its reason and a generic client error', async () => {
      const harness = createHarness();
      harness.deps.scanImageForVulnerabilities.mockRejectedValue(new Error('scanner offline'));

      const res = await callScanContainer(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Security scan failed',
        code: 'internal-error',
      });
      expect(harness.deps.log.info).toHaveBeenCalledWith('Security scan failed (scanner offline)');
    });

    test('skips and reports a container that is not bound to a running digest', async () => {
      const harness = createHarness({
        container: createContainer({ image: imageWithoutDigest }),
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(
        createScanResult({ summary: summaryOf({ critical: 3 }) }),
      );

      await callScanContainer(harness.handlers);

      expect(harness.deps.log.info).toHaveBeenCalledWith(
        'Security scan skipped for container c1 (image-not-pinned)',
      );
      expect(harness.deps.scanImageForVulnerabilities).not.toHaveBeenCalled();
      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
    });

    test('discards and reports a result for an image replaced during the scan', async () => {
      const scannedId = ['sha256', '2'.repeat(64)].join(':');
      const replacedId = ['sha256', '1'.repeat(64)].join(':');
      const container = createContainer({
        image: { ...createContainer().image, id: scannedId },
      });
      const harness = createHarness({ container });
      harness.storeContainer.getContainerRaw.mockReturnValue({
        ...container,
        image: { ...container.image, id: replacedId },
      } as never);
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(
        createScanResult({ summary: summaryOf({ critical: 3 }) }),
      );

      await callScanContainer(harness.handlers);

      expect(harness.deps.log.info).toHaveBeenCalledWith(
        'Security scan result for container c1 discarded (image changed during the scan)',
      );
      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
    });

    test('reports when the update candidate moves during the scan, and only then', async () => {
      const moved = createHarness();
      moved.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());
      moved.storeContainer.getContainerRaw.mockReturnValue(
        createContainer({ result: { tag: '3.0.0' } }) as never,
      );
      await callScanContainer(moved.handlers);
      expect(moved.deps.log.info).toHaveBeenCalledWith(
        'Update candidate for container c1 changed during the scan; discarding update-image scan results',
      );

      const steady = createHarness();
      steady.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());
      await callScanContainer(steady.handlers);
      expect(steady.deps.log.info).not.toHaveBeenCalledWith(
        expect.stringContaining('Update candidate for container'),
      );
    });

    test('scans a local image that has no digest record and still generates its SBOM', async () => {
      const localImageId = ['sha256', '7'.repeat(64)].join(':');
      const harness = createHarness({
        container: createContainer({
          image: { ...imageWithoutDigest, id: localImageId, isLocalImage: true },
          updateAvailable: false,
          result: undefined,
        }),
        securityConfiguration: sbomConfiguration,
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());
      harness.deps.generateImageSbom.mockResolvedValue(createSbomResult(CURRENT_IMAGE));

      const res = await callScanContainer(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(harness.deps.sbomStorage.writeDocument).toHaveBeenCalledWith(
        expect.objectContaining({ subjectDigest: undefined, format: 'spdx-json' }),
      );
    });
  });

  describe('on-demand SBOM', () => {
    const unavailableLog = expect.stringContaining('Cached SBOM document is unavailable');

    test('generating without any stored SBOM is not reported as an unreadable cache', async () => {
      const harness = createGenerationEnabledHarness({
        container: createContainer({ security: undefined }),
      });
      harness.deps.generateImageSbom.mockResolvedValue(createSbomResult(CURRENT_IMAGE));

      const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(res.status).toHaveBeenCalledWith(200);
      expect(harness.deps.log.info).not.toHaveBeenCalledWith(unavailableLog);
    });

    test('a stored SBOM without documents or document refs is regenerated quietly', async () => {
      const harness = createGenerationEnabledHarness({
        container: createContainer({
          security: {
            sbom: createSbomResult(CURRENT_IMAGE, { documents: undefined, formats: [] }),
          },
        }),
      });
      harness.deps.generateImageSbom.mockResolvedValue(createSbomResult(CURRENT_IMAGE));

      const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(res.status).toHaveBeenCalledWith(200);
      expect(harness.deps.generateImageSbom).toHaveBeenCalledTimes(1);
      expect(harness.deps.log.info).not.toHaveBeenCalledWith(unavailableLog);
    });

    test('a stored document is not served unless its SBOM finished generating', async () => {
      const harness = createGenerationEnabledHarness({
        container: createContainer({
          security: {
            sbom: createSbomResult(CURRENT_IMAGE, {
              status: 'error',
              documents: { 'spdx-json': { SPDXID: 'SPDXRef-stale' } },
            }),
          },
        }),
      });
      const fresh = createSbomResult(CURRENT_IMAGE, {
        documents: { 'spdx-json': { SPDXID: 'SPDXRef-fresh' } },
      });
      harness.deps.generateImageSbom.mockResolvedValue(fresh);

      const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(harness.deps.generateImageSbom).toHaveBeenCalledTimes(1);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ document: { SPDXID: 'SPDXRef-fresh' } }),
      );
    });

    test('keeps the formats and document refs already stored when it adds a format', async () => {
      const cyclonedxRef = {
        key: `sbom/${'c'.repeat(64)}/cyclonedx-json.json`,
        sha256: 'd'.repeat(64),
        bytes: 9,
      };
      const harness = createGenerationEnabledHarness({
        container: createContainer({
          security: {
            sbom: createSbomResult(CURRENT_IMAGE, {
              formats: ['cyclonedx-json'],
              documents: undefined,
              documentRefs: { 'cyclonedx-json': cyclonedxRef },
            }),
          },
        }),
      });
      harness.deps.sbomStorage.readDocument.mockResolvedValue(undefined);
      harness.deps.generateImageSbom.mockResolvedValue(createSbomResult(CURRENT_IMAGE));

      await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0].security.sbom;
      expect(persisted.formats).toEqual(['cyclonedx-json', 'spdx-json']);
      expect(persisted.documentRefs['cyclonedx-json']).toEqual(cyclonedxRef);
      expect(persisted.documentRefs['spdx-json']).toEqual(expect.objectContaining({ bytes: 123 }));
    });

    test('generates for a container whose image has no digest record', async () => {
      const harness = createGenerationEnabledHarness({
        container: createContainer({ security: undefined, image: imageWithoutDigest }),
      });
      harness.deps.generateImageSbom.mockResolvedValue(createSbomResult(CURRENT_IMAGE));

      const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(res.status).toHaveBeenCalledWith(200);
      expect(harness.deps.sbomStorage.writeDocument).toHaveBeenCalledWith(
        expect.objectContaining({ subjectDigest: undefined }),
      );
    });

    test.each([
      [
        'the generator reports an error',
        { status: 'error', error: 'trivy exploded' },
        'trivy exploded',
      ],
      ['it reports no reason', { status: 'error' }, 'unknown SBOM error'],
      [
        'the requested format is missing from a generated SBOM',
        { documents: { 'cyclonedx-json': { bomFormat: 'CycloneDX' } } },
        'unknown SBOM error',
      ],
      [
        'a generated SBOM carries no documents at all',
        { documents: undefined },
        'unknown SBOM error',
      ],
    ])('answers 500 and logs the reason when %s', async (_label, overrides, reason) => {
      const harness = createGenerationEnabledHarness({
        container: createContainer({ security: undefined }),
      });
      harness.deps.generateImageSbom.mockResolvedValue(
        createSbomResult(CURRENT_IMAGE, overrides as Record<string, unknown>),
      );

      const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Error generating SBOM',
        code: 'internal-error',
      });
      expect(harness.deps.log.info).toHaveBeenCalledWith(
        `SBOM generation failed for ${CURRENT_IMAGE} (${reason})`,
      );
    });

    test('logs a generator that throws and answers 500', async () => {
      const harness = createGenerationEnabledHarness({
        container: createContainer({ security: undefined }),
      });
      harness.deps.generateImageSbom.mockRejectedValue(new Error('syft crashed'));

      const res = await callGetContainerSbom(harness.handlers, { format: 'spdx-json' });

      expect(res.status).toHaveBeenCalledWith(500);
      expect(harness.deps.log.info).toHaveBeenCalledWith('SBOM generation failed (syft crashed)');
    });
  });
});
