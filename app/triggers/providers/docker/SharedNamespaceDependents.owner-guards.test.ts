import { DockerReadTimeoutError } from './docker-read-deadline.js';
import {
  DrydockPidNamespaceError,
  describeNamespaceOwnerOutage,
  findNamespaceOwnerOutage,
  getDrydockPidNamespaceRefusal,
  type SharerRecord,
} from './SharedNamespaceDependents.js';

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  hostname: vi.fn(() => 'test-runner'),
}));

const OWNER_ID = 'a'.repeat(64);
const BORROWED = `container:${OWNER_ID}`;
const BEFORE = '2026-01-01T00:00:00.000000001Z';
const STARTED = '2026-01-02T00:00:00.5Z';
const AFTER = '2026-01-03T00:00:00Z';

const gone = () =>
  Promise.reject(Object.assign(new Error('no such container'), { statusCode: 404 }));

function ownerApi(owners: Record<string, () => Promise<unknown>>) {
  return { getContainer: vi.fn((id: string) => ({ inspect: owners[id] ?? gone })) };
}

const owner =
  (state: Record<string, unknown>, name = '/db') =>
  () =>
    Promise.resolve({ Id: OWNER_ID, Name: name, State: state });

const borrower = (HostConfig: Record<string, unknown>) => ({
  Id: 'b'.repeat(64),
  Name: '/web',
  State: { Running: false, StartedAt: STARTED },
  HostConfig,
});

describe('findNamespaceOwnerOutage', () => {
  test('a container that joins nothing has no owner to blame', async () => {
    const api = ownerApi({});

    await expect(
      findNamespaceOwnerOutage(api, borrower({ NetworkMode: 'bridge', VolumesFrom: ['db'] })),
    ).resolves.toBeUndefined();
    await expect(findNamespaceOwnerOutage(api, {})).resolves.toBeUndefined();
    expect(api.getContainer).not.toHaveBeenCalled();
  });

  test.each(['PidMode', 'IpcMode', 'NetworkMode'])('reports a stopped %s owner', async (mode) => {
    const api = ownerApi({ [OWNER_ID]: owner({ Running: false }) });

    await expect(findNamespaceOwnerOutage(api, borrower({ [mode]: BORROWED }))).resolves.toEqual({
      owner: 'db',
      state: 'stopped',
    });
  });

  test('a restarting owner can not be joined, so it counts as stopped', async () => {
    const api = ownerApi({ db: owner({ Running: true, Restarting: true }) });

    await expect(
      findNamespaceOwnerOutage(api, borrower({ PidMode: 'container:db' })),
    ).resolves.toEqual({ owner: 'db', state: 'stopped' });
  });

  test('reports an owner that no longer exists by the reference to it', async () => {
    const api = ownerApi({});

    await expect(findNamespaceOwnerOutage(api, borrower({ PidMode: BORROWED }))).resolves.toEqual({
      owner: OWNER_ID.slice(0, 12),
      state: 'gone',
    });
    await expect(
      findNamespaceOwnerOutage(api, borrower({ PidMode: 'container:a-rather-long-name' })),
    ).resolves.toEqual({ owner: 'a-rather-long-name', state: 'gone' });
  });

  test.each([
    ['later', AFTER, { owner: 'db', state: 'restarted' }],
    ['earlier', BEFORE, undefined],
    ['at the same time', STARTED, undefined],
    ['at an unknown time', undefined, undefined],
  ])('an owner started %s', async (_label, StartedAt, expected) => {
    const api = ownerApi({ [OWNER_ID]: owner({ Running: true, StartedAt }) });

    await expect(findNamespaceOwnerOutage(api, borrower({ PidMode: BORROWED }))).resolves.toEqual(
      expected,
    );
  });

  test('without its own start time no owner counts as restarted', async () => {
    const api = ownerApi({ [OWNER_ID]: owner({ Running: true, StartedAt: AFTER }) });

    await expect(
      findNamespaceOwnerOutage(api, { HostConfig: { PidMode: BORROWED } }),
    ).resolves.toBeUndefined();
  });

  test('a stopped owner outranks a restarted one', async () => {
    const api = ownerApi({
      db: owner({ Running: true, StartedAt: AFTER }),
      cache: owner({ Running: true, StartedAt: AFTER }, '/cache'),
      vpn: owner({ Running: false }, '/vpn'),
    });

    await expect(
      findNamespaceOwnerOutage(
        api,
        borrower({ PidMode: 'container:db', NetworkMode: 'container:vpn' }),
      ),
    ).resolves.toEqual({ owner: 'vpn', state: 'stopped' });
    await expect(
      findNamespaceOwnerOutage(
        api,
        borrower({ PidMode: 'container:db', IpcMode: 'container:cache' }),
      ),
    ).resolves.toEqual({ owner: 'cache', state: 'restarted' });
  });

  test('throws when the owner can not be read', async () => {
    const api = ownerApi({ db: () => Promise.reject(new Error('daemon unavailable')) });

    await expect(
      findNamespaceOwnerOutage(api, borrower({ PidMode: 'container:db' })),
    ).rejects.toThrow('daemon unavailable');
  });

  test.each([
    ['gone', 'db, which it joins, no longer exists'],
    ['stopped', "db, which it joins, isn't running"],
    ['restarted', 'db, which it joins, was restarted after it'],
  ] as const)('describes an owner that is %s', (state, expected) => {
    expect(describeNamespaceOwnerOutage({ owner: 'db', state })).toBe(expected);
  });
});

