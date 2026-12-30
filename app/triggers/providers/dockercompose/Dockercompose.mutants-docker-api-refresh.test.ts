import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { getState } from '../../../registry/index.js';
import * as updateOperationStore from '../../../store/update-operation.js';
import Docker from '../docker/Docker.js';
import Dockercompose from './Dockercompose.js';
import {
  makeContainer,
  makeDockerContainerHandle,
  setupDockercomposeTestContext,
} from './Dockercompose.test.helpers.js';

vi.mock('../../../registry', () => ({
  getState: vi.fn(),
}));

vi.mock('../../../event/index.js', () => ({
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
  emitSecurityAlert: vi.fn().mockResolvedValue(undefined),
  emitSelfUpdateStarting: vi.fn(),
}));

vi.mock('../../../model/container.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fullName: vi.fn((c) => `test_${c.name}`),
  };
});

vi.mock('../../../store/backup', () => ({
  insertBackup: vi.fn(),
  pruneOldBackups: vi.fn(),
  getBackupsByName: vi.fn().mockReturnValue([]),
  getBackupsForContainer: vi.fn().mockReturnValue([]),
}));

// Modules used by the shared lifecycle (inherited from Docker trigger)
vi.mock('../../../configuration/index.js', async () => {
  const actual = await vi.importActual('../../../configuration/index.js');
  return { ...actual, getSecurityConfiguration: vi.fn().mockReturnValue({ enabled: false }) };
});
vi.mock('../../../store/audit.js', () => ({ insertAudit: vi.fn() }));
vi.mock('../../../prometheus/audit.js', () => ({ getAuditCounter: vi.fn().mockReturnValue(null) }));
vi.mock('../../../security/scan.js', () => ({
  scanImageForVulnerabilities: vi.fn(),
  verifyImageSignature: vi.fn(),
  generateImageSbom: vi.fn(),
  clearDigestScanCache: vi.fn(),
  getDigestScanCacheSize: vi.fn().mockReturnValue(0),
  updateDigestScanCache: vi.fn(),
  scanImageWithDedup: vi.fn(),
}));
vi.mock('../../../store/container.js', () => ({
  getContainer: vi.fn(),
  getContainers: vi.fn().mockReturnValue([]),
  updateContainer: vi.fn(),
  cacheSecurityState: vi.fn(),
}));
vi.mock('../../hooks/HookRunner.js', () => ({ runHook: vi.fn() }));
vi.mock('../docker/HealthMonitor.js', () => ({ startHealthMonitor: vi.fn() }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    watch: vi.fn(),
  };
});

vi.mock('../../../util/sleep.js', () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    default: {
      ...actual.default,
      access: vi.fn().mockResolvedValue(undefined),
      copyFile: vi.fn().mockResolvedValue(undefined),
      readFile: vi.fn().mockResolvedValue(Buffer.from('')),
      writeFile: vi.fn().mockResolvedValue(undefined),
      rename: vi.fn().mockResolvedValue(undefined),
      unlink: vi.fn().mockResolvedValue(undefined),
      stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now() }),
    },
    access: vi.fn().mockResolvedValue(undefined),
    copyFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now() }),
  };
});

