import { describe, expect, test, vi } from 'vitest';
import SecurityGate from './SecurityGate.js';
import { SECURITY_GATE_LABEL } from './security-gate-label.js';

const ZERO = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
const CURRENT_IMAGE = 'ghcr.io/acme/web:1.0.0';

function createContainer(overrides: Record<string, unknown> = {}) {
  return { id: 'container-id', watcher: 'docker.local', name: 'web', ...overrides };
}

function createScannedContainer(
  scan: Record<string, unknown> = {},
  image: Record<string, unknown> = {},
) {
  return createContainer({
    image: {
      registry: { name: 'ghcr', url: 'https://ghcr.io/v2' },
      name: 'acme/web',
      tag: { value: '1.0.0' },
      digest: { value: 'sha256:current' },
      ...image,
    },
    security: {
      scan: {
        scanner: 'trivy',
        image: CURRENT_IMAGE,
        imageDigest: 'sha256:current',
        status: 'blocked',
        summary: { critical: 2, high: 0, medium: 0, low: 0, unknown: 0 },
        ...scan,
      },
    },
  });
}

function scanResult(status: string, summary = ZERO, extra: Record<string, unknown> = {}) {
  return {
    scanner: 'trivy',
    image: 'ghcr.io/acme/web:2.0.0',
    scannedAt: '2026-07-12T01:00:00.000Z',
    status,
    summary,
    blockingCount: summary.critical + summary.high,
    blockSeverities: ['CRITICAL', 'HIGH'],
    vulnerabilities: [],
    ...extra,
  };
}

function createLog() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
}

function createContext(overrides: Record<string, unknown> = {}) {
  return { newImage: 'ghcr.io/acme/web:2.0.0', auth: { username: 'bot' }, ...overrides };
}

function dockerApiReturning(inspected: unknown) {
  return { getImage: vi.fn(() => ({ inspect: vi.fn(async () => inspected), remove: vi.fn() })) };
}

function createHarness(overrides: Record<string, unknown> = {}) {
  const { securityConfiguration: configurationOverrides, ...dependencyOverrides } = overrides as {
    securityConfiguration?: Record<string, unknown>;
  };
  const securityConfiguration = {
    enabled: true,
    scanner: 'trivy',
    signature: { verify: false },
    sbom: { enabled: false, formats: ['spdx-json'] },
    ...configurationOverrides,
  };
  const mocks = {
    verifyImageSignature: vi.fn().mockResolvedValue({ status: 'verified', signatures: 1 }),
    scanImageForVulnerabilities: vi.fn().mockResolvedValue(scanResult('passed')),
    generateImageSbom: vi.fn().mockResolvedValue({ status: 'generated', formats: ['spdx-json'] }),
    emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
    getContainer: vi.fn(() => undefined),
    updateContainer: vi.fn(),
    cacheSecurityState: vi.fn(),
    fullName: vi.fn((container: { name: string }) => `docker.local/${container.name}`),
    recordSecurityAudit: vi.fn(),
  };
  const gate = new SecurityGate({
    getSecurityConfiguration: vi.fn(() => securityConfiguration),
    ...mocks,
    ...dependencyOverrides,
  } as never);
  return { gate, securityConfiguration, ...mocks };
}

describe('persistSecurityState', () => {
  const stored = {
    scan: 'scan',
    updateScan: 'update-scan',
    signature: 'signature',
    updateSignature: 'update-signature',
    sbom: 'sbom',
    updateSbom: 'update-sbom',
  };

  test.each([
    ['current', 'scan', 'scan'],
    ['current', 'signature', 'signature'],
    ['current', 'sbom', 'sbom'],
    ['update', 'scan', 'updateScan'],
    ['update', 'signature', 'updateSignature'],
    ['update', 'sbom', 'updateSbom'],
  ])('a %s-slot %s patch replaces only %s', async (slot, field, key) => {
    const harness = createHarness({
      getContainer: vi.fn(() => createContainer({ security: { ...stored } })),
    });

    await harness.gate.persistSecurityState(
      createContainer(),
      { slot, [field]: 'patched' } as never,
      createLog(),
    );

    expect(harness.updateContainer).toHaveBeenCalledWith(
      expect.objectContaining({ security: { ...stored, [key]: 'patched' } }),
    );
  });

  test('a patch that names a field with undefined clears it', async () => {
    const harness = createHarness({
      getContainer: vi.fn(() => createContainer({ security: { ...stored } })),
    });

    await harness.gate.persistSecurityState(
      createContainer(),
      { slot: 'update', signature: undefined },
      createLog(),
    );

    const persisted = harness.updateContainer.mock.calls[0][0];
    expect(persisted.security.updateSignature).toBeUndefined();
    expect(persisted.security.updateScan).toBe('update-scan');
  });
});

