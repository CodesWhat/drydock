import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { SharedLocalImage } from '../../../security/scan.js';
import SecurityGate from './SecurityGate.js';

function createContainer(overrides = {}) {
  return {
    id: 'container-id',
    watcher: 'docker.local',
    name: 'web',
    security: {
      existing: true,
    },
    ...overrides,
  };
}

function createLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
  };
}

function createGateHarness(overrides = {}) {
  const securityConfiguration = {
    enabled: true,
    scanner: 'trivy',
    signature: {
      verify: false,
    },
    sbom: {
      enabled: false,
      formats: ['spdx-json'],
    },
    ...(overrides.securityConfiguration || {}),
  };

  const verifyImageSignature = vi.fn().mockResolvedValue({
    status: 'verified',
    signatures: 1,
  });
  const scanImageForVulnerabilities = vi.fn().mockResolvedValue({
    status: 'passed',
    summary: {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      unknown: 0,
    },
    blockingCount: 0,
    blockSeverities: [],
  });
  const generateImageSbom = vi.fn().mockResolvedValue({
    status: 'generated',
    formats: ['spdx-json'],
  });
  const emitSecurityAlert = vi.fn().mockResolvedValue(undefined);
  const getContainer = vi.fn((containerId) =>
    containerId === 'container-id'
      ? {
          id: 'container-id',
          watcher: 'docker.local',
          name: 'web',
          security: {
            persisted: true,
          },
        }
      : undefined,
  );
  const updateContainer = vi.fn();
  const cacheSecurityState = vi.fn();
  const fullName = vi.fn((container) => `${container.watcher}/${container.name}`);
  const recordSecurityAudit = vi.fn();

  const gate = new SecurityGate({
    getSecurityConfiguration: vi.fn(() => securityConfiguration),
    verifyImageSignature,
    scanImageForVulnerabilities,
    generateImageSbom,
    emitSecurityAlert,
    getContainer,
    updateContainer,
    cacheSecurityState,
    fullName,
    recordSecurityAudit,
    ...overrides,
  });

  return {
    gate,
    securityConfiguration,
    verifyImageSignature,
    scanImageForVulnerabilities,
    generateImageSbom,
    emitSecurityAlert,
    getContainer,
    updateContainer,
    cacheSecurityState,
    fullName,
    recordSecurityAudit,
  };
}

function createContext(overrides = {}) {
  return {
    newImage: 'ghcr.io/acme/web:2.0.0',
    auth: {
      username: 'bot',
      password: 'token',
    },
    ...overrides,
  };
}

test.each([
  ['scanning on and no gate setting', {}, undefined, true],
  ['the global gate off', { gate: { mode: 'off' } }, undefined, false],
  ['scanning off', { enabled: false }, undefined, false],
  ['the container label turning the gate on', { gate: { mode: 'off' } }, 'on', true],
])('reports whether an update is gated with %s', async (_name, configuration, label, gated) => {
  const harness = createGateHarness({ securityConfiguration: configuration });
  const container = createContainer(label ? { labels: { 'dd.security.gate': label } } : {});

  await expect(harness.gate.isScanGateActive(container, createLog())).resolves.toBe(gated);
});

describe('a built image whose scan is required', () => {
  const required = { builtImage: { scanRequired: true } };
  const off = { labels: { 'dd.security.gate': 'off' } };
  const unavailable = {
    status: 'error',
    error: 'scanner down',
    summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
  };

  test.each([
    ['the container label turns the gate off', {}, off],
    ['the gate is off globally', { gate: { mode: 'off' } }, {}],
  ])('is scanned although %s', async (_name, configuration, overrides) => {
    const harness = createGateHarness({
      securityConfiguration: configuration,
      readRunningImageLabels: vi.fn().mockResolvedValue({}),
    });

    await harness.gate.scanAndGatePostPull(
      createContext(),
      createContainer(overrides),
      createLog(),
      required,
    );

    expect(harness.scanImageForVulnerabilities).toHaveBeenCalledOnce();
  });

  test('is refused once scanning is turned off altogether', async () => {
    const harness = createGateHarness({ securityConfiguration: { enabled: false } });

    await expect(
      harness.gate.scanAndGatePostPull(createContext(), createContainer(), createLog(), required),
    ).rejects.toMatchObject({ code: 'security-scan-blocked' });
  });

  test('is refused when the scan is unavailable, whatever the availability policy', async () => {
    const harness = createGateHarness({
      securityConfiguration: { availabilityPolicy: 'warn' },
    });
    harness.scanImageForVulnerabilities.mockResolvedValue(unavailable);

    await expect(
      harness.gate.scanAndGatePostPull(createContext(), createContainer(), createLog(), required),
    ).rejects.toMatchObject({ code: 'security-scan-failed' });
  });

  test('is otherwise skipped like any update', async () => {
    const harness = createGateHarness({ securityConfiguration: { gate: { mode: 'off' } } });

    await harness.gate.scanAndGatePostPull(createContext(), createContainer(), createLog(), {
      builtImage: { scanRequired: false },
    });

    expect(harness.scanImageForVulnerabilities).not.toHaveBeenCalled();
  });
});

describe('a built image reports whether it passed a scan', () => {
  const unavailable = {
    status: 'error',
    error: 'scanner down',
    summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
  };

  async function scan(configuration: Record<string, unknown>, result?: object) {
    const harness = createGateHarness({ securityConfiguration: configuration });
    if (result) {
      harness.scanImageForVulnerabilities.mockResolvedValue(result);
    }
    const onScanPassed = vi.fn();
    await harness.gate.scanAndGatePostPull(createContext(), createContainer(), createLog(), {
      builtImage: { scanRequired: false, onScanPassed },
    });
    return onScanPassed;
  }

  test('once the verdict passes', async () => {
    await expect(scan({})).resolves.toHaveBeenCalledOnce();
  });

  test.each([
    ['scanning is off', { enabled: false }, undefined],
    ['the gate is off', { gate: { mode: 'off' } }, undefined],
    ['the scanner is down and allowed to be', { availabilityPolicy: 'warn' }, unavailable],
  ])('not when %s', async (_name, configuration, result) => {
    await expect(scan(configuration, result)).resolves.not.toHaveBeenCalled();
  });
});

test('scanner availability warn policy allows update after an unavailable scan', async () => {
  const harness = createGateHarness({
    securityConfiguration: { availabilityPolicy: 'warn' },
  });
  harness.scanImageForVulnerabilities.mockResolvedValueOnce({
    status: 'error',
    error: 'Grype worker is unavailable',
    summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
    blockingCount: 0,
    blockSeverities: ['CRITICAL'],
  });

  await expect(
    harness.gate.scanAndGatePostPull(createContext(), createContainer(), createLog()),
  ).resolves.toBeUndefined();
  expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
    'security-scan-skipped',
    expect.any(Object),
    'error',
    expect.stringContaining('Grype worker is unavailable'),
  );
});

test('scanner availability warn policy uses a stable fallback for missing scanner errors', async () => {
  const harness = createGateHarness({
    securityConfiguration: { availabilityPolicy: 'warn' },
  });
  harness.scanImageForVulnerabilities.mockResolvedValueOnce({
    status: 'error',
    summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
    blockingCount: 0,
    blockSeverities: ['CRITICAL'],
  });

  await expect(
    harness.gate.scanAndGatePostPull(createContext(), createContainer(), createLog()),
  ).resolves.toBeUndefined();
  expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
    'security-scan-skipped',
    expect.any(Object),
    'error',
    expect.stringContaining('unknown scanner error'),
  );
});

