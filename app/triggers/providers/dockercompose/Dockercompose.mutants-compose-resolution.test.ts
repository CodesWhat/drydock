import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getState } from '../../../registry/index.js';
import Dockercompose from './Dockercompose.js';
import { setupDockercomposeTestContext } from './Dockercompose.test.helpers.js';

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

describe('Dockercompose mutation hardening: configuration and compose file resolution', () => {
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
  });

  const baseConfiguration = { file: '/opt/drydock/test/compose.yml' };

  describe('configuration schema', () => {
    test('defaults every compose option to off or its documented value', () => {
      expect(trigger.validateConfiguration(baseConfiguration)).toMatchObject({
        backup: false,
        composeFileLabel: 'dd.compose.file',
        reconciliationMode: 'warn',
        digestPinning: false,
        composeFileOnce: false,
        mountPrefixFallback: false,
      });
    });

    test.each(['warn', 'block', 'off'])('accepts reconciliationMode %s', (mode) => {
      expect(
        trigger.validateConfiguration({ ...baseConfiguration, reconciliationMode: mode })
          .reconciliationMode,
      ).toBe(mode);
    });

    test('rejects an unknown reconciliationMode', () => {
      expect(() =>
        trigger.validateConfiguration({ ...baseConfiguration, reconciliationMode: 'strict' }),
      ).toThrow();
    });

    test.each([
      ['composefilelabel', 'composeFileLabel', 'a.label', 'b.label'],
      ['reconciliationmode', 'reconciliationMode', 'block', 'off'],
      ['digestpinning', 'digestPinning', true, false],
      ['composefileonce', 'composeFileOnce', true, false],
      ['mountprefixfallback', 'mountPrefixFallback', true, false],
    ])('lets the lowercase %s alias win over %s', (alias, key, primary, aliased) => {
      expect(
        trigger.validateConfiguration({ ...baseConfiguration, [key]: primary, [alias]: aliased })[
          key
        ],
      ).toBe(aliased);
      expect(trigger.validateConfiguration({ ...baseConfiguration, [alias]: primary })[key]).toBe(
        primary,
      );
    });

    test.each([
      ['composefilelabel', 'composeFileLabel', 'kept.label'],
      ['reconciliationmode', 'reconciliationMode', 'block'],
      ['digestpinning', 'digestPinning', true],
      ['composefileonce', 'composeFileOnce', true],
      ['mountprefixfallback', 'mountPrefixFallback', true],
    ])('rejects an undefined %s alias instead of letting it clobber %s', (alias, key, primary) => {
      expect(() =>
        trigger.validateConfiguration({
          ...baseConfiguration,
          [key]: primary,
          [alias]: undefined,
        }),
      ).toThrow(`"${alias}" is not allowed`);
    });
  });

  describe('construction and missing configuration', () => {
    test('starts with an empty, unloaded bind mount table', () => {
      const fresh: any = new Dockercompose();
      expect(fresh._hostToContainerBindMountsLoaded).toBe(false);
      expect(fresh._hostToContainerBindMountsLoadPromise).toBeNull();
      expect(fresh._hostToContainerBindMounts).toEqual([]);
    });

    test('reading the default compose file without a configuration reports the path, not a crash', () => {
      trigger.configuration = undefined;
      expect(() => trigger.getComposeFile()).toThrow('Compose file path must be a string');
    });

    test('post start hooks do nothing, without a crash, when there is no configuration', async () => {
      trigger.configuration = undefined;
      await expect(
        trigger.runServicePostStartHooks({ name: 'web', watcher: 'local' }, 'web', {}),
      ).resolves.toBeUndefined();
    });
  });

  describe('docker api lookup for grouping', () => {
    const eligible = (watcher) => {
      vi.spyOn(trigger, 'getWatcher').mockReturnValue(watcher);
      return trigger.isContainerEligibleForComposeFileGrouping({ name: 'web' });
    };
    const socket = { socketPath: '/var/run/docker.sock' };

    test.each([
      ['no watcher', undefined],
      ['a non-object watcher', 'local'],
      ['a watcher without a docker api', {}],
      ['a null docker api', { dockerApi: null }],
      ['a docker api without a modem', { dockerApi: { getContainer: () => ({}) } }],
      ['a docker api without getContainer', { dockerApi: { modem: socket } }],
      [
        'a docker api with a non-function getContainer',
        { dockerApi: { modem: socket, getContainer: 1 } },
      ],
    ])('is not eligible with %s', (_name, watcher) => {
      expect(eligible(watcher)).toBe(false);
    });

    test('is eligible with a usable local docker api', () => {
      expect(eligible({ dockerApi: { modem: socket, getContainer: () => ({}) } })).toBe(true);
    });
  });

  describe('initTrigger', () => {
    test('forces batch mode and does not probe a file when none is configured', async () => {
      await trigger.initTrigger();
      expect(trigger.configuration.mode).toBe('batch');
      expect(fs.access).not.toHaveBeenCalled();
    });

    test('probes the configured default file', async () => {
      trigger.configuration.file = '/opt/drydock/test/compose.yml';
      await trigger.initTrigger();
      expect(fs.access).toHaveBeenCalledWith('/opt/drydock/test/compose.yml');
    });
  });

  describe('bind mount cache', () => {
    test('reset clears the loaded flag, the in-flight promise and the mounts', () => {
      trigger._hostToContainerBindMountsLoaded = true;
      trigger._hostToContainerBindMountsLoadPromise = Promise.resolve();
      trigger._hostToContainerBindMounts = [{ source: '/a', destination: '/b' }];

      trigger.resetHostToContainerBindMountCache();

      expect(trigger._hostToContainerBindMountsLoaded).toBe(false);
      expect(trigger._hostToContainerBindMountsLoadPromise).toBeNull();
      expect(trigger._hostToContainerBindMounts).toEqual([]);
    });

    test('does not inspect anything once the table is already loaded', async () => {
      const identitySpy = vi.spyOn(trigger, 'getSelfContainerIdentifier').mockReturnValue('self');
      trigger._hostToContainerBindMountsLoaded = true;

      await trigger.ensureHostToContainerBindMountsLoaded({ name: 'web', watcher: 'local' });

      expect(identitySpy).not.toHaveBeenCalled();
    });

    test('marks the table loaded without a watcher lookup when drydock has no container identity', async () => {
      vi.spyOn(trigger, 'getSelfContainerIdentifier').mockReturnValue(null);
      const watcherSpy = vi.spyOn(trigger, 'getWatcher');

      await trigger.ensureHostToContainerBindMountsLoaded({ name: 'web', watcher: 'local' });

      expect(watcherSpy).not.toHaveBeenCalled();
      expect(trigger._hostToContainerBindMountsLoaded).toBe(true);
    });

    test('loads the mounts, then releases the in-flight promise', async () => {
      vi.spyOn(trigger, 'getSelfContainerIdentifier').mockReturnValue('self');
      mockDockerApi.getContainer.mockReturnValue({
        inspect: vi.fn().mockResolvedValue({ HostConfig: { Binds: ['/host/stack:/compose:rw'] } }),
      });
      vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: mockDockerApi });

      await trigger.ensureHostToContainerBindMountsLoaded({ name: 'web', watcher: 'local' });

      expect(trigger._hostToContainerBindMounts).toEqual([
        { source: '/host/stack', destination: '/compose' },
      ]);
      expect(trigger._hostToContainerBindMountsLoaded).toBe(true);
      expect(trigger._hostToContainerBindMountsLoadPromise).toBeNull();
    });

    test('releases the in-flight promise even when the load rejects', async () => {
      vi.spyOn(trigger, 'getSelfContainerIdentifier').mockReturnValue('self');
      vi.spyOn(trigger, 'getWatcher').mockImplementation(() => {
        throw new Error('watcher gone');
      });

      await expect(
        trigger.ensureHostToContainerBindMountsLoaded({ name: 'web', watcher: 'local' }),
      ).rejects.toThrow('watcher gone');

      expect(trigger._hostToContainerBindMountsLoadPromise).toBeNull();
    });

    test('keeps the table unloaded when the watcher has no docker api', async () => {
      vi.spyOn(trigger, 'getSelfContainerIdentifier').mockReturnValue('self');
      vi.spyOn(trigger, 'getWatcher').mockReturnValue({});

      await trigger.ensureHostToContainerBindMountsLoaded({ name: 'web', watcher: 'local' });

      expect(trigger._hostToContainerBindMountsLoaded).toBe(false);
    });
  });

  describe('resolveComposeFilePath', () => {
    test('does not enforce the working directory boundary unless asked', () => {
      expect(trigger.resolveComposeFilePath('../outside/compose.yml')).toBe(
        path.resolve(process.cwd(), '../outside/compose.yml'),
      );
      expect(() =>
        trigger.resolveComposeFilePath('../outside/compose.yml', {
          enforceWorkingDirectoryBoundary: true,
        }),
      ).toThrow('must stay inside');
    });

    test('keeps a relative path that stays inside the working directory', () => {
      expect(
        trigger.resolveComposeFilePath('stack/compose.yml', {
          enforceWorkingDirectoryBoundary: true,
        }),
      ).toBe(path.resolve(process.cwd(), 'stack/compose.yml'));
    });

    test('exempts an absolute path from the boundary even with surrounding whitespace', () => {
      expect(
        trigger.resolveComposeFilePath('  /opt/elsewhere/compose.yml  ', {
          enforceWorkingDirectoryBoundary: true,
        }),
      ).toBe('/opt/elsewhere/compose.yml');
    });

    test('names the supplied label, or the default one, in validation errors', () => {
      expect(() => trigger.resolveComposeFilePath('   ', { label: 'My label' })).toThrow(
        'My label cannot be empty',
      );
      expect(() => trigger.resolveComposeFilePath('   ')).toThrow(
        'Compose file path cannot be empty',
      );
      expect(() =>
        trigger.resolveComposeFilePath('../x.yml', {
          enforceWorkingDirectoryBoundary: true,
          label: 'Boundary label',
        }),
      ).toThrow('Boundary label must stay inside');
    });
  });

  describe('compose file lookup for a container', () => {
    test('returns no compose file when no label and no default file exist', () => {
      expect(trigger.getConfiguredComposeFilesForContainer({ name: 'web', labels: {} })).toEqual(
        [],
      );
    });

    test('falls back to the resolved default file', () => {
      trigger.configuration.file = '/opt/drydock/test/compose.yml';
      expect(trigger.getConfiguredComposeFilesForContainer({ name: 'web', labels: {} })).toEqual([
        '/opt/drydock/test/compose.yml',
      ]);
    });

    test('returns null silently when nothing is configured at all', () => {
      expect(trigger.getComposeFileForContainer({ name: 'web', labels: {} })).toBeNull();
      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    test('warns and returns null when a rejected label leaves no compose file', () => {
      trigger.configuration.file = '/opt/drydock/test/compose.yml';

      expect(
        trigger.getComposeFileForContainer({
          name: 'web',
          labels: { 'dd.compose.file': '/elsewhere/compose.yml' },
        }),
      ).toBeNull();

      expect(mockLog.warn).toHaveBeenCalledWith(
        "No compose file found for container web (no label 'dd.compose.file' or 'com.docker.compose.project.config_files' and no default file configured)",
      );
    });

    test('does not use the legacy label path when the label is absent', () => {
      expect(trigger.getComposeFileFromLegacyLabel({ name: 'web', labels: {} })).toBeNull();
      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    test('rejects an invalid legacy label with the label named in the warning', () => {
      expect(
        trigger.getComposeFileFromLegacyLabel({ name: 'web', labels: { 'dd.compose.file': '  ' } }),
      ).toBeNull();
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Compose file label dd.compose.file on container web is invalid (Compose file label dd.compose.file cannot be empty)',
      );
    });

    test('returns the resolved legacy label path when it is inside the allowed roots', () => {
      trigger.configuration.file = '/opt/drydock/test/compose.yml';
      expect(
        trigger.getComposeFileFromLegacyLabel({
          name: 'web',
          labels: { 'dd.compose.file': '/opt/drydock/test/other.yml' },
        }),
      ).toBe('/opt/drydock/test/other.yml');
    });

    test('warns with the default-file label when the configured file is invalid', () => {
      trigger.configuration.file = '   ';
      expect(trigger.getDefaultComposeFilePath()).toBeNull();
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Default compose file path is invalid (Default compose file path cannot be empty)',
      );
    });
  });

  describe('compose project labels', () => {
    const workingDirectoryLabel = 'com.docker.compose.project.working_dir';
    const configFilesLabel = 'com.docker.compose.project.config_files';

    test('resolves entries against the working directory and trims each entry', () => {
      expect(
        trigger.getComposeFilesFromProjectLabels(
          {
            [configFilesLabel]: 'a.yml, b.yml',
            [workingDirectoryLabel]: '/srv/stack',
          },
          'web',
        ),
      ).toEqual(['/srv/stack/a.yml', '/srv/stack/b.yml']);
      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    test('skips empty entries without warning', () => {
      expect(
        trigger.getComposeFilesFromProjectLabels(
          { [configFilesLabel]: '/srv/a.yml, ,,/srv/b.yml' },
          'web',
        ),
      ).toEqual(['/srv/a.yml', '/srv/b.yml']);
      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    test('does not look for a working directory when the label is absent', () => {
      expect(
        trigger.getComposeFilesFromProjectLabels({ [configFilesLabel]: '/srv/a.yml' }, 'web'),
      ).toEqual(['/srv/a.yml']);
      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    test('warns by name when the working directory label is invalid and keeps the entries', () => {
      expect(
        trigger.getComposeFilesFromProjectLabels(
          { [configFilesLabel]: '/srv/a.yml', [workingDirectoryLabel]: '   ' },
          'web',
        ),
      ).toEqual(['/srv/a.yml']);
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Compose file label com.docker.compose.project.working_dir on container web is invalid (Compose file label com.docker.compose.project.working_dir cannot be empty)',
      );
    });

    test('warns by name when an entry is invalid and keeps the others', () => {
      expect(
        trigger.getComposeFilesFromProjectLabels(
          { [configFilesLabel]: '/srv/bad\0.yml,/srv/good.yml' },
          'web',
        ),
      ).toEqual(['/srv/good.yml']);
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Compose file label com.docker.compose.project.config_files on container web is invalid (Compose file label com.docker.compose.project.config_files contains invalid null byte)',
      );
    });

    test('maps Windows drive paths in both labels through a drive bind mount (WUD 8323616e)', () => {
      trigger._hostToContainerBindMounts = [{ source: 'C:/stacks', destination: '/srv/stacks' }];
      expect(
        trigger.getComposeFilesFromProjectLabels(
          {
            [configFilesLabel]: 'docker-compose.yml,C:\\stacks\\app\\override.yml',
            [workingDirectoryLabel]: 'C:\\stacks\\app',
          },
          'web',
        ),
      ).toEqual(['/srv/stacks/app/docker-compose.yml', '/srv/stacks/app/override.yml']);
      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    test('warns and skips a Windows drive path no bind mount covers', () => {
      trigger._hostToContainerBindMounts = [];
      expect(
        trigger.getComposeFilesFromProjectLabels(
          { [configFilesLabel]: 'D:\\stacks\\compose.yml,/srv/ok.yml' },
          'web',
        ),
      ).toEqual(['/srv/ok.yml']);
      expect(mockLog.warn).toHaveBeenCalledWith(
        expect.stringContaining('Windows host path D:\\stacks\\compose.yml is not covered'),
      );
    });

    test('keeps the accepted files when another entry is rejected, for affinity too', () => {
      trigger.configuration.file = '/opt/drydock/test/compose.yml';
      const container = {
        name: 'web',
        labels: { [configFilesLabel]: '/opt/drydock/test/a.yml,/elsewhere/b.yml' },
      };
      expect(trigger.getComposeFilesForContainer(container)).toEqual(['/opt/drydock/test/a.yml']);
    });

    test('returns the rejected paths when containment dropped every label path', () => {
      trigger.configuration.file = '/opt/drydock/test/compose.yml';
      const container = {
        name: 'web',
        labels: { [configFilesLabel]: '/elsewhere/b.yml' },
      };
      expect(trigger.getComposeFilesForContainer(container)).toEqual(['/elsewhere/b.yml']);
      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    test('returns no files for a container with no labels and no default', () => {
      expect(trigger.getComposeFilesForContainer({ name: 'web', labels: {} })).toEqual([]);
    });
  });

  describe('normalizeComposeFileChain', () => {
    test('prefers a non-empty chain and falls back to the single file', () => {
      expect(trigger.normalizeComposeFileChain('/a.yml', ['/b.yml', '/b.yml', '/c.yml'])).toEqual([
        '/b.yml',
        '/c.yml',
      ]);
      expect(trigger.normalizeComposeFileChain('/a.yml', [])).toEqual(['/a.yml']);
      expect(trigger.normalizeComposeFileChain('/a.yml', null)).toEqual(['/a.yml']);
      expect(trigger.normalizeComposeFileChain(null, [])).toEqual([]);
      expect(trigger.normalizeComposeFileChain('/a.yml', ['', '/b.yml'])).toEqual(['/b.yml']);
    });
  });

  describe('getComposeFilesFromInspect', () => {
    test('returns nothing without touching docker when the watcher has no docker api', async () => {
      vi.spyOn(trigger, 'getWatcher').mockReturnValue({});
      await expect(trigger.getComposeFilesFromInspect({ name: 'web' })).resolves.toEqual([]);
      expect(mockDockerApi.getContainer).not.toHaveBeenCalled();
      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    test.each([undefined, {}, { Config: {} }, { Config: { Labels: {} } }])(
      'treats an inspect result of %j without compose labels as no files',
      async (inspected) => {
        vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: mockDockerApi });
        mockDockerApi.getContainer.mockReturnValue({
          inspect: vi.fn().mockResolvedValue(inspected),
        });
        await expect(trigger.getComposeFilesFromInspect({ name: 'web' })).resolves.toEqual([]);
        expect(mockLog.warn).not.toHaveBeenCalled();
      },
    );

    test('reads the config files from the inspected labels', async () => {
      vi.spyOn(trigger, 'getWatcher').mockReturnValue({ dockerApi: mockDockerApi });
      mockDockerApi.getContainer.mockReturnValue({
        inspect: vi.fn().mockResolvedValue({
          Config: { Labels: { 'com.docker.compose.project.config_files': '/srv/a.yml' } },
        }),
      });
      await expect(trigger.getComposeFilesFromInspect({ name: 'web' })).resolves.toEqual([
        '/srv/a.yml',
      ]);
    });
  });

  describe('compose includes and runtime resolution', () => {
    test('warns about an interpolated include path', async () => {
      vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({
        include: ['${STACK_DIR}/extra.yml'],
      });
      await expect(
        trigger.expandComposeFilesWithIncludes(['/opt/drydock/test/compose.yml']),
      ).resolves.toEqual(['/opt/drydock/test/compose.yml']);
      expect(mockLog.warn).toHaveBeenCalledWith(
        expect.stringContaining("Ignoring include '${STACK_DIR}/extra.yml'"),
      );
    });

    test('uses a supplied runtime default (even null) without resolving it again', async () => {
      trigger.configuration.mountPrefixFallback = true;
      const resolveSpy = vi.spyOn(trigger, 'resolveDefaultComposeFilePathForRuntime');
      vi.spyOn(trigger, 'ensureHostToContainerBindMountsLoaded').mockResolvedValue();
      vi.spyOn(trigger, 'expandComposeFilesWithIncludes').mockImplementation(
        async (files) => files,
      );
      vi.spyOn(trigger, 'getComposeFilesFromInspect').mockResolvedValue([]);

      await expect(
        trigger.resolveComposeFilesForContainer({ name: 'web', labels: {} }, null),
      ).resolves.toEqual([]);
      await expect(
        trigger.resolveComposeFilesForContainer({ name: 'web', labels: {} }, '/srv/compose.yml'),
      ).resolves.toEqual(['/srv/compose.yml']);
      expect(resolveSpy).not.toHaveBeenCalled();

      trigger.configuration.file = '/opt/drydock/test/compose.yml';
      await expect(
        trigger.resolveComposeFilesForContainer({ name: 'web', labels: {} }),
      ).resolves.toEqual(['/opt/drydock/test/compose.yml']);
      expect(resolveSpy).toHaveBeenCalled();
    });

    test('prefers the labels found by inspecting the container over the default file', async () => {
      trigger.configuration.file = '/opt/drydock/test/compose.yml';
      vi.spyOn(trigger, 'ensureHostToContainerBindMountsLoaded').mockResolvedValue();
      vi.spyOn(trigger, 'expandComposeFilesWithIncludes').mockImplementation(
        async (files) => files,
      );
      vi.spyOn(trigger, 'getComposeFilesFromInspect').mockResolvedValue([
        '/opt/drydock/test/inspected.yml',
      ]);

      await expect(
        trigger.resolveComposeFilesForContainer({ name: 'web', labels: {} }, null),
      ).resolves.toEqual(['/opt/drydock/test/inspected.yml']);
    });

    test('names the candidate file names when a configured directory has no compose file', async () => {
      fs.stat.mockResolvedValue({ isDirectory: () => true });
      fs.access.mockRejectedValue(new Error('missing'));

      await expect(trigger.resolveComposeFilePathFromDirectory('/srv/stack')).resolves.toBeNull();

      expect(mockLog.warn).toHaveBeenCalledWith(
        'Configured compose path /srv/stack is a directory and does not contain a compose file candidate (compose.yaml, compose.yml, docker-compose.yaml, docker-compose.yml)',
      );
    });

    test('does not stat anything when no default compose file is configured', async () => {
      await expect(trigger.resolveDefaultComposeFilePathForRuntime()).resolves.toBeNull();
      expect(fs.stat).not.toHaveBeenCalled();
    });
  });

  describe('digest pinning values', () => {
    test.each([
      [' sha256:ABCdef012 ', 'sha256:ABCdef012'],
      ['abc123', 'sha256:abc123'],
      ['  abc123  ', 'sha256:abc123'],
      ['sha256:abc123zz', null],
      ['xsha256:abc123', null],
      ['abc123zz', null],
      ['zzabc123', null],
      ['   ', null],
      ['', null],
      [42, null],
      [undefined, null],
    ])('normalizes %j to %j', (value, expected) => {
      expect(trigger.normalizeDigestPinningValue(value)).toBe(expected);
    });
  });

  describe('getImageNameFromReference', () => {
    test('passes non-string and empty references through untouched', () => {
      expect(trigger.getImageNameFromReference(123)).toBe(123);
      expect(trigger.getImageNameFromReference(null)).toBeNull();
      expect(trigger.getImageNameFromReference(undefined)).toBeUndefined();
      expect(trigger.getImageNameFromReference('')).toBe('');
    });

    test('strips the tag and the digest but keeps a registry port', () => {
      expect(trigger.getImageNameFromReference('nginx:1.0')).toBe('nginx');
      expect(trigger.getImageNameFromReference('reg:5000/team/app')).toBe('reg:5000/team/app');
      expect(trigger.getImageNameFromReference('reg:5000/team/app:2@sha256:abc')).toBe(
        'reg:5000/team/app',
      );
    });
  });

  describe('getComposeMutationImageReference', () => {
    const lagContainer = (overrides = {}) => ({
      image: { tag: { value: 'latest' } },
      result: { channelMaturity: { lag: true } },
      updateKind: { kind: 'digest', remoteValue: 'sha256:abc123' },
      ...overrides,
    });

    test.each([
      undefined,
      {},
      { image: {} },
      { image: { tag: undefined } },
      { updateKind: undefined },
      { result: undefined, updateKind: undefined },
    ])('returns the runtime image untouched for container %j', (container) => {
      expect(trigger.getComposeMutationImageReference(container, 'nginx:1.1')).toBe('nginx:1.1');
    });

    test('keeps following the tag while a lagging digest update is adopted', () => {
      expect(trigger.getComposeMutationImageReference(lagContainer(), 'nginx@sha256:abc123')).toBe(
        'nginx:latest',
      );
    });

    test('does not rewrite to the followed tag unless the update is a digest update', () => {
      expect(
        trigger.getComposeMutationImageReference(
          lagContainer({ updateKind: { kind: 'tag', remoteValue: '1.2.4' } }),
          'nginx:1.2.4',
        ),
      ).toBe('nginx:1.2.4');
      expect(
        trigger.getComposeMutationImageReference(
          lagContainer({ updateKind: undefined }),
          'nginx:1.2.4',
        ),
      ).toBe('nginx:1.2.4');
    });

    test('does not rewrite to the followed tag without a lagging channel or a followed tag', () => {
      expect(
        trigger.getComposeMutationImageReference(
          lagContainer({ result: { channelMaturity: { lag: false } } }),
          'nginx@sha256:abc123',
        ),
      ).toBe('nginx@sha256:abc123');
      expect(
        trigger.getComposeMutationImageReference(
          lagContainer({ image: { tag: {} } }),
          'nginx@sha256:abc123',
        ),
      ).toBe('nginx@sha256:abc123');
    });

    test('pins the digest only when digestPinning is on', () => {
      const container = {
        image: { tag: { value: '1.0' } },
        result: { digest: 'sha256:feed01' },
        updateKind: { kind: 'tag', remoteValue: '1.1' },
      };
      expect(trigger.getComposeMutationImageReference(container, 'nginx:1.1')).toBe('nginx:1.1');

      trigger.configuration.digestPinning = true;
      expect(trigger.getComposeMutationImageReference(container, 'nginx:1.1')).toBe(
        'nginx@sha256:feed01',
      );
    });

    test('pins a digest update remote value when the result carries no digest', () => {
      trigger.configuration.digestPinning = true;
      expect(
        trigger.getComposeMutationImageReference(
          { updateKind: { kind: 'digest', remoteValue: 'sha256:cafe02' } },
          'nginx:1.1',
        ),
      ).toBe('nginx@sha256:cafe02');
    });

    test('does not pin the remote value of a tag update', () => {
      trigger.configuration.digestPinning = true;
      expect(
        trigger.getComposeMutationImageReference(
          { updateKind: { kind: 'tag', remoteValue: 'sha256:cafe02' } },
          'nginx:1.1',
        ),
      ).toBe('nginx:1.1');
      expect(trigger.getComposeMutationImageReference({}, 'nginx:1.1')).toBe('nginx:1.1');
    });

    test('keeps an explicit docker.io prefix the compose file wrote', () => {
      expect(
        trigger.getComposeMutationImageReference({}, 'nginx:1.1', ' docker.io/library/nginx:1.0'),
      ).toBe('docker.io/nginx:1.1');
      expect(
        trigger.getComposeMutationImageReference({}, 'nginx:1.1', 'registry.example/docker.io/x:1'),
      ).toBe('nginx:1.1');
    });
  });
});