describe('failures and the gate override', () => {
  test('createSecurityFailure names the gate as its source', () => {
    const error = createHarness().gate.createSecurityFailure('security-scan-failed', 'nope');

    expect(error).toMatchObject({
      code: 'security-scan-failed',
      message: 'nope',
      source: 'SecurityGate',
    });
  });

  test('an off label that cannot be attributed is ignored without a logger', async () => {
    const container = createContainer({ labels: { [SECURITY_GATE_LABEL]: 'off' } });
    const unreadable = createHarness({ readRunningImageLabels: vi.fn(async () => undefined) });
    const fromImage = createHarness({
      readRunningImageLabels: vi.fn(async () => ({ [SECURITY_GATE_LABEL]: 'off' })),
    });
    const unattributable = createHarness({
      readRunningImageLabels: vi.fn(async () => {
        throw new Error('inspect failed');
      }),
    });
    const operator = createHarness({ readRunningImageLabels: vi.fn(async () => ({})) });

    await expect(unreadable.gate.resolveGateModeOverride(container)).resolves.toBeUndefined();
    await expect(fromImage.gate.resolveGateModeOverride(container)).resolves.toBeUndefined();
    await expect(unattributable.gate.resolveGateModeOverride(container)).resolves.toBeUndefined();
    await expect(operator.gate.resolveGateModeOverride(container)).resolves.toBe('off');
  });

  test('the disabled-gate audit text copes with a configuration that has no gate section', () => {
    const { gate, securityConfiguration } = createHarness();

    expect(gate.getGateDisabledAuditDetails(undefined, securityConfiguration as never)).toBe(
      'Security scan skipped because the effective security gate mode is off',
    );
    expect(
      gate.getGateDisabledAuditDetails(undefined, {
        ...securityConfiguration,
        gate: { mode: 'off' },
      } as never),
    ).toBe('Security scan skipped because DD_SECURITY_GATE_MODE=off is configured globally');
    expect(gate.getGateDisabledAuditDetails('off', securityConfiguration as never)).toBe(
      'Security scan skipped because dd.security.gate=off is set on the container',
    );
  });
});

describe('cosign decision', () => {
  const policy = () => ({
    identityRegexp: '',
    issuerRegexp: '',
    unconfigured: 'verify',
    keysDir: '',
  });

  function createCosignHarness(cosign: Record<string, unknown> | undefined) {
    const resolveCosignPolicy = vi.fn().mockResolvedValue({ action: 'verify', warnings: [] });
    const harness = createHarness({
      securityConfiguration: { signature: { verify: true, ...(cosign ? { cosign } : {}) } },
      resolveCosignPolicy,
      getCosignTrustPolicyConfiguration: policy,
    });
    return { ...harness, resolveCosignPolicy };
  }

  test('passes empty global trust material when none is configured', async () => {
    const harness = createCosignHarness(undefined);

    await harness.gate.resolveCosignDecision(createContainer(), harness.securityConfiguration);

    expect(harness.resolveCosignPolicy.mock.calls[0][0].global).toEqual({
      key: '',
      identity: '',
      issuer: '',
    });
  });

  test('passes the configured global trust material through', async () => {
    const harness = createCosignHarness({
      key: '/keys/cosign.pub',
      identity: 'ci@acme.example',
      issuer: 'https://issuer.acme.example',
    });

    await harness.gate.resolveCosignDecision(createContainer(), harness.securityConfiguration);

    expect(harness.resolveCosignPolicy.mock.calls[0][0].global).toEqual({
      key: '/keys/cosign.pub',
      identity: 'ci@acme.example',
      issuer: 'https://issuer.acme.example',
    });
  });

  test('a resolver that throws becomes an error decision with no warnings', async () => {
    const harness = createCosignHarness(undefined);
    harness.resolveCosignPolicy.mockRejectedValueOnce(new Error('boom'));

    await expect(
      harness.gate.resolveCosignDecision(createContainer(), harness.securityConfiguration),
    ).resolves.toEqual({ action: 'error', error: 'boom', warnings: [] });
  });

  test('an error decision records a keyless error signature', async () => {
    const harness = createCosignHarness(undefined);
    harness.resolveCosignPolicy.mockResolvedValueOnce({
      action: 'error',
      error: 'bad key path',
      warnings: [],
    });

    await expect(
      harness.gate.maybeVerifyImageSignatureForUpdate(
        createContext(),
        createContainer(),
        createLog(),
        harness.securityConfiguration,
      ),
    ).rejects.toMatchObject({ code: 'security-signature-failed' });

    expect(harness.updateContainer.mock.calls[0][0].security.updateSignature).toEqual({
      verifier: 'cosign',
      image: 'ghcr.io/acme/web:2.0.0',
      verifiedAt: expect.any(String),
      status: 'error',
      keyless: true,
      signatures: 0,
      error: 'bad key path',
    });
  });
});