describe('SecurityGate', () => {
  test('constructor should fail fast when required dependencies are missing', () => {
    expect(() => new SecurityGate({} as any)).toThrow(
      'SecurityGate requires dependency "getSecurityConfiguration"',
    );
  });

  test('recordSecurityFailure should ignore unknown error codes', () => {
    const recordSecurityAudit = vi.fn();
    const gate = new SecurityGate({
      getSecurityConfiguration: vi.fn(() => ({
        enabled: false,
        scanner: 'trivy',
      })),
      verifyImageSignature: vi.fn(),
      scanImageForVulnerabilities: vi.fn(),
      generateImageSbom: vi.fn(),
      emitSecurityAlert: vi.fn(),
      getContainer: vi.fn(),
      updateContainer: vi.fn(),
      cacheSecurityState: vi.fn(),
      fullName: vi.fn(),
      recordSecurityAudit,
    });

    gate.recordSecurityFailure(createContainer(), {
      code: 'unknown-security-code',
      message: 'ignored',
    });

    expect(recordSecurityAudit).not.toHaveBeenCalled();
  });

  test('getSecurityFailureAuditAction should return known failure codes unchanged', () => {
    const gate = new SecurityGate({
      getSecurityConfiguration: vi.fn(() => ({
        enabled: false,
        scanner: 'trivy',
      })),
      verifyImageSignature: vi.fn(),
      scanImageForVulnerabilities: vi.fn(),
      generateImageSbom: vi.fn(),
      emitSecurityAlert: vi.fn(),
      getContainer: vi.fn(),
      updateContainer: vi.fn(),
      cacheSecurityState: vi.fn(),
      fullName: vi.fn(),
      recordSecurityAudit: vi.fn(),
    });

    expect(gate.getSecurityFailureAuditAction('security-signature-blocked')).toBe(
      'security-signature-blocked',
    );
    expect(gate.getSecurityFailureAuditAction('security-signature-failed')).toBe(
      'security-signature-failed',
    );
    expect(gate.getSecurityFailureAuditAction('security-scan-failed')).toBe('security-scan-failed');
    expect(gate.getSecurityFailureAuditAction('security-scan-blocked')).toBe(
      'security-scan-blocked',
    );
  });

  test('constructor should default recordSecurityAudit when omitted', async () => {
    const gate = new SecurityGate({
      getSecurityConfiguration: vi.fn(() => ({
        enabled: false,
        scanner: 'trivy',
      })),
      verifyImageSignature: vi.fn(),
      scanImageForVulnerabilities: vi.fn(),
      generateImageSbom: vi.fn(),
      emitSecurityAlert: vi.fn(),
      getContainer: vi.fn(),
      updateContainer: vi.fn(),
      cacheSecurityState: vi.fn(),
      fullName: vi.fn(),
    });

    await expect(
      gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog()),
    ).resolves.toBeUndefined();
  });

  test('default recordSecurityAudit should be callable during a successful scan', async () => {
    const scanImageForVulnerabilities = vi.fn().mockResolvedValue({
      status: 'passed',
      summary: {
        critical: 0,
        high: 0,
        medium: 0,
        low: 0,
        unknown: 0,
      },
      blockingCount: 0,
      blockSeverities: [],
    });
    const gate = new SecurityGate({
      getSecurityConfiguration: vi.fn(() => ({
        enabled: true,
        scanner: 'trivy',
        signature: {
          verify: false,
        },
        sbom: {
          enabled: false,
          formats: ['spdx-json'],
        },
      })),
      verifyImageSignature: vi.fn(),
      scanImageForVulnerabilities,
      generateImageSbom: vi.fn(),
      emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
      getContainer: vi.fn(() => createContainer()),
      updateContainer: vi.fn(),
      cacheSecurityState: vi.fn(),
      fullName: vi.fn(() => 'docker.local/web'),
    });

    await gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog());
    expect(scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
  });

  test('persistSecurityState should merge and cache security state from current container', async () => {
    const { gate, updateContainer, cacheSecurityState } = createGateHarness();
    const log = createLog();

    await gate.persistSecurityState(
      createContainer(),
      {
        slot: 'current',
        scan: {
          status: 'passed',
        },
      },
      log,
    );

    expect(updateContainer).toHaveBeenCalledWith({
      id: 'container-id',
      watcher: 'docker.local',
      name: 'web',
      security: {
        persisted: true,
        scan: {
          status: 'passed',
        },
      },
    });
    expect(cacheSecurityState).toHaveBeenCalledWith('docker.local', 'web', {
      persisted: true,
      scan: {
        status: 'passed',
      },
    });
  });

  test('persistSecurityState should warn and continue when persistence fails', async () => {
    const updateContainer = vi.fn(() => {
      throw new Error('db unavailable');
    });
    const { gate } = createGateHarness({
      updateContainer,
    });
    const log = createLog();

    await expect(
      gate.persistSecurityState(
        createContainer(),
        {
          slot: 'current',
          scan: {
            status: 'error',
          },
        },
        log,
      ),
    ).resolves.toBeUndefined();

    expect(log.warn).toHaveBeenCalledWith('Unable to persist security state (db unavailable)');
  });

  test('persistSecurityState should extract message from unknown thrown values', async () => {
    const updateContainer = vi.fn(() => {
      throw 'db unavailable';
    });
    const { gate } = createGateHarness({
      updateContainer,
    });
    const log = createLog();

    await expect(
      gate.persistSecurityState(
        createContainer(),
        {
          slot: 'current',
          scan: {
            status: 'error',
          },
        },
        log,
      ),
    ).resolves.toBeUndefined();

    expect(log.warn).toHaveBeenCalledWith('Unable to persist security state (db unavailable)');
  });

  test('persistSecurityState should fallback to incoming container when current container is unavailable', async () => {
    const updateContainer = vi.fn();
    const cacheSecurityState = vi.fn();
    const gate = new SecurityGate({
      getSecurityConfiguration: vi.fn(() => ({
        enabled: false,
        scanner: 'trivy',
      })),
      verifyImageSignature: vi.fn(),
      scanImageForVulnerabilities: vi.fn(),
      generateImageSbom: vi.fn(),
      emitSecurityAlert: vi.fn(),
      getContainer: vi.fn(() => undefined),
      updateContainer,
      cacheSecurityState,
      fullName: vi.fn(),
      recordSecurityAudit: vi.fn(),
    });

    await gate.persistSecurityState(
      {
        id: 'container-id',
        watcher: 'docker.local',
        name: 'web',
      },
      {
        slot: 'current',
        signature: {
          status: 'verified',
        },
      },
      createLog(),
    );

    expect(updateContainer).toHaveBeenCalledWith({
      id: 'container-id',
      watcher: 'docker.local',
      name: 'web',
      security: {
        signature: {
          status: 'verified',
        },
      },
    });
    expect(cacheSecurityState).toHaveBeenCalledWith('docker.local', 'web', {
      signature: {
        status: 'verified',
      },
    });
  });

  test('persistSecurityState should map sbom to current security state by default', async () => {
    const { gate, updateContainer } = createGateHarness();

    await gate.persistSecurityState(
      createContainer(),
      {
        slot: 'current',
        sbom: {
          status: 'generated',
          formats: ['spdx-json'],
        },
      },
      createLog(),
    );

    expect(updateContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        security: expect.objectContaining({
          sbom: {
            status: 'generated',
            formats: ['spdx-json'],
          },
        }),
      }),
    );
  });

  test('maybeScanAndGateUpdate should no-op when disabled and run with Grype', async () => {
    const disabledHarness = createGateHarness({
      securityConfiguration: {
        enabled: false,
      },
    });

    await disabledHarness.gate.maybeScanAndGateUpdate(
      createContext(),
      createContainer(),
      createLog(),
    );

    expect(disabledHarness.scanImageForVulnerabilities).not.toHaveBeenCalled();

    const wrongScannerHarness = createGateHarness({
      securityConfiguration: {
        scanner: 'grype',
      },
    });

    await wrongScannerHarness.gate.maybeScanAndGateUpdate(
      createContext(),
      createContainer(),
      createLog(),
    );

    expect(wrongScannerHarness.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
  });

  test('maybeScanAndGateUpdate should rethrow non-pipeline scanner errors without recording failure audit', async () => {
    const recordSecurityAudit = vi.fn();
    const gate = new SecurityGate({
      getSecurityConfiguration: vi.fn(() => ({
        enabled: true,
        scanner: 'trivy',
        signature: {
          verify: false,
        },
        sbom: {
          enabled: false,
          formats: ['spdx-json'],
        },
      })),
      verifyImageSignature: vi.fn(),
      scanImageForVulnerabilities: vi
        .fn()
        .mockRejectedValue(new Error('docker daemon unavailable')),
      generateImageSbom: vi.fn(),
      emitSecurityAlert: vi.fn(),
      getContainer: vi.fn(() => createContainer()),
      updateContainer: vi.fn(),
      cacheSecurityState: vi.fn(),
      fullName: vi.fn((container) => `${container.watcher}/${container.name}`),
      recordSecurityAudit,
    });

    await expect(
      gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog()),
    ).rejects.toThrow('docker daemon unavailable');
    expect(recordSecurityAudit).not.toHaveBeenCalledWith(
      'security-scan-failed',
      expect.anything(),
      'error',
      expect.any(String),
    );
  });

  test('maybeScanAndGateUpdate should block on unverified image signatures', async () => {
    const harness = createGateHarness({
      securityConfiguration: {
        signature: {
          verify: true,
        },
      },
      verifyImageSignature: vi.fn().mockResolvedValue({
        status: 'unverified',
        error: 'signature not trusted',
      }),
    });

    await expect(
      harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog()),
    ).rejects.toThrow('Image signature verification failed: signature not trusted');

    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-signature-blocked',
      expect.anything(),
      'error',
      'Image signature verification failed: signature not trusted',
    );
    expect(harness.scanImageForVulnerabilities).not.toHaveBeenCalled();
  });

  test('maybeScanAndGateUpdate should expose a stable error code for unverified signatures', async () => {
    const harness = createGateHarness({
      securityConfiguration: {
        signature: {
          verify: true,
        },
      },
      verifyImageSignature: vi.fn().mockResolvedValue({
        status: 'unverified',
        error: 'signature not trusted',
      }),
    });

    await expect(
      harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog()),
    ).rejects.toMatchObject({
      code: 'security-signature-blocked',
    });
  });

  test('maybeScanAndGateUpdate should fail when signature verification errors', async () => {
    const harness = createGateHarness({
      securityConfiguration: {
        signature: {
          verify: true,
        },
      },
      verifyImageSignature: vi.fn().mockResolvedValue({
        status: 'error',
        error: 'cosign command failed',
      }),
    });

    await expect(
      harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog()),
    ).rejects.toThrow('Image signature verification failed: cosign command failed');

    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-signature-failed',
      expect.anything(),
      'error',
      'Image signature verification failed: cosign command failed',
    );
  });

  test('maybeScanAndGateUpdate should use default signature error message when scanner returns no error text', async () => {
    const harness = createGateHarness({
      securityConfiguration: {
        signature: {
          verify: true,
        },
      },
      verifyImageSignature: vi.fn().mockResolvedValue({
        status: 'unverified',
      }),
    });

    await expect(
      harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog()),
    ).rejects.toThrow('Image signature verification failed: no valid signatures found');

    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-signature-blocked',
      expect.anything(),
      'error',
      'Image signature verification failed: no valid signatures found',
    );
  });

  test('maybeScanAndGateUpdate should record verified signatures, generate SBOM, and pass clean scans', async () => {
    const harness = createGateHarness({
      securityConfiguration: {
        signature: {
          verify: true,
        },
        sbom: {
          enabled: true,
          formats: ['spdx-json', 'cyclonedx-json'],
        },
      },
      verifyImageSignature: vi.fn().mockResolvedValue({
        status: 'verified',
        signatures: 2,
      }),
      scanImageForVulnerabilities: vi.fn().mockResolvedValue({
        status: 'passed',
        summary: {
          critical: 0,
          high: 1,
          medium: 2,
          low: 3,
          unknown: 4,
        },
        blockingCount: 0,
        blockSeverities: [],
      }),
      generateImageSbom: vi.fn().mockResolvedValue({
        status: 'generated',
        formats: ['spdx-json', 'cyclonedx-json'],
      }),
    });

    await harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog());

    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-signature-verified',
      expect.anything(),
      'success',
      'Image signature verified (2 signatures)',
    );
    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-sbom-generated',
      expect.anything(),
      'success',
      'SBOM generated (spdx-json, cyclonedx-json)',
    );
    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-scan-passed',
      expect.anything(),
      'success',
      'Security scan passed. Summary: critical=0, high=1, medium=2, low=3, unknown=4',
    );
    expect(harness.emitSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        containerName: 'docker.local/web',
        status: 'passed',
        blockingCount: 0,
      }),
    );
    expect(harness.updateContainer).toHaveBeenCalledTimes(3);
  });

  test('maybeScanAndGateUpdate should record SBOM failures and stop on scan errors', async () => {
    const harness = createGateHarness({
      securityConfiguration: {
        sbom: {
          enabled: true,
          formats: ['spdx-json'],
        },
      },
      scanImageForVulnerabilities: vi.fn().mockResolvedValue({
        status: 'error',
        error: 'scanner crashed',
        summary: {
          critical: 0,
          high: 0,
          medium: 0,
          low: 0,
          unknown: 0,
        },
        blockingCount: 0,
        blockSeverities: [],
      }),
      generateImageSbom: vi.fn().mockResolvedValue({
        status: 'error',
        error: 'sbom writer failed',
        formats: ['spdx-json'],
      }),
    });

    await expect(
      harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog()),
    ).rejects.toThrow('Security scan failed: scanner crashed');

    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-sbom-failed',
      expect.anything(),
      'error',
      'SBOM generation failed: sbom writer failed',
    );
    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-scan-failed',
      expect.anything(),
      'error',
      'Security scan failed: scanner crashed',
    );
    expect(harness.emitSecurityAlert).not.toHaveBeenCalled();
  });

  test('maybeScanAndGateUpdate should use default SBOM and scan error messages when provider omits error text', async () => {
    const harness = createGateHarness({
      securityConfiguration: {
        sbom: {
          enabled: true,
          formats: ['spdx-json'],
        },
      },
      scanImageForVulnerabilities: vi.fn().mockResolvedValue({
        status: 'error',
        summary: {
          critical: 0,
          high: 0,
          medium: 0,
          low: 0,
          unknown: 0,
        },
        blockingCount: 0,
        blockSeverities: [],
      }),
      generateImageSbom: vi.fn().mockResolvedValue({
        status: 'error',
        formats: ['spdx-json'],
      }),
    });

    await expect(
      harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog()),
    ).rejects.toThrow('Security scan failed: unknown scanner error');

    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-sbom-failed',
      expect.anything(),
      'error',
      'SBOM generation failed: unknown SBOM error',
    );
    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-scan-failed',
      expect.anything(),
      'error',
      'Security scan failed: unknown scanner error',
    );
  });

  test('should pass the immutable hybrid image reference to signature verification', async () => {
    const hybridImage =
      'ghcr.io/acme/web:2.0.0@sha256:abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
    const { gate, verifyImageSignature } = createGateHarness({
      securityConfiguration: {
        enabled: true,
        scanner: 'trivy',
        signature: { verify: true },
      },
    });

    await gate.verifySignaturePreUpdate(
      createContext({ newImage: hybridImage }),
      createContainer(),
      createLog(),
    );

    expect(verifyImageSignature).toHaveBeenCalledWith({
      image: hybridImage,
      auth: expect.any(Object),
      cosign: expect.any(Object),
    });
  });

  test('maybeScanAndGateUpdate should emit alerts and block updates for blocked scan results', async () => {
    const harness = createGateHarness({
      scanImageForVulnerabilities: vi.fn().mockResolvedValue({
        status: 'blocked',
        summary: {
          critical: 1,
          high: 2,
          medium: 0,
          low: 0,
          unknown: 0,
        },
        blockingCount: 3,
        blockSeverities: ['high', 'critical'],
      }),
    });

    await expect(
      harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog()),
    ).rejects.toThrow(
      'Security scan blocked update (3 vulnerabilities matched block severities: high, critical). Summary: critical=1, high=2, medium=0, low=0, unknown=0',
    );

    expect(harness.emitSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        containerName: 'docker.local/web',
        blockingCount: 3,
      }),
    );
    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-scan-blocked',
      expect.anything(),
      'error',
      'Security scan blocked update (3 vulnerabilities matched block severities: high, critical). Summary: critical=1, high=2, medium=0, low=0, unknown=0',
    );
  });

  test('maybeScanAndGateUpdate should expose a stable error code for blocked scans', async () => {
    const harness = createGateHarness({
      scanImageForVulnerabilities: vi.fn().mockResolvedValue({
        status: 'blocked',
        summary: {
          critical: 1,
          high: 0,
          medium: 0,
          low: 0,
          unknown: 0,
        },
        blockingCount: 1,
        blockSeverities: ['critical'],
      }),
    });

    await expect(
      harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog()),
    ).rejects.toMatchObject({
      code: 'security-scan-blocked',
    });
  });

  describe('no-worse-than-current relative gate', () => {
    const currentSummary = { critical: 3, high: 2, medium: 1, low: 4, unknown: 0 };

    function createPreviouslyScannedContainer(summary = currentSummary) {
      return createContainer({
        image: {
          id: 'image-id',
          registry: { name: 'ghcr', url: 'https://ghcr.io/v2' },
          name: 'acme/web',
          tag: { value: '1.0.0', semver: true },
          digest: { watch: true, value: 'sha256:current' },
          architecture: 'amd64',
          os: 'linux',
        },
        security: {
          scan: {
            scanner: 'trivy',
            image: 'ghcr.io/acme/web:1.0.0',
            imageDigest: 'sha256:current',
            scannedAt: '2026-07-12T00:00:00.000Z',
            status: 'blocked',
            blockSeverities: ['CRITICAL', 'HIGH'],
            blockingCount: summary.critical + summary.high,
            summary,
            vulnerabilities: [],
          },
        },
      });
    }

    test('allows a blocked candidate when every severity count is no worse than current', async () => {
      const container = createPreviouslyScannedContainer();
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on', allowNoWorse: true } },
        scanImageForVulnerabilities: vi.fn().mockResolvedValue({
          scanner: 'trivy',
          image: 'ghcr.io/acme/web:2.0.0',
          scannedAt: '2026-07-12T01:00:00.000Z',
          status: 'blocked',
          summary: { critical: 3, high: 1, medium: 1, low: 4, unknown: 0 },
          blockingCount: 4,
          blockSeverities: ['CRITICAL', 'HIGH'],
          vulnerabilities: [],
        }),
      });

      await expect(
        harness.gate.maybeScanAndGateUpdate(createContext(), container, createLog()),
      ).resolves.toBeUndefined();

      expect(harness.updateContainer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            updateScan: expect.objectContaining({
              status: 'passed',
              relativeGate: expect.objectContaining({
                decision: 'passed',
                reason: 'no-worse-than-current',
                currentSummary,
              }),
            }),
          }),
        }),
      );
      expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
        'security-scan-passed-relative',
        container,
        'success',
        expect.stringContaining('no worse than current'),
      );
    });

    test('uses the passed container scan when the persisted lookup misses', async () => {
      const container = createPreviouslyScannedContainer();
      const getContainer = vi.fn(() => undefined);
      const harness = createGateHarness({
        getContainer,
        securityConfiguration: { gate: { mode: 'on', allowNoWorse: true } },
        scanImageForVulnerabilities: vi.fn().mockResolvedValue({
          scanner: 'trivy',
          image: 'ghcr.io/acme/web:2.0.0',
          scannedAt: '2026-07-12T01:00:00.000Z',
          status: 'blocked',
          summary: { critical: 2, high: 2, medium: 1, low: 4, unknown: 0 },
          blockingCount: 4,
          blockSeverities: ['CRITICAL', 'HIGH'],
          vulnerabilities: [],
        }),
      });

      await expect(
        harness.gate.maybeScanAndGateUpdate(createContext(), container, createLog()),
      ).resolves.toBeUndefined();

      expect(getContainer).toHaveBeenCalledWith(container.id);
      expect(harness.updateContainer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            updateScan: expect.objectContaining({
              status: 'passed',
              relativeGate: expect.objectContaining({
                decision: 'passed',
                reason: 'no-worse-than-current',
              }),
            }),
          }),
        }),
      );
    });

    test('keeps a worse candidate blocked when the baseline is the clean running-digest scan', async () => {
      const container = createPreviouslyScannedContainer({
        critical: 0,
        high: 0,
        medium: 0,
        low: 0,
        unknown: 0,
      });
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on', allowNoWorse: true } },
        scanImageForVulnerabilities: vi.fn().mockResolvedValue({
          scanner: 'trivy',
          image: 'ghcr.io/acme/web:2.0.0',
          scannedAt: '2026-07-12T01:00:00.000Z',
          status: 'blocked',
          summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
          blockingCount: 1,
          blockSeverities: ['CRITICAL', 'HIGH'],
          vulnerabilities: [],
        }),
      });

      await expect(
        harness.gate.maybeScanAndGateUpdate(createContext(), container, createLog()),
      ).rejects.toMatchObject({ code: 'security-scan-blocked' });
      expect(harness.updateContainer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            updateScan: expect.objectContaining({
              relativeGate: expect.objectContaining({
                decision: 'blocked',
                reason: 'candidate-worse',
              }),
            }),
          }),
        }),
      );
    });

    test('blocks when any severity count is worse than current', async () => {
      const container = createPreviouslyScannedContainer();
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on', allowNoWorse: true } },
        scanImageForVulnerabilities: vi.fn().mockResolvedValue({
          scanner: 'trivy',
          image: 'ghcr.io/acme/web:2.0.0',
          scannedAt: '2026-07-12T01:00:00.000Z',
          status: 'blocked',
          summary: { critical: 2, high: 3, medium: 1, low: 4, unknown: 0 },
          blockingCount: 5,
          blockSeverities: ['CRITICAL', 'HIGH'],
          vulnerabilities: [],
        }),
      });

      await expect(
        harness.gate.maybeScanAndGateUpdate(createContext(), container, createLog()),
      ).rejects.toMatchObject({ code: 'security-scan-blocked' });
      expect(harness.updateContainer).toHaveBeenLastCalledWith(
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

    test.each([
      ['missing', undefined],
      [
        'failed',
        {
          scanner: 'trivy',
          image: 'ghcr.io/acme/web:1.0.0',
          scannedAt: '2026-07-12T00:00:00.000Z',
          status: 'error',
          blockSeverities: ['CRITICAL'],
          blockingCount: 0,
          summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
          vulnerabilities: [],
          error: 'scanner unavailable',
        },
      ],
    ])('fails closed when the current scan is %s', async (_label, currentScan) => {
      const container = createPreviouslyScannedContainer();
      container.security = currentScan ? { scan: currentScan as never } : {};
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on', allowNoWorse: true } },
        scanImageForVulnerabilities: vi.fn().mockResolvedValue({
          scanner: 'trivy',
          image: 'ghcr.io/acme/web:2.0.0',
          scannedAt: '2026-07-12T01:00:00.000Z',
          status: 'blocked',
          summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
          blockingCount: 1,
          blockSeverities: ['CRITICAL'],
          vulnerabilities: [],
        }),
      });

      await expect(
        harness.gate.maybeScanAndGateUpdate(createContext(), container, createLog()),
      ).rejects.toMatchObject({
        code: 'security-scan-blocked',
        message: expect.stringMatching(
          /Summary: .* The relative gate had no current scan of the running image to compare with\. Run a security scan on this container, then update again\.$/,
        ),
      });
      expect(harness.updateContainer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            updateScan: expect.objectContaining({
              status: 'blocked',
              relativeGate: expect.objectContaining({
                decision: 'blocked',
                reason: 'current-scan-unavailable',
              }),
            }),
          }),
        }),
      );
    });

    test('fails closed when the saved current scan belongs to a different image', async () => {
      const container = createPreviouslyScannedContainer();
      if (container.security?.scan) {
        container.security.scan.image = 'ghcr.io/acme/web:0.9.0';
      }
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on', allowNoWorse: true } },
        scanImageForVulnerabilities: vi.fn().mockResolvedValue({
          scanner: 'trivy',
          image: 'ghcr.io/acme/web:2.0.0',
          scannedAt: '2026-07-12T01:00:00.000Z',
          status: 'blocked',
          summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
          blockingCount: 1,
          blockSeverities: ['CRITICAL'],
          vulnerabilities: [],
        }),
      });

      await expect(
        harness.gate.maybeScanAndGateUpdate(createContext(), container, createLog()),
      ).rejects.toMatchObject({ code: 'security-scan-blocked' });
      expect(harness.updateContainer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            updateScan: expect.objectContaining({
              relativeGate: expect.objectContaining({
                decision: 'blocked',
                reason: 'current-scan-unavailable',
              }),
            }),
          }),
        }),
      );
    });

    test('fails closed when the saved current scan belongs to an older digest of the same tag', async () => {
      const container = createPreviouslyScannedContainer();
      if (container.security?.scan) {
        container.security.scan.imageDigest = 'sha256:older';
      }
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on', allowNoWorse: true } },
        scanImageForVulnerabilities: vi.fn().mockResolvedValue({
          scanner: 'trivy',
          image: 'ghcr.io/acme/web:2.0.0',
          scannedAt: '2026-07-12T01:00:00.000Z',
          status: 'blocked',
          summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
          blockingCount: 1,
          blockSeverities: ['CRITICAL'],
          vulnerabilities: [],
        }),
      });

      await expect(
        harness.gate.maybeScanAndGateUpdate(createContext(), container, createLog()),
      ).rejects.toMatchObject({ code: 'security-scan-blocked' });
      expect(harness.updateContainer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            updateScan: expect.objectContaining({
              relativeGate: expect.objectContaining({
                decision: 'blocked',
                reason: 'current-scan-unavailable',
              }),
            }),
          }),
        }),
      );
    });
  });

  test('maybeScanAndGateUpdate should not emit alerts when no high or critical vulnerabilities exist', async () => {
    const harness = createGateHarness({
      scanImageForVulnerabilities: vi.fn().mockResolvedValue({
        status: 'passed',
        summary: {
          critical: 0,
          high: 0,
          medium: 2,
          low: 3,
          unknown: 1,
        },
        blockingCount: 0,
        blockSeverities: [],
      }),
    });

    await harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog());

    expect(harness.emitSecurityAlert).not.toHaveBeenCalled();
    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-scan-passed',
      expect.anything(),
      'success',
      'Security scan passed. Summary: critical=0, high=0, medium=2, low=3, unknown=1',
    );
  });

  test('constructor should support flat dependency modules', async () => {
    const scanImageForVulnerabilities = vi.fn().mockResolvedValue({
      status: 'passed',
      summary: {
        critical: 0,
        high: 0,
        medium: 0,
        low: 0,
        unknown: 0,
      },
      blockingCount: 0,
      blockSeverities: [],
    });
    const gate = new SecurityGate({
      getSecurityConfiguration: vi.fn(() => ({
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: ['spdx-json'] },
      })),
      verifyImageSignature: vi.fn().mockResolvedValue({ status: 'verified', signatures: 1 }),
      scanImageForVulnerabilities,
      generateImageSbom: vi.fn().mockResolvedValue({ status: 'generated', formats: ['spdx-json'] }),
      getContainer: vi.fn(() => createContainer()),
      updateContainer: vi.fn(),
      cacheSecurityState: vi.fn(),
      emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
      fullName: vi.fn((container) => `${container.watcher}/${container.name}`),
      recordSecurityAudit: vi.fn(),
    });

    await gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog());

    expect(scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
  });

  test('persistSecurityState should map scan to updateScan when slot is update', async () => {
    const { gate, updateContainer } = createGateHarness();
    const log = createLog();

    await gate.persistSecurityState(
      createContainer(),
      { slot: 'update', scan: { status: 'passed' } },
      log,
    );

    expect(updateContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        security: expect.objectContaining({
          persisted: true,
          updateScan: { status: 'passed' },
        }),
      }),
    );
    // Should NOT have a top-level 'scan' key from this call
    const securityArg = updateContainer.mock.calls[0][0].security;
    expect(securityArg).not.toHaveProperty('scan');
  });

  test('persistSecurityState should use an explicit patch slot discriminator', async () => {
    const { gate, updateContainer } = createGateHarness();

    await gate.persistSecurityState(
      createContainer(),
      {
        slot: 'update',
        scan: { status: 'passed' },
      },
      createLog(),
    );

    const securityArg = updateContainer.mock.calls[0][0].security;
    expect(securityArg).toEqual(
      expect.objectContaining({
        persisted: true,
        updateScan: { status: 'passed' },
      }),
    );
    expect(securityArg).not.toHaveProperty('scan');
    expect(securityArg).not.toHaveProperty('slot');
  });

  test('persistSecurityState should map signature and sbom when slot is update', async () => {
    const { gate, updateContainer } = createGateHarness();

    await gate.persistSecurityState(
      createContainer(),
      {
        slot: 'update',
        signature: { status: 'verified' },
        sbom: { status: 'generated' },
      },
      createLog(),
    );

    const securityArg = updateContainer.mock.calls[0][0].security;
    expect(securityArg.updateSignature).toEqual({ status: 'verified' });
    expect(securityArg.updateSbom).toEqual({ status: 'generated' });
    expect(securityArg).not.toHaveProperty('signature');
    expect(securityArg).not.toHaveProperty('sbom');
  });

  test('persistSecurityState with update slot preserves existing scan field', async () => {
    const getContainer = vi.fn(() => ({
      id: 'container-id',
      watcher: 'docker.local',
      name: 'web',
      security: {
        scan: { status: 'passed', summary: {} },
      },
    }));
    const updateContainer = vi.fn();
    const cacheSecurityState = vi.fn();
    const gate = new SecurityGate({
      getSecurityConfiguration: vi.fn(),
      verifyImageSignature: vi.fn(),
      scanImageForVulnerabilities: vi.fn(),
      generateImageSbom: vi.fn(),
      emitSecurityAlert: vi.fn(),
      getContainer,
      updateContainer,
      cacheSecurityState,
      fullName: vi.fn(),
      recordSecurityAudit: vi.fn(),
    });

    await gate.persistSecurityState(
      createContainer(),
      { slot: 'update', scan: { status: 'blocked' } },
      createLog(),
    );

    const securityArg = updateContainer.mock.calls[0][0].security;
    expect(securityArg.scan).toEqual({ status: 'passed', summary: {} });
    expect(securityArg.updateScan).toEqual({ status: 'blocked' });
  });

  test('maybeEmitHighSeverityAlert swallows emitSecurityAlert rejection silently', async () => {
    const harness = createGateHarness();
    harness.emitSecurityAlert.mockRejectedValue(new Error('network timeout'));
    harness.scanImageForVulnerabilities.mockResolvedValue({
      status: 'passed',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
      blockingCount: 0,
      blockSeverities: [],
    });

    // Should resolve without throwing even though emitSecurityAlert rejects
    await expect(
      harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog()),
    ).resolves.toBeUndefined();

    // Drain the microtask that fires the catch
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  // -------------------------------------------------------------------------
  // getEffectiveGateMode — direct unit tests
  // -------------------------------------------------------------------------

  describe('getEffectiveGateMode', () => {
    test('container label dd.security.gate=on returns on regardless of config', async () => {
      const { gate } = createGateHarness({
        securityConfiguration: { gate: { mode: 'off' } },
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'on' } });
      const config = gate.securityConfig.getSecurityConfiguration();
      await expect(gate.getEffectiveGateMode(container, config)).resolves.toBe('on');
    });

    test('container label dd.security.gate=off returns off regardless of config', async () => {
      const { gate } = createGateHarness({
        securityConfiguration: { gate: { mode: 'on' } },
        readRunningImageLabels: vi.fn().mockResolvedValue({}),
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'off' } });
      const config = gate.securityConfig.getSecurityConfiguration();
      await expect(gate.getEffectiveGateMode(container, config)).resolves.toBe('off');
    });

    test('label is case-insensitive', async () => {
      const { gate, securityConfiguration } = createGateHarness({
        readRunningImageLabels: vi.fn().mockResolvedValue({}),
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'OFF' } });
      await expect(gate.getEffectiveGateMode(container, securityConfiguration)).resolves.toBe(
        'off',
      );
    });

    test('unrecognised label values fall back to the config gate mode', async () => {
      const { gate } = createGateHarness({
        securityConfiguration: { gate: { mode: 'off' } },
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'maybe' } });
      const config = gate.securityConfig.getSecurityConfiguration();
      await expect(gate.getEffectiveGateMode(container, config)).resolves.toBe('off');
    });

    test('no container label uses the config gate mode', async () => {
      const { gate } = createGateHarness({
        securityConfiguration: { gate: { mode: 'off' } },
      });
      const container = createContainer();
      const config = gate.securityConfig.getSecurityConfiguration();
      await expect(gate.getEffectiveGateMode(container, config)).resolves.toBe('off');
    });

    test('no container label and no gate field in config returns the secure default (on)', async () => {
      const { gate, securityConfiguration } = createGateHarness();
      const container = createContainer();
      await expect(gate.getEffectiveGateMode(container, securityConfiguration)).resolves.toBe('on');
    });
  });

  // -------------------------------------------------------------------------
  // maybeScanAndGateUpdate — gate.mode='off'
  // -------------------------------------------------------------------------

  describe("maybeScanAndGateUpdate with gate.mode='off'", () => {
    test('signature verification still runs when enabled and gate is off', async () => {
      const harness = createGateHarness({
        securityConfiguration: {
          gate: { mode: 'off' },
          signature: { verify: true },
        },
      });

      await harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog());

      expect(harness.verifyImageSignature).toHaveBeenCalledTimes(1);
    });

    test('scanImageForVulnerabilities is NOT called when gate is off', async () => {
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'off' } },
      });

      await harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog());

      expect(harness.scanImageForVulnerabilities).not.toHaveBeenCalled();
    });

    test('generateImageSbom is NOT called when gate is off', async () => {
      const harness = createGateHarness({
        securityConfiguration: {
          gate: { mode: 'off' },
          sbom: { enabled: true, formats: ['spdx-json'] },
        },
      });

      await harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog());

      expect(harness.generateImageSbom).not.toHaveBeenCalled();
    });

    test('logs an info line so operators have visibility into bypassed scans', async () => {
      const log = createLog();
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'off' } },
      });

      await harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), log);

      expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Security gate disabled'));
    });

    test('records audit row when scans are skipped by global gate off mode', async () => {
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'off' } },
      });
      const container = createContainer();

      await harness.gate.maybeScanAndGateUpdate(createContext(), container, createLog());

      expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
        'security-scan-skipped',
        container,
        'info',
        'Security scan skipped because DD_SECURITY_GATE_MODE=off is configured globally',
      );
    });

    test('describes an effective gate-off skip when no direct off source is present', () => {
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on' } },
      });

      expect(harness.gate.getGateDisabledAuditDetails(undefined, { gate: { mode: 'on' } })).toBe(
        'Security scan skipped because the effective security gate mode is off',
      );
    });
  });

  // -------------------------------------------------------------------------
  // Container label overrides config gate mode
  // -------------------------------------------------------------------------

  describe('container label overrides config gate mode', () => {
    test("config gate.mode='on' overridden by label dd.security.gate=off — no scan", async () => {
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on' } },
        readRunningImageLabels: vi.fn().mockResolvedValue({}),
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'off' } });

      await harness.gate.maybeScanAndGateUpdate(createContext(), container, createLog());

      expect(harness.scanImageForVulnerabilities).not.toHaveBeenCalled();
      expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
        'security-scan-skipped',
        container,
        'info',
        'Security scan skipped because dd.security.gate=off is set on the container',
      );
    });

    test('keeps scanning when dd.security.gate=off is baked into the running image', async () => {
      const readRunningImageLabels = vi.fn().mockResolvedValue({ 'dd.security.gate': 'off' });
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on' } },
        readRunningImageLabels,
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'off' } });
      const log = createLog();

      await harness.gate.scanAndGatePostPull(createContext(), container, log);

      expect(readRunningImageLabels).toHaveBeenCalledWith(container);
      expect(harness.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
      expect(harness.recordSecurityAudit).not.toHaveBeenCalledWith(
        'security-scan-skipped',
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('dd.security.gate=off'));
    });

    test('blocks a candidate with blocking findings when the off label comes from the image', async () => {
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on' } },
        readRunningImageLabels: vi.fn().mockResolvedValue({ 'dd.security.gate': 'off' }),
      });
      harness.scanImageForVulnerabilities.mockResolvedValue({
        status: 'blocked',
        summary: { critical: 3, high: 0, medium: 0, low: 0, unknown: 0 },
        blockingCount: 3,
        blockSeverities: ['CRITICAL'],
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'off' } });

      await expect(
        harness.gate.scanAndGatePostPull(createContext(), container, createLog()),
      ).rejects.toMatchObject({ code: 'security-scan-blocked' });
    });

    test('treats an image off label with different case and spacing as the same value', async () => {
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on' } },
        readRunningImageLabels: vi.fn().mockResolvedValue({ 'dd.security.gate': ' OFF ' }),
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'off' } });

      await harness.gate.scanAndGatePostPull(createContext(), container, createLog());

      expect(harness.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
    });

    test('keeps scanning when the running image labels cannot be read', async () => {
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on' } },
        readRunningImageLabels: vi.fn().mockResolvedValue(undefined),
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'off' } });
      const log = createLog();

      await harness.gate.scanAndGatePostPull(createContext(), container, log);

      expect(harness.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('could not be established'));
    });

    test('keeps scanning when reading the running image labels throws', async () => {
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on' } },
        readRunningImageLabels: vi.fn().mockRejectedValue(new Error('docker down')),
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'off' } });

      await harness.gate.scanAndGatePostPull(createContext(), container, createLog());

      expect(harness.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
    });

    test('keeps scanning when no provenance reader is wired', async () => {
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on' } },
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'off' } });

      await harness.gate.scanAndGatePostPull(createContext(), container, createLog());

      expect(harness.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
    });

    test('honors an off label the image does not carry the same value for', async () => {
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on' } },
        readRunningImageLabels: vi.fn().mockResolvedValue({ 'dd.security.gate': 'on' }),
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'off' } });

      await harness.gate.scanAndGatePostPull(createContext(), container, createLog());

      expect(harness.scanImageForVulnerabilities).not.toHaveBeenCalled();
      expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
        'security-scan-skipped',
        container,
        'info',
        'Security scan skipped because dd.security.gate=off is set on the container',
      );
    });

    test('never reads image labels for an on label or an absent label', async () => {
      const readRunningImageLabels = vi.fn().mockResolvedValue({});
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'on' } },
        readRunningImageLabels,
      });

      await harness.gate.scanAndGatePostPull(
        createContext(),
        createContainer({ labels: { 'dd.security.gate': 'on' } }),
        createLog(),
      );
      await harness.gate.scanAndGatePostPull(createContext(), createContainer(), createLog());

      expect(readRunningImageLabels).not.toHaveBeenCalled();
      expect(harness.scanImageForVulnerabilities).toHaveBeenCalledTimes(2);
    });

    test('an image-baked off label does not change a global off mode', async () => {
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'off' } },
        readRunningImageLabels: vi.fn().mockResolvedValue({ 'dd.security.gate': 'off' }),
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'off' } });

      await harness.gate.scanAndGatePostPull(createContext(), container, createLog());

      expect(harness.scanImageForVulnerabilities).not.toHaveBeenCalled();
      expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
        'security-scan-skipped',
        container,
        'info',
        'Security scan skipped because DD_SECURITY_GATE_MODE=off is configured globally',
      );
    });

    test('getEffectiveGateMode resolves the same decision directly', async () => {
      const harness = createGateHarness({
        readRunningImageLabels: vi.fn().mockResolvedValue({ 'dd.security.gate': 'off' }),
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'off' } });

      await expect(
        harness.gate.getEffectiveGateMode(container, { gate: { mode: 'on' } }),
      ).resolves.toBe('on');
      await expect(
        harness.gate.getEffectiveGateMode(container, { gate: { mode: 'off' } }),
      ).resolves.toBe('off');
    });

    test("config gate.mode='off' overridden by label dd.security.gate=on — scan runs and gates", async () => {
      const harness = createGateHarness({
        securityConfiguration: { gate: { mode: 'off' } },
      });
      const container = createContainer({ labels: { 'dd.security.gate': 'on' } });

      await harness.gate.maybeScanAndGateUpdate(createContext(), container, createLog());

      expect(harness.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
      expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
        'security-scan-passed',
        expect.anything(),
        'success',
        expect.any(String),
      );
    });
  });

  // -------------------------------------------------------------------------
  // scanImageForUpdate — scan-cache short-circuit
  // -------------------------------------------------------------------------

  describe('scanImageForUpdate scan-cache short-circuit', () => {
    function createCacheHarness(overrides = {}) {
      const passedScanResult = {
        status: 'passed' as const,
        summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
        blockingCount: 0,
        blockSeverities: [] as string[],
      };

      const scanImageWithDedup = vi.fn().mockResolvedValue({
        scanResult: passedScanResult,
        fromCache: false,
      });
      const scanImageForVulnerabilities = vi.fn().mockResolvedValue(passedScanResult);
      const getTrivyDbUpdatedAt = vi.fn().mockResolvedValue('2026-01-01T00:00:00Z');
      const getScanIntervalMs = vi.fn().mockReturnValue(86400000);

      const gate = new SecurityGate({
        getSecurityConfiguration: vi.fn(() => ({
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: false, formats: ['spdx-json'] },
        })),
        verifyImageSignature: vi.fn().mockResolvedValue({ status: 'verified', signatures: 1 }),
        scanImageForVulnerabilities,
        generateImageSbom: vi
          .fn()
          .mockResolvedValue({ status: 'generated', formats: ['spdx-json'] }),
        emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
        getContainer: vi.fn(() => createContainer()),
        updateContainer: vi.fn(),
        cacheSecurityState: vi.fn(),
        fullName: vi.fn((c) => `${c.watcher}/${c.name}`),
        recordSecurityAudit: vi.fn(),
        scanImageWithDedup,
        getTrivyDbUpdatedAt,
        getScanIntervalMs,
        ...overrides,
      });

      return {
        gate,
        scanImageWithDedup,
        scanImageForVulnerabilities,
        getTrivyDbUpdatedAt,
        getScanIntervalMs,
        passedScanResult,
      };
    }

    function makeDockerApi(digest: string | undefined) {
      return {
        getImage: () => ({
          inspect: async () => ({
            RepoDigests: digest ? [`ghcr.io/acme/web@${digest}`] : [],
          }),
        }),
      };
    }

    test('calls scanImageWithDedup and NOT scanImageForVulnerabilities when digest resolves', async () => {
      const { gate, scanImageWithDedup, scanImageForVulnerabilities } = createCacheHarness();
      const context = {
        newImage: 'ghcr.io/acme/web:2.0.0',
        auth: { username: 'bot', password: 'token' },
        dockerApi: makeDockerApi('sha256:abc123'),
      };

      await gate.scanImageForUpdate(context, createContainer(), createLog());

      expect(scanImageWithDedup).toHaveBeenCalledTimes(1);
      expect(scanImageWithDedup).toHaveBeenCalledWith(
        expect.objectContaining({
          digest: 'sha256:abc123',
          image: 'ghcr.io/acme/web:2.0.0',
          retryTransient: true,
        }),
        86400000,
      );
      expect(scanImageForVulnerabilities).not.toHaveBeenCalled();
    });

    test('falls back to scanImageForVulnerabilities when digest does not resolve', async () => {
      const { gate, scanImageWithDedup, scanImageForVulnerabilities } = createCacheHarness();
      const context = {
        newImage: 'ghcr.io/acme/web:2.0.0',
        auth: {},
        dockerApi: makeDockerApi(undefined),
      };

      await gate.scanImageForUpdate(context, createContainer(), createLog());

      expect(scanImageWithDedup).not.toHaveBeenCalled();
      expect(scanImageForVulnerabilities).toHaveBeenCalledWith(
        expect.objectContaining({ retryTransient: true }),
      );
    });

    test('falls back to scanImageForVulnerabilities when scanImageWithDedup is not provided', async () => {
      const { gate, scanImageForVulnerabilities } = createCacheHarness({
        scanImageWithDedup: undefined,
      });
      const context = {
        newImage: 'ghcr.io/acme/web:2.0.0',
        auth: {},
        dockerApi: makeDockerApi('sha256:abc123'),
      };

      await gate.scanImageForUpdate(context, createContainer(), createLog());

      expect(scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
    });

    test('falls back to scanImageForVulnerabilities when dockerApi is not in context', async () => {
      const { gate, scanImageWithDedup, scanImageForVulnerabilities } = createCacheHarness();
      const context = {
        newImage: 'ghcr.io/acme/web:2.0.0',
        auth: {},
      };

      await gate.scanImageForUpdate(context, createContainer(), createLog());

      expect(scanImageWithDedup).not.toHaveBeenCalled();
      expect(scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
    });

    test('logs "Using cached scan result" at info level when fromCache is true', async () => {
      const { gate } = createCacheHarness({
        scanImageWithDedup: vi.fn().mockResolvedValue({
          scanResult: {
            status: 'passed',
            summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
            blockingCount: 0,
            blockSeverities: [],
          },
          fromCache: true,
        }),
      });
      const log = createLog();
      const context = {
        newImage: 'ghcr.io/acme/web:2.0.0',
        auth: {},
        dockerApi: makeDockerApi('sha256:abc123'),
      };

      await gate.scanImageForUpdate(context, createContainer(), log);

      expect(log.info).toHaveBeenCalledWith('Using cached scan result');
    });

    test('does not log cache message when fromCache is false', async () => {
      const { gate } = createCacheHarness({
        scanImageWithDedup: vi.fn().mockResolvedValue({
          scanResult: {
            status: 'passed',
            summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
            blockingCount: 0,
            blockSeverities: [],
          },
          fromCache: false,
        }),
      });
      const log = createLog();
      const context = {
        newImage: 'ghcr.io/acme/web:2.0.0',
        auth: {},
        dockerApi: makeDockerApi('sha256:abc123'),
      };

      await gate.scanImageForUpdate(context, createContainer(), log);

      expect(log.info).not.toHaveBeenCalledWith('Using cached scan result');
    });

    test('uses DEFAULT_SCAN_INTERVAL_MS fallback when getScanIntervalMs is not provided', async () => {
      const scanImageWithDedup = vi.fn().mockResolvedValue({
        scanResult: {
          status: 'passed',
          summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
          blockingCount: 0,
          blockSeverities: [],
        },
        fromCache: false,
      });
      const { gate } = createCacheHarness({
        scanImageWithDedup,
        getScanIntervalMs: undefined,
      });
      const context = {
        newImage: 'ghcr.io/acme/web:2.0.0',
        auth: {},
        dockerApi: makeDockerApi('sha256:abc123'),
      };

      await gate.scanImageForUpdate(context, createContainer(), createLog());

      expect(scanImageWithDedup).toHaveBeenCalledWith(expect.anything(), 24 * 60 * 60 * 1000);
    });
  });

  test('maybeScanAndGateUpdate should persist all security state to update slot', async () => {
    const updateContainer = vi.fn();
    const cacheSecurityState = vi.fn();
    const harness = createGateHarness({
      securityConfiguration: {
        signature: { verify: true },
        sbom: { enabled: true, formats: ['spdx-json'] },
      },
      updateContainer,
      cacheSecurityState,
      verifyImageSignature: vi.fn().mockResolvedValue({
        status: 'verified',
        signatures: 1,
      }),
      scanImageForVulnerabilities: vi.fn().mockResolvedValue({
        status: 'passed',
        summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
        blockingCount: 0,
        blockSeverities: [],
      }),
      generateImageSbom: vi.fn().mockResolvedValue({
        status: 'generated',
        formats: ['spdx-json'],
      }),
    });

    await harness.gate.maybeScanAndGateUpdate(
      { newImage: 'ghcr.io/acme/web:2.0.0', auth: {} },
      createContainer(),
      createLog(),
    );

    // All 3 calls should have mapped to update* fields
    for (const call of updateContainer.mock.calls) {
      const security = call[0].security;
      const hasUpdateField =
        'updateScan' in security || 'updateSignature' in security || 'updateSbom' in security;
      expect(hasUpdateField).toBe(true);
    }
  });

  describe('verifySignaturePreUpdate', () => {
    test('should skip when security gate is not enabled', async () => {
      const { gate, verifyImageSignature } = createGateHarness({
        securityConfiguration: { enabled: false, scanner: 'trivy', signature: { verify: true } },
      });
      await gate.verifySignaturePreUpdate(createContext(), createContainer(), createLog());
      expect(verifyImageSignature).not.toHaveBeenCalled();
    });

    test('should skip when signature.verify is false', async () => {
      const { gate, verifyImageSignature } = createGateHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: false, formats: ['spdx-json'] },
        },
      });
      await gate.verifySignaturePreUpdate(createContext(), createContainer(), createLog());
      expect(verifyImageSignature).not.toHaveBeenCalled();
    });

    test('should call maybeVerifyImageSignatureForUpdate when signature.verify is true', async () => {
      const { gate, verifyImageSignature } = createGateHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: true },
          sbom: { enabled: false, formats: ['spdx-json'] },
          gate: { mode: 'on' },
          prune: { onBlock: true },
        },
      });
      await gate.verifySignaturePreUpdate(createContext(), createContainer(), createLog());
      expect(verifyImageSignature).toHaveBeenCalledTimes(1);
    });

    test('should record and rethrow signature failure', async () => {
      const { gate, recordSecurityAudit } = createGateHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: true },
          sbom: { enabled: false, formats: ['spdx-json'] },
          gate: { mode: 'on' },
          prune: { onBlock: true },
        },
        verifyImageSignature: vi.fn().mockResolvedValue({
          status: 'unverified',
          signatures: 0,
          error: 'no matching signatures',
        }),
      });
      await expect(
        gate.verifySignaturePreUpdate(createContext(), createContainer(), createLog()),
      ).rejects.toThrow();
      expect(recordSecurityAudit).toHaveBeenCalledWith(
        'security-signature-blocked',
        expect.any(Object),
        'error',
        expect.any(String),
      );
    });
  });

  describe('scanAndGatePostPull', () => {
    test('should skip when security gate is not enabled', async () => {
      const { gate, scanImageForVulnerabilities } = createGateHarness({
        securityConfiguration: { enabled: false, scanner: 'trivy', signature: { verify: false } },
      });
      await gate.scanAndGatePostPull(createContext(), createContainer(), createLog());
      expect(scanImageForVulnerabilities).not.toHaveBeenCalled();
    });

    test('should skip scan when gate mode is off', async () => {
      const { gate, scanImageForVulnerabilities } = createGateHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: false, formats: ['spdx-json'] },
          gate: { mode: 'off' },
          prune: { onBlock: true },
        },
      });
      await gate.scanAndGatePostPull(createContext(), createContainer(), createLog());
      expect(scanImageForVulnerabilities).not.toHaveBeenCalled();
    });

    test('should call setPhase with scanning and sbom-generating when sbom is enabled', async () => {
      const { gate } = createGateHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: true, formats: ['spdx-json'] },
          gate: { mode: 'on' },
          prune: { onBlock: true },
        },
      });
      const setPhase = vi.fn();
      await gate.scanAndGatePostPull(createContext(), createContainer(), createLog(), { setPhase });
      expect(setPhase).toHaveBeenCalledWith('scanning');
      expect(setPhase).toHaveBeenCalledWith('sbom-generating');
    });

    test('should pass the immutable hybrid image reference to scan and SBOM providers', async () => {
      const hybridImage =
        'ghcr.io/acme/web:2.0.0@sha256:abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
      const { gate, scanImageForVulnerabilities, generateImageSbom } = createGateHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: true, formats: ['spdx-json'] },
          gate: { mode: 'on' },
        },
      });

      await gate.scanAndGatePostPull(
        createContext({ newImage: hybridImage }),
        createContainer(),
        createLog(),
      );

      expect(scanImageForVulnerabilities).toHaveBeenCalledWith(
        expect.objectContaining({ image: hybridImage }),
      );
      expect(generateImageSbom).toHaveBeenCalledWith(
        expect.objectContaining({ image: hybridImage }),
      );
    });

    test('should call setPhase with only scanning when sbom is disabled', async () => {
      const { gate } = createGateHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: false, formats: ['spdx-json'] },
          gate: { mode: 'on' },
          prune: { onBlock: true },
        },
      });
      const setPhase = vi.fn();
      await gate.scanAndGatePostPull(createContext(), createContainer(), createLog(), { setPhase });
      expect(setPhase).toHaveBeenCalledWith('scanning');
      expect(setPhase).not.toHaveBeenCalledWith('sbom-generating');
    });

    test('should call pruneImage on block when prune.onBlock is true', async () => {
      const pruneImage = vi.fn().mockResolvedValue(undefined);
      const { gate } = createGateHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: false, formats: ['spdx-json'] },
          gate: { mode: 'on' },
          prune: { onBlock: true },
        },
        scanImageForVulnerabilities: vi.fn().mockResolvedValue({
          status: 'blocked',
          summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
          blockingCount: 1,
          blockSeverities: ['CRITICAL'],
        }),
        pruneImage,
      });
      await expect(
        gate.scanAndGatePostPull(createContext(), createContainer(), createLog()),
      ).rejects.toThrow();
      expect(pruneImage).toHaveBeenCalledWith('ghcr.io/acme/web:2.0.0', undefined);
    });

    test('should retain the pulled image when the security scan fails', async () => {
      const pruneImage = vi.fn().mockResolvedValue(undefined);
      const { gate } = createGateHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: false, formats: ['spdx-json'] },
          gate: { mode: 'on' },
          prune: { onBlock: true },
        },
        scanImageForVulnerabilities: vi.fn().mockResolvedValue({
          status: 'error',
          error: 'Trivy timed out',
          summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
          blockingCount: 0,
          blockSeverities: ['CRITICAL'],
        }),
        pruneImage,
      });

      await expect(
        gate.scanAndGatePostPull(createContext(), createContainer(), createLog()),
      ).rejects.toMatchObject({ code: 'security-scan-failed' });
      expect(pruneImage).not.toHaveBeenCalled();
    });

    test('should not call pruneImage on block when prune.onBlock is false', async () => {
      const pruneImage = vi.fn().mockResolvedValue(undefined);
      const { gate } = createGateHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: false, formats: ['spdx-json'] },
          gate: { mode: 'on' },
          prune: { onBlock: false },
        },
        scanImageForVulnerabilities: vi.fn().mockResolvedValue({
          status: 'blocked',
          summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
          blockingCount: 1,
          blockSeverities: ['CRITICAL'],
        }),
        pruneImage,
      });
      await expect(
        gate.scanAndGatePostPull(createContext(), createContainer(), createLog()),
      ).rejects.toThrow();
      expect(pruneImage).not.toHaveBeenCalled();
    });

    test('should warn and continue when pruneImage throws', async () => {
      const pruneImage = vi.fn().mockRejectedValue(new Error('docker remove failed'));
      const { gate } = createGateHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: false, formats: ['spdx-json'] },
          gate: { mode: 'on' },
          prune: { onBlock: true },
        },
        scanImageForVulnerabilities: vi.fn().mockResolvedValue({
          status: 'blocked',
          summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
          blockingCount: 1,
          blockSeverities: ['CRITICAL'],
        }),
        pruneImage,
      });
      const log = createLog();
      await expect(
        gate.scanAndGatePostPull(createContext(), createContainer(), log),
      ).rejects.toThrow();
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to prune blocked image'),
      );
    });
  });

  describe('direct security step skips', () => {
    test('maybeVerifyImageSignatureForUpdate should return when signature verification is disabled', async () => {
      const { gate, verifyImageSignature } = createGateHarness();

      await gate.maybeVerifyImageSignatureForUpdate(
        createContext(),
        createContainer(),
        createLog(),
        {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: false, formats: ['spdx-json'] },
        },
      );

      expect(verifyImageSignature).not.toHaveBeenCalled();
    });

    test('maybeGenerateSbomForUpdate should return when SBOM generation is disabled', async () => {
      const { gate, generateImageSbom } = createGateHarness();

      await gate.maybeGenerateSbomForUpdate(createContext(), createContainer(), createLog(), {
        enabled: true,
        scanner: 'trivy',
        signature: { verify: false },
        sbom: { enabled: false, formats: ['spdx-json'] },
      });

      expect(generateImageSbom).not.toHaveBeenCalled();
    });

    test('resolveImageDigest should tolerate image inspection failures', async () => {
      const { gate } = createGateHarness();
      const dockerApi = {
        getImage: vi.fn(() => ({
          inspect: vi.fn().mockRejectedValue(new Error('image disappeared')),
        })),
      };

      await expect(
        gate.resolveImageDigest('ghcr.io/acme/web:2.0.0', dockerApi),
      ).resolves.toBeUndefined();
    });

    test('maybeGenerateSbomForUpdate should offload inline documents before persistence', async () => {
      const generatedSbom = {
        generator: 'trivy',
        image: 'ghcr.io/acme/web:2.0.0',
        generatedAt: '2026-07-12T12:00:00.000Z',
        status: 'generated',
        formats: ['spdx-json'],
        documents: {
          'spdx-json': { SPDXID: 'SPDXRef-DOCUMENT' },
        },
      };
      const offloadedSbom = {
        generator: generatedSbom.generator,
        image: generatedSbom.image,
        generatedAt: generatedSbom.generatedAt,
        status: generatedSbom.status,
        formats: generatedSbom.formats,
        subjectDigest: 'sha256:abc123',
        documentRefs: {
          'spdx-json': {
            key: 'sbom/abc123/spdx-json.json',
            sha256: 'checksum',
            bytes: 42,
          },
        },
      };
      const offloadSbom = vi.fn().mockResolvedValue(offloadedSbom);
      const harness = createGateHarness({
        generateImageSbom: vi.fn().mockResolvedValue(generatedSbom),
        offloadSbom,
      });
      const dockerApi = {
        getImage: vi.fn(() => ({
          inspect: vi.fn().mockResolvedValue({
            RepoDigests: ['ghcr.io/acme/web@sha256:abc123'],
          }),
        })),
      };

      await harness.gate.maybeGenerateSbomForUpdate(
        createContext({ dockerApi }),
        createContainer(),
        createLog(),
        {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: false },
          sbom: { enabled: true, formats: ['spdx-json'] },
        },
      );

      expect(offloadSbom).toHaveBeenCalledWith(generatedSbom, 'sha256:abc123');
      expect(harness.updateContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          security: expect.objectContaining({
            updateSbom: offloadedSbom,
          }),
        }),
      );
      expect(harness.updateContainer.mock.calls[0][0].security.updateSbom).not.toHaveProperty(
        'documents',
      );
      expect(offloadSbom.mock.invocationCallOrder[0]).toBeLessThan(
        harness.updateContainer.mock.invocationCallOrder[0],
      );
    });

    test('scanImageForUpdate should use dedupe cache without trivy database timestamp provider', async () => {
      const scanResult = {
        status: 'passed',
        summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
        blockingCount: 0,
        blockSeverities: [],
      };
      const scanImageWithDedup = vi.fn().mockResolvedValue({
        scanResult,
        fromCache: false,
      });
      const { gate } = createGateHarness({
        scanImageWithDedup,
        getTrivyDbUpdatedAt: undefined,
        getScanIntervalMs: vi.fn(() => 123_456),
      });
      const dockerApi = {
        getImage: vi.fn(() => ({
          inspect: vi.fn().mockResolvedValue({
            RepoDigests: ['ghcr.io/acme/web@sha256:abc123'],
          }),
        })),
      };

      await expect(
        gate.scanImageForUpdate(createContext({ dockerApi }), createContainer(), createLog()),
      ).resolves.toBe(scanResult);

      expect(scanImageWithDedup).toHaveBeenCalledWith(
        expect.objectContaining({
          digest: 'sha256:abc123',
          trivyDbUpdatedAt: undefined,
        }),
        123_456,
      );
    });

    test('verifySignaturePreUpdate should rethrow non-pipeline signature errors without audit mapping', async () => {
      const { gate, recordSecurityAudit } = createGateHarness({
        securityConfiguration: {
          enabled: true,
          scanner: 'trivy',
          signature: { verify: true },
          sbom: { enabled: false, formats: ['spdx-json'] },
        },
      });
      vi.spyOn(gate, 'maybeVerifyImageSignatureForUpdate').mockRejectedValueOnce(
        new Error('cosign crashed'),
      );

      await expect(
        gate.verifySignaturePreUpdate(createContext(), createContainer(), createLog()),
      ).rejects.toThrow('cosign crashed');

      expect(recordSecurityAudit).not.toHaveBeenCalled();
    });
  });

  describe('maybeScanAndGateUpdate (combined wrapper)', () => {
    test('should call verifySignaturePreUpdate then scanAndGatePostPull', async () => {
      const { gate } = createGateHarness();
      const verifySpy = vi.spyOn(gate, 'verifySignaturePreUpdate').mockResolvedValue(undefined);
      const scanSpy = vi.spyOn(gate, 'scanAndGatePostPull').mockResolvedValue(undefined);
      await gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog());
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(scanSpy).toHaveBeenCalledTimes(1);
    });
  });
});

