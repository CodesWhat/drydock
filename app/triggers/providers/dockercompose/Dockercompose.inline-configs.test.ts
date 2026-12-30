import { watch } from 'node:fs';
import { Readable } from 'node:stream';
import { getState } from '../../../registry/index.js';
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
  const mocks = {
    access: vi.fn().mockResolvedValue(undefined),
    copyFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now() }),
  };
  return { ...actual, default: { ...actual.default, ...mocks }, ...mocks };
});

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, '0')}\0`;
}

function fileArchive(base: string, content: string): Buffer {
  const data = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(base, 0, 'utf8');
  header.write(octal(0o644, 8), 100, 'latin1');
  header.write(octal(0, 8), 108, 'latin1');
  header.write(octal(0, 8), 116, 'latin1');
  header.write(octal(data.length, 12), 124, 'latin1');
  header.fill(0x20, 148, 156);
  header.write('0', 156, 'latin1');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return Buffer.concat([header, data, Buffer.alloc(512 - data.length), Buffer.alloc(1024)]);
}

describe('Dockercompose Compose inline configs', () => {
  let trigger;
  let mockLog;
  let mockDockerApi;
  let order: string[];
  let oldHandle;

  const composeDocument = {
    services: {
      nginx: {
        configs: [
          { source: 'inline_cfg', target: '/etc/repro/inline.txt' },
          'file_cfg',
          { source: 'env_cfg', target: 'run/env.txt' },
        ],
      },
    },
    configs: {
      inline_cfg: { content: 'hello-inline' },
      file_cfg: { file: './file.txt' },
      env_cfg: { environment: 'SOME_VAR' },
    },
  };

  const spec = {
    Id: 'old-id',
    Name: '/nginx',
    Config: { Image: 'nginx:1.0.0', Env: [], Labels: { 'com.docker.compose.project': 'stack' } },
    HostConfig: { AutoRemove: false },
    NetworkSettings: { Networks: {} },
    State: { Running: true },
  } as any;

  function createNewContainer() {
    return {
      inspect: vi.fn().mockResolvedValue({ State: { Running: true } }),
      start: vi.fn(async () => {
        order.push('start new');
      }),
      putArchive: vi.fn(async () => {
        order.push('putArchive new');
      }),
    };
  }

  function arrange() {
    trigger.configuration.dryrun = false;
    const container = makeContainer({ id: 'old-id', name: 'nginx' });
    oldHandle = {
      ...makeDockerContainerHandle({ id: 'old-id', name: 'nginx' }),
      getArchive: vi.fn(async ({ path }: { path: string }) => {
        order.push(`getArchive old ${path}`);
        return Readable.from([fileArchive(path.split('/').pop() as string, `content of ${path}`)]);
      }),
    };
    oldHandle.remove.mockImplementation(async () => {
      order.push('remove old');
    });
    oldHandle.rename.mockImplementation(async () => {
      order.push('rename old');
    });
    oldHandle.stop.mockImplementation(async () => {
      order.push('stop old');
    });
    mockDockerApi.getContainer.mockReturnValueOnce(oldHandle);
    vi.spyOn(trigger, 'pullImage').mockResolvedValue();
    vi.spyOn(trigger, 'inspectContainer').mockResolvedValue(spec);
    vi.spyOn(trigger, 'getComposeFileAsObject').mockResolvedValue(composeDocument);
    return container;
  }

  beforeEach(() => {
    ({ trigger, mockLog, mockDockerApi } = setupDockercomposeTestContext({
      DockercomposeCtor: Dockercompose,
      watchMock: watch,
      getStateMock: getState,
    }));
    vi.spyOn(trigger.getSecurityGate().securityConfig, 'getSecurityConfiguration').mockReturnValue({
      enabled: false,
    } as any);
    order = [];
  });

  test('reads the files before the old container goes and writes them after create, before start', async () => {
    const container = arrange();
    const newContainer = createNewContainer();
    mockDockerApi.createContainer.mockImplementation(async () => {
      order.push('create new');
      return newContainer;
    });

    await trigger.updateContainerWithCompose('/opt/drydock/test/stack.yml', 'nginx', container);

    // Both inline targets are read, in compose order; the `file:` config is not.
    expect(oldHandle.getArchive.mock.calls.map((call) => call[0].path)).toEqual([
      '/etc/repro/inline.txt',
      '/run/env.txt',
    ]);
    expect(order.filter((step) => !step.startsWith('getArchive'))).toEqual([
      'rename old',
      'create new',
      'putArchive new',
      'putArchive new',
      'stop old',
      'start new',
      'remove old',
    ]);
    expect(order.lastIndexOf('getArchive old /run/env.txt')).toBeLessThan(
      order.indexOf('rename old'),
    );
    expect(newContainer.putArchive).toHaveBeenCalledTimes(2);
    expect(newContainer.putArchive).toHaveBeenCalledWith(expect.any(Buffer), { path: '/' });
    const written = newContainer.putArchive.mock.calls[0][0] as Buffer;
    expect(written.toString('utf8', 0, 100).replace(/\0.*$/, '')).toBe('etc/repro/inline.txt');
    expect(written.toString('utf8', 512, 512 + 32)).toBe('content of /etc/repro/inline.txt');
  });

  test('a service without inline configs reads nothing from the old container', async () => {
    const container = arrange();
    vi.mocked(trigger.getComposeFileAsObject).mockResolvedValue({
      services: { nginx: { image: 'nginx' } },
    });
    mockDockerApi.createContainer.mockResolvedValue(createNewContainer());

    await trigger.updateContainerWithCompose('/opt/drydock/test/stack.yml', 'nginx', container);

    expect(oldHandle.getArchive).not.toHaveBeenCalled();
  });

  test('the update still succeeds when the old container cannot give up the file', async () => {
    const container = arrange();
    oldHandle.getArchive.mockRejectedValue(Object.assign(new Error('gone'), { statusCode: 404 }));
    const newContainer = createNewContainer();
    mockDockerApi.createContainer.mockResolvedValue(newContainer);

    await trigger.updateContainerWithCompose('/opt/drydock/test/stack.yml', 'nginx', container);

    expect(newContainer.putArchive).not.toHaveBeenCalled();
    expect(newContainer.start).toHaveBeenCalledTimes(1);
    expect(mockLog.warn).toHaveBeenCalledWith(
      'Skip inline config /etc/repro/inline.txt: not found in the old container',
    );
  });

  test('the update still succeeds when writing into the replacement fails', async () => {
    const container = arrange();
    const newContainer = createNewContainer();
    newContainer.putArchive.mockRejectedValue(new Error('read-only rootfs'));
    mockDockerApi.createContainer.mockResolvedValue(newContainer);

    await trigger.updateContainerWithCompose('/opt/drydock/test/stack.yml', 'nginx', container);

    expect(newContainer.start).toHaveBeenCalledTimes(1);
    expect(mockLog.warn).toHaveBeenCalledWith(
      'Unable to restore inline config /etc/repro/inline.txt (read-only rootfs)',
    );
  });

  test('the update still succeeds when the compose file cannot be read', async () => {
    const container = arrange();
    vi.mocked(trigger.getComposeFileAsObject).mockRejectedValue(new Error('unreadable'));
    const newContainer = createNewContainer();
    mockDockerApi.createContainer.mockResolvedValue(newContainer);

    await trigger.updateContainerWithCompose('/opt/drydock/test/stack.yml', 'nginx', container);

    expect(oldHandle.getArchive).not.toHaveBeenCalled();
    expect(newContainer.putArchive).not.toHaveBeenCalled();
    expect(newContainer.start).toHaveBeenCalledTimes(1);
    expect(mockLog.debug).toHaveBeenCalledWith(expect.stringContaining('unreadable'));
  });

  test('an agent workload never reads compose files from this host', async () => {
    const container = arrange();
    vi.spyOn(trigger, 'isRemoteWorkload').mockReturnValue(true);
    const newContainer = createNewContainer();
    mockDockerApi.createContainer.mockResolvedValue(newContainer);

    await trigger.updateContainerWithCompose('/opt/drydock/test/stack.yml', 'nginx', container);

    expect(oldHandle.getArchive).not.toHaveBeenCalled();
    expect(newContainer.putArchive).not.toHaveBeenCalled();
  });

  test('restores the files into a container rebuilt because Docker deleted it on stop', async () => {
    vi.spyOn(trigger, 'waitContainerRemoved').mockResolvedValue(undefined);
    const container = arrange();
    vi.mocked(trigger.inspectContainer).mockResolvedValue({
      ...spec,
      HostConfig: { ...spec.HostConfig, AutoRemove: true },
    });
    const replacement = createNewContainer();
    replacement.start.mockRejectedValue(new Error('start failed'));
    const restored = createNewContainer();
    mockDockerApi.createContainer
      .mockResolvedValueOnce(replacement)
      .mockResolvedValueOnce(restored);

    await expect(
      trigger.updateContainerWithCompose('/opt/drydock/test/stack.yml', 'nginx', container),
    ).rejects.toThrow('start failed');

    expect(mockDockerApi.createContainer).toHaveBeenCalledTimes(2);
    expect(restored.putArchive).toHaveBeenCalledTimes(2);
    expect(restored.putArchive.mock.invocationCallOrder[1]).toBeLessThan(
      restored.start.mock.invocationCallOrder[0],
    );
  });
});
