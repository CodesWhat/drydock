import { hostname } from 'node:os';
import type Dockerode from 'dockerode';
import type { Container } from '../model/container.js';
import { inspectBuildContainer, inspectImage, readBuildContainerReference } from './docker-api.js';
import { validateBuildRecreate } from './recreate.js';
import type { BuildRecord } from './types.js';

vi.mock('node:os', { spy: true });
vi.mock('./docker-api.js', () => ({
  DOCKER_REQUEST_MS: 10_000,
  inspectBuildContainer: vi.fn(),
  inspectImage: vi.fn(),
  readBuildContainerReference: vi.fn(),
}));

const ID = 'a'.repeat(64);
const SECOND_ID = 'b'.repeat(64);
const BUILT_IMAGE = `sha256:${'d'.repeat(64)}`;
const OLD_IMAGE = `sha256:${'e'.repeat(64)}`;
const TAG = 'me/app:1';
const BUILD = {
  id: 'build-1',
  hostId: 'docker.local',
  tag: TAG,
  imageId: BUILT_IMAGE,
  status: 'succeeded',
} as BuildRecord;
const DOCKER = {} as Dockerode;
const HOST = { name: 'local', dockerApi: DOCKER };
const CONTAINER = {
  id: ID,
  name: 'app',
  watcher: HOST.name,
  image: { id: OLD_IMAGE },
} as Container;

function live(overrides: Partial<Dockerode.ContainerInspectInfo> = {}) {
  return {
    Id: ID,
    Name: '/app',
    Image: OLD_IMAGE,
    State: { Status: 'running' },
    Config: { Image: 'index.docker.io/me/app:1', Hostname: 'app' },
    ...overrides,
  } as Dockerode.ContainerInspectInfo;
}

function withConfig(overrides: Partial<Dockerode.ContainerInspectInfo['Config']>) {
  return live({ Config: { ...live().Config, ...overrides } });
}

const lookup = vi.fn<(id: string) => Container | undefined>();

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(hostname).mockReturnValue('drydock-runtime');
  vi.mocked(inspectBuildContainer).mockResolvedValue(live());
  vi.mocked(inspectImage).mockResolvedValue({ Id: BUILT_IMAGE });
  vi.mocked(readBuildContainerReference).mockImplementation(
    async (_docker, container) => container.Config.Image,
  );
  lookup.mockReturnValue(CONTAINER);
});

test('binds the recorded build image and both selected containers on the build host', async () => {
  const auth = vi.fn().mockResolvedValue(undefined);
  lookup
    .mockReturnValueOnce(CONTAINER)
    .mockReturnValueOnce({ ...CONTAINER, id: SECOND_ID, name: 'worker' });
  vi.mocked(inspectBuildContainer)
    .mockResolvedValueOnce(live())
    .mockResolvedValueOnce(live({ Id: SECOND_ID, Name: '/worker' }));
  await expect(
    validateBuildRecreate(
      BUILD,
      { ...HOST, ensureRemoteAuthHeaders: auth },
      [ID, SECOND_ID, ID],
      lookup,
    ),
  ).resolves.toEqual({
    buildId: BUILD.id,
    hostId: BUILD.hostId,
    tag: TAG,
    imageId: BUILT_IMAGE,
    targets: [
      { id: ID, name: 'app', previousImageId: OLD_IMAGE },
      { id: SECOND_ID, name: 'worker', previousImageId: OLD_IMAGE },
    ],
  });
  expect(lookup.mock.calls).toEqual([[ID], [SECOND_ID]]);
  expect(auth).toHaveBeenCalledOnce();
  expect(inspectBuildContainer).toHaveBeenNthCalledWith(1, DOCKER, ID, expect.any(AbortSignal));
  expect(inspectBuildContainer).toHaveBeenNthCalledWith(
    2,
    DOCKER,
    SECOND_ID,
    expect.any(AbortSignal),
  );
  expect(inspectImage).toHaveBeenNthCalledWith(1, DOCKER, BUILT_IMAGE, expect.any(AbortSignal));
  expect(inspectImage).toHaveBeenNthCalledWith(2, DOCKER, TAG, expect.any(AbortSignal));
});

