const configured = vi.hoisted(() => ({
  agents: {} as Record<string, unknown>,
  authentications: {} as Record<string, unknown>,
  containers: [] as Record<string, unknown>[],
  localWatcherEnabled: true,
  registries: {} as Record<string, unknown>,
  triggers: {} as Record<string, unknown>,
  watchers: {} as Record<string, unknown>,
}));

const mockDeleteContainer = vi.hoisted(() => vi.fn());

vi.mock('../configuration/index.js', () => ({
  getLogLevel: vi.fn(() => 'info'),
  getLogFormat: vi.fn(() => 'json'),
  getLogTimestampsEnabled: vi.fn(() => true),
  getLogBufferEnabled: vi.fn(() => true),
  getLocalWatcherEnabled: vi.fn(() => configured.localWatcherEnabled),
  getRegistryConfigurations: vi.fn(() => configured.registries),
  getTriggerConfigurations: vi.fn(() => configured.triggers),
  getWatcherConfigurations: vi.fn(() => configured.watchers),
  getAuthenticationConfigurations: vi.fn(() => configured.authentications),
  getAgentConfigurations: vi.fn(() => configured.agents),
  isWatcherSocketExplicitlyConfigured: vi.fn(() => false),
  ddEnvVars: {},
}));

vi.mock('../store/app.js', () => ({
  isUpgrade: vi.fn(() => true),
}));

vi.mock('../store/index.js', () => ({
  save: vi.fn(),
}));

vi.mock('../store/container.js', () => ({
  getContainersRaw: vi.fn(() => configured.containers),
  deleteContainer: mockDeleteContainer,
}));

vi.mock('../security/scheduler.js', () => ({
  shutdown: vi.fn(),
}));

vi.mock('../maturity/scheduler.js', () => ({
  shutdown: vi.fn(),
}));

vi.mock('../autoheal/executor.js', () => ({
  shutdown: vi.fn(),
}));

vi.mock('../volumes/helper.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../volumes/helper.js')>()),
  reapVolumeBrowserHelpers: vi.fn(async () => 0),
}));

import * as configuration from '../configuration/index.js';
import Docker from '../watchers/providers/docker/Docker.js';
import Component from './Component.js';
import * as registry from './index.js';

type Kind = keyof registry.RegistryState;

const BASIC_HASH =
  'argon2id$65536$3$4$ZHJ5ZG9jay1yZWdpc3RyeS10ZXN0LXNhbHQ=$YlkF5heeP1TK+kWW7LNnQbI3ws4zeQpVQc3fcw592ObbdIz+n02qdNC5Z1YhzTXJ8FbgaWo61lPGqB8Za5OYwg==';

function componentsOf(kind: Kind) {
  return registry.getState()[kind] as unknown as Record<string, Component>;
}

function ids(kind: Kind) {
  return Object.keys(componentsOf(kind)).sort();
}

async function place(kind: Kind, type: string, name: string, agent?: string) {
  const component = new Component();
  await component.register(kind, type, name, {}, agent);
  componentsOf(kind)[component.getId()] = component;
  return component;
}

async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e: unknown) {
    return (e as Error).message;
  }
  throw new Error('Expected a rejection');
}

function deletedContainerIds() {
  return mockDeleteContainer.mock.calls.map(([id]) => id);
}

function spyWarn() {
  return vi.spyOn(registry.testable_log, 'warn');
}

beforeEach(() => {
  mockDeleteContainer.mockClear();
  Object.assign(configured, {
    agents: {},
    authentications: {},
    containers: [],
    localWatcherEnabled: true,
    registries: {},
    triggers: {},
    watchers: {},
  });
  for (const key of Object.keys(configuration.ddEnvVars)) {
    delete configuration.ddEnvVars[key];
  }
  registry.testable_registrationWarnings.length = 0;
  // Watcher registration is under test here, not the Docker daemon connection.
  vi.spyOn(Docker.prototype, 'init').mockResolvedValue(undefined);
});