describe('per-container cosign trust policy', () => {
  const verifyConfiguration = {
    enabled: true,
    scanner: 'trivy',
    signature: {
      verify: true,
      cosign: { key: '', identity: 'global@example.com', issuer: '' },
    },
    sbom: { enabled: false, formats: ['spdx-json'] },
  };
  const policySettings = {
    identityRegexp: '',
    issuerRegexp: '',
    unconfigured: 'verify' as const,
    keysDir: '',
  };

  function createPolicyHarness(
    decision: unknown,
    securityConfiguration: Record<string, unknown> = verifyConfiguration,
  ) {
    const resolveCosignPolicy = vi.fn().mockResolvedValue(decision);
    const readRunningImageLabels = vi.fn().mockResolvedValue({ image: 'label' });
    const harness = createGateHarness({
      securityConfiguration,
      resolveCosignPolicy,
      getCosignTrustPolicyConfiguration: () => policySettings,
      readRunningImageLabels,
    });
    return { ...harness, resolveCosignPolicy, readRunningImageLabels };
  }

  test('verifies against the resolved material and logs warnings', async () => {
    const material = {
      key: '',
      identity: 'ci@acme.example',
      identityRegexp: '',
      issuer: '',
      issuerRegexp: '',
    };
    const harness = createPolicyHarness({ action: 'verify', material, warnings: ['careful'] });
    const container = createContainer({
      labels: { 'dd.security.cosign.identity': 'ci@acme.example' },
    });
    const log = createLog();

    await harness.gate.maybeVerifyImageSignatureForUpdate(
      createContext(),
      container,
      log,
      harness.securityConfiguration,
    );

    expect(harness.verifyImageSignature).toHaveBeenCalledWith({
      image: 'ghcr.io/acme/web:2.0.0',
      auth: { username: 'bot', password: 'token' },
      cosign: material,
    });
    expect(log.warn).toHaveBeenCalledWith('careful');
    const params = harness.resolveCosignPolicy.mock.calls[0][0];
    expect(params).toMatchObject({
      containerName: 'web',
      containerLabels: container.labels,
      global: { key: '', identity: 'global@example.com', issuer: '' },
      policy: policySettings,
    });
    await expect(params.readImageLabels()).resolves.toEqual({ image: 'label' });
    expect(harness.readRunningImageLabels).toHaveBeenCalledWith(container);
  });

  test.each([
    ['label-off', 'dd.security.cosign=off is set on the container', 'info'],
    ['unconfigured-skip', 'DD_SECURITY_COSIGN_UNCONFIGURED=skip: nothing configured', 'info'],
    ['unconfigured-warn', 'DD_SECURITY_COSIGN_UNCONFIGURED=warn: nothing configured', 'warn'],
  ])(
    'skip (%s) does not call cosign, clears the stale signature and audits',
    async (reason, details, level) => {
      const harness = createPolicyHarness({ action: 'skip', reason, details, warnings: [] });
      const log = createLog();

      await harness.gate.maybeVerifyImageSignatureForUpdate(
        createContext(),
        createContainer(),
        log,
        harness.securityConfiguration,
      );

      expect(harness.verifyImageSignature).not.toHaveBeenCalled();
      const persisted = harness.updateContainer.mock.calls[0][0];
      expect(persisted.security).toHaveProperty('updateSignature', undefined);
      expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
        'security-scan-skipped',
        expect.anything(),
        'info',
        `Signature verification skipped: ${details}`,
      );
      expect(log[level as 'info' | 'warn']).toHaveBeenCalledWith(
        `Signature verification skipped: ${details}`,
      );
    },
  );

  test('error persists an error signature and blocks with security-signature-failed', async () => {
    const harness = createPolicyHarness({
      action: 'error',
      error: 'dd.security.cosign.key must stay inside DD_SECURITY_COSIGN_KEYSDIR',
      warnings: [],
    });

    await expect(
      harness.gate.maybeVerifyImageSignatureForUpdate(
        createContext(),
        createContainer(),
        createLog(),
        harness.securityConfiguration,
      ),
    ).rejects.toMatchObject({
      code: 'security-signature-failed',
      message: expect.stringContaining('must stay inside DD_SECURITY_COSIGN_KEYSDIR'),
    });

    expect(harness.verifyImageSignature).not.toHaveBeenCalled();
    const persisted = harness.updateContainer.mock.calls[0][0];
    expect(persisted.security.updateSignature).toMatchObject({
      verifier: 'cosign',
      status: 'error',
      image: 'ghcr.io/acme/web:2.0.0',
      error: 'dd.security.cosign.key must stay inside DD_SECURITY_COSIGN_KEYSDIR',
    });
  });

  test('a throwing resolver fails closed', async () => {
    const harness = createPolicyHarness({ action: 'verify' });
    harness.resolveCosignPolicy.mockRejectedValueOnce(new Error('boom'));

    await expect(
      harness.gate.maybeVerifyImageSignatureForUpdate(
        createContext(),
        createContainer(),
        createLog(),
        harness.securityConfiguration,
      ),
    ).rejects.toMatchObject({ code: 'security-signature-failed' });
    expect(harness.verifyImageSignature).not.toHaveBeenCalled();
  });
});