test.each<Partial<BuildRecord>>([
  { status: 'failed' },
  { imageId: null },
  { imageId: 'invalid' },
  { tag: 'invalid reference' },
])('refuses unusable builds (%j)', async (overrides) => {
  await expect(
    validateBuildRecreate({ ...BUILD, ...overrides }, HOST, [ID], lookup),
  ).rejects.toMatchObject({
    status: 409,
    message: 'The build has no usable result to recreate from',
  });
  expect(lookup).not.toHaveBeenCalled();
});

test.each([[], ['app'], [ID.slice(0, 12)]].map((ids) => ({ ids })))(
  'refuses incomplete selections ($ids)',
  async ({ ids }) => {
    await expect(validateBuildRecreate(BUILD, HOST, ids, lookup)).rejects.toMatchObject({
      status: 400,
    });
    expect(lookup).not.toHaveBeenCalled();
  },
);

test('refuses a selection missing from local inventory', async () => {
  lookup.mockReturnValue(undefined);
  await expect(validateBuildRecreate(BUILD, HOST, [ID], lookup)).rejects.toMatchObject({
    status: 404,
  });
  expect(inspectBuildContainer).not.toHaveBeenCalled();
});

test.each<Partial<Container>>([
  { agent: 'remote' },
  { watcher: 'another-host' },
  { name: 'app-old-1750000000000' },
])('refuses agent, foreign-host and rollback targets (%j)', async (overrides) => {
  lookup.mockReturnValue({ ...CONTAINER, ...overrides });
  await expect(validateBuildRecreate(BUILD, HOST, [ID], lookup)).rejects.toThrow(
    'ineligible on the build host',
  );
  expect(inspectBuildContainer).not.toHaveBeenCalled();
});

test.each([
  ['deleted container', undefined, 'changed identity or no longer exists'],
  ['different ID', live({ Id: SECOND_ID }), 'changed identity or no longer exists'],
  ['renamed container', live({ Name: '/renamed' }), 'changed identity or no longer exists'],
  ['another tag', withConfig({ Image: 'me/app:2' }), 'no longer uses the built tag'],
  ['pinned digest', withConfig({ Image: `${TAG}@${BUILT_IMAGE}` }), 'no longer uses the built tag'],
  [
    'stopped container',
    live({ State: { ...live().State, Status: 'exited' } }),
    'no longer running its recorded image',
  ],
  ['invalid image', live({ Image: 'invalid' }), 'no longer running its recorded image'],
  ['changed image', live({ Image: BUILT_IMAGE }), 'no longer running its recorded image'],
] as const)('refuses a %s', async (_label, details, message) => {
  vi.mocked(inspectBuildContainer).mockResolvedValue(details);
  await expect(validateBuildRecreate(BUILD, HOST, [ID], lookup)).rejects.toThrow(message);
  expect(inspectImage).not.toHaveBeenCalled();
});

test.each([
  ['Drydock', withConfig({ Image: 'ghcr.io/codeswhat/drydock:1' }), 'drydock-runtime'],
  ['Portwing', withConfig({ Image: 'ghcr.io/codeswhat/portwing:1' }), 'drydock-runtime'],
  [
    'infrastructure',
    withConfig({ Labels: { 'dd.update.mode': 'infrastructure' } }),
    'drydock-runtime',
  ],
  [
    're-tagged Drydock with its hostname',
    withConfig({ Hostname: 'drydock-runtime' }),
    'drydock-runtime',
  ],
  ['re-tagged Drydock with its ID', live(), ID.slice(0, 12)],
  ['another host with no matching ID', live(), SECOND_ID.slice(0, 12)],
] as const)('checks live role for %s', async (_label, details, runtimeHostname) => {
  vi.mocked(hostname).mockReturnValue(runtimeHostname);
  vi.mocked(inspectBuildContainer).mockResolvedValue(details);
  const validation = validateBuildRecreate(BUILD, HOST, [ID], lookup);
  if (runtimeHostname === SECOND_ID.slice(0, 12)) {
    await expect(validation).resolves.toMatchObject({ imageId: BUILT_IMAGE });
  } else {
    await expect(validation).rejects.toMatchObject({ status: 422 });
  }
});