type Spec = { Id: string; Name: string; [key: string]: unknown };

const spec = (name: string, id: string, extra: Record<string, unknown> = {}): Spec => ({
  Id: id.repeat(64),
  Name: `/${name}`,
  State: { Running: true },
  HostConfig: {},
  Config: { Image: 'library/nginx:1' },
  ...extra,
});

const pidOf = (target: Spec) => ({ PidMode: `container:${target.Id}` });
const drydock = (target: Spec, extra: Record<string, unknown> = {}) =>
  spec('drydock', 'd', {
    Config: { Image: 'codeswhat/drydock:1.0.0' },
    HostConfig: pidOf(target),
    ...extra,
  });

function listingApi(specs: Spec[], unreadable: Record<string, Error> = {}) {
  return {
    listContainers: vi.fn(async () => specs.map(({ Id, Name }) => ({ Id, Names: [Name] }))),
    getContainer: vi.fn((id: string) => ({
      inspect: async () => {
        if (unreadable[id]) {
          throw unreadable[id];
        }
        return specs.find((candidate) => candidate.Id === id);
      },
    })),
  };
}

const createLog = () => ({ info: vi.fn(), warn: vi.fn() });
const db = spec('db', 'a');

describe('getDrydockPidNamespaceRefusal', () => {
  test('refuses to stop a container whose PID namespace a Drydock shares', async () => {
    const refusal = await getDrydockPidNamespaceRefusal(
      listingApi([db, drydock(db)]),
      'db',
      createLog(),
    );

    expect(refusal?.message).toBe(
      "db can't be stopped or replaced by Drydock because drydock shares its PID namespace and would be killed. " +
        'Do it by hand, or remove pid: container:... from Drydock.',
    );
  });

  test('follows the PID namespace down a chain', async () => {
    const middle = spec('middle', 'b', { HostConfig: pidOf(db) });

    await expect(
      getDrydockPidNamespaceRefusal(listingApi([db, middle, drydock(middle)]), '/db', createLog()),
    ).resolves.toBeDefined();
  });

  test.each(['NetworkMode', 'IpcMode', 'VolumesFrom'])(
    'protects Drydock when its PID owner joins another container through %s',
    async (mode) => {
      const reference = mode === 'VolumesFrom' ? [db.Id] : BORROWED;
      const middle = spec('middle', 'b', { HostConfig: { [mode]: reference } });

      await expect(
        getDrydockPidNamespaceRefusal(listingApi([db, middle, drydock(middle)]), 'db', createLog()),
      ).resolves.toMatchObject({ message: expect.stringContaining('middle') });
    },
  );

  test.each([
    ['owner', 'NetworkMode', false],
    ['namespace-sharers', 'NetworkMode', true],
    ['namespace-sharers', 'VolumesFrom', false],
  ] as const)(
    'only checks what stopping the %s reaches through %s',
    async (stops, mode, refused) => {
      const reference = mode === 'VolumesFrom' ? [db.Id] : BORROWED;
      const middle = spec('middle', 'b', { HostConfig: { [mode]: reference } });
      const refusal = await getDrydockPidNamespaceRefusal(
        listingApi([db, middle, drydock(middle)]),
        'db',
        createLog(),
        { stops },
      );

      expect(refusal !== undefined).toBe(refused);
    },
  );

  test('refuses to stop only the owner when Drydock is in its PID namespace', async () => {
    await expect(
      getDrydockPidNamespaceRefusal(listingApi([db, drydock(db)]), 'db', createLog(), {
        stops: 'owner',
      }),
    ).resolves.toBeInstanceOf(DrydockPidNamespaceError);
  });

  test('recognises a renamed Drydock by what its image sets', async () => {
    const agent = spec('agent', 'e', {
      HostConfig: pidOf(db),
      Config: { Image: 'sha256:abc', Env: ['WORKDIR=/home/node/app', 'DD_VERSION=1.0.0'] },
    });

    const refusal = await getDrydockPidNamespaceRefusal(listingApi([db, agent]), 'db', createLog());

    expect(refusal?.message).toContain('because agent shares its PID namespace');
  });

  test.each([
    ['network sharing', { HostConfig: { NetworkMode: `container:${db.Id}` } }],
    ['IPC sharing', { HostConfig: { IpcMode: `container:${db.Id}` } }],
    ['a stopped Drydock', { State: { Running: false } }],
    ['another kind of sharer', { Config: { Image: 'library/redis:7' } }],
  ])('lets the stop go ahead for %s', async (_label, extra) => {
    await expect(
      getDrydockPidNamespaceRefusal(listingApi([db, drydock(db, extra)]), 'db', createLog()),
    ).resolves.toBeUndefined();
  });

  test.each([
    ['is not running', [spec('db', 'a', { State: { Running: false } }), drydock(db)]],
    ['is not listed', [drydock(db)]],
  ])('lets the stop go ahead when the owner %s', async (_label, specs) => {
    await expect(
      getDrydockPidNamespaceRefusal(listingApi(specs), 'db', createLog()),
    ).resolves.toBeUndefined();
  });

  test('cannot check without a container listing', async () => {
    await expect(getDrydockPidNamespaceRefusal({}, 'db', createLog())).resolves.toBeUndefined();
  });

  test('warns and goes on when the listing fails', async () => {
    const log = createLog();
    const api = listingApi([db]);
    api.listContainers.mockRejectedValue(new Error('daemon unavailable'));

    await expect(getDrydockPidNamespaceRefusal(api, 'db', log)).resolves.toBeUndefined();

    expect(log.warn).toHaveBeenCalledWith(
      'Unable to check whether a Drydock shares the PID namespace of db (daemon unavailable)',
    );
  });

  test('warns about one unreadable container and checks the rest', async () => {
    const log = createLog();
    const other = spec('other', 'c');
    const api = listingApi([other, db, drydock(db)], { [other.Id]: new Error('broken') });

    await expect(getDrydockPidNamespaceRefusal(api, 'db', log)).resolves.toBeDefined();

    expect(log.warn).toHaveBeenCalledWith(
      'Unable to check whether other is a Drydock sharing the PID namespace of db (broken)',
    );
  });

  test('checks restart sharers concurrently within the Docker read limit and keeps listing order', async () => {
    const sharers = [...'0123456789bc'].map((id) =>
      spec(`sharer-${id}`, id, { HostConfig: { IpcMode: BORROWED } }),
    );
    const specs = [db, ...sharers];
    const api = listingApi(specs);
    const release = Promise.withResolvers<void>();
    const releaseOwner = Promise.withResolvers<void>();
    api.getContainer.mockImplementation((id) => ({
      inspect: async () => {
        await (id === db.Id ? releaseOwner.promise : release.promise);
        return specs.find((candidate) => candidate.Id === id);
      },
    }));
    const onChecked = vi.fn<(record: SharerRecord) => void>();
    const refusal = getDrydockPidNamespaceRefusal(api, 'db', createLog(), {
      stops: 'namespace-sharers',
      onChecked,
    });

    try {
      await vi.waitFor(() => expect(api.getContainer).toHaveBeenCalledTimes(10));
      release.resolve();
      await vi.waitFor(() => expect(api.getContainer).toHaveBeenCalledTimes(specs.length));
      expect(onChecked).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      releaseOwner.resolve();
      await refusal;
    }

    await expect(refusal).resolves.toBeUndefined();
    expect([...onChecked.mock.calls[0][0].sharers.keys()]).toEqual(sharers.map(({ Id }) => Id));
  });

  const unchecked =
    "db wasn't stopped: Drydock couldn't check whether stopping it would kill Drydock, because Docker didn't answer in time. Try again.";
  const silent = () => new DockerReadTimeoutError('timed out');

  test('asks an unanswered inspect once more, then refuses', async () => {
    const log = createLog();
    const api = listingApi([db, drydock(db)], { [db.Id]: silent() });

    const refusal = await getDrydockPidNamespaceRefusal(api, 'db', log);

    expect(refusal).toBeInstanceOf(DrydockPidNamespaceError);
    expect(refusal?.message).toBe(unchecked);
    expect(api.getContainer).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      'Unable to check whether a Drydock shares the PID namespace of db (timed out)',
    );
  });

  test('an unanswered restart inspect refuses without starting the queued reads', async () => {
    const specs = [db, ...[...'0123456789bc'].map((id) => spec(`other-${id}`, id))];
    const api = listingApi(specs);
    const releaseOwner = Promise.withResolvers<void>();
    const releaseOthers = Promise.withResolvers<void>();
    api.getContainer.mockImplementation((id) => ({
      inspect: async () => {
        if (id === db.Id) {
          await releaseOwner.promise;
          throw silent();
        }
        await releaseOthers.promise;
        return specs.find((candidate) => candidate.Id === id);
      },
    }));
    const onChecked = vi.fn();
    const refusal = getDrydockPidNamespaceRefusal(api, 'db', createLog(), {
      stops: 'namespace-sharers',
      onChecked,
    });

    try {
      await vi.waitFor(() => expect(api.getContainer).toHaveBeenCalledTimes(10));
      releaseOwner.resolve();
      await expect(refusal).resolves.toMatchObject({ message: unchecked });
      expect(onChecked).not.toHaveBeenCalled();
      expect(api.getContainer).toHaveBeenCalledTimes(10);
    } finally {
      releaseOwner.resolve();
      releaseOthers.resolve();
      await refusal;
    }
  });

  test('asks an unanswered listing once more, then refuses', async () => {
    const api = listingApi([db]);
    api.listContainers.mockRejectedValue(silent());

    const refusal = await getDrydockPidNamespaceRefusal(api, '/db', createLog());

    expect(refusal?.message).toBe(unchecked);
    expect(api.listContainers).toHaveBeenCalledTimes(2);
  });

  test('goes by the answer of the second try', async () => {
    const api = listingApi([db, drydock(db)]);
    api.listContainers.mockRejectedValueOnce(silent());
    const inspect = vi.fn().mockRejectedValueOnce(silent()).mockResolvedValue(db);
    const getContainer = api.getContainer.getMockImplementation()!;
    api.getContainer.mockImplementation((id: string) =>
      id === db.Id ? { inspect } : getContainer(id),
    );

    const refusal = await getDrydockPidNamespaceRefusal(api, 'db', createLog());

    expect(refusal?.message).toContain('because drydock shares its PID namespace');
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  test.each([403, 404, 500, 504])('goes ahead when the listing answers %i', async (statusCode) => {
    const api = listingApi([db]);
    api.listContainers.mockRejectedValue(Object.assign(new Error('refused'), { statusCode }));

    await expect(getDrydockPidNamespaceRefusal(api, 'db', createLog())).resolves.toBeUndefined();

    expect(api.listContainers).toHaveBeenCalledTimes(1);
  });
});