describe('Dockercompose mutation hardening: Docker Engine API refresh', () => {
  let trigger;
  let mockLog;
  let mockDockerApi;

  beforeEach(() => {
    ({ trigger, mockLog, mockDockerApi } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    fs.access.mockResolvedValue(undefined);
    fs.readFile.mockResolvedValue(Buffer.from(''));
    fs.stat.mockResolvedValue({ mtimeMs: Date.now() });
    trigger.configuration.file = undefined;
    vi.spyOn(trigger.getSecurityGate().securityConfig, 'getSecurityConfiguration').mockReturnValue({
      enabled: false,
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('architecture helpers', () => {
    test.each([
      ['amd64', 'amd64'],
      ['x86_64', 'amd64'],
      ['x64', 'amd64'],
      ['AMD64', 'amd64'],
      ['aarch64', 'arm64'],
      ['arm64', 'arm64'],
      ['arm', 'arm'],
      ['armv6', 'arm'],
      ['armv7', 'arm'],
      ['armhf', 'arm'],
      ['386', '386'],
      ['i386', '386'],
      ['i686', '386'],
      ['ia32', '386'],
      ['ppc64le', 'ppc64le'],
      ['ppc64', 'ppc64'],
      ['s390x', 's390x'],
      ['riscv64', 'riscv64'],
      ['mips', undefined],
    ])('normalizes %s to %s', (architecture, expected) => {
      expect((Dockercompose as any).normalizeDockerArchitecture(architecture)).toBe(expected);
    });

    describe('getDockerDaemonArchitecture', () => {
      const daemonArchitecture = (dockerApi) =>
        (Dockercompose as any).getDockerDaemonArchitecture(dockerApi);

      test('is unknown when the api cannot report info', async () => {
        await expect(daemonArchitecture({})).resolves.toBeUndefined();
      });

      test('trims the reported architecture', async () => {
        await expect(
          daemonArchitecture({ info: async () => ({ Architecture: '  x86_64  ' }) }),
        ).resolves.toBe('x86_64');
      });

      test.each([[{ Architecture: '   ' }], [{ Architecture: 5 }], [{}], [undefined]])(
        'is unknown for the info %j',
        async (info) => {
          await expect(daemonArchitecture({ info: async () => info })).resolves.toBeUndefined();
        },
      );

      test('is unknown when info fails', async () => {
        await expect(
          daemonArchitecture({
            info: async () => {
              throw new Error('daemon gone');
            },
          }),
        ).resolves.toBeUndefined();
      });
    });

    describe('verifyPulledImageCompatibility', () => {
      const api = (imageInspect, daemonArchitecture = 'x86_64') => ({
        getImage: () => ({ inspect: async () => imageInspect }),
        info: async () => ({ Architecture: daemonArchitecture }),
      });
      const verify = (dockerApi, options?) =>
        trigger.verifyPulledImageCompatibility(dockerApi, 'nginx:1.1.0', mockLog, options);

      test('accepts a matching architecture and says so', async () => {
        await expect(verify(api({ Architecture: 'amd64' }))).resolves.toBeUndefined();
        expect(mockLog.info).toHaveBeenCalledWith(
          'Image nginx:1.1.0 architecture "amd64" is compatible with Docker daemon "x86_64"',
        );
      });

      test('refuses a mismatching architecture and leaves the running container alone', async () => {
        await expect(verify(api({ Architecture: 'arm64' }))).rejects.toThrow(
          'Cannot update to nginx:1.1.0: image architecture "arm64" is not compatible with Docker daemon architecture "x86_64". The running container has been left untouched.',
        );
      });

      test.each([
        ['an unknown image architecture', api({ Architecture: 'mips' })],
        ['an unknown daemon architecture', api({ Architecture: 'amd64' }, 'mips')],
        ['two unknown architectures', api({ Architecture: 'mips' }, 'sparc')],
        ['an image without an architecture', api({})],
        ['an inspect that returns nothing', api(undefined)],
        ['a daemon that reports no architecture', api({ Architecture: 'amd64' }, '  ')],
        ['an api without getImage', {}],
      ])('lets %s through', async (_name, dockerApi) => {
        await expect(verify(dockerApi)).resolves.toBeUndefined();
      });

      test('lets a failed inspect through unless the image has to be local', async () => {
        const failing = {
          getImage: () => ({
            inspect: async () => {
              throw new Error('No such image');
            },
          }),
        };
        await expect(verify(failing)).resolves.toBeUndefined();
        await expect(verify(failing, { requireLocalImage: false })).resolves.toBeUndefined();
        await expect(verify(failing, { requireLocalImage: true })).rejects.toThrow(
          'Cannot recreate from nginx:1.1.0: the image is not available locally and this operation does not pull it (No such image). The running container has been left untouched.',
        );
      });
    });
  });

  describe('createContainer', () => {
    const endpoints = (names, overrides = {}) =>
      Object.fromEntries(
        names.map((name) => [name, { Aliases: [name], ...(overrides[name] ?? {}) }]),
      );
    const spec = (endpointsConfig) => ({
      name: 'web',
      Image: 'nginx:1.1.0',
      NetworkingConfig: { EndpointsConfig: endpointsConfig },
    });
    let connect;

    beforeEach(() => {
      connect = vi.fn().mockResolvedValue(undefined);
      mockDockerApi.getNetwork.mockReturnValue({ connect });
      mockDockerApi.createContainer.mockResolvedValue({ id: 'new' });
    });

    test('creates with the payload as given for zero or one network', async () => {
      const primarySpy = vi.spyOn(trigger.runtimeConfigManager, 'getPrimaryNetworkName');
      for (const payload of [spec({}), spec(endpoints(['net1'])), { name: 'web' }]) {
        mockDockerApi.createContainer.mockClear();
        await trigger.createContainer(mockDockerApi, payload, 'web', mockLog);
        expect(mockDockerApi.createContainer).toHaveBeenCalledWith(payload);
      }
      expect(primarySpy).not.toHaveBeenCalled();
      expect(mockDockerApi.getNetwork).not.toHaveBeenCalled();
      expect(mockLog.info).toHaveBeenCalledWith('Create container web');
      expect(mockLog.info).toHaveBeenCalledWith(
        'Container web recreated on new image with success',
      );
    });

    test('creates on the primary network only, then connects the others with their own config', async () => {
      const config = endpoints(['net1', 'net2', 'net3']);
      vi.spyOn(trigger.runtimeConfigManager, 'getPrimaryNetworkName').mockReturnValue('net2');

      await trigger.createContainer(mockDockerApi, spec(config), 'web', mockLog);

      expect(mockDockerApi.createContainer).toHaveBeenCalledWith({
        name: 'web',
        Image: 'nginx:1.1.0',
        NetworkingConfig: { EndpointsConfig: { net2: config.net2 } },
      });
      expect(mockDockerApi.getNetwork.mock.calls.map(([name]) => name)).toEqual(['net1', 'net3']);
      expect(connect.mock.calls).toEqual([
        [{ Container: 'web', EndpointConfig: config.net1 }],
        [{ Container: 'web', EndpointConfig: config.net3 }],
      ]);
      expect(mockLog.info).toHaveBeenCalledWith('Connect container web to network net1');
      expect(mockLog.info).toHaveBeenCalledWith(
        'Container web connected to network net1 with success',
      );
    });

    test('creates every endpoint at once when any secondary pins a MAC address', async () => {
      const config = endpoints(['net1', 'net2', 'net3'], {
        net3: { MacAddress: '02:42:ac:11:00:02' },
      });
      vi.spyOn(trigger.runtimeConfigManager, 'getPrimaryNetworkName').mockReturnValue('net1');
      const payload = spec(config);

      await trigger.createContainer(mockDockerApi, payload, 'web', mockLog);

      expect(mockDockerApi.createContainer).toHaveBeenCalledWith(payload);
      expect(connect).not.toHaveBeenCalled();
    });

    test('tolerates a secondary endpoint without any config', async () => {
      const config = { net1: { Aliases: ['a'] }, net2: null };
      vi.spyOn(trigger.runtimeConfigManager, 'getPrimaryNetworkName').mockReturnValue('net1');

      await trigger.createContainer(mockDockerApi, spec(config), 'web', mockLog);

      expect(mockDockerApi.createContainer).toHaveBeenCalledWith(
        expect.objectContaining({ NetworkingConfig: { EndpointsConfig: { net1: config.net1 } } }),
      );
      expect(connect).toHaveBeenCalledWith({ Container: 'web', EndpointConfig: null });
    });

    test('logs and rethrows a create failure', async () => {
      const failure = new Error('name conflict');
      mockDockerApi.createContainer.mockRejectedValue(failure);

      await expect(trigger.createContainer(mockDockerApi, spec({}), 'web', mockLog)).rejects.toBe(
        failure,
      );

      expect(mockLog.warn).toHaveBeenCalledWith(
        'Error when creating container web (name conflict)',
      );
    });
  });

  describe('rollback helpers', () => {
    test('attaches the rollback outcome to object errors and ignores anything else', () => {
      const outcome = { status: 'rolled-back' };
      const error: any = new Error('x');
      (Dockercompose as any).attachComposeRollbackOutcome(error, outcome);
      expect(error.composeRollbackOutcome).toBe(outcome);

      expect(() =>
        (Dockercompose as any).attachComposeRollbackOutcome('text', outcome),
      ).not.toThrow();
      expect(() =>
        (Dockercompose as any).attachComposeRollbackOutcome(null, outcome),
      ).not.toThrow();
      expect(() =>
        (Dockercompose as any).attachComposeRollbackOutcome(undefined, outcome),
      ).not.toThrow();
    });

    describe('attemptRollbackRestoreOldContainer', () => {
      const container = { name: 'web' };
      const rollback = (updateError = new Error('create failed')) =>
        trigger.attemptRollbackRestoreOldContainer(
          mockDockerApi,
          { Id: 'old' },
          'nginx:1.0.0',
          container,
          mockLog,
          updateError,
          { net1: '02:42:ac:11:00:02' },
        );

      test('restores the original container and reports a clean rollback', async () => {
        const recreateSpy = vi
          .spyOn(Docker.prototype, 'recreateContainer')
          .mockResolvedValue(undefined as never);

        await expect(rollback()).resolves.toEqual({
          status: 'rolled-back',
          phase: 'rolled-back',
          rollbackReason: 'compose_runtime_refresh_failed',
          lastError: 'create failed',
        });

        expect(recreateSpy).toHaveBeenCalledWith(
          mockDockerApi,
          { Id: 'old' },
          'nginx:1.0.0',
          container,
          mockLog,
          { net1: '02:42:ac:11:00:02' },
          undefined,
          undefined,
          undefined,
        );
        expect(mockLog.warn).toHaveBeenCalledWith(
          'Recreate failed for web; attempting to restore the original container from captured spec',
        );
        expect(mockLog.info).toHaveBeenCalledWith(
          'Original container web restored successfully after failed update',
        );
      });

      test('reports a failed rollback, cleans up the orphan and says manual repair may be needed', async () => {
        vi.spyOn(Docker.prototype, 'recreateContainer').mockRejectedValue(new Error('daemon down'));
        const cleanupSpy = vi
          .spyOn(trigger, 'cleanupFailedReplacementCandidate')
          .mockResolvedValue();

        await expect(rollback()).resolves.toEqual({
          status: 'rollback-failed',
          phase: 'rollback-failed',
          rollbackReason: 'compose_runtime_refresh_failed',
          lastError: 'create failed',
        });

        expect(cleanupSpy).toHaveBeenCalledWith(undefined, 'web', mockLog);
        expect(mockLog.warn).toHaveBeenCalledWith(
          'Failed to restore original container web after failed update (daemon down). Manual intervention may be required.',
        );
      });
    });

    describe('resolveExplicitEndpointMacAddresses', () => {
      const resolveMacs = (spec) =>
        trigger.resolveExplicitEndpointMacAddresses('/x/c.yml', undefined, 'web', spec, mockLog);

      test.each([
        [undefined],
        [{}],
        [{ NetworkSettings: {} }],
        [{ NetworkSettings: { Networks: {} } }],
      ])('has nothing to pin for the spec %j and does not warn', async (spec) => {
        await expect(resolveMacs(spec)).resolves.toEqual({});
        expect(mockLog.warn).not.toHaveBeenCalled();
      });

      test('reads compose even when the spec carries no config labels', async () => {
        vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
          services: { web: { image: 'nginx' } },
        });
        await expect(resolveMacs({ NetworkSettings: { Networks: { net1: {} } } })).resolves.toEqual(
          {},
        );
        expect(mockLog.warn).not.toHaveBeenCalled();
      });

      test('forwards warnings about unusable mac_address values', async () => {
        vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
          services: { web: { image: 'nginx', mac_address: 'not-a-mac' } },
        });
        await resolveMacs({
          Config: { Labels: { 'com.docker.compose.project': 'stack' } },
          NetworkSettings: { Networks: { stack_default: {} } },
        });
        expect(mockLog.warn).toHaveBeenCalledWith(
          expect.stringContaining('Ignore service web mac_address "not-a-mac"'),
        );
      });

      test('does not block the update when compose cannot be read', async () => {
        vi.spyOn(trigger, 'getComposeFileAsObject').mockRejectedValue(new Error('unreadable'));
        await expect(resolveMacs({ NetworkSettings: { Networks: { net1: {} } } })).resolves.toEqual(
          {},
        );
        expect(mockLog.warn).toHaveBeenCalledWith(
          'Unable to read explicit MAC addresses for web (unreadable)',
        );
      });
    });

    test('requires inspection data with a runtime state', () => {
      const ensure = (spec) => trigger.ensureComposeRuntimeState(spec, '/x/c.yml', 'web');
      expect(() => ensure({ State: { Running: false } })).not.toThrow();
      for (const spec of [undefined, {}, { State: {} }, { State: { Running: 'yes' } }]) {
        expect(() => ensure(spec)).toThrow(
          'Unable to refresh compose service web from /x/c.yml because Docker inspection data is missing runtime state',
        );
      }
    });

    describe('availability policy', () => {
      test.each([
        ['warn', { availabilityPolicy: 'warn' }, true],
        ['block', { availabilityPolicy: 'block' }, false],
        ['an unset policy', {}, false],
        ['no configuration', undefined, false],
      ])('is permissive only for warn (%s)', (_name, configuration, expected) => {
        vi.spyOn(trigger, 'getSecurityGate').mockReturnValue({
          securityConfig: { getSecurityConfiguration: () => configuration },
        });
        expect(trigger.isSecurityAvailabilityPolicyPermissive()).toBe(expected);
      });

      test('is not permissive when the gate carries no security configuration', () => {
        vi.spyOn(trigger, 'getSecurityGate').mockReturnValue({});
        expect(trigger.isSecurityAvailabilityPolicyPermissive()).toBe(false);
        vi.spyOn(trigger, 'getSecurityGate').mockReturnValue({ securityConfig: {} });
        expect(trigger.isSecurityAvailabilityPolicyPermissive()).toBe(false);
      });
    });

    describe('assertReplacementContainerImage', () => {
      const assertImage = (newContainer, expected, preflighted = false) =>
        trigger.assertReplacementContainerImage(
          newContainer,
          expected,
          'nginx:1.1.0',
          { name: 'web' },
          mockLog,
          preflighted,
        );

      test.each([
        ['no expected image id', { inspect: async () => ({ Image: 'sha256:B' }) }, undefined],
        ['no created container', undefined, 'sha256:A'],
        ['a created container that cannot be inspected', {}, 'sha256:A'],
        ['an inspect that returns nothing', { inspect: async () => undefined }, 'sha256:A'],
        ['an inspect without an image', { inspect: async () => ({}) }, 'sha256:A'],
        ['the expected image', { inspect: async () => ({ Image: 'sha256:A' }) }, 'sha256:A'],
      ])('accepts %s', async (_name, newContainer, expected) => {
        await expect(assertImage(newContainer, expected)).resolves.toBeUndefined();
      });

      test('refuses a moved tag under the default block policy', async () => {
        vi.spyOn(trigger, 'isSecurityAvailabilityPolicyPermissive').mockReturnValue(false);
        await expect(
          assertImage({ inspect: async () => ({ Image: 'sha256:B' }) }, 'sha256:A'),
        ).rejects.toThrow(
          'Recreated container web runs image sha256:B but nginx:1.1.0 was pulled as sha256:A; the local tag moved between the pull and the recreate',
        );
      });

      test('keeps an unpreflighted container under the warn policy and describes the audit', async () => {
        vi.spyOn(trigger, 'isSecurityAvailabilityPolicyPermissive').mockReturnValue(true);
        await expect(
          assertImage({ inspect: async () => ({ Image: 'sha256:B' }) }, 'sha256:A'),
        ).resolves.toEqual({
          details:
            'Security scan skipped because the local tag moved between the pull and the recreate: web runs image sha256:B but nginx:1.1.0 was pulled as sha256:A; container kept by DD_SECURITY_AVAILABILITY_POLICY=warn',
        });
        expect(mockLog.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            'Keeping the container because DD_SECURITY_AVAILABILITY_POLICY=warn',
          ),
        );
      });

      test('refuses a preflighted service identity even under the warn policy', async () => {
        vi.spyOn(trigger, 'isSecurityAvailabilityPolicyPermissive').mockReturnValue(true);
        await expect(
          assertImage({ inspect: async () => ({ Image: 'sha256:B' }) }, 'sha256:A', true),
        ).rejects.toThrow('the local tag moved between the pull and the recreate');
      });
    });
  });

  describe('refreshing a compose service', () => {
    const composeFile = '/opt/drydock/test/stack.yml';
    const containerHandle = (image = 'nginx:1.0.0', extra = {}) => ({
      ...makeDockerContainerHandle({ image }),
      ...extra,
    });
    let spies;

    beforeEach(() => {
      trigger.configuration.dryrun = false;
      mockDockerApi.getContainer.mockReturnValue(containerHandle());
      spies = {
        pullImage: vi.spyOn(trigger, 'pullImage').mockResolvedValue(),
        stopContainer: vi.spyOn(trigger, 'stopContainer').mockResolvedValue(),
        removeContainer: vi.spyOn(trigger, 'removeContainer').mockResolvedValue(),
        createContainer: vi.spyOn(trigger, 'createContainer').mockResolvedValue({
          inspect: async () => ({ Image: 'sha256:A', State: { Running: true } }),
        } as any),
        startContainer: vi.spyOn(trigger, 'startContainer').mockResolvedValue(),
        capture: vi.spyOn(trigger, 'capturePulledImageIdentity').mockResolvedValue({
          imageIdentity: undefined,
          unboundWarn: false,
          reason: undefined,
          localImageId: 'sha256:A',
        } as any),
        verify: vi.spyOn(trigger, 'verifyPulledImageCompatibility').mockResolvedValue(),
        registry: vi
          .spyOn(trigger, 'resolveRegistryManager')
          .mockReturnValue(getState().registry.hub as never),
        pullAuth: vi.spyOn(trigger, 'getPullAuthForReference').mockResolvedValue({ auth: 1 }),
        rollback: vi.spyOn(trigger, 'attemptRollbackRestoreOldContainer').mockResolvedValue({
          status: 'rolled-back',
        } as any),
      };
    });

    const refresh = (options = {}, container = makeContainer({ name: 'nginx' })) =>
      trigger.updateContainerWithCompose(composeFile, 'nginx', container, options);

    describe('registry and auth resolution', () => {
      test('uses what the runtime context already carries', async () => {
        await refresh({ runtimeContext: { newImage: 'nginx:1.1.0', auth: { a: 1 } } });
        expect(spies.registry).not.toHaveBeenCalled();
        expect(spies.pullAuth).not.toHaveBeenCalled();
        expect(spies.pullImage.mock.calls[0][1]).toEqual({ a: 1 });
        expect(spies.pullImage.mock.calls[0][2]).toBe('nginx:1.1.0');
      });

      test('resolves the registry with anonymous fallback and fetches pull auth when it is missing', async () => {
        await refresh({ runtimeContext: { newImage: 'nginx:1.1.0' } });
        expect(spies.registry).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
          allowAnonymousFallback: true,
        });
        expect(spies.pullAuth).toHaveBeenCalledTimes(1);
        expect(spies.pullImage.mock.calls[0][1]).toEqual({ auth: 1 });
      });

      test('does not fetch pull auth for a refresh that pulls nothing', async () => {
        await refresh({ skipPull: true, runtimeContext: { newImage: 'nginx:1.1.0' } });
        expect(spies.registry).not.toHaveBeenCalled();
        expect(spies.pullAuth).not.toHaveBeenCalled();
        expect(spies.pullImage).not.toHaveBeenCalled();
        expect(mockLog.debug).toHaveBeenCalledWith(`Skip image pull for nginx from ${composeFile}`);
        expect(spies.verify.mock.calls[0][3]).toEqual({ requireLocalImage: true });
      });

      test('still works out the target image for a skipPull refresh that was not given one', async () => {
        await refresh({ skipPull: true });
        expect(spies.registry).toHaveBeenCalledTimes(1);
        expect(spies.pullAuth).not.toHaveBeenCalled();
        expect(spies.capture.mock.calls[0][1]).toBe('nginx:1.1.0');
      });

      test('requires a local image only when nothing was pulled', async () => {
        await refresh({ runtimeContext: { newImage: 'nginx:1.1.0', auth: {} } });
        expect(spies.verify.mock.calls[0][3]).toEqual({ requireLocalImage: false });
      });
    });

    describe('image identity', () => {
      test('names the caller preferred digest only when one was given', async () => {
        await refresh({
          runtimeContext: { newImage: 'nginx:1.1.0', auth: {}, preferredDigest: 'sha256:d' },
        });
        expect(spies.capture.mock.calls[0][4]).toEqual({ preferredDigest: 'sha256:d' });

        await refresh({ runtimeContext: { newImage: 'nginx:1.1.0', auth: {} } });
        expect(spies.capture.mock.calls[1][4]).toBeUndefined();
      });

      test('publishes a recovered image id, and only when there is one', async () => {
        const sink = vi.fn();
        await refresh({
          runtimeContext: { newImage: 'nginx:1.1.0', auth: {}, onPulledImageIdResolved: sink },
        });
        expect(sink).toHaveBeenCalledWith('sha256:A');

        sink.mockClear();
        spies.capture.mockResolvedValue({ imageIdentity: 'nginx@sha256:d', unboundWarn: false });
        await refresh({
          runtimeContext: { newImage: 'nginx:1.1.0', auth: {}, onPulledImageIdResolved: sink },
        });
        expect(sink).not.toHaveBeenCalled();
      });

      test('does not resolve the identity again when the preflight already did', async () => {
        await refresh({
          runtimeContext: { newImage: 'nginx:1.1.0', auth: {}, pulledImageId: 'sha256:A' },
        });
        await refresh({
          runtimeContext: { newImage: 'nginx:1.1.0', auth: {}, imageIdentity: 'nginx@sha256:d' },
        });
        await refresh({
          runtimeContext: { newImage: 'nginx:1.1.0', auth: {}, securityGateUnboundWarn: true },
        });
        expect(spies.capture).not.toHaveBeenCalled();
      });

      test('creates from the bound digest when there is one', async () => {
        spies.capture.mockResolvedValue({ imageIdentity: 'nginx@sha256:d', unboundWarn: false });
        await refresh({ runtimeContext: { newImage: 'nginx:1.1.0', auth: {} } });
        expect(spies.verify.mock.calls[0][1]).toBe('nginx@sha256:d');
        expect(mockLog.warn).not.toHaveBeenCalledWith(
          expect.stringContaining('Cannot verify which image'),
        );
      });

      test('says so when neither a digest nor a local image id could be resolved', async () => {
        spies.capture.mockResolvedValue({ imageIdentity: undefined, unboundWarn: false });
        await refresh({ runtimeContext: { newImage: 'nginx:1.1.0', auth: {} } });
        expect(mockLog.warn).toHaveBeenCalledWith(
          'Cannot verify which image nginx is recreated from because nginx:1.1.0 was not resolved to a local image ID',
        );
        expect(spies.verify.mock.calls[0][1]).toBe('nginx:1.1.0');
      });

      test('stays quiet when an image id was resolved', async () => {
        await refresh({ runtimeContext: { newImage: 'nginx:1.1.0', auth: {} } });
        expect(mockLog.warn).not.toHaveBeenCalledWith(
          expect.stringContaining('Cannot verify which image'),
        );
      });

      test('names the forced recreate only when one was requested', async () => {
        await refresh({ runtimeContext: { newImage: 'nginx:1.1.0', auth: {} } });
        expect(mockLog.debug).not.toHaveBeenCalledWith(expect.stringContaining('Force recreate'));

        await refresh({
          forceRecreate: true,
          runtimeContext: { newImage: 'nginx:1.1.0', auth: {} },
        });
        expect(mockLog.debug).toHaveBeenCalledWith(
          'Force recreate requested for nginx; Docker Engine API path always recreates containers',
        );
      });

      test('logs the refresh before touching the container', async () => {
        await refresh({ runtimeContext: { newImage: 'nginx:1.1.0', auth: {} } });
        expect(mockLog.info).toHaveBeenCalledWith(
          `Refresh compose service nginx from ${composeFile} using Docker Engine API`,
        );
      });
    });

    describe('moved tag handling', () => {
      beforeEach(() => {
        spies.createContainer.mockResolvedValue({
          inspect: async () => ({ Image: 'sha256:B', State: { Running: true } }),
        } as any);
        vi.spyOn(trigger, 'isSecurityAvailabilityPolicyPermissive').mockReturnValue(true);
        vi.spyOn(trigger, 'recordSecurityAudit').mockImplementation(() => undefined);
      });

      test('keeps an unpreflighted container under warn and records the audit afterwards', async () => {
        await refresh({ runtimeContext: { newImage: 'nginx:1.1.0', auth: {} } });
        expect(trigger.recordSecurityAudit).toHaveBeenCalledWith(
          'security-scan-skipped',
          expect.anything(),
          'error',
          expect.stringContaining('container kept by DD_SECURITY_AVAILABILITY_POLICY=warn'),
        );
        expect(spies.rollback).not.toHaveBeenCalled();
      });

      test.each([
        ['a preflight image id', { pulledImageId: 'sha256:A' }],
        ['a compose-file-once sink', { onPulledImageIdResolved: () => undefined }],
      ])('refuses it under warn for %s and rolls back', async (_name, extra) => {
        const failure: any = await refresh({
          runtimeContext: { newImage: 'nginx:1.1.0', auth: {}, ...extra },
        }).catch((error) => error);

        expect(failure.message).toContain('the local tag moved between the pull and the recreate');
        expect(failure.composeRollbackOutcome).toMatchObject({ status: 'rolled-back' });
        expect(trigger.recordSecurityAudit).not.toHaveBeenCalled();
      });
    });

    const failStartAfterAutoRemove = () => {
      vi.spyOn(trigger, 'waitContainerRemoved').mockResolvedValue(undefined);
      spies.createContainer.mockResolvedValue({} as any);
      vi.spyOn(trigger, 'startContainer').mockRejectedValue(new Error('start failed'));
    };

    test('rolls back to the image the container was running before the update', async () => {
      mockDockerApi.getContainer.mockReturnValue(makeDockerContainerHandle({ autoRemove: true }));
      failStartAfterAutoRemove();

      await expect(
        refresh({ runtimeContext: { newImage: 'nginx:1.1.0', auth: {} } }),
      ).rejects.toThrow('start failed');

      expect(spies.rollback.mock.calls[0][2]).toBe('nginx:1.0.0');
      expect(spies.rollback.mock.calls[0][1].State.Running).toBe(true);
    });

    test('falls back to the new image when the inspected container names none', async () => {
      mockDockerApi.getContainer.mockReturnValue({
        ...makeDockerContainerHandle(),
        inspect: vi.fn().mockResolvedValue({
          Id: 'x',
          Name: '/nginx',
          State: { Running: true },
          HostConfig: { AutoRemove: true },
        }),
      });
      failStartAfterAutoRemove();

      await expect(
        refresh({ runtimeContext: { newImage: 'nginx:1.1.0', auth: {} } }),
      ).rejects.toThrow('start failed');

      expect(spies.rollback.mock.calls[0][2]).toBe('nginx:1.1.0');
    });
  });
});

