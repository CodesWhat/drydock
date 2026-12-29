import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  _resetContainerScanStateForTesting,
  isContainerScanning,
} from '../../security/scan-state.js';
import { createMockResponse } from '../../test/helpers.js';
import { createBulkSecurityHandlers } from './bulk-security.js';

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const BOUND_DIGEST = `sha256:${'b'.repeat(64)}`;

// The DD_SECURITY_SCAN_CONCURRENCY default the harness configures.
const MAX_CONCURRENT_BULK_SCANS = 4;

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
    updateAvailable: false,
    security: {},
    ...overrides,
  };
}

function tagOnlyImage(digest?: Record<string, unknown>) {
  return {
    registry: { name: 'hub', url: 'my-registry' },
    name: 'test/app',
    tag: { value: '1.2.3' },
    ...(digest ? { digest } : {}),
  };
}

function createScanResult(overrides: Record<string, unknown> = {}) {
  return {
    scanner: 'trivy',
    image: 'my-registry/test/app:1.2.3',
    scannedAt: '2026-04-01T12:00:00.000Z',
    status: 'passed',
    blockSeverities: [],
    blockingCount: 0,
    summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    vulnerabilities: [],
    ...overrides,
  };
}

function createHarness(
  options: { containers?: Record<string, unknown>[]; concurrency?: number } = {},
) {
  const containers = (options.containers ?? [createContainer()]).map((c) => createContainer(c));

  const storeContainer = {
    getAllContainers: vi.fn(() => [...containers]),
    getContainer: vi.fn((id: string) => containers.find((c) => c.id === id)),
    getContainerRaw: vi.fn((id: string) => containers.find((c) => c.id === id)),
    updateContainer: vi.fn((c: any) => {
      const idx = containers.findIndex((existing) => existing.id === c.id);
      if (idx >= 0) {
        containers[idx] = c;
      }
      return c;
    }),
  };

  const deps = {
    storeContainer,
    getSecurityConfiguration: vi.fn(() => ({
      enabled: true,
      scanner: 'trivy',
      scan: { concurrency: options.concurrency ?? MAX_CONCURRENT_BULK_SCANS },
      signature: { verify: false },
      sbom: { enabled: false, formats: [] as ('spdx-json' | 'cyclonedx-json')[] },
    })),
    scanImageForVulnerabilities: vi.fn(async () => createScanResult()),
    emitSecurityAlert: vi.fn(async () => {}),
    emitSecurityScanCycleComplete: vi.fn(async () => {}),
    fullName: vi.fn((c: any) => `local_${c.name}`),
    broadcastScanStarted: vi.fn(),
    broadcastScanCompleted: vi.fn(),
    getContainerImageFullName: vi.fn(
      (c: any, tagOverride?: string) =>
        `my-registry/${c.image.name}${tagOverride?.includes(':') ? '@' : ':'}${tagOverride || c.image.tag.value}`,
    ),
    getContainerRegistryAuth: vi.fn(async () => ({ username: 'user', password: 'token' })),
    getErrorMessage: vi.fn((e: unknown) => (e instanceof Error ? e.message : 'unknown error')),
    updateDigestScanCache: vi.fn(),
    getTrivyDatabaseStatus: vi.fn(async () => ({ updatedAt: '2026-04-01T00:00:00.000Z' })),
    log: { info: vi.fn(), error: vi.fn() },
  };

  return { deps, storeContainer, handlers: createBulkSecurityHandlers(deps) };
}

async function callScanAll(
  handlers: ReturnType<typeof createBulkSecurityHandlers>,
  body: unknown = undefined,
) {
  const res = createMockResponse();
  const req: any = {
    body,
    on: vi.fn(),
  };
  await handlers.scanAll(req, res as any);
  return { res, req };
}

// Wait for the background runBulkScan to complete by polling for cycle-complete.
async function waitForCycleComplete(deps: {
  emitSecurityScanCycleComplete: ReturnType<typeof vi.fn>;
}) {
  await vi.waitFor(
    () => {
      expect(deps.emitSecurityScanCycleComplete).toHaveBeenCalled();
    },
    { timeout: 2000 },
  );
}