describe('partial SBOM generation', () => {
  test('records a non-success row naming the missing format and carries on', async () => {
    const harness = createGateHarness({
      securityConfiguration: {
        sbom: { enabled: true, formats: ['spdx-json', 'cyclonedx-json'] },
      },
      generateImageSbom: vi.fn().mockResolvedValue({
        status: 'generated',
        formats: ['spdx-json'],
        error: 'cyclonedx-json: timed out',
      }),
    });

    await harness.gate.maybeScanAndGateUpdate(createContext(), createContainer(), createLog());

    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-sbom-generated',
      expect.anything(),
      'error',
      'SBOM generated (spdx-json) but not cyclonedx-json: cyclonedx-json: timed out',
    );
    expect(harness.recordSecurityAudit).not.toHaveBeenCalledWith(
      'security-sbom-generated',
      expect.anything(),
      'success',
      expect.anything(),
    );
    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-scan-passed',
      expect.anything(),
      'success',
      expect.any(String),
    );
  });
});

describe('locally built images', () => {
  const IMAGE = `sha256:${'a'.repeat(64)}`;
  const localImage = { imageId: IMAGE, exportImage: vi.fn() };
  const blocked = {
    status: 'blocked',
    summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    blockingCount: 1,
    blockSeverities: ['CRITICAL'],
  };

  function createLocalHarness(securityOverrides = {}, gateOverrides = {}) {
    const scanImageWithDedup = vi.fn();
    const offloadSbom = vi.fn(async (sbom) => sbom);
    const pruneImage = vi.fn();
    const harness = createGateHarness({
      securityConfiguration: securityOverrides,
      scanImageWithDedup,
      offloadSbom,
      pruneImage,
      ...gateOverrides,
    });
    const context = createContext({
      newImage: 'me/web:stable',
      localImage,
      dockerApi: {
        getImage: vi.fn(() => ({
          inspect: vi.fn().mockResolvedValue({
            Os: 'linux',
            Architecture: 'amd64',
            RepoDigests: ['me/web@sha256:beef'],
          }),
        })),
      },
    });
    return { ...harness, context, scanImageWithDedup, offloadSbom, pruneImage };
  }

  afterEach(() => vi.restoreAllMocks());

  test('scans and describes one shared export with no registry auth or digest cache', async () => {
    const release = vi.spyOn(SharedLocalImage.prototype, 'release');
    const harness = createLocalHarness({ sbom: { enabled: true, formats: ['spdx-json'] } });

    await harness.gate.scanAndGatePostPull(harness.context, createContainer(), createLog());

    const scanRequest = harness.scanImageForVulnerabilities.mock.calls[0][0];
    const sbomRequest = harness.generateImageSbom.mock.calls[0][0];
    expect(scanRequest).toStrictEqual({
      image: 'me/web:stable',
      localImage: expect.any(SharedLocalImage),
      retryTransient: true,
    });
    expect(sbomRequest).toStrictEqual({
      image: 'me/web:stable',
      localImage: scanRequest.localImage,
      formats: ['spdx-json'],
    });
    expect(harness.scanImageWithDedup).not.toHaveBeenCalled();
    expect(harness.offloadSbom).toHaveBeenCalledWith(expect.any(Object), IMAGE);
    expect(harness.updateContainer).not.toHaveBeenCalled();
    expect(harness.cacheSecurityState).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  test('releases the export when the scanner throws', async () => {
    const release = vi.spyOn(SharedLocalImage.prototype, 'release');
    const harness = createLocalHarness();
    harness.scanImageForVulnerabilities.mockRejectedValueOnce(new Error('export failed'));

    await expect(
      harness.gate.scanAndGatePostPull(harness.context, createContainer(), createLog()),
    ).rejects.toThrow('export failed');

    expect(release).toHaveBeenCalledTimes(1);
  });

  test('blocks a failing build without deleting the image or marking the registry candidate', async () => {
    const harness = createLocalHarness({ prune: { onBlock: true } });
    harness.scanImageForVulnerabilities.mockResolvedValueOnce(blocked);

    await expect(
      harness.gate.scanAndGatePostPull(harness.context, createContainer(), createLog()),
    ).rejects.toMatchObject({ code: 'security-scan-blocked' });

    expect(harness.pruneImage).not.toHaveBeenCalled();
    expect(harness.updateContainer).not.toHaveBeenCalled();
  });

  test('applies the relative gate without storing its verdict', async () => {
    const harness = createLocalHarness({ gate: { allowNoWorse: true } });
    const image = {
      registry: { url: 'https://ghcr.io/v2' },
      name: 'acme/web',
      tag: { value: '1.0.0' },
    };
    harness.scanImageForVulnerabilities.mockResolvedValueOnce(blocked);
    harness.getContainer.mockReturnValue(
      createContainer({
        image,
        security: {
          scan: {
            ...blocked,
            image: 'ghcr.io/acme/web:1.0.0',
            scannedAt: new Date().toISOString(),
            scanner: 'trivy',
          },
        },
      }),
    );

    await expect(
      harness.gate.scanAndGatePostPull(harness.context, createContainer({ image }), createLog()),
    ).resolves.toBeUndefined();

    expect(harness.scanImageForVulnerabilities).toHaveBeenCalledOnce();
    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-scan-passed-relative',
      expect.any(Object),
      'success',
      expect.stringContaining('no worse than current'),
    );
    expect(harness.updateContainer).not.toHaveBeenCalled();
  });

  test.each([
    ['unconfigured-warn', 'warn'],
    ['disabled', 'info'],
  ])('proceeds when the cosign decision is skip (%s)', async (reason) => {
    const harness = createLocalHarness(
      { signature: { verify: true, cosign: {} } },
      {
        resolveCosignPolicy: vi
          .fn()
          .mockResolvedValue({ action: 'skip', reason, details: 'none', warnings: [] }),
      },
    );

    await harness.gate.verifySignaturePreUpdate(harness.context, createContainer(), createLog());

    expect(harness.verifyImageSignature).not.toHaveBeenCalled();
    expect(harness.updateContainer).not.toHaveBeenCalled();
    expect(harness.recordSecurityAudit).toHaveBeenCalledWith(
      'security-scan-skipped',
      expect.any(Object),
      'info',
      'Signature verification skipped: none',
    );
  });

  test('refuses a build when a signature is required and never reports it verified', async () => {
    const harness = createLocalHarness(
      { signature: { verify: true, cosign: {} } },
      {
        resolveCosignPolicy: vi
          .fn()
          .mockResolvedValue({ action: 'verify', material: {}, warnings: [] }),
      },
    );

    await expect(
      harness.gate.verifySignaturePreUpdate(harness.context, createContainer(), createLog()),
    ).rejects.toMatchObject({
      code: 'security-signature-blocked',
      message:
        'Image signature verification is required for this container, and a local build has no registry signature to verify',
    });

    expect(harness.verifyImageSignature).not.toHaveBeenCalled();
    expect(harness.updateContainer).not.toHaveBeenCalled();
    expect(harness.recordSecurityAudit).not.toHaveBeenCalledWith(
      'security-signature-verified',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  test('keeps the existing failure when the cosign policy cannot be resolved', async () => {
    const harness = createLocalHarness(
      { signature: { verify: true, cosign: {} } },
      {
        resolveCosignPolicy: vi
          .fn()
          .mockResolvedValue({ action: 'error', error: 'bad policy', warnings: [] }),
      },
    );

    await expect(
      harness.gate.verifySignaturePreUpdate(harness.context, createContainer(), createLog()),
    ).rejects.toMatchObject({ code: 'security-signature-failed' });

    expect(harness.updateContainer).not.toHaveBeenCalled();
  });
});

describe('an update operation that waits for its scan', () => {
  const passed = {
    status: 'passed',
    summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
    blockingCount: 0,
    blockSeverities: [],
  };

  function createWaitingScan(overrides = {}) {
    const touchOperation = vi.fn();
    const harness = createGateHarness({ touchOperation, ...overrides });
    let finish!: (failure?: Error) => void;
    harness.scanImageForVulnerabilities.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          finish = (failure) => (failure ? reject(failure) : resolve(passed));
        }),
    );
    const log = createLog();
    const run = (options?: { operationId?: string }) =>
      harness.gate.scanAndGatePostPull(createContext(), createContainer(), log, options);
    return { ...harness, touchOperation, log, run, finish: (failure?: Error) => finish(failure) };
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('is kept alive until the scan ends', async () => {
    const waiting = createWaitingScan();
    const run = waiting.run({ operationId: 'op-1' });

    await vi.advanceTimersByTimeAsync(90_000);
    expect(waiting.touchOperation.mock.calls).toEqual([['op-1'], ['op-1'], ['op-1']]);
    waiting.finish();
    await run;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(waiting.touchOperation).toHaveBeenCalledTimes(3);
  });

  test.each([
    ['half a short active limit', 40_000, 20_000],
    ['at most half a minute', 30 * 60_000, 30_000],
    ['in time for a very short one', 500, 250],
    ['inside a limit under a fifth of a second', 50, 25],
    ['every millisecond at the shortest limit', 1, 1],
  ])('is refreshed after %s', async (_name, activeLimitMs, intervalMs) => {
    const waiting = createWaitingScan({ getOperationActiveTtlMs: () => activeLimitMs });
    const run = waiting.run({ operationId: 'op-1' });

    await vi.advanceTimersByTimeAsync(intervalMs - 1);
    expect(waiting.touchOperation).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(waiting.touchOperation).toHaveBeenCalledOnce();

    waiting.finish();
    await run;
  });

  test('is left alone once the scan has failed', async () => {
    const waiting = createWaitingScan();
    const failed = expect(waiting.run({ operationId: 'op-1' })).rejects.toThrow('no scanner');
    await vi.advanceTimersByTimeAsync(0);

    waiting.finish(new Error('no scanner'));
    await failed;
    await vi.advanceTimersByTimeAsync(90_000);

    expect(waiting.touchOperation).not.toHaveBeenCalled();
  });

  test('carries on when a refresh fails, and says so', async () => {
    const waiting = createWaitingScan();
    waiting.touchOperation.mockImplementation(() => {
      throw new Error('database is locked');
    });
    const run = waiting.run({ operationId: 'op-1' });

    await vi.advanceTimersByTimeAsync(30_000);
    waiting.finish();

    await expect(run).resolves.toBeUndefined();
    expect(waiting.log.warn).toHaveBeenCalledWith(
      'Unable to refresh update operation op-1 (database is locked)',
    );
  });

  test('is nothing to keep alive without an operation', async () => {
    const waiting = createWaitingScan();
    const run = waiting.run();

    await vi.advanceTimersByTimeAsync(90_000);
    waiting.finish();
    await run;

    expect(waiting.touchOperation).not.toHaveBeenCalled();
  });

  test('needs no store to run the scan', async () => {
    const waiting = createWaitingScan({ touchOperation: undefined });
    const run = waiting.run({ operationId: 'op-1' });

    await vi.advanceTimersByTimeAsync(30_000);
    waiting.finish();

    await expect(run).resolves.toBeUndefined();
    expect(waiting.log.warn).not.toHaveBeenCalled();
  });
});