describe('reading the candidate image digest and platform', () => {
  test('resolveImageDigest returns the digest after the at sign', async () => {
    const { gate } = createHarness();

    await expect(
      gate.resolveImageDigest(
        'repo:1',
        dockerApiReturning({ RepoDigests: ['repo@sha256:abc', 'repo@sha256:def'] }),
      ),
    ).resolves.toBe('sha256:abc');
  });

  test.each([
    ['no inspect result', undefined],
    ['no RepoDigests', {}],
    ['empty RepoDigests', { RepoDigests: [] }],
  ])('resolveImageDigest is undefined with %s', async (_label, inspected) => {
    const { gate } = createHarness();

    await expect(gate.resolveImageDigest('repo:1', dockerApiReturning(inspected))).resolves.toBe(
      undefined,
    );
    await expect(gate.resolveImageDigest('repo:1', undefined)).resolves.toBeUndefined();
  });

  test('inspect failures read as no inspect result', async () => {
    const { gate } = createHarness();
    const dockerApi = {
      getImage: vi.fn(() => ({
        inspect: vi.fn(async () => {
          throw new Error('gone');
        }),
        remove: vi.fn(),
      })),
    };

    await expect(gate.inspectImage('repo:1', dockerApi)).resolves.toBeUndefined();
    await expect(gate.inspectImage('repo:1', undefined)).resolves.toBeUndefined();
  });

  test('scans without a platform and says so when the daemon reports none', async () => {
    const harness = createHarness();
    const log = createLog();

    await harness.gate.scanImageForUpdate(
      createContext({ dockerApi: dockerApiReturning({}) }),
      createContainer(),
      log,
    );

    expect(log.debug).toHaveBeenCalledTimes(1);
    expect(log.debug).toHaveBeenCalledWith(
      'Target daemon reported no platform for ghcr.io/acme/web:2.0.0; scanning without a platform',
    );
    expect(harness.scanImageForVulnerabilities.mock.calls[0][0]).not.toHaveProperty('platform');
  });

  test('stays quiet about the platform when there is no daemon or one was reported', async () => {
    const harness = createHarness();
    const log = createLog();

    await harness.gate.scanImageForUpdate(createContext(), createContainer(), log);
    await harness.gate.scanImageForUpdate(
      createContext({
        dockerApi: dockerApiReturning({ Os: 'linux', Architecture: 'arm64', Variant: 'v7' }),
      }),
      createContainer(),
      log,
    );

    expect(log.debug).not.toHaveBeenCalled();
    expect(harness.scanImageForVulnerabilities.mock.calls[1][0].platform).toBe('linux/arm64/v7');
  });

  test('falls back to a direct scan when the image has no repo digest to dedupe on', async () => {
    const scanImageWithDedup = vi.fn();
    const harness = createHarness({ scanImageWithDedup });

    const result = await harness.gate.scanImageForUpdate(
      createContext({ dockerApi: dockerApiReturning({ Os: 'linux', Architecture: 'amd64' }) }),
      createContainer(),
      createLog(),
    );

    expect(scanImageWithDedup).not.toHaveBeenCalled();
    expect(harness.scanImageForVulnerabilities).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('passed');
  });

  test('dedupes on the repo digest when there is one', async () => {
    const scanImageWithDedup = vi
      .fn()
      .mockResolvedValue({ scanResult: scanResult('passed'), fromCache: false });
    const harness = createHarness({ scanImageWithDedup });

    await harness.gate.scanImageForUpdate(
      createContext({
        dockerApi: dockerApiReturning({
          Os: 'linux',
          Architecture: 'amd64',
          RepoDigests: ['ghcr.io/acme/web@sha256:abc'],
        }),
      }),
      createContainer(),
      createLog(),
    );

    expect(scanImageWithDedup.mock.calls[0][0]).toMatchObject({
      digest: 'sha256:abc',
      platform: 'linux/amd64',
      retryTransient: true,
    });
    expect(harness.scanImageForVulnerabilities).not.toHaveBeenCalled();
  });

  test.each([
    ['sha256:abc', { RepoDigests: ['ghcr.io/acme/web@sha256:abc'] }],
    [undefined, {}],
    [undefined, { RepoDigests: [] }],
  ])('the SBOM subject digest is %s for %j', async (digest, inspected) => {
    const generated = { status: 'generated', formats: ['spdx-json'] };
    const offloadSbom = vi.fn(async (sbom: unknown) => sbom);
    const harness = createHarness({
      offloadSbom,
      generateImageSbom: vi.fn().mockResolvedValue(generated),
      securityConfiguration: { sbom: { enabled: true, formats: ['spdx-json'] } },
    });

    await harness.gate.maybeGenerateSbomForUpdate(
      createContext({ dockerApi: dockerApiReturning(inspected) }),
      createContainer(),
      createLog(),
      harness.securityConfiguration as never,
    );

    expect(offloadSbom).toHaveBeenCalledWith(generated, digest);
  });
});

