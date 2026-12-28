import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import { getState } from '../../../registry/index.js';
import Docker from '../docker/Docker.js';
import Dockercompose from './Dockercompose.js';
import { makeContainer, setupDockercomposeTestContext } from './Dockercompose.test.helpers.js';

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
      stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now(), isFile: () => true }),
      realpath: vi.fn(async (filePath: string) => filePath),
    },
    access: vi.fn().mockResolvedValue(undefined),
    copyFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now(), isFile: () => true }),
    realpath: vi.fn(async (filePath: string) => filePath),
  };
});

const COMPOSE_FILE = '/stack/compose.yml';
const TAG_IMAGE = 'ghcr.io/icoretech/codex-pooler:${CODEX_POOLER_IMAGE_TAG}';

describe('Dockercompose env-file tag preview (S1, read-only)', () => {
  let trigger;
  let mockLog;

  const container = makeContainer({
    name: 'app',
    imageName: 'ghcr.io/icoretech/codex-pooler',
    tagValue: '1.0.0',
    remoteValue: '1.1.0',
    labels: { 'com.docker.compose.service': 'app' },
  });

  const stubCompose = (services: Record<string, unknown>) => {
    vi.spyOn(trigger, 'resolveComposeFilesForContainer').mockResolvedValue([COMPOSE_FILE]);
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue({ services });
  };

  const stubEnvFile = (files: Record<string, string>) => {
    fs.readFile.mockImplementation(async (filePath) =>
      String(filePath) in files ? files[String(filePath)] : Buffer.from(''),
    );
  };

  const stubBasePreview = (newImage = 'ghcr.io/icoretech/codex-pooler:1.1.0') =>
    vi.spyOn(Docker.prototype, 'preview').mockResolvedValue({ newImage } as never);

  beforeEach(() => {
    ({ trigger, mockLog } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    fs.access.mockResolvedValue(undefined);
    fs.readFile.mockResolvedValue(Buffer.from(''));
    fs.stat.mockResolvedValue({ mtimeMs: Date.now(), isFile: () => true });
    fs.realpath.mockImplementation(async (filePath: string) => filePath);
    fs.writeFile.mockClear();
    fs.rename.mockClear();
    trigger.configuration.file = undefined;
    delete process.env.CODEX_POOLER_IMAGE_TAG;
  });

  afterEach(() => {
    delete process.env.CODEX_POOLER_IMAGE_TAG;
    vi.restoreAllMocks();
  });

  describe('configuration', () => {
    test('accepts the envfile option and leaves it unset by default', () => {
      expect(trigger.validateConfiguration({ file: COMPOSE_FILE }).envfile).toBeUndefined();
      expect(
        trigger.validateConfiguration({ file: COMPOSE_FILE, envfile: '/stack/.env' }).envfile,
      ).toBe('/stack/.env');
    });

    test.each([
      [undefined, undefined],
      ['', undefined],
      ['   ', undefined],
      [' .env ', '.env'],
    ])('getComposeEnvFileSetting(%j) is %j', (envfile, expected) => {
      trigger.configuration.envfile = envfile;
      expect(trigger.getComposeEnvFileSetting()).toBe(expected);
    });
  });

  test('#1831: previews the env change and lists both services that share the variable', async () => {
    stubBasePreview();
    stubCompose({
      db: { image: 'postgres:16' },
      app: { image: TAG_IMAGE },
      migrate: { image: TAG_IMAGE, restart: 'no' },
    });
    stubEnvFile({ '/stack/.env': 'CODEX_POOLER_IMAGE_TAG=1.0.0\nOTHER=1\n' });
    trigger.configuration.envfile = '.env';
    trigger.configuration.dryrun = false;

    const result = await trigger.preview(container);

    expect(result).toEqual({
      newImage: 'ghcr.io/icoretech/codex-pooler:1.1.0',
      compose: {
        files: [COMPOSE_FILE],
        paths: [COMPOSE_FILE],
        service: 'app',
        mutation: { intent: 'update-compose-env-tag', dryRun: false, willWrite: true },
        envTag: {
          ok: true,
          envFile: '/stack/.env',
          variable: 'CODEX_POOLER_IMAGE_TAG',
          currentValue: '1.0.0',
          nextValue: '1.1.0',
          services: ['app', 'migrate'],
          summary: 'CODEX_POOLER_IMAGE_TAG: 1.0.0 -> 1.1.0 in /stack/.env',
          fingerprint: createHash('sha256')
            .update('CODEX_POOLER_IMAGE_TAG=1.0.0\nOTHER=1\n')
            .digest('hex'),
        },
      },
    });
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(fs.rename).not.toHaveBeenCalled();
  });

  test('refuses a digest-only update in the preview, before resolving the env file', async () => {
    stubBasePreview('ghcr.io/icoretech/codex-pooler:1.0.0');
    stubCompose({ app: { image: TAG_IMAGE } });
    stubEnvFile({ '/stack/.env': 'CODEX_POOLER_IMAGE_TAG=1.0.0\n' });
    const resolveSpy = vi.spyOn(trigger, 'resolveComposeEnvFilePath');
    trigger.configuration.envfile = '.env';
    const digestContainer = makeContainer({
      name: 'app',
      imageName: 'ghcr.io/icoretech/codex-pooler',
      tagValue: '1.0.0',
      updateKind: 'digest',
      remoteValue: 'sha256:abc',
      labels: { 'com.docker.compose.service': 'app' },
    });

    const result = await trigger.preview(digestContainer);

    expect(result.compose.envTag).toMatchObject({
      ok: false,
      code: 'digest-update-not-stageable',
      reason: expect.stringContaining('digest-only'),
    });
    expect(result.compose.mutation.willWrite).toBe(false);
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  test('an absolute env file path inside the stack is used as configured, and dry-run is reported', async () => {
    stubBasePreview();
    stubCompose({ app: { image: TAG_IMAGE } });
    stubEnvFile({ '/stack/config/versions.env': 'CODEX_POOLER_IMAGE_TAG=1.0.0\n' });
    trigger.configuration.envfile = '/stack/config/versions.env';
    trigger.configuration.dryrun = true;

    const result = await trigger.preview(container);

    expect(result.compose.envTag).toMatchObject({
      ok: true,
      envFile: '/stack/config/versions.env',
    });
    expect(result.compose.mutation).toEqual({
      intent: 'update-compose-env-tag',
      dryRun: true,
      willWrite: false,
    });
  });

  test('shows the refusal reason instead of throwing when the env change cannot be made', async () => {
    stubBasePreview();
    stubCompose({ app: { image: TAG_IMAGE } });
    stubEnvFile({ '/stack/.env': 'OTHER=1\n' });
    trigger.configuration.envfile = '.env';

    const result = await trigger.preview(container);

    expect(result.compose.envTag).toMatchObject({
      ok: false,
      code: 'variable-not-in-env-file',
      reason: expect.stringContaining('CODEX_POOLER_IMAGE_TAG'),
    });
    expect(result.compose.mutation.willWrite).toBe(false);
    expect(result.compose).not.toHaveProperty('patch');
  });

  test('refuses with invalid-tag when the update image carries no usable tag', async () => {
    stubBasePreview('ghcr.io/icoretech/codex-pooler');
    stubCompose({ app: { image: TAG_IMAGE } });
    stubEnvFile({ '/stack/.env': 'CODEX_POOLER_IMAGE_TAG=1.0.0\n' });
    trigger.configuration.envfile = '.env';

    const result = await trigger.preview(container);

    expect(result.compose.envTag).toMatchObject({ ok: false, code: 'invalid-tag' });
  });

  test('refuses when the variable is set in the process environment', async () => {
    stubBasePreview();
    stubCompose({ app: { image: TAG_IMAGE } });
    stubEnvFile({ '/stack/.env': 'CODEX_POOLER_IMAGE_TAG=1.0.0\n' });
    trigger.configuration.envfile = '.env';
    process.env.CODEX_POOLER_IMAGE_TAG = '0.9.0';

    const result = await trigger.preview(container);

    expect(result.compose.envTag).toMatchObject({ ok: false, code: 'variable-in-process-env' });
  });

  test('without an opt-in env file an interpolated image is refused exactly as before', async () => {
    stubBasePreview();
    stubCompose({ app: { image: TAG_IMAGE } });
    stubEnvFile({ '/stack/.env': 'CODEX_POOLER_IMAGE_TAG=1.0.0\n' });

    await expect(trigger.preview(container)).rejects.toThrow(
      /sets its image through a variable \(CODEX_POOLER_IMAGE_TAG\)/,
    );

    trigger.configuration.envfile = '   ';
    await expect(trigger.preview(container)).rejects.toThrow(
      /sets its image through a variable \(CODEX_POOLER_IMAGE_TAG\)/,
    );
  });

  test('refuses an env file that resolves outside the compose project directory', async () => {
    stubBasePreview();
    stubCompose({ app: { image: TAG_IMAGE } });
    stubEnvFile({ '/etc/shadow.env': 'CODEX_POOLER_IMAGE_TAG=1.0.0\n' });
    fs.realpath.mockImplementation(async (filePath: string) =>
      filePath === '/stack/.env' ? '/etc/shadow.env' : filePath,
    );
    trigger.configuration.envfile = '.env';

    const result = await trigger.preview(container);

    expect(result.compose.envTag).toMatchObject({ ok: false, code: 'env-file-outside-stack' });
    expect(result.compose.mutation.willWrite).toBe(false);
  });

  test('refuses an env file that is not a regular file', async () => {
    stubBasePreview();
    stubCompose({ app: { image: TAG_IMAGE } });
    fs.stat.mockResolvedValue({ mtimeMs: Date.now(), isFile: () => false });
    trigger.configuration.envfile = '.env';

    const result = await trigger.preview(container);

    expect(result.compose.envTag).toMatchObject({ ok: false, code: 'env-file-not-regular' });
    expect(result.compose.mutation.willWrite).toBe(false);
  });

  test('the update path still refuses an interpolated image when an env file is configured', async () => {
    stubCompose({ app: { image: TAG_IMAGE } });
    stubEnvFile({ '/stack/.env': 'CODEX_POOLER_IMAGE_TAG=1.0.0\n' });
    trigger.configuration.envfile = '.env';
    trigger.configuration.dryrun = false;
    const mutateSpy = vi.spyOn(trigger, 'mutateComposeFile');

    await expect(
      trigger.recreateContainer(
        {},
        {},
        'ghcr.io/icoretech/codex-pooler:1.1.0',
        container as any,
        mockLog,
      ),
    ).rejects.toThrow(/sets its image through a variable \(CODEX_POOLER_IMAGE_TAG\)/);

    expect(mutateSpy).not.toHaveBeenCalled();
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  test('a non-interpolated image keeps the regular compose preview when an env file is configured', async () => {
    stubBasePreview('ghcr.io/icoretech/codex-pooler:1.1.0');
    stubCompose({ app: { image: 'ghcr.io/icoretech/codex-pooler:1.0.0' } });
    trigger.configuration.envfile = '.env';
    trigger.configuration.dryrun = false;

    const result = await trigger.preview(container);

    expect(result.compose).not.toHaveProperty('envTag');
    expect(result.compose.mutation).toEqual({
      intent: 'update-compose-service-image',
      dryRun: false,
      willWrite: true,
    });
    expect(result.compose.patch.diff).toContain('+  image: ghcr.io/icoretech/codex-pooler:1.1.0');
  });
});