describe('api/container/bulk-security', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('post-scan notification failures', () => {
    test.each([
      { status: 'passed', requestId: undefined },
      { status: 'blocked', requestId: undefined },
      { status: 'passed', requestId: 'a'.repeat(32) },
      { status: 'blocked', requestId: 'a'.repeat(32) },
    ])('preserves scan status and counts each task once (%j)', async ({ status, requestId }) => {
      const harness = createHarness({ containers: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] });
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(
          createScanResult({
            status,
            summary: { unknown: 0, low: 0, medium: 0, high: 1, critical: 0 },
          }),
        )
        .mockRejectedValueOnce(new Error('scanner unavailable'));
      harness.deps.emitSecurityAlert.mockRejectedValueOnce(new Error('notification unavailable'));

      const { res } = await callScanAll(harness.handlers, requestId ? { requestId } : undefined);
      await waitForCycleComplete(harness.deps);

      const accepted = res.json.mock.calls[0][0];
      const completions = harness.deps.broadcastScanCompleted.mock.calls;
      expect.soft(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          cycleId: accepted.cycleId,
          scannedCount: 2,
          failedCount: 1,
          alertCount: 0,
        }),
      );
      expect.soft(completions.find(([id]) => id === 'c1')?.[1]).toBe(status);
      expect(completions.find(([id]) => id === 'c2')?.[1]).toBe('error');
      expect(completions.find(([id]) => id === 'c3')?.[1]).toBe('passed');
      expect(completions).toHaveLength(3);
      expect(harness.storeContainer.getContainerRaw('c1')).toEqual(
        expect.objectContaining({
          security: expect.objectContaining({ scan: expect.objectContaining({ status }) }),
        }),
      );
      expect(harness.deps.log.info).toHaveBeenCalledWith(
        expect.stringContaining('notification unavailable'),
      );
      if (requestId) {
        expect(completions.map((call) => call[3])).toEqual(
          [1, 2, 3].map((completedCount) => ({ requestId, completedCount, scheduledCount: 3 })),
        );
      } else {
        expect(completions.every((call) => call.length === 3)).toBe(true);
      }
    });
  });

  describe('request validation', () => {
    test('emits one monotonic count per task for a large cached fleet', async () => {
      const total = 1200;
      const requestId = 'c'.repeat(32);
      const harness = createHarness({
        containers: Array.from({ length: total }, (_, index) => ({ id: `c${index}` })),
      });
      const { res } = await callScanAll(harness.handlers, { requestId });
      expect(res.status).toHaveBeenCalledWith(202);
      await waitForCycleComplete(harness.deps);
      const progress = harness.deps.broadcastScanCompleted.mock.calls.map((call) => call[3]);
      expect(progress).toEqual(
        Array.from({ length: total }, (_, index) => ({
          requestId,
          completedCount: index + 1,
          scheduledCount: total,
        })),
      );
      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(total);
    });

    test('echoes request correlation and emits cumulative counts for every completed task', async () => {
      const harness = createHarness({ containers: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] });
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(createScanResult({ summary: { high: 1, critical: 0 } }))
        .mockRejectedValueOnce(new Error('scan failed'));
      harness.deps.emitSecurityAlert.mockRejectedValueOnce(new Error('notification failed'));
      const requestId = 'a'.repeat(32);
      const { res } = await callScanAll(harness.handlers, { requestId });
      expect(res.status).toHaveBeenCalledWith(202);
      const accepted = res.json.mock.calls[0][0];
      expect(accepted).toEqual({
        cycleId: expect.stringMatching(UUID_V7_PATTERN),
        requestId,
        scheduledCount: 3,
      });
      await waitForCycleComplete(harness.deps);
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledTimes(3);
      expect(harness.deps.broadcastScanCompleted.mock.calls.map((call) => call[3])).toEqual(
        [1, 2, 3].map((completedCount) => ({ requestId, completedCount, scheduledCount: 3 })),
      );
      expect(harness.deps.broadcastScanCompleted.mock.calls.map((call) => call[2])).toEqual([
        accepted.cycleId,
        accepted.cycleId,
        accepted.cycleId,
      ]);
    });

    test.each(['', 'x'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), null, 12])(
      'rejects malformed request correlation %j without starting scans',
      async (requestId) => {
        const harness = createHarness();
        const { res } = await callScanAll(harness.handlers, { requestId });
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: 'requestId must be 32 lowercase hexadecimal characters',
          code: 'bad-request',
        });
        expect(harness.deps.scanImageForVulnerabilities).not.toHaveBeenCalled();
      },
    );

    test('returns 400 when security scanner is not configured', async () => {
      const harness = createHarness();
      harness.deps.getSecurityConfiguration.mockReturnValueOnce({
        enabled: false,
        scanner: 'trivy',
        scan: { concurrency: 4 },
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const { res } = await callScanAll(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Security scanner is not configured',
        code: 'bad-request',
      });
    });

    test('accepts a Grype scanner', async () => {
      const harness = createHarness();
      harness.deps.getSecurityConfiguration.mockReturnValueOnce({
        enabled: true,
        scanner: 'grype',
        scan: { concurrency: 4 },
        signature: { verify: false },
        sbom: { enabled: false, formats: [] },
      });

      const { res } = await callScanAll(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(202);
    });

    test('returns 400 when body is an array', async () => {
      const harness = createHarness();
      const { res } = await callScanAll(harness.handlers, []);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Request body must be a JSON object',
        code: 'bad-request',
      });
    });

    test('returns 400 for unknown request body keys', async () => {
      const harness = createHarness();
      const { res } = await callScanAll(harness.handlers, { unknownKey: true });

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unknown request properties: unknownKey',
        code: 'bad-request',
      });
    });

    test('returns 400 when containerIds is not an array', async () => {
      const harness = createHarness();
      const { res } = await callScanAll(harness.handlers, { containerIds: 'c1' });

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'containerIds must be an array of strings',
        code: 'bad-request',
      });
    });

    test('returns 400 when containerIds contains empty string', async () => {
      const harness = createHarness();
      const { res } = await callScanAll(harness.handlers, { containerIds: ['c1', ''] });

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'containerIds must be an array of non-empty strings',
        code: 'bad-request',
      });
    });

    test('returns 400 when severity is invalid', async () => {
      const harness = createHarness();
      const { res } = await callScanAll(harness.handlers, { severity: 'low' });

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'severity must be one of: critical, high, all',
        code: 'bad-request',
      });
    });

    test('returns 400 when a provided containerId is unknown', async () => {
      const harness = createHarness();
      harness.storeContainer.getContainer.mockReturnValue(undefined);

      const { res } = await callScanAll(harness.handlers, { containerIds: ['unknown-id'] });

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unknown container id: unknown-id',
        code: 'bad-request',
      });
    });

    test('returns 400 when containerIds exceeds 200 entries', async () => {
      const harness = createHarness();
      const containerIds = Array.from({ length: 201 }, (_, i) => `c${i}`);

      const { res } = await callScanAll(harness.handlers, { containerIds });

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'containerIds must contain at most 200 entries',
        code: 'bad-request',
      });
    });

    test('accepts exactly 200 containerIds', async () => {
      const harness = createHarness();
      const containerIds = Array.from({ length: 200 }, (_, i) => `c${i}`);
      harness.storeContainer.getContainer.mockImplementation((id: string) =>
        createContainer({ id }),
      );

      const { res } = await callScanAll(harness.handlers, { containerIds });

      expect(res.status).toHaveBeenCalledWith(202);
    });

    test('returns the length error before validating element types', async () => {
      const harness = createHarness();
      const containerIds: unknown[] = Array.from({ length: 201 }, (_, i) => `c${i}`);
      containerIds[0] = 42; // non-string element, would otherwise fail element validation first

      const { res } = await callScanAll(harness.handlers, { containerIds });

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'containerIds must contain at most 200 entries',
        code: 'bad-request',
      });
    });
  });

  describe('happy-path response', () => {
    test('returns 202 with cycleId and scheduledCount immediately', async () => {
      const harness = createHarness();

      const { res } = await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          cycleId: expect.stringMatching(UUID_V7_PATTERN),
          scheduledCount: 1,
        }),
      );
    });

    test('cycleId in response matches cycleId in emitted events', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx' }],
      });
      const summary = { unknown: 0, low: 0, medium: 0, high: 1, critical: 1 };
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({ status: 'blocked', blockingCount: 2, summary }),
      );

      const { res } = await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      const cyclePayload = harness.deps.emitSecurityScanCycleComplete.mock.calls[0][0];
      const responseCycleId = (res.json as any).mock.calls[0][0].cycleId;
      expect(cyclePayload.cycleId).toBe(responseCycleId);
    });

    test('scheduledCount matches number of containers to scan', async () => {
      const harness = createHarness({
        containers: [
          { id: 'c1', name: 'nginx' },
          { id: 'c2', name: 'redis' },
          { id: 'c3', name: 'postgres' },
        ],
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());

      const { res } = await callScanAll(harness.handlers);

      const responseBody = (res.json as any).mock.calls[0][0];
      expect(responseBody.scheduledCount).toBe(3);
    });
  });

  describe('iteration and cycle-complete', () => {
    test('scans all containers from store when no containerIds provided', async () => {
      const harness = createHarness({
        containers: [
          { id: 'c1', name: 'nginx' },
          { id: 'c2', name: 'redis' },
        ],
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(2);
    });

    test('scans only specified containers when containerIds provided', async () => {
      const harness = createHarness({
        containers: [
          { id: 'c1', name: 'nginx' },
          { id: 'c2', name: 'redis' },
        ],
      });
      harness.storeContainer.getContainer.mockImplementation((id: string) =>
        [
          createContainer({ id: 'c1', name: 'nginx' }),
          createContainer({ id: 'c2', name: 'redis' }),
        ].find((c) => c.id === id),
      );
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());

      await callScanAll(harness.handlers, { containerIds: ['c1'] });
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
    });

    test('scans all containers from store when containerIds is an empty array', async () => {
      const harness = createHarness({
        containers: [
          { id: 'c1', name: 'nginx' },
          { id: 'c2', name: 'redis' },
        ],
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());

      await callScanAll(harness.handlers, { containerIds: [] });
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(2);
    });

    test('collapses duplicate containerIds and scans the container once', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx' }],
      });
      harness.storeContainer.getContainer.mockImplementation((id: string) =>
        createContainer({ id, name: 'nginx' }),
      );
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());

      await callScanAll(harness.handlers, { containerIds: ['c1', 'c1', 'c1'] });
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
    });

    test('cycle-complete emitted with scannedCount 0 for empty container set', async () => {
      const harness = createHarness({ containers: [] });
      harness.storeContainer.getAllContainers.mockReturnValue([]);

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledTimes(1);
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledWith(
        expect.objectContaining({
          scannedCount: 0,
          alertCount: 0,
          scope: 'on-demand-bulk',
        }),
      );
    });

    test('cycle-complete fires exactly once per call regardless of container count', async () => {
      const harness = createHarness({
        containers: [
          { id: 'c1', name: 'nginx' },
          { id: 'c2', name: 'redis' },
          { id: 'c3', name: 'postgres' },
        ],
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledTimes(1);
    });

    test('cycle-complete scope is always on-demand-bulk', async () => {
      const harness = createHarness();
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(createScanResult());

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      const cyclePayload = harness.deps.emitSecurityScanCycleComplete.mock.calls[0][0];
      expect(cyclePayload.scope).toBe('on-demand-bulk');
    });

    test('cycle-complete has startedAt and completedAt timestamps', async () => {
      const harness = createHarness();
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(createScanResult());

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      const cyclePayload = harness.deps.emitSecurityScanCycleComplete.mock.calls[0][0];
      expect(cyclePayload.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(cyclePayload.completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });
  });

  describe('alert emission and cycleId correlation', () => {
    test('discards a scan that completes after the container moved to a newer image digest', async () => {
      const harness = createHarness({
        containers: [
          {
            id: 'c1',
            name: 'nginx',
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
          },
        ],
      });
      harness.deps.scanImageForVulnerabilities.mockImplementationOnce(async () => {
        // The container is updated to a new image while the scan is running.
        const moved = harness.storeContainer.getContainerRaw('c1') as any;
        harness.storeContainer.getContainerRaw.mockReturnValue({
          ...moved,
          image: {
            ...moved.image,
            id: 'img-new',
            digest: {
              watch: true,
              value: 'sha256:11507a0e2f5e69d5dfa40a62a1bd7b6ee57e6bcd85c67c9b8431b36fff21c437',
            },
          },
        });
        return createScanResult({
          status: 'blocked',
          blockingCount: 2,
          summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 2 },
        });
      });

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith(
        'c1',
        'blocked',
        expect.any(String),
      );
    });

    test('discards the result when a first digest appears mid-scan, since a tag scan may describe a newer image', async () => {
      const harness = createHarness({
        containers: [
          {
            id: 'c1',
            name: 'nginx',
            image: {
              id: 'img-same',
              registry: { name: 'hub', url: 'my-registry' },
              name: 'test/app',
              tag: { value: '1.2.3' },
              digest: { watch: true },
            },
          },
        ],
      });
      harness.deps.scanImageForVulnerabilities.mockImplementationOnce(async () => {
        const moved = harness.storeContainer.getContainerRaw('c1') as any;
        harness.storeContainer.getContainerRaw.mockReturnValue({
          ...moved,
          image: {
            ...moved.image,
            digest: {
              watch: true,
              value: 'sha256:a7937b64b8caa58f03721bb6bacf5c78cb235febe0e70b1b84cd99541461a08e',
            },
          },
        });
        return createScanResult();
      });

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
    });

    test('emits security alert when summary.critical > 0', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx' }],
      });
      const summary = { unknown: 0, low: 0, medium: 0, high: 0, critical: 2 };
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({ status: 'blocked', blockingCount: 2, summary }),
      );

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledTimes(1);
      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          containerName: 'local_nginx',
          cycleId: expect.stringMatching(UUID_V7_PATTERN),
          summary,
        }),
      );
    });

    test('emits security alert when summary.high > 0 (no critical)', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx' }],
      });
      const summary = { unknown: 0, low: 0, medium: 0, high: 3, critical: 0 };
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(createScanResult({ summary }));

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledTimes(1);
    });

    test('does not emit security alert when only medium/low findings', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx' }],
      });
      const summary = { unknown: 0, low: 5, medium: 3, high: 0, critical: 0 };
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(createScanResult({ summary }));

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
    });

    test('does not emit security alert when scan result has no summary', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx' }],
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(
        createScanResult({ summary: undefined }),
      );

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
      const cyclePayload = harness.deps.emitSecurityScanCycleComplete.mock.calls[0][0];
      expect(cyclePayload.alertCount).toBe(0);
    });

    test('all alerts and cycle-complete share the same cycleId', async () => {
      const harness = createHarness({
        containers: [
          { id: 'c1', name: 'nginx' },
          { id: 'c2', name: 'redis' },
        ],
      });
      const summary = { unknown: 0, low: 0, medium: 0, high: 1, critical: 1 };
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult({ summary }));

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledTimes(2);
      const cyclePayload = harness.deps.emitSecurityScanCycleComplete.mock.calls[0][0];
      const alertPayloads = harness.deps.emitSecurityAlert.mock.calls.map((c) => c[0]);

      for (const alertPayload of alertPayloads) {
        expect(alertPayload.cycleId).toBe(cyclePayload.cycleId);
      }
    });

    test('alertCount in cycle-complete equals number of emitted alerts', async () => {
      const harness = createHarness({
        containers: [
          { id: 'c1', name: 'nginx' },
          { id: 'c2', name: 'redis' },
          { id: 'c3', name: 'postgres' },
        ],
      });
      const alertSummary = { unknown: 0, low: 0, medium: 0, high: 1, critical: 1 };
      const cleanSummary = { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 };
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(createScanResult({ summary: alertSummary }))
        .mockResolvedValueOnce(createScanResult({ summary: cleanSummary }))
        .mockResolvedValueOnce(createScanResult({ summary: alertSummary }));

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledTimes(2);
      const cyclePayload = harness.deps.emitSecurityScanCycleComplete.mock.calls[0][0];
      expect(cyclePayload.alertCount).toBe(2);
    });

    test('severity=critical skips containers with only high findings', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx' }],
      });
      const summary = { unknown: 0, low: 0, medium: 0, high: 3, critical: 0 };
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(createScanResult({ summary }));

      await callScanAll(harness.handlers, { severity: 'critical' });
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
      const cyclePayload = harness.deps.emitSecurityScanCycleComplete.mock.calls[0][0];
      expect(cyclePayload.alertCount).toBe(0);
    });

    test('severity=high fires alert for high findings', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx' }],
      });
      const summary = { unknown: 0, low: 0, medium: 0, high: 2, critical: 0 };
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(createScanResult({ summary }));

      await callScanAll(harness.handlers, { severity: 'high' });
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledTimes(1);
    });
  });

  describe('SSE broadcasting', () => {
    test('broadcasts scan started and completed for each container', async () => {
      const harness = createHarness({
        containers: [
          { id: 'c1', name: 'nginx' },
          { id: 'c2', name: 'redis' },
        ],
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.broadcastScanStarted).toHaveBeenCalledTimes(2);
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledTimes(2);
    });

    test('broadcasts scan completed with error status when scan throws', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx' }],
      });
      harness.deps.scanImageForVulnerabilities.mockRejectedValueOnce(new Error('scan failed'));

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith(
        'c1',
        'error',
        expect.any(String),
      );
    });
  });

  describe('transient scanning state', () => {
    beforeEach(() => {
      _resetContainerScanStateForTesting();
    });

    test('marks each container while its scan runs and clears it afterwards', async () => {
      const harness = createHarness({ containers: [{ id: 'c1' }, { id: 'c2' }] });
      const scanningDuringScan: Record<string, boolean> = {};
      harness.deps.scanImageForVulnerabilities.mockImplementation(async () => {
        for (const id of ['c1', 'c2']) {
          scanningDuringScan[id] ||= isContainerScanning(id);
        }
        return createScanResult();
      });

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(scanningDuringScan.c1).toBe(true);
      expect(isContainerScanning('c1')).toBe(false);
      expect(isContainerScanning('c2')).toBe(false);
    });

    test('clears the state when the scan or registry auth fails', async () => {
      const harness = createHarness({ containers: [{ id: 'c1' }, { id: 'c2' }] });
      harness.deps.scanImageForVulnerabilities.mockRejectedValueOnce(new Error('scan failed'));
      harness.deps.getContainerRegistryAuth.mockRejectedValueOnce(new Error('auth failed'));

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(isContainerScanning('c1')).toBe(false);
      expect(isContainerScanning('c2')).toBe(false);
    });

    test('keeps a container scanning while another scan of it is still running', async () => {
      const harness = createHarness({ containers: [{ id: 'c1' }] });
      const { beginContainerScan } = await import('../../security/scan-state.js');
      const releaseOnDemand = beginContainerScan('c1');

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);
      expect(isContainerScanning('c1')).toBe(true);

      releaseOnDemand();
      expect(isContainerScanning('c1')).toBe(false);
    });
  });

  describe('error resilience', () => {
    test('correlates successful and failed scans with the accepted cycle', async () => {
      const harness = createHarness({ containers: [{ id: 'c1' }, { id: 'c2' }] });
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(createScanResult())
        .mockRejectedValueOnce(new Error('scan failed'));
      const { res } = await callScanAll(harness.handlers);
      const { cycleId } = res.json.mock.calls[0][0];
      await waitForCycleComplete(harness.deps);
      expect(harness.deps.broadcastScanStarted).toHaveBeenCalledWith('c1', cycleId);
      expect(harness.deps.broadcastScanStarted).toHaveBeenCalledWith('c2', cycleId);
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith('c1', 'passed', cycleId);
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith('c2', 'error', cycleId);
    });

    test('other containers still complete when one scan throws', async () => {
      const harness = createHarness({
        containers: [
          { id: 'c1', name: 'nginx' },
          { id: 'c2', name: 'redis' },
          { id: 'c3', name: 'postgres' },
        ],
      });
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(createScanResult())
        .mockRejectedValueOnce(new Error('scan failed'))
        .mockResolvedValueOnce(createScanResult());

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      // All 3 broadcast started
      expect(harness.deps.broadcastScanStarted).toHaveBeenCalledTimes(3);
      // All 3 broadcast completed (one with 'error')
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledTimes(3);
      // Cycle-complete still fires
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledTimes(1);
      const cyclePayload = harness.deps.emitSecurityScanCycleComplete.mock.calls[0][0];
      expect(cyclePayload.scannedCount).toBe(2);
      expect(cyclePayload.failedCount).toBe(1);
    });

    test('a resolved scanner error counts as failed and keeps the last good scan', async () => {
      const previousScan = createScanResult({
        status: 'blocked',
        imageDigest: BOUND_DIGEST,
        scannedAt: new Date().toISOString(),
        summary: { unknown: 0, low: 0, medium: 0, high: 2, critical: 1 },
      });
      const harness = createHarness({
        containers: [
          { id: 'c1', name: 'nginx', security: { scan: previousScan } },
          { id: 'c2', name: 'redis' },
        ],
        concurrency: 1,
      });
      harness.deps.scanImageForVulnerabilities
        .mockResolvedValueOnce(
          createScanResult({ status: 'error', error: 'database download failed' }),
        )
        .mockResolvedValueOnce(createScanResult());

      const { res } = await callScanAll(harness.handlers);
      const { cycleId } = res.json.mock.calls[0][0];
      await waitForCycleComplete(harness.deps);

      expect(harness.storeContainer.updateContainer.mock.calls[0][0].security.scan).toEqual({
        ...previousScan,
        lastFailure: {
          failedAt: '2026-04-01T12:00:00.000Z',
          error: 'database download failed',
        },
      });
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith('c1', 'error', cycleId);
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledWith(
        expect.objectContaining({ scannedCount: 1, failedCount: 1 }),
      );
    });

    test('logs error message and cycle-complete still fires when scan throws', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx' }],
      });
      harness.deps.scanImageForVulnerabilities.mockRejectedValueOnce(new Error('scan exploded'));

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.log.info).toHaveBeenCalledWith(expect.stringContaining('scan exploded'));
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledTimes(1);
    });

    test('logs background cycle failure when cycle-complete emission rejects', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx' }],
      });
      const cycleFailure = new Error('cycle emission failed');
      harness.deps.scanImageForVulnerabilities.mockResolvedValueOnce(createScanResult());
      harness.deps.emitSecurityScanCycleComplete.mockRejectedValueOnce(cycleFailure);

      const { res } = await callScanAll(harness.handlers);

      expect(res.status).toHaveBeenCalledWith(202);
      await vi.waitFor(() => {
        expect(harness.deps.log.error).toHaveBeenCalledWith(
          expect.stringContaining('cycle emission failed'),
        );
      });
      expect(harness.deps.getErrorMessage).toHaveBeenCalledWith(cycleFailure);
    });
  });

  describe('concurrency', () => {
    test.each([
      { configured: 1, expectedMax: 1 },
      { configured: 2, expectedMax: 2 },
      { configured: 0, expectedMax: 1 },
    ])(
      'respects a configured scan concurrency of $configured (max in flight $expectedMax)',
      async ({ configured, expectedMax }) => {
        const totalContainers = 5;
        const containers = Array.from({ length: totalContainers }, (_, i) => ({
          id: `c${i + 1}`,
          name: `container-${i + 1}`,
        }));
        const harness = createHarness({ containers, concurrency: configured });

        let maxConcurrent = 0;
        let currentConcurrent = 0;
        harness.deps.scanImageForVulnerabilities.mockImplementation(async () => {
          currentConcurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
          await new Promise((resolve) => setTimeout(resolve, 5));
          currentConcurrent -= 1;
          return createScanResult();
        });

        await callScanAll(harness.handlers);
        await waitForCycleComplete(harness.deps);

        expect(maxConcurrent).toBe(expectedMax);
        expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(totalContainers);
      },
    );

    test('does not exceed MAX_CONCURRENT_BULK_SCANS simultaneous scans', async () => {
      const totalContainers = MAX_CONCURRENT_BULK_SCANS + 2; // 6 containers
      const containers = Array.from({ length: totalContainers }, (_, i) => ({
        id: `c${i + 1}`,
        name: `container-${i + 1}`,
      }));

      const harness = createHarness({ containers });

      let maxConcurrent = 0;
      let currentConcurrent = 0;
      // Array of resolve callbacks — we resolve them from outside
      const resolvers: Array<() => void> = [];

      harness.deps.scanImageForVulnerabilities.mockImplementation(
        () =>
          new Promise<ReturnType<typeof createScanResult>>((resolve) => {
            currentConcurrent += 1;
            if (currentConcurrent > maxConcurrent) {
              maxConcurrent = currentConcurrent;
            }
            resolvers.push(() => {
              currentConcurrent -= 1;
              resolve(createScanResult());
            });
          }),
      );

      // Start the scan — this fires off background work
      const scanAllPromise = callScanAll(harness.handlers);
      await scanAllPromise; // 202 response arrives immediately

      await vi.waitFor(() => {
        expect(resolvers).toHaveLength(MAX_CONCURRENT_BULK_SCANS);
      });

      // Now resolve them all so the cycle finishes
      while (resolvers.length > 0) {
        const resolve = resolvers.shift()!;
        resolve();
        if (harness.deps.scanImageForVulnerabilities.mock.calls.length < totalContainers) {
          await vi.waitFor(() => {
            expect(resolvers.length).toBeGreaterThan(0);
          });
        }
      }

      await waitForCycleComplete(harness.deps);

      expect(maxConcurrent).toBeLessThanOrEqual(MAX_CONCURRENT_BULK_SCANS);
      // All containers were scanned
      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(totalContainers);
    });
  });

  describe('abort on client disconnect', () => {
    test.each([undefined, '{}', JSON.stringify({ requestId: 'a'.repeat(32) })])(
      'completes every accepted scan after a normal HTTP request closes (body %s)',
      async (body) => {
        const total = MAX_CONCURRENT_BULK_SCANS + 2;
        const harness = createHarness({
          containers: Array.from({ length: total }, (_, index) => ({
            id: `c${index}`,
            name: `container-${index}`,
          })),
        });
        const releaseScans = Promise.withResolvers<void>();
        harness.deps.scanImageForVulnerabilities.mockImplementation(async () => {
          await releaseScans.promise;
          return createScanResult();
        });
        const completedRequest = Promise.withResolvers<boolean>();
        const app = express();
        app.use(express.json());
        app.post('/scan-all', (req, res) => {
          req.on('close', () => completedRequest.resolve(req.complete));
          return harness.handlers.scanAll(req, res);
        });
        const server = app.listen(0, '127.0.0.1');
        try {
          await once(server, 'listening');
          const { port } = server.address() as AddressInfo;
          const response = await fetch(`http://127.0.0.1:${port}/scan-all`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            signal: AbortSignal.timeout(2000),
          });
          expect(response.status).toBe(202);
          const accepted = await response.json();
          expect(accepted.scheduledCount).toBe(total);
          expect(accepted.requestId).toBe(body ? JSON.parse(body).requestId : undefined);
          expect(await completedRequest.promise).toBe(true);
          releaseScans.resolve();
          await waitForCycleComplete(harness.deps);
          expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(total);
          expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledWith(
            expect.objectContaining({ cycleId: accepted.cycleId, scannedCount: total }),
          );
          if (accepted.requestId) {
            expect(harness.deps.broadcastScanCompleted.mock.calls.map((call) => call[3])).toEqual(
              Array.from({ length: total }, (_, index) => ({
                requestId: accepted.requestId,
                completedCount: index + 1,
                scheduledCount: total,
              })),
            );
          }
        } finally {
          releaseScans.resolve();
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await waitForCycleComplete(harness.deps);
        }
      },
    );

    test('registers close listener on request', async () => {
      const harness = createHarness();

      const { req } = await callScanAll(harness.handlers);

      expect(req.on).toHaveBeenCalledWith('close', expect.any(Function));
    });

    test('stops queuing new scans when abort fires', async () => {
      const containers = Array.from({ length: 5 }, (_, i) => ({
        id: `c${i + 1}`,
        name: `container-${i + 1}`,
      }));
      const harness = createHarness({ containers });

      const resolvers: Array<() => void> = [];
      harness.deps.scanImageForVulnerabilities.mockImplementation(
        () =>
          new Promise<ReturnType<typeof createScanResult>>((resolve) => {
            resolvers.push(() => resolve(createScanResult()));
          }),
      );

      const { req } = await callScanAll(harness.handlers);
      req.complete = false;
      const abortHandler: (() => void) | undefined = (req.on as any).mock.calls.find(
        (c: any[]) => c[0] === 'close',
      )?.[1];

      await vi.waitFor(() => {
        expect(resolvers.length).toBeGreaterThan(0);
      });
      abortHandler?.();

      // Resolve whatever scans started
      for (const r of resolvers) r();

      await waitForCycleComplete(harness.deps);

      // Fewer than all 5 containers scanned (abort stopped queueing after first batch)
      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(
        MAX_CONCURRENT_BULK_SCANS,
      );
      // Cycle-complete always fires
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledTimes(1);
    });
  });

  describe('persistence', () => {
    test('writes scanResult to container.security.scan after each successful scan', async () => {
      const harness = createHarness({
        containers: [
          { id: 'c1', name: 'nginx' },
          { id: 'c2', name: 'redis' },
        ],
      });
      const scan = createScanResult({
        summary: { unknown: 0, low: 1, medium: 0, high: 0, critical: 0 },
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(scan);

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.storeContainer.updateContainer).toHaveBeenCalledTimes(2);
      const calls = harness.storeContainer.updateContainer.mock.calls;
      for (const [arg] of calls) {
        expect(arg.security.scan).toEqual({ ...scan, imageDigest: BOUND_DIGEST });
      }
    });

    test('scans the pinned running digest and stores the tag-form image', async () => {
      const digest = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const harness = createHarness({
        containers: [
          {
            id: 'c1',
            name: 'nginx',
            image: {
              registry: { name: 'hub', url: 'my-registry' },
              name: 'test/app',
              tag: { value: '1.2.3' },
              digest: { value: digest },
            },
          },
        ],
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(
        createScanResult({ image: `my-registry/test/app@${digest}` }),
      );

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledWith(
        expect.objectContaining({ image: `my-registry/test/app@${digest}`, background: true }),
      );
      const [[arg]] = harness.storeContainer.updateContainer.mock.calls;
      expect(arg.security.scan.image).toBe('my-registry/test/app:1.2.3');
    });

    test('writes scan when container has no prior security field', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx', security: undefined }],
      });
      const scan = createScanResult();
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(scan);

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      const [[arg]] = harness.storeContainer.updateContainer.mock.calls;
      expect(arg.security).toEqual({ scan: { ...scan, imageDigest: BOUND_DIGEST } });
    });

    test('preserves existing security fields (e.g., sbom) when writing scan', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx', security: { sbom: { status: 'generated' } } }],
      });
      const scan = createScanResult();
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(scan);

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      const [[arg]] = harness.storeContainer.updateContainer.mock.calls;
      expect(arg.security.scan).toEqual({ ...scan, imageDigest: BOUND_DIGEST });
      expect(arg.security.sbom).toEqual({ status: 'generated' });
    });

    test('does not persist when the scan throws', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx' }],
      });
      harness.deps.scanImageForVulnerabilities.mockRejectedValueOnce(new Error('trivy crashed'));

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
    });

    test('logs and continues when store.updateContainer throws', async () => {
      const harness = createHarness({
        containers: [
          { id: 'c1', name: 'nginx' },
          { id: 'c2', name: 'redis' },
        ],
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());
      harness.storeContainer.updateContainer
        .mockImplementationOnce(() => {
          throw new Error('store down');
        })
        .mockImplementationOnce((c: any) => c);

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.log.info).toHaveBeenCalledWith(
        expect.stringContaining('Bulk scan persistence failed'),
      );
      const cyclePayload = harness.deps.emitSecurityScanCycleComplete.mock.calls[0][0];
      expect(cyclePayload.scannedCount).toBe(2);
    });

    test('populates digest scan cache when digest and trivy db are available', async () => {
      const harness = createHarness({
        containers: [
          {
            id: 'c1',
            name: 'nginx',
            image: {
              registry: { name: 'hub', url: 'my-registry' },
              name: 'test/app',
              tag: { value: '1.2.3' },
              digest: {
                value: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
              },
            },
          },
        ],
      });
      const scan = createScanResult();
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(scan);

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.updateDigestScanCache).toHaveBeenCalledWith(
        'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        {
          ...scan,
          imageDigest: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        },
        '2026-04-01T00:00:00.000Z',
      );
    });

    test('scans the running image by its immutable digest and stamps that digest', async () => {
      const digest = `sha256:${'e'.repeat(64)}`;
      const harness = createHarness({
        containers: [
          {
            id: 'c1',
            name: 'nginx',
            image: {
              registry: { name: 'hub', url: 'my-registry' },
              name: 'test/app',
              tag: { value: '1.2.3' },
              digest: { value: digest },
            },
          },
        ],
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());
      harness.storeContainer.getContainerRaw.mockImplementation((id: string) => ({
        id,
        image: { digest: { value: digest } },
      }));

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.getContainerImageFullName).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'c1' }),
        digest,
      );
      expect(
        harness.storeContainer.updateContainer.mock.calls[0][0].security.scan.imageDigest,
      ).toBe(digest);
      expect(harness.deps.updateDigestScanCache).toHaveBeenCalledWith(
        digest,
        expect.objectContaining({ imageDigest: digest }),
        '2026-04-01T00:00:00.000Z',
      );
    });

    test('skips digest scan cache when scan status is error', async () => {
      const harness = createHarness({
        containers: [
          {
            id: 'c1',
            name: 'nginx',
            image: {
              registry: { name: 'hub', url: 'my-registry' },
              name: 'test/app',
              tag: { value: '1.2.3' },
              digest: {
                value: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
              },
            },
          },
        ],
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(
        createScanResult({ status: 'error' }),
      );

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.updateDigestScanCache).not.toHaveBeenCalled();
    });

    test('discards a tag-resolved scan that cannot be bound to the running image', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx', image: tagOnlyImage({ value: '1.2.3' }) }],
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(
        createScanResult({
          status: 'blocked',
          summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 2 },
        }),
      );

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
      expect(harness.deps.updateDigestScanCache).not.toHaveBeenCalled();
    });

    test('skips digest scan cache when container has no digest', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx', image: tagOnlyImage() }],
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.updateDigestScanCache).not.toHaveBeenCalled();
    });

    test('logs and continues when digest cache update throws', async () => {
      const harness = createHarness({
        containers: [
          {
            id: 'c1',
            name: 'nginx',
            image: {
              registry: { name: 'hub', url: 'my-registry' },
              name: 'test/app',
              tag: { value: '1.2.3' },
              digest: {
                value: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
              },
            },
          },
        ],
      });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(createScanResult());
      harness.deps.getTrivyDatabaseStatus.mockRejectedValueOnce(new Error('db down'));

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.log.info).toHaveBeenCalledWith(
        expect.stringContaining('Bulk scan digest cache update failed'),
      );
    });

    test('uses empty string for trivyDbUpdatedAt when status is undefined', async () => {
      const harness = createHarness({
        containers: [
          {
            id: 'c1',
            name: 'nginx',
            image: {
              registry: { name: 'hub', url: 'my-registry' },
              name: 'test/app',
              tag: { value: '1.2.3' },
              digest: {
                value: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
              },
            },
          },
        ],
      });
      const scan = createScanResult();
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(scan);
      harness.deps.getTrivyDatabaseStatus.mockResolvedValueOnce(undefined as any);

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.updateDigestScanCache).toHaveBeenCalledWith(
        'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        {
          ...scan,
          imageDigest: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        },
        '',
      );
    });

    test('does not revert a concurrent watcher update detected while the scan was in flight', async () => {
      const initialContainer = createContainer({
        id: 'c1',
        name: 'nginx',
        updateAvailable: true,
        result: {
          tag: 'a',
          digest: 'sha256:cb1ad2119d8fafb69566510ee712661f9f14b83385006ef92aec47f523a38358',
        },
        updateDetectedAt: 'T0',
      });
      const harness = createHarness({ containers: [initialContainer] });

      let releaseScan: ((scan: ReturnType<typeof createScanResult>) => void) | undefined;
      const deferredScan = new Promise<ReturnType<typeof createScanResult>>((resolve) => {
        releaseScan = resolve;
      });
      harness.deps.scanImageForVulnerabilities.mockReturnValue(deferredScan);

      await callScanAll(harness.handlers);

      // Let the background scan get past the pre-scan snapshot capture and
      // into the (still-pending) scan.
      await vi.waitFor(() => {
        expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalled();
      });

      // Simulate a concurrent watcher poll that legitimately detected a
      // newer update and wrote it directly into the store while the scan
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
      await waitForCycleComplete(harness.deps);

      expect(harness.storeContainer.updateContainer).toHaveBeenCalledTimes(1);
      const persisted = harness.storeContainer.updateContainer.mock.calls[0][0];
      expect(persisted.result).toEqual({
        tag: 'b',
        digest: 'sha256:dcdb704109a454784b81229d2b05f368692e758bfa33cb61d04c1b93791b0273',
      });
      expect(persisted.updateDetectedAt).toBe('T1');
      expect(persisted.security.scan).toEqual({ ...scan, imageDigest: BOUND_DIGEST });
    });

    test('skips the write when the container vanished while the scan was in flight', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx' }],
      });

      let releaseScan: ((scan: ReturnType<typeof createScanResult>) => void) | undefined;
      const deferredScan = new Promise<ReturnType<typeof createScanResult>>((resolve) => {
        releaseScan = resolve;
      });
      harness.deps.scanImageForVulnerabilities.mockReturnValue(deferredScan);

      await callScanAll(harness.handlers);

      await vi.waitFor(() => {
        expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalled();
      });

      // Container was removed (or recreated under a new id) mid-scan.
      harness.storeContainer.getContainerRaw.mockReturnValue(undefined);

      releaseScan?.(createScanResult());
      await waitForCycleComplete(harness.deps);

      expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith(
        'c1',
        'passed',
        expect.any(String),
      );
    });
  });

  describe('digest dedupe', () => {
    const SHARED_DIGEST = `sha256:${'d'.repeat(64)}`;

    function sharedDigestContainers() {
      return [
        { id: 'c1', name: 'server', image: tagOnlyImage({ value: SHARED_DIGEST }) },
        { id: 'c2', name: 'worker', image: tagOnlyImage({ value: SHARED_DIGEST }) },
      ];
    }

    // Stands in for scan.ts scanImageWithDedup: one scanner run per digest key, shared by
    // every caller, which is the contract the bulk handler relies on.
    function addSharingDedupe(harness: ReturnType<typeof createHarness>) {
      const runs = new Map<string, Promise<unknown>>();
      const dedupe = vi.fn(async (options: any) => {
        let run = runs.get(options.digest);
        if (!run) {
          run = harness.deps.scanImageForVulnerabilities({
            image: options.image,
            auth: options.auth,
          });
          runs.set(options.digest, run);
        }
        return { scanResult: await run, fromCache: false };
      });
      const getScanIntervalMs = vi.fn(() => 86_400_000);
      const sharing = {
        ...harness.deps,
        scanImageWithDedup: dedupe,
        getScanIntervalMs,
      };
      return { dedupe, getScanIntervalMs, handlers: createBulkSecurityHandlers(sharing as any) };
    }

    test('two containers on one digest run the scanner once and both get the result', async () => {
      const harness = createHarness({ containers: sharedDigestContainers() });
      const { handlers } = addSharingDedupe(harness);
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(
        createScanResult({
          status: 'blocked',
          summary: { unknown: 0, low: 0, medium: 0, high: 2, critical: 0 },
        }),
      );

      await callScanAll(handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
      const written = harness.storeContainer.updateContainer.mock.calls.map((call) => call[0]);
      expect(written.map((c: any) => c.id).sort()).toEqual(['c1', 'c2']);
      for (const container of written) {
        expect(container.security.scan).toMatchObject({
          status: 'blocked',
          imageDigest: SHARED_DIGEST,
          image: 'my-registry/test/app:1.2.3',
        });
      }
    });

    test('still fires progress, alerts and completion per container', async () => {
      const harness = createHarness({ containers: sharedDigestContainers() });
      const { handlers } = addSharingDedupe(harness);
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(
        createScanResult({
          status: 'blocked',
          summary: { unknown: 0, low: 0, medium: 0, high: 1, critical: 0 },
        }),
      );

      await callScanAll(handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.broadcastScanStarted).toHaveBeenCalledTimes(2);
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledTimes(2);
      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledTimes(2);
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledWith(
        expect.objectContaining({ scannedCount: 2, alertCount: 2 }),
      );
    });

    test('reuses the cache under the scheduled interval and fingerprint rules', async () => {
      const harness = createHarness({ containers: sharedDigestContainers().slice(0, 1) });
      const { dedupe, getScanIntervalMs, handlers } = addSharingDedupe(harness);

      await callScanAll(handlers);
      await waitForCycleComplete(harness.deps);

      expect(getScanIntervalMs).toHaveBeenCalled();
      expect(dedupe).toHaveBeenCalledWith(
        expect.objectContaining({
          digest: SHARED_DIGEST,
          image: `my-registry/test/app@${SHARED_DIGEST}`,
          trivyDbUpdatedAt: '2026-04-01T00:00:00.000Z',
          background: true,
        }),
        86_400_000,
      );
      const options = dedupe.mock.calls[0][0];
      expect(options.reuseCachedResult).not.toBe(false);
      // the dedupe writes the digest cache itself
      expect(harness.deps.updateDigestScanCache).not.toHaveBeenCalled();
    });

    test('still scans when the scanner database status cannot be read, and never reuses the cache without an interval', async () => {
      const harness = createHarness({ containers: sharedDigestContainers().slice(0, 1) });
      harness.deps.getTrivyDatabaseStatus.mockRejectedValue(new Error('status unavailable'));
      const { dedupe } = addSharingDedupe(harness);
      const withoutInterval = createBulkSecurityHandlers({
        ...harness.deps,
        scanImageWithDedup: dedupe,
      } as any);

      await callScanAll(withoutInterval);
      await waitForCycleComplete(harness.deps);

      expect(dedupe).toHaveBeenCalledWith(
        expect.objectContaining({ digest: SHARED_DIGEST, trivyDbUpdatedAt: undefined }),
        0,
      );
      expect(harness.storeContainer.updateContainer).toHaveBeenCalledTimes(1);
    });

    test('skips a container without a pinned digest instead of scanning it', async () => {
      const harness = createHarness({
        containers: [{ id: 'c1', name: 'nginx', image: tagOnlyImage({ value: '1.2.3' }) }],
      });
      const { dedupe, handlers } = addSharingDedupe(harness);

      await callScanAll(handlers);
      await waitForCycleComplete(harness.deps);

      expect(dedupe).not.toHaveBeenCalled();
      expect(harness.deps.scanImageForVulnerabilities).not.toHaveBeenCalled();
    });
  });

  describe('rate limiter wiring', () => {
    test('createBulkSecurityHandlers returns a scanAll handler function', () => {
      const harness = createHarness();
      expect(typeof harness.handlers.scanAll).toBe('function');
    });
  });
});