describe('getCurrentImageReference', () => {
  const { gate } = createHarness();

  test('builds a reference only from a registry url, a name and a tag', () => {
    expect(gate.getCurrentImageReference(createScannedContainer() as never)).toBe(CURRENT_IMAGE);
    expect(gate.getCurrentImageReference(createContainer() as never)).toBeUndefined();
    expect(
      gate.getCurrentImageReference(
        createContainer({ image: { name: 'acme/web', tag: { value: '1.0.0' } } }) as never,
      ),
    ).toBeUndefined();
    expect(
      gate.getCurrentImageReference(
        createContainer({
          image: { registry: { url: 'https://ghcr.io/v2' }, name: 'acme/web' },
        }) as never,
      ),
    ).toBeUndefined();
    expect(
      gate.getCurrentImageReference(
        createContainer({
          image: { registry: { url: 'https://ghcr.io/v2' }, tag: { value: '1.0.0' } },
        }) as never,
      ),
    ).toBeUndefined();
  });
});

describe('applyRelativeGate', () => {
  const noWorse = { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 };
  const relativeConfig = (gate: Record<string, unknown> | undefined) => ({ gate }) as never;

  test.each([
    ['no gate section', undefined],
    ['allowNoWorse off', { mode: 'on', allowNoWorse: false }],
    ['allowNoWorse missing', { mode: 'on' }],
  ])('a blocked candidate stays blocked with %s even when it is no worse', (_label, gateConfig) => {
    const { gate } = createHarness();
    const blocked = scanResult('blocked', noWorse);

    const result = gate.applyRelativeGate(
      createScannedContainer() as never,
      blocked as never,
      relativeConfig(gateConfig),
    );

    expect(result).toBe(blocked);
    expect(result.status).toBe('blocked');
  });

  test.each([
    ['an errored scan', 'error'],
    ['a passed scan', 'passed'],
  ])('%s is never rewritten by the relative gate', (_label, status) => {
    const { gate } = createHarness();
    const original = scanResult(status, noWorse);

    const result = gate.applyRelativeGate(
      createScannedContainer() as never,
      original as never,
      relativeConfig({ mode: 'on', allowNoWorse: true }),
    );

    expect(result).toBe(original);
  });

  const allowNoWorse = relativeConfig({ mode: 'on', allowNoWorse: true });

  test('a blocked candidate no worse than a good current scan passes', () => {
    const { gate } = createHarness();

    const result = gate.applyRelativeGate(
      createScannedContainer() as never,
      scanResult('blocked', noWorse) as never,
      allowNoWorse,
    );

    expect(result).toMatchObject({
      status: 'passed',
      relativeGate: { decision: 'passed', reason: 'no-worse-than-current' },
    });
  });

  test('a current scan that itself errored is not a baseline', () => {
    const { gate } = createHarness();
    const errored = createScannedContainer({
      status: 'error',
      summary: { critical: 9, high: 9, medium: 9, low: 9, unknown: 9 },
    });

    const result = gate.applyRelativeGate(
      errored as never,
      scanResult('blocked', noWorse) as never,
      allowNoWorse,
    );

    expect(result.status).toBe('blocked');
    expect(result.relativeGate).toEqual({
      decision: 'blocked',
      reason: 'current-scan-unavailable',
    });
  });

  test('a current scan of a different digest than the running one is not a baseline', () => {
    const { gate } = createHarness();

    const result = gate.applyRelativeGate(
      createScannedContainer({ imageDigest: 'sha256:other' }) as never,
      scanResult('blocked', noWorse) as never,
      allowNoWorse,
    );

    expect(result.status).toBe('blocked');
    expect(result.relativeGate?.reason).toBe('current-scan-unavailable');
  });

  test('an unknown running digest does not invalidate the baseline', () => {
    const { gate } = createHarness();

    const result = gate.applyRelativeGate(
      createScannedContainer({}, { digest: undefined }) as never,
      scanResult('blocked', noWorse) as never,
      allowNoWorse,
    );

    expect(result.status).toBe('passed');
  });

  test('a running digest that is missing from the image object is also unknown', () => {
    const { gate } = createHarness();
    const noDigest = createScannedContainer();
    delete (noDigest.image as Record<string, unknown>).digest;

    const result = gate.applyRelativeGate(
      noDigest as never,
      scanResult('blocked', noWorse) as never,
      allowNoWorse,
    );

    expect(result.status).toBe('passed');
  });

  test('a container with no image or no security state has no baseline and does not throw', () => {
    const { gate } = createHarness();

    for (const container of [
      createContainer(),
      createContainer({ security: {} }),
      createContainer({ security: { scan: undefined } }),
      createScannedContainer({}, { name: '' }),
    ]) {
      const result = gate.applyRelativeGate(
        container as never,
        scanResult('blocked', noWorse) as never,
        allowNoWorse,
      );
      expect(result.status).toBe('blocked');
      expect(result.relativeGate?.reason).toBe('current-scan-unavailable');
    }
  });

  test('the persisted container is preferred, and the passed one is the fallback', () => {
    const persistedWithoutSecurity = createHarness({
      getContainer: vi.fn(() => createContainer()),
    });
    const persistedWithoutScan = createHarness({
      getContainer: vi.fn(() => createContainer({ security: {} })),
    });

    for (const { gate } of [persistedWithoutSecurity, persistedWithoutScan]) {
      const result = gate.applyRelativeGate(
        createScannedContainer() as never,
        scanResult('blocked', noWorse) as never,
        allowNoWorse,
      );
      expect(result.status).toBe('passed');
    }
  });

  test('an added LOW or UNKNOWN finding does not fail a CRITICAL,HIGH relative gate', () => {
    const { gate } = createHarness();

    const result = gate.applyRelativeGate(
      createScannedContainer() as never,
      scanResult('blocked', { ...noWorse, low: 4, unknown: 2 }) as never,
      allowNoWorse,
    );

    expect(result.status).toBe('passed');
    expect(result.relativeGate).toMatchObject({ decision: 'passed' });
  });

  test('an added MEDIUM finding fails a gate that blocks on MEDIUM', () => {
    const { gate } = createHarness();

    const result = gate.applyRelativeGate(
      createScannedContainer() as never,
      scanResult(
        'blocked',
        { ...noWorse, medium: 1 },
        {
          blockSeverities: ['CRITICAL', 'HIGH', 'MEDIUM'],
        },
      ) as never,
      allowNoWorse,
    );

    expect(result.status).toBe('blocked');
    expect(result.relativeGate).toMatchObject({ reason: 'candidate-worse' });
  });

  test('a worse candidate stays blocked and reports the baseline', () => {
    const { gate } = createHarness();

    const result = gate.applyRelativeGate(
      createScannedContainer() as never,
      scanResult('blocked', { ...noWorse, critical: 3 }) as never,
      allowNoWorse,
    );

    expect(result.status).toBe('blocked');
    expect(result.relativeGate).toMatchObject({ decision: 'blocked', reason: 'candidate-worse' });
  });
});

