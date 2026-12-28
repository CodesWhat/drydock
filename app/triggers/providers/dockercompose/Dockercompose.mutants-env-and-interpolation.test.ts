import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { getState } from '../../../registry/index.js';
import Dockercompose, {
  preserveExplicitDockerIoPrefix,
  testable_getImageRepositoryKey,
  testable_hasExplicitRegistryHost,
  testable_normalizeImplicitLatest,
  testable_resolveComposeInterpolation,
} from './Dockercompose.js';
import {
  makeCompose,
  makeContainer,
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

describe('Dockercompose mutation hardening: env files, interpolation and image matching', () => {
  let trigger;
  let mockLog;

  beforeEach(() => {
    ({ trigger, mockLog } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    fs.access.mockResolvedValue(undefined);
    fs.readFile.mockResolvedValue(Buffer.from(''));
    fs.stat.mockResolvedValue({ mtimeMs: Date.now() });
  });

  const resolveWithEnv = async (envText: string, images: Record<string, string>) => {
    fs.readFile.mockResolvedValue(envText);
    const services = Object.fromEntries(Object.entries(images).map(([k, image]) => [k, { image }]));
    const resolved = await trigger.getComposeResolvedImages(['/srv/stack/compose.yml'], {
      services,
    });
    return Object.fromEntries(resolved);
  };

  describe('project .env parsing', () => {
    test.each([
      ['plain assignment', 'A=1', 'x:1'],
      ['colon assignment with indentation', '  A: 1', 'x:1'],
      ['export prefix', 'export A=1', 'x:1'],
      ['export prefix with extra spaces', 'export    A=1', 'x:1'],
      ['CRLF line endings', 'A=1\r\nB=2', 'x:1'],
      ['trailing comment', 'A=1 # note', 'x:1'],
      ['trailing comment after several spaces', 'A=1   # note', 'x:1'],
      ['hash without leading whitespace is part of the value', 'A=1#note', 'x:1#note'],
      ['escaped dollar', 'A=a\\$b', 'x:a$b'],
      ['single quoted value', "A='1 2'", 'x:1 2'],
      ['single quoted escaped quote', "A='it\\'s'", "x:it's"],
      ['single quoted value starting with an escaped quote', "A='\\'abc'", "x:'abc"],
      ['double quoted value starting with an escaped quote', 'A="\\"abc"', 'x:"abc'],
      ['single quoted multi-line value', "A='one\ntwo'", 'x:one\ntwo'],
      ['single quoted empty value', "A=''", 'x:'],
      ['single quoted with trailing comment', "A='1' # note", 'x:1'],
      ['double quoted value', 'A="1 2"', 'x:1 2'],
      ['double quoted empty value', 'A=""', 'x:'],
      ['double quoted multi-line value', 'A="one\ntwo"', 'x:one\ntwo'],
      ['double quoted newline escape', 'A="a\\nb"', 'x:a\nb'],
      ['double quoted carriage return escape', 'A="a\\rb"', 'x:a\rb'],
      ['double quoted tab escape', 'A="a\\tb"', 'x:a\tb'],
      ['double quoted backslash escape', 'A="a\\\\b"', 'x:a\\b'],
      ['double quoted quote escape', 'A="a\\"b"', 'x:a"b'],
      ['double quoted dollar escape', 'A="cost\\$5"', 'x:cost$5'],
      ['double quoted with trailing comment', 'A="1" # note', 'x:1'],
      ['double quoted brace interpolation of an earlier key', 'B=2\nA="v${B}"', 'x:v2'],
      ['unquoted interpolation of an earlier key', 'B=2\nA=v${B}', 'x:v2'],
    ])('resolves %s', async (_name, envText, expected) => {
      expect(await resolveWithEnv(envText, { svc: 'x:${A}' })).toEqual({ svc: expected });
    });

    test.each([
      ['a comment line that mentions an assignment', '# note A=1'],
      ['an assignment hidden behind a U+2028 separator', 'A=1 junk'],
      ['single quoted text after the closing quote', "A='1' junk"],
      ['an unterminated single quote', "A='unterminated"],
      ['an unterminated single quote swallowing the next line', "A='unterminated\nB=2"],
      ['an unterminated double quote', 'A="unterminated'],
      ['an unterminated double quote swallowing the next line', 'A="unterminated\nB=2'],
      ['double quoted text after the closing quote', 'A="1" junk'],
      ['an unknown double quote escape', 'A="a\\qb"'],
      ['a bare dollar inside double quotes', 'A="a$b"'],
      ['a quote character inside an unquoted value', 'A=ab"c'],
      ['a backtick inside an unquoted value', 'A=a`b`'],
      ['a command substitution', 'A=$(cmd)'],
      ['a bare dollar in an unquoted value', 'A=a$b'],
      ['a key invalidated after it was defined', "A=1\nA='x' junk\nA=3"],
      ['a key invalidated by a bare dollar after it was defined', 'A=1\nA=$b\nA=3'],
      ['a key invalidated by a double quote error', 'A=1\nA="x" junk\nA=3'],
    ])('leaves the variable unresolved for %s', async (_name, envText) => {
      expect(await resolveWithEnv(envText, { svc: 'x:${A}' })).toEqual({ svc: 'x:${A}' });
    });

    test('keeps parsing the lines after an empty quoted value', async () => {
      expect(
        await resolveWithEnv('A=\'\'\nB=2\nC=""\nD=4', {
          a: 'x:${A}',
          b: 'x:${B}',
          c: 'x:${C}',
          d: 'x:${D}',
        }),
      ).toEqual({ a: 'x:', b: 'x:2', c: 'x:', d: 'x:4' });
    });

    test('stops a multi-line quoted value at the first unescaped closing quote', async () => {
      expect(
        await resolveWithEnv("A='one\\'\ntwo'\nB=2\nC=\"x\\\\\"\nD=4", {
          a: 'x:${A}',
          b: 'x:${B}',
          c: 'x:${C}',
          d: 'x:${D}',
        }),
      ).toEqual({ a: "x:one'\ntwo", b: 'x:2', c: 'x:x\\', d: 'x:4' });
    });

    test('decodes a Uint8Array .env file and tolerates a missing one', async () => {
      fs.readFile.mockResolvedValue(Buffer.from('A=7'));
      const compose = { services: { svc: { image: 'x:${A}' } } };
      expect(
        Object.fromEntries(
          await trigger.getComposeResolvedImages(['/srv/stack/compose.yml'], compose),
        ),
      ).toEqual({ svc: 'x:7' });

      fs.readFile.mockRejectedValue(new Error('ENOENT'));
      expect(
        Object.fromEntries(
          await trigger.getComposeResolvedImages(['/srv/stack/compose.yml'], compose),
        ),
      ).toEqual({ svc: 'x:${A}' });
    });

    test('reads the .env that sits next to the first compose file', async () => {
      fs.readFile.mockResolvedValue('A=1');
      await trigger.getComposeResolvedImages(['/srv/stack/compose.yml', '/srv/other/extra.yml'], {
        services: { svc: { image: 'x:${A}' } },
      });
      expect(fs.readFile).toHaveBeenCalledWith('/srv/stack/.env', 'utf8');
    });

    test('does not read any .env when no service image is interpolated', async () => {
      fs.readFile.mockClear();
      const resolved = await trigger.getComposeResolvedImages(['/srv/stack/compose.yml'], {
        services: { svc: { image: 'x:1' }, other: { image: 42 }, odd: 'not-an-object' },
      });
      expect(resolved.size).toBe(0);
      expect(fs.readFile).not.toHaveBeenCalled();
    });

    test('resolves only the repository when the tag stays interpolated', async () => {
      expect(await resolveWithEnv('REG=ghcr.io', { svc: '${REG}/app:${TAG}' })).toEqual({
        svc: 'ghcr.io/app:${TAG}',
      });
    });

    test('skips services whose image is not a string while resolving the rest', async () => {
      fs.readFile.mockResolvedValue('A=1');
      const resolved = await trigger.getComposeResolvedImages(['/srv/stack/compose.yml'], {
        services: { build: { build: '.' }, svc: { image: 'x:${A}' } },
      });
      expect(Object.fromEntries(resolved)).toEqual({ svc: 'x:1' });
    });
  });

  describe('compose interpolation', () => {
    test.each([
      ['${A}', {}, '${A}'],
      ['${A}', { A: 'v' }, 'v'],
      ['${A:-fb}', {}, 'fb'],
      ['${A:-fb}', { A: '' }, 'fb'],
      ['${A:-fb}', { A: 'v' }, 'v'],
      ['${A-fb}', {}, 'fb'],
      ['${A-fb}', { A: '' }, ''],
      ['plain', {}, 'plain'],
    ])('resolves %s against %j as %j', (value, environment, expected) => {
      expect(testable_resolveComposeInterpolation(value, environment)).toBe(expected);
    });
  });

  describe('interpolated image refusal', () => {
    const refuse = (current: string) =>
      trigger.assertComposeImageNotInterpolated('compose.yml', [{ service: 'svc', current }]);

    test('names a single variable and the full remedy', () => {
      expect(() => refuse('${REG}/app:1')).toThrow(
        new Error(
          'Compose service svc in compose.yml sets its image through a variable (REG) in "${REG}/app:1"; refusing to rewrite the compose file and flatten it to a literal tag. Update the variable yourself (for example in the .env file) and recreate the service. Set the envfile option on this action to let drydock stage the new tag in that env file.',
        ),
      );
    });

    test('names every variable once, in order, when there are several', () => {
      expect(() => refuse('${REG}/app:${TAG}-${REG}')).toThrow(
        new Error(
          'Compose service svc in compose.yml sets its image through variables (REG, TAG) in "${REG}/app:${TAG}-${REG}"; refusing to rewrite the compose file and flatten it to a literal tag. Update those variables yourself (for example in the .env file) and recreate the service. Set the envfile option on this action to let drydock stage the new tag in that env file.',
        ),
      );
    });

    test('recognises a bare $VAR reference with its full name', () => {
      expect(() => refuse('app:$TAG1')).toThrow('a variable (TAG1) in');
      expect(() => refuse('app:${TAG:-latest}')).toThrow('a variable (TAG) in');
    });

    const variablesOf = (current: string) => {
      try {
        refuse(current);
      } catch (error) {
        return /\(([^)]*)\) in /.exec((error as Error).message)?.[1].split(', ');
      }
      return [];
    };

    test.each([
      ['repo:$TAG$$X', ['TAG']],
      ['$$TAG', []],
      ['$$$TAG', ['TAG']],
      ['${TAG}$$', ['TAG']],
      ['repo:$$', []],
      ['repo:$$${TAG}', ['TAG']],
      ['repo:$${TAG}', []],
    ])('keeps $$ escapes from changing the variables found in %s', (current, expected) => {
      expect(variablesOf(current)).toEqual(expected);
    });

    test('does not resolve an escaped $${VAR} as an interpolation', () => {
      expect(testable_resolveComposeInterpolation('$${A}', { A: 'v' })).toBe('$${A}');
      expect(testable_resolveComposeInterpolation('$$${A}', { A: 'v' })).toBe('$$v');
    });

    test('treats an escaped $$ as a literal dollar', () => {
      expect(() => refuse('app:$$LITERAL')).not.toThrow();
      expect(() => refuse('app:1')).not.toThrow();
      expect(() => refuse(undefined as unknown as string)).not.toThrow();
    });
  });

  describe('repository continuity with interpolated images', () => {
    const check = (current: string, runtimeImage: string, currentResolved?: string) =>
      trigger.assertComposeRepositoryContinuity('compose.yml', [
        { service: 'svc', current, currentResolved, runtimeImage, container: { name: 'web' } },
      ]);

    test('accepts a default-resolvable repository that carries a port', () => {
      expect(() => check('reg:5000/${A:-b}/x:1', 'reg:5000/b/x:1')).not.toThrow();
    });

    test('accepts a default-resolvable repository with neither tag nor slash', () => {
      expect(() => check('${APP-nginx}', 'nginx:1')).not.toThrow();
    });

    test('refuses a different repository and names both images', () => {
      expect(() => check('nginx:1', 'redis:7')).toThrow(
        'Compose service svc in compose.yml declares image nginx:1 but container web runs redis:7; refusing to rewrite a different repository',
      );
    });

    test('refuses an interpolated repository that cannot be resolved', () => {
      expect(() => check('${REG}/app:1', 'ghcr.io/app:1')).toThrow('declares image');
    });

    test('trusts the authoritative resolved image for an interpolated service', () => {
      expect(() => check('${REG}/app:1', 'ghcr.io/app:1', 'ghcr.io/app:1')).not.toThrow();
    });

    test('compares repositories across the docker.io aliases', () => {
      expect(() => check('docker.io/library/nginx:1', 'nginx:2')).not.toThrow();
      expect(() => check('myorg/library/nginx:1', 'myorg/nginx:2')).toThrow('declares image');
      expect(() => check('myreg.io/docker.io/x:1', 'myreg.io/x:2')).toThrow('declares image');
    });
  });

  describe('buildVersionMappingsForCompose resolved images', () => {
    const container = (name: string) =>
      makeContainer({ name, imageName: 'nginx', tagValue: '1.0.0', remoteValue: '1.1.0' });

    test('keeps the written image for a plain service even when a resolved image is known', () => {
      const compose = makeCompose({ nginx: { image: 'nginx:1.0.0' } });
      const [mapping] = trigger.buildVersionMappingsForCompose(
        [container('nginx')],
        compose,
        new Map([['nginx', 'other:9']]),
      );
      expect(mapping.currentResolved).toBe('nginx:1.0.0');
    });

    test('prefers the resolved image for an interpolated service', () => {
      const compose = makeCompose({ nginx: { image: 'nginx:${TAG}' } });
      const mappings = trigger.buildVersionMappingsForCompose(
        [container('nginx')],
        compose,
        new Map([['nginx', 'nginx:1.0.0']]),
      );
      expect(mappings).toEqual([]);
    });
  });

  describe('reconcileComposeMappings', () => {
    const mapping = (overrides = {}) => ({
      service: 'svc',
      current: 'nginx:1.0.0',
      runtimeImage: 'nginx:1.0.0',
      runtimeNormalized: 'nginx:1.0.0',
      container: { name: 'web' },
      ...overrides,
    });

    test('defaults to warn and logs the mismatch exactly', () => {
      trigger.configuration.reconciliationMode = '';
      trigger.reconcileComposeMappings('compose.yml', [
        mapping({ runtimeImage: 'nginx:1.0.1', runtimeNormalized: 'nginx:1.0.1' }),
      ]);
      expect(mockLog.warn).toHaveBeenCalledWith(
        'Compose reconciliation mismatch for compose.yml service svc: runtime=nginx:1.0.1 compose=nginx:1.0.0 (continuing because reconciliationMode=warn)',
      );
    });

    test('blocks on a tag mismatch only in block mode', () => {
      trigger.configuration.reconciliationMode = 'block';
      expect(() =>
        trigger.reconcileComposeMappings('compose.yml', [
          mapping({ runtimeImage: 'nginx:1.0.1', runtimeNormalized: 'nginx:1.0.1' }),
        ]),
      ).toThrow(
        'Compose reconciliation mismatch for compose.yml service svc: runtime=nginx:1.0.1 compose=nginx:1.0.0 (blocking update because reconciliationMode=block)',
      );
    });

    test('stays silent when runtime and compose agree after normalising latest', () => {
      trigger.reconcileComposeMappings('compose.yml', [
        mapping({
          current: 'nginx',
          runtimeImage: 'nginx:latest',
          runtimeNormalized: 'nginx:latest',
        }),
      ]);
      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    test('does no tag reconciliation at all in off mode', () => {
      trigger.configuration.reconciliationMode = 'off';
      trigger.reconcileComposeMappings('compose.yml', [
        mapping({ runtimeImage: 'nginx:1.0.1', runtimeNormalized: 'nginx:1.0.1' }),
      ]);
      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    test('still refuses a different repository in off mode', () => {
      trigger.configuration.reconciliationMode = 'off';
      expect(() =>
        trigger.reconcileComposeMappings('compose.yml', [
          mapping({ runtimeImage: 'redis:7', runtimeNormalized: 'redis:7' }),
        ]),
      ).toThrow('refusing to rewrite a different repository');
    });

    test('prefers the authoritative resolved image over the written one', () => {
      trigger.configuration.reconciliationMode = 'block';
      trigger.reconcileComposeMappings('compose.yml', [
        mapping({
          current: 'nginx:${TAG}',
          currentResolved: 'nginx:1.0.0',
        }),
      ]);
      expect(mockLog.warn).not.toHaveBeenCalled();
    });

    test('skips tag reconciliation for an image that stays interpolated', () => {
      trigger.configuration.reconciliationMode = 'block';
      trigger.reconcileComposeMappings('compose.yml', [
        mapping({
          current: '${APP-nginx}:${TAG}',
          runtimeImage: 'nginx:1.0.1',
          runtimeNormalized: 'nginx:1.0.1',
        }),
      ]);
      expect(mockLog.warn).not.toHaveBeenCalled();
    });
  });

  describe('image helpers', () => {
    test('normalizeImplicitLatest leaves digests and registry-only references alone', () => {
      expect(testable_normalizeImplicitLatest('nginx')).toBe('nginx:latest');
      expect(testable_normalizeImplicitLatest('nginx@abc')).toBe('nginx@abc');
      expect(testable_normalizeImplicitLatest('localhost:5000/')).toBe('localhost:5000/');
      expect(testable_normalizeImplicitLatest('')).toBe('');
      expect(testable_normalizeImplicitLatest(undefined)).toBeUndefined();
    });

    test('hasExplicitRegistryHost tolerates empty references', () => {
      expect(testable_hasExplicitRegistryHost(undefined as unknown as string)).toBe(false);
      expect(testable_hasExplicitRegistryHost('')).toBe(false);
      expect(testable_hasExplicitRegistryHost('localhost/app')).toBe(true);
      expect(testable_hasExplicitRegistryHost('team/app')).toBe(false);
    });

    test('getImageRepositoryKey keeps a nested docker.io segment and library namespace', () => {
      expect(testable_getImageRepositoryKey('myreg.io/docker.io/x:1')).toBe('myreg.io/docker.io/x');
      expect(testable_getImageRepositoryKey('myorg/library/nginx')).toBe('myorg/library/nginx');
      expect(testable_getImageRepositoryKey('index.docker.io/library/nginx:1')).toBe('nginx');
    });

    test('preserveExplicitDockerIoPrefix only matches a leading docker.io', () => {
      expect(preserveExplicitDockerIoPrefix('xdocker.io/nginx:1', 'nginx:2')).toBe('nginx:2');
      expect(preserveExplicitDockerIoPrefix('  docker.io/nginx:1', 'nginx:2')).toBe(
        'docker.io/nginx:2',
      );
      expect(preserveExplicitDockerIoPrefix('docker.io/nginx:1', 'ghcr.io/x/nginx:2')).toBe(
        'ghcr.io/x/nginx:2',
      );
      expect(preserveExplicitDockerIoPrefix(undefined, 'nginx:2')).toBe('nginx:2');
    });
  });

  describe('compose service lookup', () => {
    test('logs which registry manager it resolved the image from', () => {
      trigger.mapCurrentVersionToUpdateVersion(
        makeCompose({ nginx: { image: 'nginx:1.0.0' } }),
        makeContainer({ name: 'nginx' }),
      );
      expect(mockLog.debug).toHaveBeenCalledWith('Get hub registry manager');
    });

    test('returns undefined, without throwing, when a labelled service is not in a compose file with no services', () => {
      const container = makeContainer({
        name: 'web',
        labels: { 'com.docker.compose.service': 'web' },
      });
      expect(trigger.mapCurrentVersionToUpdateVersion({}, container)).toBeUndefined();
      expect(mockLog.warn).toHaveBeenCalledWith(
        expect.stringContaining('Could not find service for container web'),
      );
    });
  });

  describe('error codes', () => {
    test('rethrows a null rejection from the default file probe untouched', async () => {
      trigger.configuration.file = '/opt/drydock/test/compose.yml';
      fs.access.mockRejectedValueOnce(null);
      await expect(trigger.initTrigger()).rejects.toBeNull();
    });

    test('words the log by the error code', async () => {
      trigger.configuration.file = '/opt/drydock/test/compose.yml';
      fs.access.mockRejectedValueOnce(Object.assign(new Error('no'), { code: 'EACCES' }));
      await expect(trigger.initTrigger()).rejects.toThrow('no');
      expect(mockLog.error).toHaveBeenCalledWith(
        'The default file /opt/drydock/test/compose.yml permission denied (use socket proxy or adjust file permissions/group_add; break-glass root mode requires DD_RUN_AS_ROOT=true + DD_ALLOW_INSECURE_ROOT=true)',
      );

      fs.access.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 42 }));
      await expect(trigger.initTrigger()).rejects.toThrow('gone');
      expect(mockLog.error).toHaveBeenLastCalledWith(
        'The default file /opt/drydock/test/compose.yml does not exist',
      );
    });
  });
});