describe('Dockercompose post-start liveness', () => {
  let trigger;
  let mockLog;
  let mockDockerApi;

  beforeEach(() => {
    ({ trigger, mockLog, mockDockerApi } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    trigger.configuration.dryrun = false;
    trigger.postStartLivenessGraceMs = 2000;
    vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'stopContainer').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'removeContainer').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const candidateInspecting = (inspection: unknown) => ({
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn().mockResolvedValue(inspection),
  });
  const refresh = () =>
    trigger.updateContainerWithCompose(
      '/opt/drydock/test/stack.yml',
      'nginx',
      makeContainer({ name: 'nginx' }),
    );

  test('waits the default grace period', () => {
    expect(new Dockercompose().postStartLivenessGraceMs).toBe(2000);
  });

  test.each([
    [
      'exits',
      { State: { Running: false, ExitCode: 1 } },
      'Container nginx exited within 2000ms of start (status: exited) with exit code 1',
    ],
    [
      'crash-loops',
      { RestartCount: 3, State: { Running: true, Restarting: true, ExitCode: 1 } },
      'Container nginx is restarting repeatedly after start (restart count 3) with exit code 1',
    ],
  ])('restores the old container when the replacement %s', async (_label, inspection, message) => {
    const candidate = candidateInspecting(inspection);
    const createSpy = vi.spyOn(trigger, 'createContainer').mockResolvedValue(candidate as never);
    const previous = makeDockerContainerHandle();
    let previousRunning = true;
    const spec = await previous.inspect();
    previous.inspect.mockImplementation(async () => ({
      ...spec,
      State: { Running: previousRunning },
    }));
    previous.start.mockImplementation(async () => {
      previousRunning = true;
    });
    vi.mocked(trigger.stopContainer).mockImplementation(async () => {
      previousRunning = false;
    });
    mockDockerApi.getContainer.mockReturnValue(previous);

    const failure = await refresh().catch((error) => error);

    expect(failure.message).toBe(message);
    expect(failure.composeRollbackOutcome.status).toBe('rolled-back');
    expect(candidate.remove).toHaveBeenCalledWith({ force: true });
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(previous.rename).toHaveBeenLastCalledWith({ name: 'nginx' });
    expect(previous.start).toHaveBeenCalledTimes(1);
  });

  test('restores the old service when the replacement cannot be inspected after start', async () => {
    const candidate = candidateInspecting(undefined);
    candidate.inspect.mockRejectedValue(new Error('Docker unavailable'));
    vi.spyOn(trigger, 'createContainer').mockResolvedValue(candidate);
    const previous = makeDockerContainerHandle();
    mockDockerApi.getContainer.mockReturnValue(previous);

    const result = await refresh().catch((error) => error);

    expect(result).toEqual(
      expect.objectContaining({
        message: expect.stringContaining('Unable to verify post-start liveness'),
      }),
    );
    expect(candidate.inspect).toHaveBeenCalledTimes(4);
    expect(trigger.removeContainer).not.toHaveBeenCalled();
    expect(previous.rename).toHaveBeenLastCalledWith({ name: 'nginx' });
  });

  test('leaves a service that should stay stopped unchecked', async () => {
    mockDockerApi.getContainer.mockReturnValue(makeDockerContainerHandle({ running: false }));
    const candidate = candidateInspecting({ State: { Running: false } });
    vi.spyOn(trigger, 'createContainer').mockResolvedValue(candidate as never);

    await refresh();

    expect(candidate.start).not.toHaveBeenCalled();
    expect(candidate.inspect).not.toHaveBeenCalled();
  });

  describe('restore image', () => {
    const restoreFrom = (originalSpec: Record<string, unknown>, originalImage = 'nginx:1.0.0') =>
      trigger.attemptRollbackRestoreOldContainer(
        mockDockerApi,
        originalSpec,
        originalImage,
        { name: 'web' },
        mockLog,
        new Error('exited'),
      );
    const spyRestore = (targetImageId?: string) => {
      const config = { targetImageId };
      return {
        config,
        options: vi
          .spyOn(trigger.runtimeConfigManager, 'getCloneRuntimeConfigOptions')
          .mockResolvedValue(config as never),
        recreate: vi
          .spyOn(Docker.prototype, 'recreateContainer')
          .mockResolvedValue(undefined as never),
      };
    };
    const tagResolvesTo = (id: string) =>
      mockDockerApi.getImage.mockReturnValue({
        inspect: vi.fn().mockResolvedValue({ Id: id }),
      });
    const spec = { Id: 'old', Image: 'sha256:old' };

    test('pins the restore to the old image when the pull moved its tag', async () => {
      tagResolvesTo('sha256:candidate');
      const { config, options, recreate } = spyRestore('sha256:old');

      await restoreFrom(spec);

      expect(mockDockerApi.getImage).toHaveBeenCalledWith('nginx:1.0.0');
      expect(options).toHaveBeenCalledWith(mockDockerApi, spec, 'sha256:old', mockLog, {
        pinTargetImage: true,
        tolerateReadTimeout: true,
      });
      expect(recreate.mock.calls[0][6]).toEqual(config);
    });

    test('pins the restore when the tag no longer resolves', async () => {
      mockDockerApi.getImage.mockReturnValue({
        inspect: vi.fn().mockRejectedValue(new Error('no such image')),
      });
      const { config, recreate } = spyRestore('sha256:old');

      await restoreFrom(spec);

      expect(recreate.mock.calls[0][6]).toEqual(config);
    });

    test('still pins the old image id when inspecting it gives nothing', async () => {
      tagResolvesTo('sha256:candidate');
      const { recreate } = spyRestore(undefined);

      await restoreFrom(spec);

      expect(recreate.mock.calls[0][6]).toEqual({ targetImageId: 'sha256:old' });
    });

    test('reports rollback-failed when Docker cannot create from the old image', async () => {
      tagResolvesTo('sha256:candidate');
      const { recreate } = spyRestore(undefined);
      recreate.mockRejectedValue(new Error('no such image: sha256:old'));

      await expect(restoreFrom(spec)).resolves.toMatchObject({ status: 'rollback-failed' });
    });

    test.each([
      ['the tag still names the old image', spec, 'nginx:1.0.0'],
      ['the reference carries a digest', spec, 'nginx@sha256:abc'],
      ['the old image id is unknown', { Id: 'old' }, 'nginx:1.0.0'],
    ])('keeps the reference when %s', async (_label, originalSpec, originalImage) => {
      tagResolvesTo('sha256:old');
      const { options, recreate } = spyRestore('sha256:old');

      await restoreFrom(originalSpec, originalImage);

      expect(options).not.toHaveBeenCalled();
      expect(recreate.mock.calls[0][6]).toBeUndefined();
    });
  });
});

describe('Dockercompose post_start hooks and restored containers', () => {
  let trigger;
  let mockLog;
  let mockDockerApi;

  beforeEach(() => {
    ({ trigger, mockLog, mockDockerApi } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    trigger.configuration.dryrun = false;
    trigger.postStartLivenessGraceMs = 100;
    vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'stopContainer').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'removeContainer').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const exited = { State: { Running: false, ExitCode: 1 } };
  const candidateInspecting = (inspect) => ({
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    inspect,
  });
  // `afterStop` is what the first look at the old container during a restore sees.
  const restoredSeen = (inspection: unknown, afterStop = inspection) => {
    const handle = makeDockerContainerHandle();
    handle.inspect
      .mockResolvedValueOnce({
        Id: 'old',
        Name: '/nginx',
        State: { Running: true },
        HostConfig: {},
        Config: { Image: 'nginx:1.0.0' },
        NetworkSettings: { Networks: {} },
      })
      .mockResolvedValueOnce(afterStop)
      .mockResolvedValue(inspection);
    mockDockerApi.getContainer.mockReturnValue(handle);
  };
  const update = () =>
    trigger.performContainerUpdate(
      { newImage: 'nginx:1.1.0' },
      makeContainer({ name: 'nginx' }),
      mockLog,
      {
        composeFile: '/opt/drydock/test/stack.yml',
        service: 'nginx',
        serviceDefinition: { post_start: ['touch /ready'] },
      },
    );

  test('runs the hook right after start, before the liveness check', async () => {
    let hooked = false;
    const inspect = vi.fn(async () => (hooked ? { State: { Running: true } } : exited));
    vi.spyOn(trigger, 'createContainer').mockResolvedValue(candidateInspecting(inspect) as never);
    const hooks = vi.spyOn(trigger, 'runServicePostStartHooks').mockImplementation(async () => {
      hooked = true;
    });

    await expect(update()).resolves.toBe(true);

    expect(hooks).toHaveBeenCalledTimes(1);
  });

  test('reports a failed hook without rolling back a replacement that stays up', async () => {
    const createSpy = vi
      .spyOn(trigger, 'createContainer')
      .mockResolvedValue(
        candidateInspecting(vi.fn().mockResolvedValue({ State: { Running: true } })) as never,
      );
    vi.spyOn(trigger, 'runServicePostStartHooks').mockRejectedValue(new Error('hook failed'));

    await expect(update()).rejects.toThrow('hook failed');

    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  test('restores the old container, with its hook, when the replacement dies', async () => {
    vi.spyOn(trigger, 'createContainer')
      .mockResolvedValueOnce(candidateInspecting(vi.fn().mockResolvedValue(exited)) as never)
      .mockResolvedValue(candidateInspecting(vi.fn()) as never);
    restoredSeen({ State: { Running: true } }, exited);
    const hooks = vi
      .spyOn(trigger, 'runServicePostStartHooks')
      .mockRejectedValue(new Error('hook failed'));

    const failure = await update().catch((error) => error);

    expect(failure.message).toContain('exited within 100ms of start');
    expect(failure.composeRollbackOutcome.status).toBe('rolled-back');
    expect(hooks).toHaveBeenCalledTimes(2);
    expect(mockLog.warn).toHaveBeenCalledWith(
      'Compose post_start hook for restored nginx failed (hook failed)',
    );
  });

  test('reports rollback-failed when the restored container does not stay up', async () => {
    vi.spyOn(trigger, 'createContainer')
      .mockResolvedValueOnce(candidateInspecting(vi.fn().mockResolvedValue(exited)) as never)
      .mockResolvedValue(candidateInspecting(vi.fn()) as never);
    restoredSeen(exited);
    vi.spyOn(trigger, 'runServicePostStartHooks').mockResolvedValue(undefined);
    const dependents = vi.spyOn(trigger, 'recreateSharedNamespaceDependents');

    const failure = await update().catch((error) => error);

    expect(failure.composeRollbackOutcome.status).toBe('rollback-failed');
    expect(dependents).not.toHaveBeenCalled();
  });

  test.each([
    ['its own', {}, 'op-update'],
    ['the rollback it is part of', { rollingBack: true }, 'op-rollback'],
  ])('records borrowers that did not follow on %s operation', async (_name, how, operationId) => {
    vi.spyOn(trigger, 'createContainer').mockResolvedValue(
      candidateInspecting(vi.fn().mockResolvedValue({ State: { Running: true } })) as never,
    );
    vi.spyOn(trigger, 'runServicePostStartHooks').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'recreateSharedNamespaceDependents').mockResolvedValue(['no vpn']);
    const record = vi.spyOn(updateOperationStore, 'updateOperation').mockReturnValue(undefined);
    vi.spyOn(updateOperationStore, 'getInProgressOperationByContainerId').mockReturnValue(
      'rollingBack' in how ? ({ id: 'op-rollback' } as never) : undefined,
    );

    await trigger.updateContainerWithCompose(
      '/opt/drydock/test/stack.yml',
      'nginx',
      makeContainer({ name: 'nginx', id: 'nginx-id' }),
      'rollingBack' in how ? {} : { runtimeContext: { operationId: 'op-update' } },
    );

    expect(record).toHaveBeenCalledWith(operationId, {
      lastError: 'dependents_recreate_failed: no vpn',
    });
  });

  test.each([
    ['follow it', [], 'start failed'],
    ['cannot follow it', ['no vpn'], 'start failed; dependents_restart_failed: no vpn'],
  ])('restarts borrowers of the restored container when they %s', async (_l, failed, message) => {
    vi.spyOn(trigger, 'createContainer').mockResolvedValue(candidateInspecting(vi.fn()) as never);
    vi.spyOn(trigger, 'startContainer').mockRejectedValueOnce(new Error('start failed'));
    vi.spyOn(trigger, 'runServicePostStartHooks').mockResolvedValue(undefined);
    restoredSeen({ State: { Running: true } });
    const restart = vi.spyOn(trigger, 'restartSharedNamespaceSharers').mockResolvedValue(failed);
    const recreate = vi.spyOn(trigger, 'recreateSharedNamespaceDependents');

    const failure = await update().catch((error) => error);

    expect(restart).toHaveBeenCalledWith(mockDockerApi, 'old', 'nginx', expect.anything(), {
      container: expect.objectContaining({ name: 'nginx' }),
      record: expect.objectContaining({ sharers: expect.any(Map) }),
    });
    expect(recreate).not.toHaveBeenCalled();
    expect(failure.composeRollbackOutcome).toMatchObject({
      status: 'rolled-back',
      lastError: message,
    });
  });

  test('reports borrowers that could not follow a container rebuilt after Docker deleted it', async () => {
    vi.spyOn(trigger, 'waitContainerRemoved').mockResolvedValue(undefined);
    mockDockerApi.getContainer.mockReturnValue(makeDockerContainerHandle({ autoRemove: true }));
    vi.spyOn(trigger, 'createContainer').mockResolvedValue(candidateInspecting(vi.fn()) as never);
    vi.spyOn(trigger, 'startContainer')
      .mockRejectedValueOnce(new Error('start failed'))
      .mockResolvedValue(undefined);
    vi.spyOn(trigger, 'runServicePostStartHooks').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'recreateSharedNamespaceDependents').mockResolvedValue(['no vpn']);

    const failure = await update().catch((error) => error);

    expect(failure.composeRollbackOutcome).toMatchObject({
      status: 'rolled-back',
      lastError: 'start failed; dependents_recreate_failed: no vpn',
    });
  });

  test('leaves borrowers alone when the old container was never stopped', async () => {
    vi.spyOn(trigger, 'createContainer').mockRejectedValue(new Error('create failed'));
    const restart = vi.spyOn(trigger, 'restartSharedNamespaceSharers');
    const recreate = vi.spyOn(trigger, 'recreateSharedNamespaceDependents');

    const failure = await update().catch((error) => error);

    expect(failure.composeRollbackOutcome).toMatchObject({ status: 'rolled-back' });
    expect(restart).not.toHaveBeenCalled();
    expect(recreate).not.toHaveBeenCalled();
  });

  test('starts a PID sharer that the stop killed, after the update', async () => {
    const running = {
      Id: 'old',
      Name: '/nginx',
      State: { Running: true },
      HostConfig: {},
      Config: { Image: 'nginx:1.0.0' },
      NetworkSettings: { Networks: {} },
    };
    const owner = makeDockerContainerHandle();
    owner.inspect.mockResolvedValue(running);
    let ownerStopped = false;
    const sharerHandle = {
      inspect: vi.fn(async () => ({
        Id: 'sharer',
        Name: '/sharer',
        State: { Running: !ownerStopped, ExitCode: ownerStopped ? 137 : 0 },
        HostConfig: { PidMode: 'container:old' },
      })),
    };
    mockDockerApi.listContainers.mockResolvedValue([{ Id: 'sharer' }]);
    mockDockerApi.getContainer.mockImplementation((id: string) =>
      id === 'sharer' ? sharerHandle : owner,
    );
    vi.mocked(trigger.stopContainer).mockImplementation(async () => {
      ownerStopped = true;
    });
    vi.spyOn(trigger, 'createContainer').mockResolvedValue(
      candidateInspecting(vi.fn().mockResolvedValue({ State: { Running: true } })) as never,
    );
    vi.spyOn(trigger, 'runServicePostStartHooks').mockResolvedValue(undefined);
    const recreate = vi
      .spyOn(trigger, 'recreateSharedNamespaceDependent')
      .mockResolvedValue(undefined);

    await update().catch((error) => error);

    expect(recreate).toHaveBeenCalledWith(
      mockDockerApi,
      expect.objectContaining({ Name: '/sharer', startAfterRecreate: true }),
      expect.anything(),
      expect.anything(),
    );
  });

  test('restarts a PID sharer that the stop killed, after a restore', async () => {
    let ownerRunning = true;
    let ownerStartedAt = '2026-01-01T00:00:00Z';
    let sharerDead = false;
    const owner = makeDockerContainerHandle();
    owner.inspect.mockImplementation(async () => ({
      Id: 'old',
      Name: '/nginx',
      State: { Running: ownerRunning, StartedAt: ownerStartedAt },
      HostConfig: {},
      Config: { Image: 'nginx:1.0.0' },
      NetworkSettings: { Networks: {} },
    }));
    owner.start.mockImplementation(async () => {
      ownerRunning = true;
      ownerStartedAt = '2026-01-01T00:02:00Z';
    });
    const sharerHandle = {
      inspect: vi.fn(async () => ({
        Id: 'sharer',
        Name: '/sharer',
        State: {
          Running: !sharerDead,
          ExitCode: sharerDead ? 137 : 0,
          StartedAt: '2026-01-01T00:01:00Z',
        },
        HostConfig: { PidMode: 'container:old' },
      })),
      restart: vi.fn().mockResolvedValue(undefined),
    };
    mockDockerApi.listContainers.mockResolvedValue([{ Id: 'sharer' }]);
    mockDockerApi.getContainer.mockImplementation((id: string) =>
      id === 'sharer' ? sharerHandle : owner,
    );
    vi.mocked(trigger.stopContainer).mockImplementation(async () => {
      ownerRunning = false;
      sharerDead = true;
    });
    const candidate = candidateInspecting(vi.fn());
    candidate.start.mockRejectedValue(new Error('start failed'));
    vi.spyOn(trigger, 'createContainer').mockResolvedValue(candidate as never);
    vi.spyOn(trigger, 'runServicePostStartHooks').mockResolvedValue(undefined);

    await expect(update()).rejects.toThrow('start failed');

    expect(sharerHandle.restart).toHaveBeenCalledTimes(1);
  });
});