test('refuses a container already on the built image', async () => {
  vi.mocked(inspectBuildContainer).mockResolvedValue(live({ Image: BUILT_IMAGE }));
  lookup.mockReturnValue({ ...CONTAINER, image: { ...CONTAINER.image, id: BUILT_IMAGE } });
  await expect(validateBuildRecreate(BUILD, HOST, [ID], lookup)).rejects.toThrow(
    'already runs the built image',
  );
});

test('accepts an earlier build replacement wearing the same configured tag', async () => {
  vi.mocked(inspectBuildContainer).mockResolvedValue(withConfig({ Image: OLD_IMAGE }));
  vi.mocked(readBuildContainerReference).mockResolvedValue(TAG);
  await expect(validateBuildRecreate(BUILD, HOST, [ID], lookup)).resolves.toMatchObject({
    imageId: BUILT_IMAGE,
    targets: [{ id: ID, previousImageId: OLD_IMAGE }],
  });
});

test('refuses the whole selection when one container changed', async () => {
  vi.mocked(inspectBuildContainer).mockResolvedValueOnce(live()).mockResolvedValueOnce(undefined);
  lookup
    .mockReturnValueOnce(CONTAINER)
    .mockReturnValueOnce({ ...CONTAINER, id: SECOND_ID, name: 'worker' });
  await expect(validateBuildRecreate(BUILD, HOST, [ID, SECOND_ID], lookup)).rejects.toThrow(
    'no longer exists',
  );
  expect(inspectImage).not.toHaveBeenCalled();
});

test('rejects a deleted image and rechecks the stored tag on retries', async () => {
  vi.mocked(inspectImage).mockResolvedValueOnce(undefined);
  await expect(validateBuildRecreate(BUILD, HOST, [ID], lookup)).rejects.toThrow(
    'no longer on the host',
  );
  vi.mocked(inspectImage)
    .mockResolvedValueOnce({ Id: BUILT_IMAGE })
    .mockResolvedValueOnce({ Id: OLD_IMAGE });
  await expect(validateBuildRecreate(BUILD, HOST, [ID], lookup)).rejects.toThrow(
    'no longer points to the built image',
  );
  await expect(validateBuildRecreate(BUILD, HOST, [ID], lookup)).resolves.toMatchObject({
    imageId: BUILT_IMAGE,
  });
  expect(inspectBuildContainer).toHaveBeenCalledTimes(3);
});

describe('a host-UTS container, whose hostname proves nothing', () => {
  const hostUts = live({ HostConfig: { UTSMode: 'host' } } as never);

  function validateOn(runtimeHostname: string, listContainers = vi.fn()) {
    vi.mocked(hostname).mockReturnValue(runtimeHostname);
    vi.mocked(inspectBuildContainer).mockResolvedValue(hostUts);
    listContainers.mockResolvedValue([
      { Id: ID, Names: ['/app'] },
      { Id: SECOND_ID, Names: ['/drydock'] },
    ]);
    const dockerApi = {
      listContainers,
      getContainer: (id: string) => ({
        inspect: async () => ({
          Id: id,
          Name: id === ID ? '/app' : '/drydock',
          Config: { Hostname: id === ID ? 'app' : 'drydock-host' },
          HostConfig: { UTSMode: id === ID ? 'host' : '' },
        }),
      }),
    } as unknown as Dockerode;
    return validateBuildRecreate(BUILD, { ...HOST, dockerApi }, [ID], lookup);
  }

  test('is recreated when Drydock is another container, found by its ID', async () => {
    await expect(validateOn(SECOND_ID.slice(0, 12))).resolves.toMatchObject({
      targets: [{ id: ID }],
    });
  });

  test.each([
    ['a host name', 'node-1'],
    ['only another container hostname', 'drydock-host'],
    ['an ID this daemon does not list', 'c'.repeat(12)],
  ])('is refused when Drydock is known by %s', async (_label, runtimeHostname) => {
    await expect(validateOn(runtimeHostname)).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('host UTS'),
    });
    expect(inspectImage).not.toHaveBeenCalled();
  });

  test('is refused when the daemon cannot be listed', async () => {
    const listContainers = vi.fn();
    const validation = validateOn(SECOND_ID.slice(0, 12), listContainers);
    listContainers.mockRejectedValue(new Error('denied'));
    await expect(validation).rejects.toMatchObject({ status: 422 });
  });
});
