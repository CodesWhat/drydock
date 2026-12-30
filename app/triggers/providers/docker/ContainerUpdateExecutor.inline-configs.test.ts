import { Readable } from 'node:stream';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const { mockReadFile, mockIsOperationCancelRequested } = vi.hoisted(() => ({
  mockReadFile: vi.fn(),
  mockIsOperationCancelRequested: vi.fn(() => false),
}));

vi.mock('node:fs/promises', () => ({
  default: { readFile: mockReadFile },
}));

vi.mock('../../../store/update-operation.js', () => ({
  getInProgressOperationByContainerIdentity: vi.fn(() => undefined),
  getInProgressOperationByContainerId: vi.fn(() => undefined),
  getOperationById: vi.fn(() => undefined),
  insertOperation: vi.fn(() => ({ id: 'op-1' })),
  reopenTerminalOperation: vi.fn(() => ({ id: 'op-1' })),
  updateOperation: vi.fn(),
  markOperationTerminal: vi.fn(),
  getActiveOperationByContainerIdentity: vi.fn(),
  getActiveOperationByContainerId: vi.fn(),
  isOperationCancelRequested: mockIsOperationCancelRequested,
  getRecentTerminalSucceededOperationByContainerIdentity: vi.fn(() => undefined),
  hasOtherActiveOperationByContainerIdentity: vi.fn(() => false),
  OperationCancelledError: class extends Error {},
}));

import ContainerUpdateExecutor from './ContainerUpdateExecutor.js';

const COMPOSE_TEXT = `
services:
  web:
    configs:
      - source: inline_cfg
        target: /etc/repro/inline.txt
configs:
  inline_cfg:
    content: hello-inline
`;

const COMPOSE_LABELS = {
  'com.docker.compose.project.config_files': '/srv/stack/compose.yaml',
  'com.docker.compose.service': 'web',
};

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

