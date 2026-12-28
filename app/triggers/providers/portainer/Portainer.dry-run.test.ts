import * as updateOperationStore from '../../../store/update-operation.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import Portainer from './Portainer.js';

/**
 * A Portainer dry run goes through the whole lifecycle and redeploys nothing, so
 * its operation must not end as an applied update.
 */

vi.mock('../../../configuration/index.js', async () => {
  const actual = await vi.importActual<typeof import('../../../configuration/index.js')>(
    '../../../configuration/index.js',
  );
  return { ...actual, getSecurityConfiguration: vi.fn().mockReturnValue({ enabled: false }) };
});

describe('a Portainer dry run', () => {
  let db;

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
    updateOperationStore.createCollections(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  test('ends its operation as a dry run', async () => {
    const trigger = new Portainer();
    trigger.configuration = {
      url: 'http://portainer.lan',
      dryrun: true,
      prune: false,
      backupcount: 3,
    };
    trigger.log = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
      child: vi.fn().mockReturnThis(),
    };
    const container = {
      id: 'c-pihole',
      name: 'pihole',
      watcher: 'local',
      image: { name: 'pihole/pihole', registry: { name: 'hub' }, tag: { value: '2026.05.0' } },
      updateKind: { kind: 'tag', localValue: '2026.05.0', remoteValue: '2026.07.2' },
      updateAvailable: true,
    };
    const inspect = vi.fn().mockResolvedValue({ Id: 'sha256:new' });
    vi.spyOn(trigger, 'createTriggerContext').mockResolvedValue({
      dockerApi: { getImage: vi.fn().mockReturnValue({ inspect }) },
      newImage: 'pihole/pihole:2026.07.2',
    });
    vi.spyOn(trigger, 'classifySelfUpdate').mockResolvedValue('peer');
    vi.spyOn(trigger, 'isSelfUpdate').mockReturnValue(false);
    vi.spyOn(trigger, 'isInfrastructureUpdate').mockReturnValue(false);
    vi.spyOn(trigger, 'verifySignaturePreUpdate').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'scanAndGatePostPull').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'buildHookConfig').mockResolvedValue({});
    vi.spyOn(trigger, 'recordHookConfigurationAudit').mockReturnValue(undefined);
    vi.spyOn(trigger, 'runPreUpdateHook').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'verifyPortainerEndpoint').mockResolvedValue(undefined);
    vi.spyOn(trigger, 'resolvePortainerUpdate').mockResolvedValue({
      mode: 'compose',
      stack: { Id: 12, Name: 'pihole', EndpointId: 1 },
      stackFileContent: 'services: {}',
      service: 'pihole',
      originalImage: 'pihole/pihole:2026.05.0',
      targetImage: 'pihole/pihole:2026.07.2',
      updatedStackFileContent: 'services: {}',
      updatedEnv: [],
    });
    vi.spyOn(trigger, 'pullImage').mockResolvedValue(undefined);
    updateOperationStore.insertOperation({
      id: 'op-dry',
      containerId: container.id,
      containerName: container.name,
      container,
      status: 'queued',
      phase: 'queued',
    });

    await trigger.runContainerUpdateLifecycle(container, { operationId: 'op-dry' });

    expect(updateOperationStore.getOperationById('op-dry')).toMatchObject({
      status: 'succeeded',
      phase: 'dryrun',
    });
  });
});