afterEach(async () => {
  for (const kind of ['watcher', 'trigger', 'registry', 'authentication', 'agent'] as const) {
    for (const component of Object.values(componentsOf(kind))) {
      await registry.testable_deregisterComponent(component, kind);
    }
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('component registration', () => {
  test('registering several components resolves to the components that are now registered', async () => {
    const registered = await registry.testable_registerComponents(
      'trigger',
      { mock: { first: {}, second: {} } },
      'triggers/providers',
    );

    expect(registered).toHaveLength(2);
    expect(registered[0]).toBe(componentsOf('trigger')['mock.first']);
    expect(registered[1]).toBe(componentsOf('trigger')['mock.second']);
  });

  test('several failed registrations stay readable as separate messages', async () => {
    const register = (provider: string) =>
      registry.testable_registerComponents(
        'trigger',
        { [provider]: { x: {} } },
        'triggers/providers',
      );
    const first = await rejectionMessage(register('nopeone'));
    const second = await rejectionMessage(register('nopetwo'));

    const combined = await rejectionMessage(
      registry.testable_registerComponents(
        'trigger',
        { nopeone: { x: {} }, nopetwo: { x: {} } },
        'triggers/providers',
      ),
    );

    expect(combined).toContain(first);
    expect(combined).toContain(second);
    expect(combined).not.toContain(`${first}${second}`);
  });
});

describe('registry configuration', () => {
  test.each(['hub', 'ecr'])(
    'a %s section that is not a map is ignored and the anonymous default stays',
    async (provider) => {
      const warn = spyWarn();
      configured.registries = { [provider]: 'oops' };

      await registry.testable_registerRegistries();

      expect(ids('registry').filter((id) => id.startsWith(`${provider}.`))).toStrictEqual([
        `${provider}.public`,
      ]);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  test('a provider with no anonymous default is registered from its configuration', async () => {
    const warn = spyWarn();
    configured.registries = { custom: { internal: { url: 'https://registry.example.com' } } };

    await registry.testable_registerRegistries();

    expect(ids('registry')).toContain('custom.internal');
    expect(ids('registry')).toContain('hub.public');
    expect(warn).not.toHaveBeenCalled();
  });

  test('every anonymous default registers cleanly and without credentials', async () => {
    const warn = spyWarn();

    await registry.testable_registerRegistries();

    const entries = Object.entries(componentsOf('registry'));
    expect(entries.length).toBeGreaterThan(0);
    expect(
      entries
        .filter(([, component]) => typeof component.configuration !== 'object')
        .map(([id]) => id),
    ).toStrictEqual([]);
    expect(
      entries
        .filter(([, component]) => registry.isCredentialedInstance(component.configuration))
        .map(([id]) => id),
    ).toStrictEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  test('one credentialed instance among several is enough to drop the anonymous default', async () => {
    configured.registries = {
      ghcr: { private: { username: 'user', token: 'secret' }, open: '' },
    };

    await registry.testable_registerRegistries();

    expect(ids('registry').filter((id) => id.startsWith('ghcr.'))).toStrictEqual([
      'ghcr.open',
      'ghcr.private',
    ]);
  });
});

describe('trigger configuration', () => {
  test('a provider-wide setting is not applied to another provider as a trigger group', async () => {
    configured.triggers = { slack: { mode: 'batch' }, mock: { slack: {} } };

    await registry.testable_registerTriggers();

    expect(componentsOf('trigger')['mock.slack'].configuration).toMatchObject({ mode: 'simple' });
  });

  test('agent mode registers both Docker actions and names the trigger type it ignores', async () => {
    const warn = spyWarn();
    configured.triggers = {
      docker: { update: {} },
      dockercompose: { stack: {} },
      mock: { other: {} },
    };

    await registry.testable_registerTriggers({ agent: true });

    expect(ids('trigger')).toStrictEqual(['docker.update', 'dockercompose.stack']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('mock'));
  });
});

describe('watcher startup', () => {
  test('agent mode with a configured watcher registers it and keeps running', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    configured.watchers = { nas: {} };

    await registry.testable_registerWatchers({ agent: true });

    expect(exit).not.toHaveBeenCalled();
    expect(ids('watcher')).toStrictEqual(['docker.nas']);
  });

  test('watchers that all register raise no warning', async () => {
    const warn = spyWarn();
    configured.watchers = { one: {}, two: {} };

    await registry.testable_registerWatchers();

    expect(ids('watcher')).toStrictEqual(['docker.one', 'docker.two']);
    expect(warn).not.toHaveBeenCalled();
  });

  test('one failed watcher is warned about with its reason and the other still registers', async () => {
    const warn = spyWarn();
    vi.mocked(Docker.prototype.init).mockRejectedValueOnce(new Error('socket unreachable'));
    configured.watchers = { broken: {}, healthy: {} };

    await registry.testable_registerWatchers();

    expect(ids('watcher')).toStrictEqual(['docker.healthy']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('socket unreachable'));
  });

  test('the default watcher counts as configured even when it fails to register', async () => {
    const whenHealthy = await registry.testable_registerWatchers();
    const healthyNames = Object.values(componentsOf('watcher')).map((watcher) => watcher.name);
    vi.mocked(Docker.prototype.init).mockRejectedValueOnce(new Error('socket unreachable'));

    const whenFailing = await registry.testable_registerWatchers();

    expect([...whenHealthy]).toStrictEqual(healthyNames);
    expect([...whenFailing]).toStrictEqual(healthyNames);
  });
});

describe('startup pruning of local containers', () => {
  beforeEach(() => {
    vi.stubEnv('DD_ANONYMOUS_AUTH_CONFIRM', 'true');
    configured.localWatcherEnabled = false;
  });

  test('removes exactly the orphans and warns with their number', async () => {
    const warn = spyWarn();
    configured.localWatcherEnabled = true;
    configured.containers = [
      { id: 'kept', watcher: 'local' },
      { id: 'gone-one', watcher: 'renamed' },
      { id: 'gone-two', watcher: 'renamed' },
    ];

    await registry.init();

    expect(deletedContainerIds()).toStrictEqual(['gone-one', 'gone-two']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/\b2\b/));
  });

  test('says nothing when there is nothing to remove', async () => {
    const warn = spyWarn();
    configured.localWatcherEnabled = true;
    configured.containers = [{ id: 'kept', watcher: 'LOCAL' }];

    await registry.init();

    expect(deletedContainerIds()).toStrictEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  test("an agent's watcher does not protect a controller record of the same name", async () => {
    await place('watcher', 'docker', 'shared', 'edge');
    configured.containers = [{ id: 'stale', watcher: 'shared' }];

    await registry.init();

    expect(deletedContainerIds()).toStrictEqual(['stale']);
  });

  test.each([
    ['shared', 'shared'],
    ['Shared', 'shared'],
    ['shared', 'SHARED'],
  ])('a registered watcher %s protects a record naming %s', async (watcherName, recordedName) => {
    await place('watcher', 'docker', watcherName);
    configured.containers = [
      { id: 'kept', watcher: recordedName },
      { id: 'stale', watcher: 'gone' },
    ];

    await registry.init();

    expect(deletedContainerIds()).toStrictEqual(['stale']);
  });
});

describe('startup pruning of agent containers', () => {
  test.each(['edge', 'Edge', 'EDGE'])(
    'keeps records naming %s while agent Edge is registered',
    async (recordedName) => {
      const warn = spyWarn();
      await place('agent', 'dd', 'Edge');
      configured.containers = [{ id: 'kept', agent: recordedName }];

      registry.testable_pruneOrphanedAgentContainers();

      expect(deletedContainerIds()).toStrictEqual([]);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  test('removes exactly the records of removed agents and warns with their number', async () => {
    const warn = spyWarn();
    await place('agent', 'dd', 'edge');
    configured.containers = [
      { id: 'kept', agent: 'edge' },
      { id: 'local', watcher: 'local' },
      { id: 'gone-one', agent: 'old' },
      { id: 'gone-two', agent: 'old' },
    ];

    registry.testable_pruneOrphanedAgentContainers();

    expect(deletedContainerIds()).toStrictEqual(['gone-one', 'gone-two']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/\b2\b/));
  });
});

describe('agent registration', () => {
  test('a configured agent that fails to register keeps its container records', async () => {
    vi.stubEnv('DD_ANONYMOUS_AUTH_CONFIRM', 'true');
    configured.agents = { NAS: { host: 'nas.example.com' } };
    configured.containers = [
      { id: 'on-nas', agent: 'nas' },
      { id: 'on-removed', agent: 'removed' },
    ];

    await registry.init();

    expect(ids('agent')).toStrictEqual([]);
    expect(deletedContainerIds()).toStrictEqual(['on-removed']);
  });

  test('names the agent that failed and why, and registers the rest', async () => {
    vi.stubEnv('DD_ANONYMOUS_AUTH_CONFIRM', 'true');
    const warn = spyWarn();
    configured.agents = {
      nohost: { secret: 'shared-secret' },
      edge: { host: 'edge.example.com', secret: 'shared-secret' },
    };

    await registry.init();

    expect(ids('agent')).toStrictEqual(['dd.edge']);
    expect(componentsOf('agent')['dd.edge'].kind).toBe('agent');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/nohost.*"host"/));
  });
});

describe('authentication startup', () => {
  test.each([
    { envKeys: ['DD_AUTH_BASIC_ADMIN_USER', 'DD_LOG_LEVEL'], reported: true },
    { envKeys: ['dd_auth_basic_admin_user'], reported: true },
    { envKeys: ['DD_LOG_LEVEL'], reported: false },
    { envKeys: ['DD_AUTH_ANONYMOUS_CONFIRM'], reported: false },
    { envKeys: ['DD_AUTH_TOTP_KEYRING'], reported: false },
    { envKeys: [], reported: false },
  ])(
    'anonymous startup with variables $envKeys reports unused login settings: $reported',
    async ({ envKeys, reported }) => {
      vi.stubEnv('DD_ANONYMOUS_AUTH_CONFIRM', 'true');
      const error = vi.spyOn(registry.testable_log, 'error');
      for (const key of envKeys) {
        configuration.ddEnvVars[key] = 'value';
      }

      await registry.testable_registerAuthentications();

      expect(ids('authentication')).toStrictEqual(['anonymous.anonymous']);
      expect(error.mock.calls).toHaveLength(reported ? 1 : 0);
    },
  );

  test('a working login adds no anonymous access and reports nothing', async () => {
    const error = vi.spyOn(registry.testable_log, 'error');
    configuration.ddEnvVars.DD_AUTH_BASIC_ADMIN_USER = 'admin';
    configured.authentications = { basic: { admin: { user: 'admin', hash: BASIC_HASH } } };

    await registry.testable_registerAuthentications();

    expect(ids('authentication')).toStrictEqual(['basic.admin']);
    expect(registry.getRegistrationWarnings()).toStrictEqual([]);
    expect(registry.getAuthenticationRegistrationErrors()).toStrictEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  test('several failed logins stay readable as separate messages in one warning', async () => {
    const single = await rejectionMessage(
      registry.testable_registerComponent({
        kind: 'authentication',
        provider: 'basic',
        name: 'first',
        configuration: {},
        componentPath: 'authentications/providers',
      }),
    );
    configured.authentications = { basic: { first: {}, second: {} } };

    await registry.testable_registerAuthentications();

    const [warning] = registry.getRegistrationWarnings();
    expect(warning.split(single)).toHaveLength(3);
    expect(warning).not.toContain(`${single}${single}`);
  });

  test('a failure reason spanning several lines is reported whole', async () => {
    vi.spyOn(Component.prototype, 'register').mockRejectedValueOnce(
      new Error('discovery failed (HTTP 500)\ncheck the issuer address'),
    );
    configured.authentications = { basic: { admin: {} } };

    await registry.testable_registerAuthentications();

    const [failure] = registry.getAuthenticationRegistrationErrors();
    expect(failure.provider).toBe('basic:admin');
    expect(failure.error).toContain('discovery failed');
    expect(failure.error).toContain('check the issuer address');
  });
});

describe('teardown', () => {
  test('deregistering one agent leaves other agents and the controller alone', async () => {
    for (const kind of ['watcher', 'trigger'] as const) {
      await place(kind, 'docker', 'own');
      await place(kind, 'docker', 'a', 'edge');
      await place(kind, 'docker', 'b', 'other');
    }

    await registry.deregisterAgentComponents('edge');

    expect(ids('watcher')).toStrictEqual(['docker.own', 'other.docker.b']);
    expect(ids('trigger')).toStrictEqual(['docker.own', 'other.docker.b']);
  });

  test('a full teardown also deregisters agents', async () => {
    const agent = await place('agent', 'dd', 'edge');
    const deregister = vi.spyOn(agent, 'deregister');

    await registry.testable_deregisterAll();

    expect(deregister).toHaveBeenCalledTimes(1);
    expect(ids('agent')).toStrictEqual([]);
  });
});

describe('reload reconciliation', () => {
  test('a reload with no configuration change reports only unchanged components', async () => {
    configured.localWatcherEnabled = false;
    await registry.testable_registerRegistries();

    const result = await registry.reconcileComponentsWithConfiguration();

    expect({ ...result, unchanged: [...result.unchanged].sort() }).toStrictEqual({
      added: [],
      changed: [],
      removed: [],
      unchanged: ids('registry').map((id) => `registry:${id}`),
      errors: [],
    });
  });
});

// Last on purpose: resetting the module cache gives later dynamic provider imports new class
// instances, which the prototype spies above would no longer reach.
describe('a freshly loaded registry', () => {
  test('has no startup warnings', async () => {
    vi.resetModules();
    const fresh = await import('./index.js');

    expect(fresh.getRegistrationWarnings()).toStrictEqual([]);
  });
});
