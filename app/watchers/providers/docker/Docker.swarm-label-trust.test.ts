// DD-09 (independent audit, v1.9): verdict ACCEPT-RISK, no code change.
//
// A container summary's `com.docker.swarm.service.id` label names the Swarm service whose
// deploy and task-template labels are imported, with no task-membership check. The label can
// only be set by a principal that can create containers on the watched daemon. That principal
// already controls everything drydock reports for the daemon: it can set any `dd.*` label
// itself and read `GET /services/{id}` directly. A membership check would need `GET /tasks`,
// which socket-proxy setups documented with `SERVICES=1` deny, silently dropping deploy labels
// for existing Swarm users. These tests pin that trust boundary so a change to it is deliberate.
const mockDdEnvVars = vi.hoisted(() => ({}) as Record<string, string | undefined>);
vi.mock('../../../configuration/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../configuration/index.js')>()),
  ddEnvVars: mockDdEnvVars,
}));
vi.mock('dockerode');
vi.mock('node-cron');
vi.mock('../../../util/debounce.js');
vi.mock('../../../event');
vi.mock('../../../store/container');
vi.mock('../../../model/container');
vi.mock('../../../prometheus/watcher');
vi.mock('node:fs');
vi.mock('axios');
vi.mock('./maintenance.js', () => ({
  isInMaintenanceWindow: vi.fn(() => true),
  getNextMaintenanceWindow: vi.fn(() => undefined),
  hasNarrowMinuteField: vi.fn(() => false),
}));

import {
  createMockLog,
  setupDockerWatcherContainerSuite,
} from './Docker.containers.test.helpers.js';

const SERVICE_LABEL = 'com.docker.swarm.service.id';

describe('Docker watcher Swarm service label trust (DD-09, accept-risk)', () => {
  let docker;
  let mockDockerApi;

  setupDockerWatcherContainerSuite((state) => {
    docker = state.docker;
    mockDockerApi = state.mockDockerApi;
  });

  const serviceSpec = (deploy: Record<string, string>, task: Record<string, string> = {}) => ({
    inspect: vi.fn().mockResolvedValue({
      Spec: { Labels: deploy, TaskTemplate: { ContainerSpec: { Labels: task } } },
    }),
  });

  test('a container that is not a task still imports the named service labels', async () => {
    await docker.register('watcher', 'docker', 'test', {});
    mockDockerApi.getService.mockReturnValue(
      serviceSpec({ 'dd.group': 'from-service' }, { 'dd.tag.include': '^1\\.' }),
    );

    const labels = await docker.getEffectiveContainerLabels(
      { Id: 'plain-container', Labels: { [SERVICE_LABEL]: 'victim-service' } },
      new Map(),
    );

    expect(mockDockerApi.getService).toHaveBeenCalledWith('victim-service');
    expect(labels).toMatchObject({
      'dd.group': 'from-service',
      'dd.tag.include': '^1\\.',
      [SERVICE_LABEL]: 'victim-service',
    });
  });

  test("the container's own labels win every collision, including dd.* keys", async () => {
    await docker.register('watcher', 'docker', 'test', {});
    mockDockerApi.getService.mockReturnValue(
      serviceSpec(
        { 'dd.watch': 'false', 'dd.group': 'deploy', team: 'deploy' },
        { 'dd.group': 'task', team: 'task' },
      ),
    );

    const labels = await docker.getEffectiveContainerLabels(
      {
        Id: 'c1',
        Labels: { [SERVICE_LABEL]: 'svc', 'dd.watch': 'true', 'dd.group': 'own', team: 'own' },
      },
      new Map(),
    );

    expect(labels['dd.watch']).toBe('true');
    expect(labels['dd.group']).toBe('own');
    expect(labels.team).toBe('own');
  });

  test('a denied service inspect falls back to the own container labels', async () => {
    await docker.register('watcher', 'docker', 'test', {});
    docker.log = createMockLog(['debug', 'warn', 'info']);
    mockDockerApi.getService.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(new Error('(HTTP code 403) forbidden')),
    });
    const containerLabels = { [SERVICE_LABEL]: 'svc', 'dd.watch': 'true' };

    const labels = await docker.getEffectiveContainerLabels(
      { Id: 'c1', Labels: containerLabels },
      new Map(),
    );

    expect(labels).toEqual(containerLabels);
    expect(docker.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Unable to inspect swarm service svc'),
    );
  });

  test('a container with no service label never calls the service API', async () => {
    await docker.register('watcher', 'docker', 'test', {});

    const labels = await docker.getEffectiveContainerLabels(
      { Id: 'c1', Labels: { 'dd.watch': 'true' } },
      new Map(),
    );

    expect(labels).toEqual({ 'dd.watch': 'true' });
    expect(mockDockerApi.getService).not.toHaveBeenCalled();
  });
});
