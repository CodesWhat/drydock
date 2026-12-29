import {
  createMockLog,
  createTriggerContainer,
  docker,
  getDockerTestMocks,
  registerCommonDockerBeforeEach,
  stubTriggerFlow,
} from './Docker.test.helpers.js';
import { RedactedCreateConfigError } from './redacted-create-config.js';

registerCommonDockerBeforeEach();
const { mockMarkOperationTerminal } = getDockerTestMocks();

const logs = () => createMockLog('info', 'warn', 'debug');
const redactedLogConfig = {
  LogConfig: { Type: 'splunk', Config: { 'splunk-auth': '<redacted>' } },
};

test('createContainer sends nothing to Docker when a field is hidden', async () => {
  const dockerApi = { createContainer: vi.fn(), getNetwork: vi.fn() };

  await expect(
    docker.createContainer(dockerApi, { Env: ['SECRET=<redacted>'] }, 'web', logs()),
  ).rejects.toThrow('Env[0]');

  expect(dockerApi.createContainer).not.toHaveBeenCalled();
  expect(dockerApi.getNetwork).not.toHaveBeenCalled();
});

test('a refused update changes nothing, holds no version back and works once complete', async () => {
  stubTriggerFlow({ running: true, inspectOverrides: { HostConfig: redactedLogConfig } });
  vi.mocked(docker.cloneContainer).mockRestore();
  const persist = vi.spyOn(docker.containerUpdateExecutor, 'persistRollbackState');
  const oldContainer = await docker.getCurrentContainer({}, {});

  await expect(docker.trigger(createTriggerContainer())).rejects.toThrow(
    'HostConfig.LogConfig.Config.splunk-auth',
  );

  expect(oldContainer.rename).not.toHaveBeenCalled();
  expect(docker.stopContainer).not.toHaveBeenCalled();
  expect(docker.removeContainer).not.toHaveBeenCalled();
  expect(docker.createContainer).not.toHaveBeenCalled();
  expect(mockMarkOperationTerminal).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ status: 'failed', phase: 'failed' }),
  );
  expect(persist).not.toHaveBeenCalled();

  vi.mocked(docker.inspectContainer).mockResolvedValue({
    Name: '/container-name',
    Id: '123',
    State: { Running: true },
    Config: {},
    HostConfig: {},
    NetworkSettings: { Networks: {} },
  });
  await docker.trigger(createTriggerContainer());

  expect(docker.createContainer).toHaveBeenCalledOnce();
  expect(mockMarkOperationTerminal).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ status: 'succeeded' }),
  );
});

// The step manual and automatic rollback share, ahead of their create.
test('a refused rollback stops and removes nothing', async () => {
  const dockerApi = { getImage: () => ({ inspect: async () => ({ Id: 'sha256:old' }) }) };
  const handle = { stop: vi.fn(), remove: vi.fn(), wait: vi.fn() };
  const onStop = vi.fn();

  await expect(
    docker.stopAndRemoveContainer(
      handle,
      {
        Name: '/web',
        Id: 'web-id',
        Config: { Env: ['SECRET=<redacted>'] },
        HostConfig: {},
        NetworkSettings: { Networks: {} },
        State: { Running: true },
      },
      { name: 'web' },
      logs(),
      { dockerApi, image: 'web:old', onStop },
    ),
  ).rejects.toBeInstanceOf(RedactedCreateConfigError);

  expect(onStop).not.toHaveBeenCalled();
  expect(handle.stop).not.toHaveBeenCalled();
  expect(handle.remove).not.toHaveBeenCalled();
  expect(handle.wait).not.toHaveBeenCalled();
});

test('a shared namespace container with a hidden field is left as it was', async () => {
  const oldContainer = { rename: vi.fn(), stop: vi.fn(), start: vi.fn(), remove: vi.fn() };
  const dockerApi = {
    getContainer: vi.fn().mockReturnValue(oldContainer),
    getImage: vi.fn().mockReturnValue({ inspect: async () => ({ Id: 'sha256:running' }) }),
    createContainer: vi.fn(),
  };

  await expect(
    docker.recreateSharedNamespaceDependent(
      dockerApi,
      {
        Id: 'dep-id',
        Name: '/dep',
        Image: 'sha256:running',
        Config: { Image: 'dep:1' },
        HostConfig: {},
        NetworkSettings: { Networks: {} },
        State: { Running: true },
      },
      { NetworkMode: 'container:new', Binds: ['<redacted>:/data'] },
      logs(),
    ),
  ).rejects.toThrow('HostConfig.Binds[0]');

  for (const step of Object.values(oldContainer)) {
    expect(step).not.toHaveBeenCalled();
  }
  expect(dockerApi.createContainer).not.toHaveBeenCalled();
});

test.each([
  ['a running', true, false, 'stop'],
  ['a stopped', false, false, 'remove'],
  ['an auto-removed', false, true, 'wait'],
])('tells the caller before %s container is changed', async (_case, Running, AutoRemove, first) => {
  const order: string[] = [];
  const step = (name: string) =>
    vi.fn(async () => {
      order.push(name);
    });
  const handle = { stop: step('stop'), remove: step('remove'), wait: step('wait') };
  const dockerApi = { getImage: () => ({ inspect: async () => ({ Id: 'sha256:old' }) }) };

  await docker.stopAndRemoveContainer(
    handle,
    {
      Name: '/web',
      Id: 'web-id',
      Config: {},
      HostConfig: { AutoRemove },
      NetworkSettings: { Networks: {} },
      State: { Running },
    },
    { name: 'web' },
    logs(),
    { dockerApi, image: 'web:old', onStop: () => order.push('told') },
  );

  expect(order.slice(0, 2)).toEqual(['told', first]);
});