describe('alerts and failure handling', () => {
  test.each([
    ['critical only', { ...ZERO, critical: 1 }, 1],
    ['high only', { ...ZERO, high: 1 }, 1],
    ['neither', { ...ZERO, medium: 4 }, 0],
  ])('high severity alert for %s', async (_label, summary, emitted) => {
    const harness = createHarness();

    harness.gate.maybeEmitHighSeverityAlert(
      createContainer() as never,
      scanResult('passed', summary) as never,
      'details',
    );

    expect(harness.emitSecurityAlert).toHaveBeenCalledTimes(emitted);
  });

  test('a non-pipeline error carrying a security code is not audited as a security failure', async () => {
    const signatureFailure = Object.assign(new Error('cosign exploded'), {
      code: 'security-signature-failed',
    });
    const scanFailure = Object.assign(new Error('scanner exploded'), {
      code: 'security-scan-failed',
    });
    const harness = createHarness({
      securityConfiguration: { signature: { verify: true } },
      verifyImageSignature: vi.fn().mockRejectedValue(signatureFailure),
      scanImageForVulnerabilities: vi.fn().mockRejectedValue(scanFailure),
      resolveCosignPolicy: vi.fn().mockResolvedValue({ action: 'verify', warnings: [] }),
      getCosignTrustPolicyConfiguration: () => ({}),
    });

    await expect(
      harness.gate.verifySignaturePreUpdate(
        createContext(),
        createContainer() as never,
        createLog(),
      ),
    ).rejects.toBe(signatureFailure);
    await expect(
      harness.gate.scanAndGatePostPull(createContext(), createContainer() as never, createLog()),
    ).rejects.toBe(scanFailure);

    expect(harness.recordSecurityAudit).not.toHaveBeenCalled();
  });

  test('the warn availability policy lets an unavailable scanner through but not a blocked image', async () => {
    const blocked = createHarness({
      securityConfiguration: { availabilityPolicy: 'warn' },
      scanImageForVulnerabilities: vi
        .fn()
        .mockResolvedValue(scanResult('blocked', { ...ZERO, critical: 2 })),
    });

    await expect(
      blocked.gate.scanAndGatePostPull(createContext(), createContainer() as never, createLog()),
    ).rejects.toMatchObject({ code: 'security-scan-blocked' });
    expect(blocked.recordSecurityAudit).toHaveBeenCalledWith(
      'security-scan-blocked',
      expect.anything(),
      'error',
      expect.stringContaining('2 vulnerabilities matched block severities'),
    );

    const passed = createHarness({ securityConfiguration: { availabilityPolicy: 'warn' } });
    await passed.gate.scanAndGatePostPull(createContext(), createContainer() as never, createLog());
    expect(passed.recordSecurityAudit).toHaveBeenCalledWith(
      'security-scan-passed',
      expect.anything(),
      'success',
      expect.stringContaining('Security scan passed'),
    );
  });

  test('pruning a blocked image without a prune dependency does not log a prune failure', async () => {
    const harness = createHarness({
      securityConfiguration: { prune: { onBlock: true } },
      scanImageForVulnerabilities: vi
        .fn()
        .mockResolvedValue(scanResult('blocked', { ...ZERO, high: 1 })),
    });
    const log = createLog();

    await expect(
      harness.gate.scanAndGatePostPull(createContext(), createContainer() as never, log),
    ).rejects.toMatchObject({ code: 'security-scan-blocked' });

    expect(log.warn).not.toHaveBeenCalled();
  });
});