describe('api/container/bulk-security locally built images', () => {
  // Built from parts so the fixtures never look like real digests.
  const localImageId = ['sha256', '5'.repeat(64)].join(':');
  const localSource = { imageId: localImageId, exportImage: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    _resetContainerScanStateForTesting();
  });

  function createLocalContainer(id: string) {
    return {
      id,
      name: `app-${id}`,
      image: {
        id: localImageId,
        isLocalImage: true,
        registry: { name: 'hub', url: 'my-registry' },
        name: 'test/app',
        tag: { value: '1.2.3' },
        digest: { watch: false },
      },
    };
  }

  test('scans local images from the engine export and registry images without one', async () => {
    const harness = createHarness({
      containers: [createLocalContainer('local-1'), { id: 'registry-1' }],
    });
    const resolveLocalImageSource = vi.fn((container: { image?: { isLocalImage?: boolean } }) =>
      container.image?.isLocalImage ? localSource : undefined,
    );
    const handlers = createBulkSecurityHandlers({
      ...harness.deps,
      resolveLocalImageSource,
    } as never);

    await callScanAll(handlers);
    await waitForCycleComplete(harness.deps);

    const calls = harness.deps.scanImageForVulnerabilities.mock.calls as unknown as Array<
      [{ image: string; localImage?: unknown }]
    >;
    const localCall = calls.find(([options]) => options.image.endsWith(`@${localImageId}`));
    const registryCall = calls.find(([options]) => options.image.endsWith(`@${BOUND_DIGEST}`));
    expect(localCall?.[0].localImage).toBe(localSource);
    expect(registryCall?.[0].localImage).toBeUndefined();
    expect(harness.deps.updateDigestScanCache).toHaveBeenCalledWith(
      localImageId,
      expect.anything(),
      expect.any(String),
    );
  });
  describe('replicas of one local image', () => {
    const otherImageId = ['sha256', '6'.repeat(64)].join(':');

    function createReplica(
      id: string,
      overrides: { imageId?: string; watcher?: string; agent?: string } = {},
    ) {
      const base = createLocalContainer(id);
      return {
        ...base,
        ...(overrides.watcher ? { watcher: overrides.watcher } : {}),
        ...(overrides.agent ? { agent: overrides.agent } : {}),
        image: { ...base.image, id: overrides.imageId ?? localImageId },
      };
    }

    function createHandlersFor(harness: ReturnType<typeof createHarness>) {
      const resolveLocalImageSource = vi.fn(
        (container: { image?: { isLocalImage?: boolean; id?: string } }) =>
          container.image?.isLocalImage
            ? { imageId: container.image.id as string, exportImage: vi.fn() }
            : undefined,
      );
      return createBulkSecurityHandlers({
        ...harness.deps,
        resolveLocalImageSource,
      } as never);
    }

    test('ten replicas share one scan and each still gets its own result', async () => {
      const replicas = Array.from({ length: 10 }, (_, index) => createReplica(`replica-${index}`));
      const harness = createHarness({ containers: replicas });
      let release: (() => void) | undefined;
      harness.deps.scanImageForVulnerabilities.mockImplementation(
        () =>
          new Promise((resolve) => {
            release = () => resolve(createScanResult() as never);
          }),
      );
      const handlers = createHandlersFor(harness);

      await callScanAll(handlers);
      await vi.waitFor(() => expect(release).toBeDefined());
      await new Promise((resolve) => setImmediate(resolve));
      release?.();
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledTimes(10);
      expect(harness.storeContainer.updateContainer).toHaveBeenCalledTimes(10);
      const stored = harness.storeContainer.updateContainer.mock.calls.map(
        ([container]) => (container as { id: string }).id,
      );
      expect(new Set(stored).size).toBe(10);
      for (const [container] of harness.storeContainer.updateContainer.mock.calls) {
        expect((container as any).security.scan).toMatchObject({
          image: 'my-registry/test/app:1.2.3',
          imageDigest: localImageId,
        });
      }
    });

    test('later waves reuse a scan that already finished', async () => {
      const replicas = Array.from({ length: 9 }, (_, index) => createReplica(`replica-${index}`));
      const harness = createHarness({ containers: replicas });
      const handlers = createHandlersFor(harness);

      await callScanAll(handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledTimes(9);
    });

    test('two different local images are scanned once each', async () => {
      const harness = createHarness({
        containers: [
          createReplica('a-1'),
          createReplica('a-2'),
          createReplica('b-1', { imageId: otherImageId }),
          createReplica('b-2', { imageId: otherImageId }),
        ],
      });
      const handlers = createHandlersFor(harness);

      await callScanAll(handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(2);
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledTimes(4);
    });

    test('the same image id on two watchers is scanned once per watcher', async () => {
      const harness = createHarness({
        containers: [
          createReplica('a-1', { watcher: 'local' }),
          createReplica('a-2', { watcher: 'local' }),
          createReplica('b-1', { watcher: 'edge' }),
        ],
      });
      const handlers = createHandlersFor(harness);

      await callScanAll(handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(2);
    });

    test('a controller and an agent container with the same watcher and image id do not share a scan', async () => {
      const harness = createHarness({
        containers: [
          createReplica('c-1', { watcher: 'local' }),
          createReplica('agent-1', { watcher: 'local', agent: 'edge-agent' }),
          createReplica('agent-2', { watcher: 'local', agent: 'edge-agent' }),
        ],
      });
      const handlers = createHandlersFor(harness);

      await callScanAll(handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(2);
    });

    test('registry images are scanned one by one as before', async () => {
      const harness = createHarness({
        containers: [{ id: 'r-1' }, { id: 'r-2' }, { id: 'r-3' }],
      });
      const handlers = createHandlersFor(harness);

      await callScanAll(handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(3);
    });

    test('a failed shared scan fails every replica without scanning again', async () => {
      const harness = createHarness({
        containers: [createReplica('a-1'), createReplica('a-2')],
      });
      harness.deps.scanImageForVulnerabilities.mockRejectedValue(new Error('export failed'));
      const handlers = createHandlersFor(harness);

      await callScanAll(handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
      expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledTimes(2);
      expect(harness.deps.log.info).toHaveBeenCalledWith(
        expect.stringContaining('Bulk scan failed for container a-2 (export failed)'),
      );
    });

    test('replicas on different agents with the same watcher and image id do not share a scan', async () => {
      const harness = createHarness({
        containers: [
          createReplica('agent-a', { watcher: 'local', agent: 'edge-a' }),
          createReplica('agent-b', { watcher: 'local', agent: 'edge-b' }),
        ],
      });
      const handlers = createHandlersFor(harness);

      await callScanAll(handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(2);
    });
  });
});

describe('api/container/bulk-security mutation guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetContainerScanStateForTesting();
  });

  describe('request body', () => {
    test.each([undefined, null])(
      'accepts an absent body (%s) and scans everything',
      async (body) => {
        const harness = createHarness();
        const { res } = await callScanAll(harness.handlers, body);
        await waitForCycleComplete(harness.deps);

        expect(res.status).toHaveBeenCalledWith(202);
        expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
      },
    );

    test.each([
      ['a string', 'scan everything'],
      ['a number', 5],
      ['a boolean', true],
      ['an array of ids', ['c1']],
      ['an empty array', []],
    ])('rejects %s as the body without scanning', async (_label, body) => {
      const harness = createHarness();
      const { res } = await callScanAll(harness.handlers, body);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Request body must be a JSON object',
        code: 'bad-request',
      });
      expect(harness.deps.scanImageForVulnerabilities).not.toHaveBeenCalled();
    });

    test('lists every unknown property, comma separated', async () => {
      const harness = createHarness();
      const { res } = await callScanAll(harness.handlers, { first: 1, second: 2, severity: 'all' });

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unknown request properties: first, second',
        code: 'bad-request',
      });
      expect(harness.deps.scanImageForVulnerabilities).not.toHaveBeenCalled();
    });

    test.each([
      ['whitespace only', ['   ']],
      ['a tab and newline', ['c1', '\t\n']],
      ['a number', [1]],
      ['null', [null]],
    ])('rejects containerIds containing %s', async (_label, containerIds) => {
      const harness = createHarness();
      const { res } = await callScanAll(harness.handlers, { containerIds });

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'containerIds must be an array of non-empty strings',
        code: 'bad-request',
      });
      expect(harness.deps.scanImageForVulnerabilities).not.toHaveBeenCalled();
    });

    test('trims container ids and scans each distinct one once', async () => {
      const harness = createHarness({ containers: [{ id: 'c1' }, { id: 'c2' }] });
      const { res } = await callScanAll(harness.handlers, {
        containerIds: ['  c1 ', 'c1', ' c2', 'c2\n'],
      });
      await waitForCycleComplete(harness.deps);

      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json.mock.calls[0][0]).toMatchObject({ scheduledCount: 2 });
      expect(harness.storeContainer.getContainer.mock.calls).toEqual([['c1'], ['c2']]);
      expect(harness.deps.scanImageForVulnerabilities).toHaveBeenCalledTimes(2);
    });
  });

  describe('alert threshold', () => {
    const summary = (overrides: Record<string, number>) => ({
      unknown: 0,
      low: 0,
      medium: 0,
      high: 0,
      critical: 0,
      ...overrides,
    });

    async function scanWith(
      scanSummary: Record<string, number> | undefined,
      body: Record<string, unknown> = {},
    ) {
      const harness = createHarness();
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(
        createScanResult({ summary: scanSummary }) as never,
      );
      await callScanAll(harness.handlers, body);
      await waitForCycleComplete(harness.deps);
      return harness;
    }

    test('a scan result with no summary raises no alert and does not fail the scan', async () => {
      const harness = await scanWith(undefined, { severity: 'high' });

      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
      expect(harness.deps.log.info).not.toHaveBeenCalledWith(
        expect.stringContaining('Bulk scan failed'),
      );
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith(
        'c1',
        'passed',
        expect.any(String),
      );
    });

    test('severity critical ignores high findings', async () => {
      const harness = await scanWith(summary({ high: 4 }), { severity: 'critical' });

      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
    });

    test('severity critical alerts on a critical finding', async () => {
      const harness = await scanWith(summary({ critical: 1 }), { severity: 'critical' });

      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledTimes(1);
    });

    test.each(['high', 'all'])('severity %s alerts on high findings alone', async (severity) => {
      const harness = await scanWith(summary({ high: 2 }), { severity });

      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledTimes(1);
    });

    test('severity all does not alert on medium findings', async () => {
      const harness = await scanWith(summary({ medium: 9, low: 9, unknown: 9 }));

      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
    });

    test('the alert carries the full severity breakdown', async () => {
      const harness = await scanWith(
        summary({ critical: 1, high: 2, medium: 3, low: 4, unknown: 5 }),
      );

      expect(harness.deps.emitSecurityAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          containerName: 'local_nginx',
          details: 'critical=1, high=2, medium=3, low=4, unknown=5',
          status: 'passed',
        }),
      );
    });
  });

  describe('discarded scan results', () => {
    test('a container with no pinned digest is skipped with a reason before scanning', async () => {
      const harness = createHarness({ containers: [{ id: 'c1', image: tagOnlyImage() }] });
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(
        createScanResult({
          summary: { unknown: 0, low: 0, medium: 0, high: 3, critical: 0 },
        }) as never,
      );

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.log.info).toHaveBeenCalledWith(
        'Bulk scan skipped for container c1 (image-not-pinned)',
      );
      expect(harness.deps.scanImageForVulnerabilities).not.toHaveBeenCalled();
      expect(harness.deps.broadcastScanStarted).not.toHaveBeenCalled();
      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith(
        'c1',
        'skipped',
        expect.any(String),
      );
      expect(harness.deps.emitSecurityScanCycleComplete).toHaveBeenCalledWith(
        expect.objectContaining({ scannedCount: 0 }),
      );
      expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
    });

    test('a skipped container still counts toward the request progress', async () => {
      const requestId = 'd'.repeat(32);
      const harness = createHarness({ containers: [{ id: 'c1', image: tagOnlyImage() }] });

      await callScanAll(harness.handlers, { requestId });
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.broadcastScanCompleted).toHaveBeenCalledWith(
        'c1',
        'skipped',
        expect.any(String),
        { requestId, completedCount: 1, scheduledCount: 1 },
      );
      expect(harness.deps.scanImageForVulnerabilities).not.toHaveBeenCalled();
    });

    test('a scan whose image was replaced while it ran is discarded and reported', async () => {
      const scannedId = ['sha256', '2'.repeat(64)].join(':');
      const replacedId = ['sha256', '1'.repeat(64)].join(':');
      const harness = createHarness({
        containers: [{ id: 'c1', image: { ...createContainer().image, id: scannedId } }],
      });
      harness.storeContainer.getContainerRaw.mockImplementation(
        () =>
          ({
            ...createContainer(),
            image: { ...createContainer().image, id: replacedId },
          }) as never,
      );
      harness.deps.scanImageForVulnerabilities.mockResolvedValue(
        createScanResult({
          summary: { unknown: 0, low: 0, medium: 0, high: 3, critical: 0 },
        }) as never,
      );

      await callScanAll(harness.handlers);
      await waitForCycleComplete(harness.deps);

      expect(harness.deps.log.info).toHaveBeenCalledWith(
        'Bulk scan result for container c1 discarded (image changed during the scan)',
      );
      expect(harness.storeContainer.updateContainer).not.toHaveBeenCalled();
      expect(harness.deps.emitSecurityAlert).not.toHaveBeenCalled();
    });
  });
});
