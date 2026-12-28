import Dockerode from 'dockerode';
import { PortwingDockerBridge } from '../../../agent/PortwingDockerBridge.js';
import * as storeContainer from '../../../store/container.js';
import { createContainerFixture } from '../../../test/helpers.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import { pruneOldContainers } from './container-init.js';

vi.mock('../../../event');
vi.mock('../../../log');

let db: ReturnType<typeof createMigratedMemoryDatabase>;

beforeEach(() => {
  vi.resetAllMocks();
  storeContainer._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  storeContainer.createCollections(db);
});

afterEach(() => {
  db.close();
});

function stored(id: string) {
  return storeContainer.insertContainer(
    createContainerFixture({ id, name: id, watcher: 'local', status: 'exited' }),
  );
}

function dockerApiRejecting(error: unknown) {
  return { getContainer: vi.fn(() => ({ inspect: vi.fn().mockRejectedValue(error) })) };
}

async function prune(error: unknown) {
  const diagnostics = { enrichmentErrors: 0 };
  await pruneOldContainers(
    [],
    storeContainer.getContainers({ watcher: 'local' }),
    dockerApiRejecting(error) as never,
    { diagnostics },
  );
  return diagnostics.enrichmentErrors;
}

const withStatus = (statusCode: number, message = 'failed') =>
  Object.assign(new Error(message), { statusCode });

describe('pruneOldContainers when the inspect call fails', () => {
  test.each([
    ['a 404', withStatus(404, 'no such container')],
    ['a status-less "No such container" error', new Error('No such container: abc')],
  ])('deletes the record on %s', async (_label, error) => {
    stored('gone');

    expect(await prune(error)).toBe(0);

    expect(storeContainer.getContainer('gone')).toBeUndefined();
  });

  test.each([
    ['a proxy 502', withStatus(502)],
    ['a daemon 500', withStatus(500)],
    ['a 503', withStatus(503)],
    ['a 429', withStatus(429)],
    ['a connection reset', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
    ['a timeout', new Error('socket hang up')],
    ['a rejection that is not an error', undefined],
  ])('keeps the record and counts it on %s', async (_label, error) => {
    stored('kept');

    expect(await prune(error)).toBe(1);

    expect(storeContainer.getContainer('kept')?.status).toBe('exited');
  });

  test.each([
    ['a proxy that refuses the call', withStatus(403)],
    ['an endpoint that is not implemented', withStatus(501)],
    ['a 409 that only mentions a missing container', withStatus(409, 'no such container')],
  ])('keeps the record without counting %s', async (_label, error) => {
    stored('kept');

    expect(await prune(error)).toBe(0);

    expect(storeContainer.getContainer('kept')).toBeDefined();
  });

  test('lists the records it kept without seeing them', async () => {
    stored('first');
    stored('second');
    const diagnostics: { enrichmentErrors: number; retainedContainers?: { id: string }[] } = {
      enrichmentErrors: 0,
    };

    await pruneOldContainers(
      [],
      storeContainer.getContainers({ watcher: 'local' }),
      dockerApiRejecting(withStatus(403)) as never,
      { diagnostics },
    );

    expect(diagnostics.retainedContainers?.map(({ id }) => id).sort()).toEqual(['first', 'second']);
  });

  test('keeps the record without a diagnostics object to count into', async () => {
    stored('kept');

    await pruneOldContainers(
      [],
      storeContainer.getContainers({ watcher: 'local' }),
      dockerApiRejecting(withStatus(503)) as never,
    );

    expect(storeContainer.getContainer('kept')).toBeDefined();
  });

  test('does not delete a container that inspected fine when the status write fails', async () => {
    const container = stored('write-fails');
    const dockerApi = {
      getContainer: vi.fn(() => ({
        inspect: vi.fn().mockResolvedValue({ State: { Status: 'running' } }),
      })),
    };
    const update = vi.spyOn(storeContainer, 'updateContainer').mockImplementation(() => {
      throw new Error('disk full');
    });

    await expect(pruneOldContainers([], [container], dockerApi as never)).rejects.toThrow(
      'disk full',
    );

    update.mockRestore();
    expect(storeContainer.getContainer('write-fails')).toBeDefined();
  });
});

describe('pruneOldContainers through the Portwing Docker bridge', () => {
  test.each([
    [404, 'No such container: gone', false],
    [502, 'Bad Gateway', true],
  ])('sees the daemon status %i on the inspect error', async (statusCode, message, isKept) => {
    stored('gone');
    const bridge = new PortwingDockerBridge({
      requestDockerApi: vi.fn().mockResolvedValue({
        statusCode,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ message })),
      }),
    });
    const endpoint = await bridge.start();
    const dockerApi = new Dockerode({
      host: endpoint.host,
      port: endpoint.port,
      protocol: 'http',
      headers: { Authorization: endpoint.authorization },
    });

    try {
      await pruneOldContainers(
        [],
        storeContainer.getContainers({ watcher: 'local' }),
        dockerApi as never,
      );
    } finally {
      await bridge.stop();
    }

    expect(storeContainer.getContainer('gone') !== undefined).toBe(isKept);
  });
});
