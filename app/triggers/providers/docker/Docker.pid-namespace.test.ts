import { beforeEach, describe, expect, test, vi } from 'vitest';
import * as updateOperationStore from '../../../store/update-operation.js';
import Docker from './Docker.js';

vi.mock('../../../store/update-operation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../store/update-operation.js')>()),
  getOperationById: vi.fn(),
  markOperationTerminal: vi.fn(),
  isOperationCancelRequested: vi.fn(() => false),
}));

const REFUSAL =
  "web can't be stopped or replaced by Drydock because drydock shares its PID namespace and would be killed. " +
  'Do it by hand, or remove pid: container:... from Drydock.';

const containers = [
  { Id: 'web-1', Name: '/web', State: { Running: true }, HostConfig: {} },
  {
    Id: 'drydock-1',
    Name: '/drydock',
    State: { Running: true },
    HostConfig: { PidMode: 'container:web-1' },
    Config: { Image: 'codeswhat/drydock:1.0.0' },
  },
];

const dockerApi = {
  listContainers: vi.fn(async () => containers),
  getContainer: vi.fn((id: string) => ({
    inspect: async () => containers.find((candidate) => candidate.Id === id),
  })),
};

const container = {
  id: 'web-1',
  name: 'web',
  watcher: 'local',
  image: { registry: { name: 'hub' }, tag: { value: '1.0.0' } },
  updateKind: { kind: 'tag', remoteValue: '2.0.0' },
};

function createDocker() {
  const docker = new Docker();
  docker.configuration = { dryrun: false, prune: true } as never;
  docker.log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  } as never;
  vi.spyOn(docker, 'getWatcher').mockReturnValue({ dockerApi } as never);
  vi.spyOn(docker, 'resolveRegistryManager').mockReturnValue({} as never);
  vi.spyOn(docker, 'getNewImageFullName').mockReturnValue('web:2.0.0');
  vi.spyOn(docker, 'getPullAuthForReference').mockResolvedValue({} as never);
  vi.spyOn(docker, 'getCurrentContainer').mockResolvedValue({} as never);
  vi.spyOn(docker, 'inspectContainer').mockResolvedValue(containers[0] as never);
  vi.spyOn(docker, 'inspectImageLabels').mockResolvedValue(undefined);
  return docker;
}

const logContainer = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

describe('an update that would kill a Drydock sharing the PID namespace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('is refused before the update has a context to run with', async () => {
    const docker = createDocker();

    await expect(docker.createTriggerContext(container, logContainer)).rejects.toThrow(REFUSAL);
  });

  test("leaves Drydock's own self update alone", async () => {
    const docker = createDocker();
    vi.spyOn(docker, 'isSelfUpdate').mockReturnValue(true);

    await expect(docker.createTriggerContext(container, logContainer)).resolves.toBeDefined();
    expect(dockerApi.listContainers).not.toHaveBeenCalled();
  });

  test('ends the operation as failed with nothing pulled, pruned or stopped', async () => {
    const docker = createDocker();
    vi.spyOn(docker, 'classifySelfUpdate').mockResolvedValue('peer');
    const pull = vi.spyOn(docker, 'pullImage');
    const prune = vi.spyOn(docker, 'pruneImages');
    const preHook = vi.spyOn(docker, 'runPreUpdateHook');
    const update = vi.spyOn(docker, 'performContainerUpdate');
    vi.mocked(updateOperationStore.getOperationById).mockReturnValue({
      id: 'op-1',
      status: 'queued',
      kind: 'container-update',
    } as never);

    await expect(
      docker.runContainerUpdateLifecycle(container, { operationId: 'op-1' }),
    ).rejects.toThrow(REFUSAL);

    expect(updateOperationStore.markOperationTerminal).toHaveBeenCalledWith('op-1', {
      status: 'failed',
      phase: 'failed',
      lastError: REFUSAL,
    });
    expect(pull).not.toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();
    expect(preHook).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});