function createLog() {
  return { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
}

function setup(options: { running?: boolean; labels?: Record<string, string> } = {}) {
  const order: string[] = [];
  const currentContainer = {
    rename: vi.fn(async () => {
      order.push('rename old');
    }),
    getArchive: vi.fn(async ({ path }: { path: string }) => {
      order.push(`getArchive old ${path}`);
      return Readable.from([fileArchive('inline.txt', 'hello-inline')]);
    }),
  };
  const newContainer = {
    inspect: vi.fn().mockResolvedValue({ Id: 'new-container-id', State: { Running: true } }),
    putArchive: vi.fn(async () => {
      order.push('putArchive new');
    }),
  };
  const context = {
    dockerApi: { getContainer: vi.fn() },
    auth: undefined,
    newImage: 'nginx:1.27.5-alpine',
    currentContainer,
    currentContainerSpec: {
      Name: '/web',
      Id: 'old-container-id',
      State: { Running: options.running ?? true },
      HostConfig: { AutoRemove: false },
      Config: { Image: 'nginx:1.27.0-alpine', Labels: options.labels ?? COMPOSE_LABELS },
    },
    currentImageLabels: {},
  };
  const executor = new ContainerUpdateExecutor({
    getConfiguration: () => ({ dryrun: false }),
    getTriggerId: vi.fn(() => 'docker.update'),
    getRollbackConfig: vi.fn(() => ({ autoRollback: false })),
    stopContainer: vi.fn(async () => {
      order.push('stop old');
    }),
    waitContainerRemoved: vi.fn().mockResolvedValue(undefined),
    removeContainer: vi.fn(async () => {
      order.push('remove old');
    }),
    createContainer: vi.fn(async () => {
      order.push('create new');
      return newContainer;
    }),
    startContainer: vi.fn(async () => {
      order.push('start new');
    }),
    pullImage: vi.fn().mockResolvedValue(undefined),
    cloneContainer: vi.fn(() => ({ cloned: true })),
    getCloneRuntimeConfigOptions: vi.fn().mockResolvedValue({ runtime: true }),
    isContainerNotFoundError: vi.fn(() => false),
    recordRollbackTelemetry: vi.fn(),
    buildRuntimeConfigCompatibilityError: vi.fn(() => undefined),
    hasHealthcheckConfigured: vi.fn(() => false),
    waitForContainerHealthy: vi.fn().mockResolvedValue(undefined),
  } as never) as ContainerUpdateExecutor;
  executor.postStartLivenessGraceMs = 0;
  return { executor, context, currentContainer, newContainer, order };
}

function createContainer(overrides = {}) {
  return {
    id: 'container-id',
    name: 'web',
    image: { name: 'nginx', tag: { value: '1.27.0-alpine' } },
    updateKind: { localValue: '1.27.0-alpine', remoteValue: '1.27.5-alpine' },
    ...overrides,
  };
}

describe('ContainerUpdateExecutor Compose inline configs', () => {
  beforeEach(() => {
    mockReadFile.mockReset();
    mockReadFile.mockResolvedValue(COMPOSE_TEXT);
    mockIsOperationCancelRequested.mockReturnValue(false);
  });

  test('copies the file after create and before start, while the old container still exists', async () => {
    const { executor, context, currentContainer, newContainer, order } = setup();

    await expect(
      executor.execute(context as never, createContainer() as never, createLog()),
    ).resolves.toBe(true);

    expect(mockReadFile).toHaveBeenCalledWith('/srv/stack/compose.yaml', 'utf8');
    expect(currentContainer.getArchive).toHaveBeenCalledWith({ path: '/etc/repro/inline.txt' });
    expect(newContainer.putArchive).toHaveBeenCalledWith(expect.any(Buffer), { path: '/' });
    // The old container is read while it is untouched, and not removed
    // until the replacement has started.
    expect(order).toEqual([
      'getArchive old /etc/repro/inline.txt',
      'rename old',
      'create new',
      'putArchive new',
      'stop old',
      'start new',
      'remove old',
    ]);
    const written = newContainer.putArchive.mock.calls[0][0] as Buffer;
    expect(written.toString('utf8', 0, 100).replace(/\0.*$/, '')).toBe('etc/repro/inline.txt');
  });

  test('copies the file for a stopped container too', async () => {
    const { executor, context, newContainer, order } = setup({ running: false });

    await executor.execute(context as never, createContainer() as never, createLog());

    expect(newContainer.putArchive).toHaveBeenCalledTimes(1);
    expect(order).toEqual([
      'getArchive old /etc/repro/inline.txt',
      'rename old',
      'create new',
      'putArchive new',
      'remove old',
    ]);
  });

  test.each(['archive', 'bind mount'])(
    'a stalled %s read fails the update before the old container is touched',
    async (which) => {
      vi.useFakeTimers();
      vi.stubEnv('HOSTNAME', 'drydock-self');
      const stalled = () => new Promise<never>(() => {});
      const { executor, context, currentContainer, order } = setup();
      if (which === 'archive') {
        currentContainer.getArchive.mockImplementation(stalled);
      } else {
        context.dockerApi.getContainer.mockReturnValue({ inspect: stalled });
      }
      const refused = expect(
        executor.execute(context as never, createContainer() as never, createLog()),
      ).rejects.toThrow('did not answer within 30000ms');

      await vi.advanceTimersByTimeAsync(30_000);

      await refused;
      expect(order).toEqual([]);
      expect(currentContainer.rename).not.toHaveBeenCalled();
      vi.unstubAllEnvs();
      vi.useRealTimers();
    },
  );

  test('the update still succeeds when reading and writing the file both fail', async () => {
    const { executor, context, currentContainer, newContainer, order } = setup();
    currentContainer.getArchive.mockRejectedValue(
      Object.assign(new Error('daemon down'), { statusCode: 500 }),
    );
    const log = createLog();

    await expect(executor.execute(context as never, createContainer() as never, log)).resolves.toBe(
      true,
    );

    expect(newContainer.putArchive).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to read inline config /etc/repro/inline.txt from the old container (daemon down)',
    );
    expect(order).toContain('start new');
  });

  test('the update still succeeds when writing into the replacement fails', async () => {
    const { executor, context, newContainer, order } = setup();
    newContainer.putArchive.mockRejectedValue(new Error('read-only rootfs'));
    const log = createLog();

    await expect(executor.execute(context as never, createContainer() as never, log)).resolves.toBe(
      true,
    );

    expect(log.warn).toHaveBeenCalledWith(
      'Unable to restore inline config /etc/repro/inline.txt (read-only rootfs)',
    );
    expect(order).toContain('start new');
  });

  test('the update still succeeds when the compose file cannot be read', async () => {
    mockReadFile.mockRejectedValue(new Error('ENOENT'));
    const { executor, context, currentContainer, newContainer } = setup();

    await expect(
      executor.execute(context as never, createContainer() as never, createLog()),
    ).resolves.toBe(true);

    expect(currentContainer.getArchive).not.toHaveBeenCalled();
    expect(newContainer.putArchive).not.toHaveBeenCalled();
  });

  test('a container without compose labels reads nothing', async () => {
    const { executor, context, currentContainer, newContainer } = setup({ labels: {} });

    await executor.execute(context as never, createContainer() as never, createLog());

    expect(mockReadFile).not.toHaveBeenCalled();
    expect(currentContainer.getArchive).not.toHaveBeenCalled();
    expect(newContainer.putArchive).not.toHaveBeenCalled();
  });

  test('an agent workload never reads compose files from this host', async () => {
    const { executor, context, currentContainer, newContainer } = setup();

    await executor.execute(
      context as never,
      createContainer({ agent: 'edge-1' }) as never,
      createLog(),
    );

    expect(mockReadFile).not.toHaveBeenCalled();
    expect(currentContainer.getArchive).not.toHaveBeenCalled();
    expect(newContainer.putArchive).not.toHaveBeenCalled();
  });
});
