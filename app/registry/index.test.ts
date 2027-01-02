const mockIsUpgrade = vi.hoisted(() => vi.fn(() => true));

vi.mock('../store/app.js', () => ({
  isUpgrade: mockIsUpgrade,
}));

import fs from 'node:fs';
import path from 'node:path';
import * as configuration from '../configuration/index.js';
import * as prometheusWatcher from '../prometheus/watcher.js';
import { getAuditActor, runWithAuditActor } from '../store/audit-actor.js';
import * as store from '../store/index.js';
import Trigger from '../triggers/providers/Trigger.js';
import Component from './Component.js';
import { constructComponent } from './component-resolution.js';

vi.mock('../configuration/index.js', () => ({
  getLogLevel: vi.fn(() => 'info'),
  getLogFormat: vi.fn(() => 'json'),
  getLogTimestampsEnabled: vi.fn(() => true),
  getLogBufferEnabled: vi.fn(() => true),
  getLocalWatcherEnabled: vi.fn(() => true),
  getRegistryConfigurations: vi.fn(),
  getTriggerConfigurations: vi.fn(),
  getWatcherConfigurations: vi.fn(),
  getAuthenticationConfigurations: vi.fn(),
  getAgentConfigurations: vi.fn(),
  isWatcherSocketExplicitlyConfigured: vi.fn(() => false),
  ddEnvVars: {},
}));

vi.mock('../store/index.js', () => ({
  save: vi.fn(),
}));

const mockGetContainersRaw = vi.hoisted(() => vi.fn(() => []));
const mockDeleteContainer = vi.hoisted(() => vi.fn());

vi.mock('../store/container.js', () => ({
  getContainersRaw: mockGetContainersRaw,
  deleteContainer: mockDeleteContainer,
}));

vi.mock('../security/scheduler.js', () => ({
  shutdown: vi.fn(),
}));

vi.mock('../maturity/scheduler.js', () => ({
  shutdown: vi.fn(),
}));

// The real Docker watcher below fires the volume browser helper reaper at init(), which lists and
// inspects the stubbed daemon's containers. The reaper has its own tests in volumes/helper.test.ts.
vi.mock('../volumes/helper.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../volumes/helper.js')>()),
  reapVolumeBrowserHelpers: vi.fn(async () => 0),
}));

vi.mock('../cleanup/scheduler.js', () => ({
  shutdown: vi.fn(),
}));

vi.mock('../autoheal/executor.js', () => ({
  shutdown: vi.fn(),
}));

let registries = {};
let triggers = {};
let watchers = {};
let authentications = {};
let agents = {};
const TEST_BASIC_HASH =
  'argon2id$65536$3$4$ZHJ5ZG9jay1yZWdpc3RyeS10ZXN0LXNhbHQ=$YlkF5heeP1TK+kWW7LNnQbI3ws4zeQpVQc3fcw592ObbdIz+n02qdNC5Z1YhzTXJ8FbgaWo61lPGqB8Za5OYwg==';

// Override the mocked functions
// We need to cast to jest.Mock or assume they are mocks because of the factory above
const mockGetRegistryConfigurations = configuration.getRegistryConfigurations;
const mockGetTriggerConfigurations = configuration.getTriggerConfigurations;
const mockGetWatcherConfigurations = configuration.getWatcherConfigurations;
const mockGetAuthenticationConfigurations = configuration.getAuthenticationConfigurations;
const mockGetAgentConfigurations = configuration.getAgentConfigurations;
const mockGetLocalWatcherEnabled = configuration.getLocalWatcherEnabled;

mockGetRegistryConfigurations.mockImplementation(() => registries);
mockGetTriggerConfigurations.mockImplementation(() => triggers);
mockGetWatcherConfigurations.mockImplementation(() => watchers);
mockGetAuthenticationConfigurations.mockImplementation(() => authentications);
mockGetAgentConfigurations.mockImplementation(() => agents);

import * as registry from './index.js';

beforeEach(async () => {
  vi.clearAllMocks();
  prometheusWatcher.init();
  registries = {};
  triggers = {};
  watchers = {};
  authentications = {};
  agents = {};
  mockIsUpgrade.mockReturnValue(true);
  Object.keys(configuration.ddEnvVars).forEach((envKey) => {
    delete configuration.ddEnvVars[envKey];
  });

  // Ensure default implementations return the variables
  mockGetRegistryConfigurations.mockImplementation(() => registries);
  mockGetTriggerConfigurations.mockImplementation(() => triggers);
  mockGetWatcherConfigurations.mockImplementation(() => watchers);
  mockGetAuthenticationConfigurations.mockImplementation(() => authentications);
  mockGetAgentConfigurations.mockImplementation(() => agents);
  registry.testable_registrationWarnings.length = 0;
  mockGetContainersRaw.mockReturnValue([]);
});

async function cleanupRegistry() {
  const kinds = ['registry', 'trigger', 'watcher', 'authentication', 'agent'] as const;
  await Promise.allSettled(
    kinds.flatMap((kind) =>
      Object.values(registry.getState()[kind]).map((component) =>
        registry.testable_deregisterComponent(component, kind),
      ),
    ),
  );
}

afterEach(cleanupRegistry);

test.each(['registry', 'trigger'] as const)(
  'test cleanup settles every component after a %s rejection and cancels real watcher startup',
  async (failingKind) => {
    const { default: Docker } = await import('../watchers/providers/docker/Docker.js');
    const { default: Dockerode } = await import('dockerode');
    const info = vi.spyOn(Dockerode.prototype, 'info').mockResolvedValue({});
    const version = vi.spyOn(Dockerode.prototype, 'version').mockResolvedValue({});
    const listContainers = vi.spyOn(Dockerode.prototype, 'listContainers').mockResolvedValue([]);
    const watcher = new Docker();
    const throwing = new Component();
    throwing.deregister = async () => {
      throw new Error('Expected fixture rejection');
    };
    const settled: string[] = [];
    const kinds = ['registry', 'trigger', 'watcher', 'authentication', 'agent'] as const;
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-10T12:00:00Z'));
    try {
      await watcher.register('watcher', 'docker', 'cleanup', {
        host: 'example.invalid',
        protocol: 'http',
        port: 2375,
        cron: '0 23 * * *',
        watchevents: false,
        jitter: 0,
      });
      registry.getState().watcher[watcher.getId()] = watcher;
      expect(watcher.watchCronTimeout).toBeDefined();
      expect(listContainers).toHaveBeenCalledTimes(1);
      for (const kind of kinds) {
        const peer = new Component();
        peer.name = `cleanup-${kind}`;
        peer.deregisterComponent = async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          settled.push(kind);
        };
        registry.getState()[kind][peer.getId()] = peer;
      }
      registry.getState()[failingKind][throwing.getId()] = throwing;
      let cleanupFinished = false;
      const cleanup = cleanupRegistry().then(() => {
        cleanupFinished = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(cleanupFinished).toBe(false);
      await vi.advanceTimersByTimeAsync(10);
      await cleanup;
      expect.soft(settled.sort()).toEqual([...kinds].sort());
      expect
        .soft(kinds.map((kind) => Object.keys(registry.getState()[kind])))
        .toEqual(kinds.map(() => []));
      expect.soft(watcher.watchCronTimeout).toBeUndefined();
      expect.soft(watcher.watchCron).toBeUndefined();
      mockGetContainersRaw.mockClear();
      await vi.advanceTimersByTimeAsync(2_000);
      expect.soft(listContainers).toHaveBeenCalledTimes(1);
      expect.soft(mockGetContainersRaw).not.toHaveBeenCalled();
    } finally {
      await watcher.deregister();
      await vi.advanceTimersByTimeAsync(10);
      vi.useRealTimers();
      info.mockRestore();
      version.mockRestore();
      listContainers.mockRestore();
    }
  },
);

test('registerComponent should warn when component does not exist', async () => {
  const registerComponent = registry.testable_registerComponent;
  await expect(
    registerComponent({
      kind: 'kind' as any,
      provider: 'provider',
      name: 'name',
      configuration: {},
      componentPath: 'path',
    }),
  ).rejects.toThrow(/Unknown kind provider/);
});

test('registerComponents should return empty array if not components', async () => {
  const registerComponents = registry.testable_registerComponents;
  await expect(registerComponents('kind', undefined, 'path')).resolves.toEqual([]);
});

test('deregisterComponent should throw when component fails to deregister', async () => {
  const deregisterComponent = registry.testable_deregisterComponent;
  const component = new Component();
  component.deregister = () => {
    throw new Error('Error x');
  };
  await expect(deregisterComponent(component)).rejects.toThrowError(
    'Error when deregistering component .',
  );
});

test('registerComponent should resolve agent component path when agent option is set', async () => {
  await expect(
    registry.testable_registerComponent({
      kind: 'watcher',
      provider: 'docker',
      name: 'agent-local',
      configuration: {},
      componentPath: 'watchers/providers',
      agent: 'node-1',
    }),
  ).rejects.toThrow(/Unknown watcher provider|Error when registering component/);
});

test('registerComponent should not track raw configuration for an agent-owned component, and reconcile should never see it', async () => {
  // Mirrors AgentClient.ts's own registerAgentComponents() call shape: a
  // real, successful agent-owned registration (unlike the two tests above,
  // which only exercise the throwing paths) — the only way to reach
  // registerComponent's `if (!agent)` skip and reconcile's own
  // `!(component as Component).agent` filter on a real, non-mocked
  // component.
  const component = await registry.testable_registerComponent({
    kind: 'trigger',
    provider: 'mock',
    name: 'agent-owned',
    configuration: {},
    componentPath: 'agent/components',
    agent: 'agent-1',
  });

  expect(registry.getState().trigger['agent-1.mock.agent-owned']).toBe(component);

  const result = await registry.reconcileComponentsWithConfiguration();

  expect([...result.added, ...result.changed, ...result.removed, ...result.unchanged]).not.toEqual(
    expect.arrayContaining([expect.stringContaining('agent-owned')]),
  );
});

test('registerComponent should execute module fallback branch when module has no default export', async () => {
  const tempProviderPath = path.join(process.cwd(), 'tmp-test-providers');
  const providerDir = path.join(tempProviderPath, 'nodefault');
  const providerModule = path.join(providerDir, 'nodefault.ts');

  fs.mkdirSync(providerDir, { recursive: true });
  fs.writeFileSync(providerModule, 'export const value = 1;');

  try {
    await expect(
      registry.testable_registerComponent({
        kind: 'trigger',
        provider: 'nodefault',
        name: 'sample',
        configuration: {},
        componentPath: 'tmp-test-providers',
      }),
    ).rejects.toThrow(/Error when registering component|Unknown trigger provider/);
  } finally {
    fs.rmSync(tempProviderPath, { recursive: true, force: true });
  }
});

test('registerComponent should construct the agent-proxy module fallback branch when it has no default export', async () => {
  // The agent branch resolves Agent${capitalize(kind)} directly under
  // componentPath, with no per-provider subdirectory, unlike the ordinary
  // provider lookup constructComponent owns.
  const tempAgentPath = path.join(process.cwd(), 'tmp-test-agent-nodefault');
  const agentModule = path.join(tempAgentPath, 'AgentWatcher.ts');

  fs.mkdirSync(tempAgentPath, { recursive: true });
  fs.writeFileSync(agentModule, 'export const value = 1;');

  try {
    await expect(
      registry.testable_registerComponent({
        kind: 'watcher',
        provider: 'docker',
        name: 'agent-local',
        configuration: {},
        componentPath: 'tmp-test-agent-nodefault',
        agent: 'node-1',
      }),
    ).rejects.toThrow(/Error when registering component|Unknown watcher provider/);
  } finally {
    fs.rmSync(tempAgentPath, { recursive: true, force: true });
  }
});

test('constructComponent should resolve and construct a real provider without calling register or init', async () => {
  // resolveRuntimeRoot is unmocked in this file, so this exercises the real
  // watchers/providers/docker/Docker.ts module — the one path
  // component-resolution.test.ts's mocked fs/paths setup cannot reach.
  // Roadmap 7.1 slice 2's validator relies on exactly this: constructing a
  // real component class to call its validateConfiguration() without ever
  // starting it.
  const initSpy = vi.spyOn(Component.prototype, 'init');
  const registerSpy = vi.spyOn(Component.prototype, 'register');

  const component = await constructComponent('watcher', 'docker', 'watchers/providers');

  expect(component).toBeInstanceOf(Component);
  expect(initSpy).not.toHaveBeenCalled();
  expect(registerSpy).not.toHaveBeenCalled();

  initSpy.mockRestore();
  registerSpy.mockRestore();
});

test('applySharedTriggerConfigurationByName should return undefined when configurations are missing', () => {
  expect(registry.testable_applySharedTriggerConfigurationByName(undefined as any)).toBeUndefined();
});

test('mergeProviderConfigurations appends defaults without replacing named user configuration', () => {
  expect(
    registry.testable_mergeProviderConfigurations(
      { public: { anonymous: true }, shared: { source: 'default' } },
      { private: { token: 'secret' }, shared: { source: 'configured' } },
    ),
  ).toEqual({
    private: { token: 'secret' },
    shared: { source: 'configured' },
    public: { anonymous: true },
  });
});

test('registerRegistries should register all registries', async () => {
  registries = {
    hub: {
      private: {
        login: 'login',
        token: 'token',
      },
    },
    ecr: {
      private: {
        accesskeyid: 'key',
        secretaccesskey: 'secret',
        region: 'region',
      },
    },
  };
  await registry.testable_registerRegistries();
  // hub.public and ecr.public are suppressed because credentialed instances exist for those providers
  expect(Object.keys(registry.getState().registry).sort()).toEqual([
    'alicr.public',
    'codeberg.public',
    'dhi.public',
    'docr.public',
    'ecr.private',
    'elastic.public',
    'gar.public',
    'gcr.public',
    'ghcr.public',
    'gitea.public',
    'hub.private',
    'ibmcr.public',
    'linode.public',
    'lscr.public',
    'mau.public',
    'ocir.public',
    'quay.public',
    'scaleway.public',
    'trueforge.public',
  ]);
});

test('registerRegistries should register all anonymous registries by default', async () => {
  await registry.testable_registerRegistries();
  expect(Object.keys(registry.getState().registry).sort()).toEqual([
    'alicr.public',
    'codeberg.public',
    'dhi.public',
    'docr.public',
    'ecr.public',
    'elastic.public',
    'gar.public',
    'gcr.public',
    'ghcr.public',
    'gitea.public',
    'hub.public',
    'ibmcr.public',
    'linode.public',
    'lscr.public',
    'mau.public',
    'ocir.public',
    'quay.public',
    'scaleway.public',
    'trueforge.public',
  ]);
});

test('registerRegistries binds public Gitea to the hosted registry without credentials', async () => {
  registries = {
    gitea: {
      private: { url: 'https://gitea.example.com', login: 'user', password: 'secret' },
    },
  };

  await registry.testable_registerRegistries();

  const state = registry.getState().registry;
  const image = { registry: { url: 'docker.gitea.com' } } as Parameters<
    (typeof state)[string]['match']
  >[0];
  expect(state['gitea.public'].match(image)).toBe(true);
  expect(state['gitea.public'].normalizeImage(image).registry.url).toBe(
    'https://docker.gitea.com/v2',
  );
  expect(registry.isCredentialedInstance(state['gitea.public'].configuration)).toBe(false);
  expect(state['gitea.private'].match(image)).toBe(false);
  expect(state['gitea.private'].configuration).toMatchObject({
    url: 'https://gitea.example.com',
    login: 'user',
    password: 'secret',
  });
});

test('a self-hosted Gitea called public does not shadow the hosted registry', async () => {
  registries = {
    gitea: {
      public: { url: 'https://private.example.com' },
      hosted: { url: 'https://custom.example.com' },
    },
  };
  await registry.testable_registerRegistries();
  const state = registry.getState().registry;
  expect(state['gitea.public'].configuration.url).toBe('https://private.example.com');
  expect(state['gitea.hosted'].configuration.url).toBe('https://custom.example.com');
  expect(state['gitea.hosted2'].configuration.url).toBe('https://docker.gitea.com');
});

test.each([
  ['gitea', { url: 'https://DOCKER.GITEA.COM:443/', login: 'user', password: 'secret' }],
  ['custom', { url: 'https://docker.gitea.com' }],
])(
  'registerRegistries preserves an explicit %s instance for the hosted Gitea registry',
  async (provider, configuration) => {
    registries = { [provider]: { hosted: configuration } };

    await registry.testable_registerRegistries();

    const state = registry.getState().registry;
    expect(state[`${provider}.hosted`]).toBeDefined();
    expect(state['gitea.public']).toBeUndefined();
  },
);

test('registerRegistries keeps both Gitea endpoints when the configured port differs', async () => {
  registries = { gitea: { custom: { url: 'https://docker.gitea.com:8443' } } };

  await registry.testable_registerRegistries();

  const state = registry.getState().registry;
  expect(state['gitea.custom']).toBeDefined();
  expect(state['gitea.public']).toBeDefined();
});

test('registerRegistries should tolerate non-object configuration payloads', async () => {
  registries = [] as unknown as Record<string, unknown>;
  await expect(registry.testable_registerRegistries()).resolves.toBeUndefined();
  expect(Object.keys(registry.getState().registry)).toContain('hub.public');
});

test('registerRegistries should warn when registration errors occur', async () => {
  const spyLog = vi.spyOn(registry.testable_log, 'warn');
  registries = {
    hub: {
      private: {
        login: false,
      },
    },
  };
  await registry.testable_registerRegistries();
  expect(spyLog).toHaveBeenCalledWith(
    'Some registries failed to register (Error when registering component hub ("value" does not match any of the allowed types))',
  );
  expect(Object.keys(registry.getState().registry)).toContain('hub.public');
  expect(Object.keys(registry.getState().registry)).not.toContain('hub.private');
});

test('registerRegistries should reject removed public token-only compatibility config', async () => {
  const spyLog = vi.spyOn(registry.testable_log, 'warn');
  registries = {
    hub: {
      public: { token: 'legacy-token' },
    },
  };

  await registry.testable_registerRegistries();

  expect(Object.keys(registry.getState().registry)).not.toContain('hub.public');
  expect(spyLog).toHaveBeenCalledWith(expect.stringContaining('failed to register'));
  expect(spyLog).not.toHaveBeenCalledWith(expect.stringContaining('Falling back to anonymous'));
});

test.each(['hub', 'dhi'])(
  'registerRegistries should not fallback %s.public when auth-only credentials are valid',
  async (provider) => {
    const spyLog = vi.spyOn(registry.testable_log, 'warn');
    registries = {
      [provider]: {
        public: {
          auth: 'valid-auth-token',
        },
      },
    };

    await registry.testable_registerRegistries();

    expect(Object.keys(registry.getState().registry)).not.toContain(`${provider}.public`);
    expect(
      spyLog.mock.calls.some(([message]) =>
        `${message}`.includes(
          `Detected incompatible DD_REGISTRY_${provider.toUpperCase()}_PUBLIC_* token-auth credentials`,
        ),
      ),
    ).toBe(false);
    expect(
      spyLog.mock.calls.some(([message]) =>
        `${message}`.includes('Some registries failed to register'),
      ),
    ).toBe(true);
  },
);

test('registerRegistries should register defaults when registry configuration is undefined', async () => {
  const originalGetRegistryConfigurations = mockGetRegistryConfigurations.getMockImplementation();
  mockGetRegistryConfigurations.mockImplementation(() => undefined as any);
  try {
    await registry.testable_registerRegistries();
    expect(Object.keys(registry.getState().registry)).toContain('hub.public');
    expect(Object.keys(registry.getState().registry)).toContain('ghcr.public');
  } finally {
    mockGetRegistryConfigurations.mockImplementation(
      originalGetRegistryConfigurations || (() => registries),
    );
  }
});

test('registerRegistries should suppress anonymous public default when a credentialed ghcr instance is configured', async () => {
  const spyLog = vi.spyOn(registry.testable_log, 'info');
  registries = {
    ghcr: {
      token: {
        username: 'myuser',
        token: 'ghp_secret',
      },
    },
  };
  await registry.testable_registerRegistries();
  // ghcr.public anonymous default is suppressed; only the credentialed token instance exists
  expect(Object.keys(registry.getState().registry)).not.toContain('ghcr.public');
  expect(Object.keys(registry.getState().registry)).toContain('ghcr.token');
  expect(spyLog).toHaveBeenCalledWith(
    expect.stringContaining(
      "Skipping anonymous 'ghcr.public' default because credentialed instance(s) are configured",
    ),
  );
});

test('registerRegistries should keep anonymous public default when no credentialed ghcr instance is configured', async () => {
  // No user-configured registries at all → defaults should include ghcr.public
  await registry.testable_registerRegistries();
  expect(Object.keys(registry.getState().registry)).toContain('ghcr.public');
});

test('registerRegistries should suppress public default for gcr when clientemail/privatekey are set', async () => {
  registries = {
    gcr: {
      myaccount: {
        clientemail: 'sa@project.iam.gserviceaccount.com',
        privatekey: '-----BEGIN RSA PRIVATE KEY-----',
      },
    },
  };
  await registry.testable_registerRegistries();
  expect(Object.keys(registry.getState().registry)).not.toContain('gcr.public');
  expect(Object.keys(registry.getState().registry)).toContain('gcr.myaccount');
});

test('registerRegistries should not suppress public default when only a username (no secret) is configured', async () => {
  // username alone is not a secret field — anonymous default must be kept
  registries = {
    ghcr: {
      nopass: {
        username: 'onlyuser',
      },
    },
  };
  await registry.testable_registerRegistries();
  expect(Object.keys(registry.getState().registry)).toContain('ghcr.public');
});

describe('isCredentialedInstance', () => {
  test('whitespace-only token does NOT count as credentialed', () => {
    expect(registry.isCredentialedInstance({ token: '   ' })).toBe(false);
  });

  test('whitespace-only password does NOT count as credentialed', () => {
    expect(registry.isCredentialedInstance({ password: '\t\n' })).toBe(false);
  });

  test('ECR-style accesskeyid/secretaccesskey counts as credentialed', () => {
    expect(
      registry.isCredentialedInstance({
        accesskeyid: 'AKIAIOSFODNN7EXAMPLE',
        secretaccesskey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      }),
    ).toBe(true);
  });

  test('only secretaccesskey present is sufficient to count as credentialed', () => {
    expect(registry.isCredentialedInstance({ secretaccesskey: 'abc123' })).toBe(true);
  });

  test('username alone (no secret field) does NOT count as credentialed', () => {
    expect(registry.isCredentialedInstance({ username: 'onlyuser' })).toBe(false);
  });

  test('non-object values return false', () => {
    expect(registry.isCredentialedInstance(null)).toBe(false);
    expect(registry.isCredentialedInstance('string')).toBe(false);
    expect(registry.isCredentialedInstance(42)).toBe(false);
  });

  test('valid token counts as credentialed', () => {
    expect(registry.isCredentialedInstance({ token: 'ghp_secret' })).toBe(true);
  });
});

test('registerRegistries should keep fail-closed behavior for incomplete hub.private auth', async () => {
  const spyLog = vi.spyOn(registry.testable_log, 'warn');
  registries = {
    hub: {
      private: {
        login: 'onlyuser',
      },
    },
  };
  await registry.testable_registerRegistries();
  expect(Object.keys(registry.getState().registry)).toContain('hub.public');
  expect(Object.keys(registry.getState().registry)).not.toContain('hub.private');
  expect(spyLog).toHaveBeenCalledWith(
    'Some registries failed to register (Error when registering component hub ("value" does not match any of the allowed types))',
  );
});

test.each(['hub', 'dhi'])(
  'registerRegistries should not fallback %s.public when login/token auth is valid',
  async (provider) => {
    const spyLog = vi.spyOn(registry.testable_log, 'warn');
    registries = {
      [provider]: {
        public: {
          login: 'valid-user',
          token: 'valid-token',
        },
      },
    };

    await registry.testable_registerRegistries();

    expect(Object.keys(registry.getState().registry)).toContain(`${provider}.public`);
    expect(
      spyLog.mock.calls.some(([message]) =>
        `${message}`.includes(
          `Detected incompatible DD_REGISTRY_${provider.toUpperCase()}_PUBLIC_* token-auth credentials`,
        ),
      ),
    ).toBe(false);
    expect(
      spyLog.mock.calls.some(([message]) =>
        `${message}`.includes('Some registries failed to register'),
      ),
    ).toBe(false);
  },
);

test.each(['hub', 'dhi'])(
  'registerRegistries should not fallback %s.public when login/password auth is valid',
  async (provider) => {
    const spyLog = vi.spyOn(registry.testable_log, 'warn');
    registries = {
      [provider]: {
        public: {
          login: 'valid-user',
          password: 'valid-password',
        },
      },
    };

    await registry.testable_registerRegistries();

    expect(Object.keys(registry.getState().registry)).toContain(`${provider}.public`);
    expect(
      spyLog.mock.calls.some(([message]) =>
        `${message}`.includes(
          `Detected incompatible DD_REGISTRY_${provider.toUpperCase()}_PUBLIC_* token-auth credentials`,
        ),
      ),
    ).toBe(false);
    expect(
      spyLog.mock.calls.some(([message]) =>
        `${message}`.includes('Some registries failed to register'),
      ),
    ).toBe(false);
  },
);

test('registerTriggers should register all triggers', async () => {
  triggers = {
    mock: {
      mock1: {},
      mock2: {},
    },
  };
  await registry.testable_registerTriggers();
  expect(Object.keys(registry.getState().trigger)).toEqual(['mock.mock1', 'mock.mock2']);
});

test('registerTriggers should share threshold across trigger types with the same name', async () => {
  triggers = {
    mock: {
      update: {
        threshold: 'minor',
      },
    },
    discord: {
      update: {
        url: 'https://example.com',
      },
    },
  };
  await registry.testable_registerTriggers();
  expect(registry.getState().trigger['mock.update'].configuration.threshold).toEqual('minor');
  expect(registry.getState().trigger['discord.update'].configuration.threshold).toEqual('minor');
});

test('registerTriggers should not share threshold when same-name triggers define different values', async () => {
  triggers = {
    mock: {
      update: {
        threshold: 'minor',
      },
    },
    discord: {
      update: {
        url: 'https://example.com',
        threshold: 'patch',
      },
    },
    http: {
      update: {
        url: 'https://example.net',
      },
    },
  };
  await registry.testable_registerTriggers();
  expect(registry.getState().trigger['mock.update'].configuration.threshold).toEqual('minor');
  expect(registry.getState().trigger['discord.update'].configuration.threshold).toEqual('patch');
  expect(registry.getState().trigger['http.update'].configuration.threshold).toEqual('all');
});

test('registerTriggers should apply provider-level threshold to ntfy triggers', async () => {
  triggers = {
    ntfy: {
      threshold: 'minor',
      sh: {
        topic: 'xxxxyyyyzzzz',
      },
    },
  };
  await registry.testable_registerTriggers();
  expect(registry.getState().trigger['ntfy.sh'].configuration.threshold).toEqual('minor');
});

test('registerTriggers should let trigger-level threshold override provider-level one', async () => {
  triggers = {
    ntfy: {
      threshold: 'minor',
      sh: {
        topic: 'xxxxyyyyzzzz',
        threshold: 'patch',
      },
    },
  };
  await registry.testable_registerTriggers();
  expect(registry.getState().trigger['ntfy.sh'].configuration.threshold).toEqual('patch');
});

test('registerTriggers should warn when registration errors occur', async () => {
  const spyLog = vi.spyOn(registry.testable_log, 'warn');
  triggers = {
    trigger1: {
      fail: true,
    },
  };
  await registry.testable_registerTriggers();
  expect(spyLog).toHaveBeenCalledWith(
    expect.stringContaining(
      "Some triggers failed to register (Unknown trigger provider: 'trigger1'",
    ),
  );
});

test('registerWatchers should register all watchers', async () => {
  watchers = {
    watcher1: {
      host: 'host1',
    },
    watcher2: {
      host: 'host2',
    },
  };
  await registry.testable_registerWatchers();
  // Registration is parallel (Promise.all), so the state key order is not
  // guaranteed — just assert that both names are registered.
  expect(Object.keys(registry.getState().watcher).sort()).toEqual([
    'docker.watcher1',
    'docker.watcher2',
  ]);
});

test('registerWatchers should register the provider named by the watcher provider key', async () => {
  watchers = {
    staging: { provider: 'FILE', path: '/nonexistent/images.yml', watchfile: false },
    other: { host: 'host2' },
  };
  await registry.testable_registerWatchers();

  expect(Object.keys(registry.getState().watcher).sort()).toEqual(['docker.other', 'file.staging']);
  const fileWatcher = registry.getState().watcher['file.staging'];
  expect(fileWatcher.type).toBe('file');
  expect(fileWatcher.configuration).toEqual(
    expect.objectContaining({ path: '/nonexistent/images.yml' }),
  );
  expect(fileWatcher.configuration).not.toHaveProperty('provider');
});

test('reconcile registers a file watcher under its own provider id', async () => {
  watchers = {};
  await registry.testable_registerWatchers();

  watchers = { staging: { provider: 'file', path: '/nonexistent/images.yml', watchfile: false } };
  const result = await registry.reconcileComponentsWithConfiguration();

  expect(result.added).toContain('watcher:file.staging');
  expect(registry.getState().watcher['file.staging']).toBeDefined();
});

test('registerWatchers should keep remote watcher registered when auth configuration is incomplete', async () => {
  watchers = {
    local: {
      watchbydefault: false,
    },
    remote: {
      host: 'example.invalid',
      port: 2375,
      protocol: 'http',
      auth: {
        type: 'bearer',
      },
    },
  };
  await registry.testable_registerWatchers();
  expect(Object.keys(registry.getState().watcher).sort()).toEqual([
    'docker.local',
    'docker.remote',
  ]);
  const remoteWatcherMaskedConfiguration = registry
    .getState()
    .watcher['docker.remote'].maskConfiguration();
  expect(remoteWatcherMaskedConfiguration.authblocked).toBe(true);
  expect(remoteWatcherMaskedConfiguration.authblockedreason).toContain(
    'credentials are incomplete',
  );
});

test('registerWatchers should register local docker watcher by default', async () => {
  await registry.testable_registerWatchers();
  expect(Object.keys(registry.getState().watcher)).toEqual(['docker.local']);
});

test('registerWatchers should skip default local watcher when DD_LOCAL_WATCHER=false', async () => {
  const spyLog = vi.spyOn(registry.testable_log, 'info');
  mockGetLocalWatcherEnabled.mockReturnValue(false);
  await registry.testable_registerWatchers();
  expect(Object.keys(registry.getState().watcher)).toEqual([]);
  expect(spyLog).toHaveBeenCalledWith('Default local watcher disabled (DD_LOCAL_WATCHER=false)');
  mockGetLocalWatcherEnabled.mockReturnValue(true);
});

test('registerWatchers should warn when registration errors occur', async () => {
  const spyLog = vi.spyOn(registry.testable_log, 'warn');
  watchers = {
    watcher1: {
      fail: true,
    },
  };
  await registry.testable_registerWatchers();
  expect(spyLog).toHaveBeenCalledWith(
    'Some watchers failed to register (Error when registering component docker ("fail" is not allowed))',
  );
});

test('registerAuthentications should register all auth strategies', async () => {
  authentications = {
    basic: {
      john: {
        user: 'john',
        hash: TEST_BASIC_HASH,
      },
      jane: {
        user: 'jane',
        hash: TEST_BASIC_HASH,
      },
    },
  };
  await registry.testable_registerAuthentications();
  expect(Object.keys(registry.getState().authentication)).toEqual(['basic.john', 'basic.jane']);
  expect(registry.getAuthenticationRegistrationErrors()).toEqual([]);
});

test('registerAuthentications should surface provider registration errors and log at error level', async () => {
  const spyLog = vi.spyOn(registry.testable_log, 'error');
  authentications = {
    basic: {
      andi: {
        user: 'ANDI',
      },
    },
  };
  await registry.testable_registerAuthentications();
  expect(spyLog).toHaveBeenCalledWith(
    'Some authentications failed to register (Error when registering component basic ("hash" is required))',
  );
  expect(registry.getAuthenticationRegistrationErrors()).toEqual([
    { provider: 'basic:andi', error: 'hash is required' },
  ]);
});

test('registerAuthentications should preserve unknown-provider error messages', async () => {
  const spyLog = vi.spyOn(registry.testable_log, 'error');
  authentications = {
    definitely_missing_provider: {
      fallback: {},
    },
  };

  await registry.testable_registerAuthentications();

  expect(spyLog).toHaveBeenCalledWith(
    expect.stringContaining('Some authentications failed to register'),
  );
  expect(registry.getAuthenticationRegistrationErrors()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        provider: 'definitely_missing_provider:fallback',
        error: expect.stringContaining(
          "Unknown authentication provider: 'definitely_missing_provider'.",
        ),
      }),
    ]),
  );
});

test('registerAuthentications should fail closed on upgrade without anonymous confirmation', async () => {
  mockIsUpgrade.mockReturnValue(true);
  await registry.testable_registerAuthentications();

  expect(Object.keys(registry.getState().authentication)).toEqual([]);
});

test('registerAuthentications should log an error when DD_AUTH env vars exist without provider config', async () => {
  const spyLog = vi.spyOn(registry.testable_log, 'error');
  configuration.ddEnvVars.DD_AUTH_BASIC_PRIMARY_USER = 'alice';
  mockIsUpgrade.mockReturnValue(true);

  await registry.testable_registerAuthentications();

  expect(spyLog).toHaveBeenCalledWith(
    expect.stringContaining(
      'Detected DD_AUTH_* environment variables, but no configured authentication providers were registered successfully.',
    ),
  );
});

test('registerAuthentications should fail-closed on fresh install without confirmation', async () => {
  mockIsUpgrade.mockReturnValue(false);
  const spyLog = vi.spyOn(registry.testable_log, 'error');
  await registry.testable_registerAuthentications();

  expect(Object.keys(registry.getState().authentication)).toEqual([]);
  expect(spyLog).toHaveBeenCalledWith(
    expect.stringContaining('Some authentications failed to register'),
  );
});

test('registerAuthentications should register anonymous auth when confirmation is enabled', async () => {
  const previousAnonymousConfirmation = process.env.DD_ANONYMOUS_AUTH_CONFIRM;
  process.env.DD_ANONYMOUS_AUTH_CONFIRM = 'true';

  try {
    mockIsUpgrade.mockReturnValue(false);
    await registry.testable_registerAuthentications();
    expect(Object.keys(registry.getState().authentication)).toEqual(['anonymous.anonymous']);
    expect(registry.isAnonymousAuthenticationActive()).toBe(true);
  } finally {
    if (previousAnonymousConfirmation === undefined) {
      delete process.env.DD_ANONYMOUS_AUTH_CONFIRM;
    } else {
      process.env.DD_ANONYMOUS_AUTH_CONFIRM = previousAnonymousConfirmation;
    }
  }
});

test('isAnonymousAuthenticationActive should return false when no anonymous strategy is registered', async () => {
  authentications = {
    basic: {
      john: {
        user: 'john',
        hash: TEST_BASIC_HASH,
      },
    },
  };
  await registry.testable_registerAuthentications();
  expect(registry.isAnonymousAuthenticationActive()).toBe(false);
});

test('registerAuthentications should fallback to anonymous when all configured providers fail and confirmation is enabled', async () => {
  const previousAnonymousConfirmation = process.env.DD_ANONYMOUS_AUTH_CONFIRM;
  process.env.DD_ANONYMOUS_AUTH_CONFIRM = 'true';
  const spyLog = vi.spyOn(registry.testable_log, 'error');

  try {
    mockIsUpgrade.mockReturnValue(false);
    authentications = {
      basic: {
        broken: {
          fail: true,
        },
      },
    };
    await registry.testable_registerAuthentications();

    expect(Object.keys(registry.getState().authentication)).toEqual(['anonymous.anonymous']);
    expect(spyLog).toHaveBeenCalledWith(
      expect.stringContaining('All configured authentication providers failed to register'),
    );
    expect(registry.getRegistrationWarnings()).toEqual([
      expect.stringContaining('Some authentications failed to register'),
    ]);
  } finally {
    if (previousAnonymousConfirmation === undefined) {
      delete process.env.DD_ANONYMOUS_AUTH_CONFIRM;
    } else {
      process.env.DD_ANONYMOUS_AUTH_CONFIRM = previousAnonymousConfirmation;
    }
  }
});

test('registerAuthentications should log error when all configured providers fail and no anonymous confirmation on fresh install', async () => {
  mockIsUpgrade.mockReturnValue(false);
  const spyError = vi.spyOn(registry.testable_log, 'error');

  authentications = {
    basic: {
      broken: {
        fail: true,
      },
    },
  };
  await registry.testable_registerAuthentications();

  expect(Object.keys(registry.getState().authentication)).toEqual([]);
  expect(spyError).toHaveBeenCalledWith(
    expect.stringContaining('Anonymous authentication fallback also failed'),
  );
});

test('registerAuthentications should fail closed when all providers fail on an unconfirmed upgrade', async () => {
  mockIsUpgrade.mockReturnValue(true);
  const spyLog = vi.spyOn(registry.testable_log, 'error');

  authentications = {
    basic: {
      broken: {
        fail: true,
      },
    },
  };
  await registry.testable_registerAuthentications();

  expect(Object.keys(registry.getState().authentication)).toEqual([]);
  expect(spyLog).toHaveBeenCalledWith(
    expect.stringContaining('All configured authentication providers failed to register'),
  );
  expect(spyLog).toHaveBeenCalledWith(
    expect.stringContaining('Anonymous authentication fallback also failed'),
  );
});

test('registerAuthentications should log startup health guidance when DD_AUTH vars exist and auth config is empty', async () => {
  configuration.ddEnvVars.DD_AUTH_BASIC_ANDI_USER = 'ANDI';
  const spyLog = vi.spyOn(registry.testable_log, 'error');

  authentications = {};
  await registry.testable_registerAuthentications();

  expect(Object.keys(registry.getState().authentication)).toEqual([]);
  expect(spyLog).toHaveBeenCalledWith(
    expect.stringContaining(
      'Detected DD_AUTH_* environment variables, but no configured authentication providers were registered successfully.',
    ),
  );
});

test('registerAuthentications should not treat the TOTP key ring vars as auth provider configuration', async () => {
  configuration.ddEnvVars.DD_AUTH_TOTP_KEYRING = '{"k1":"AAAA"}';
  configuration.ddEnvVars.DD_AUTH_TOTP_ACTIVE_KEY_ID = 'k1';
  const spyLog = vi.spyOn(registry.testable_log, 'error');

  authentications = {};
  try {
    await registry.testable_registerAuthentications();

    expect(spyLog).not.toHaveBeenCalledWith(
      expect.stringContaining('Detected DD_AUTH_* environment variables'),
    );
  } finally {
    delete configuration.ddEnvVars.DD_AUTH_TOTP_KEYRING;
    delete configuration.ddEnvVars.DD_AUTH_TOTP_ACTIVE_KEY_ID;
  }
});

test('registerAuthentications should log startup health guidance when DD_AUTH vars exist but no provider registers', async () => {
  configuration.ddEnvVars.DD_AUTH_BASIC_ANDI_USER = 'ANDI';
  mockIsUpgrade.mockReturnValue(true);
  const spyLog = vi.spyOn(registry.testable_log, 'error');

  authentications = {
    basic: {
      andi: {
        user: 'ANDI',
      },
    },
  };
  await registry.testable_registerAuthentications();

  expect(Object.keys(registry.getState().authentication)).toEqual([]);
  expect(spyLog).toHaveBeenCalledWith(
    expect.stringContaining(
      'Detected DD_AUTH_* environment variables, but no configured authentication providers were registered successfully.',
    ),
  );
  expect(spyLog).toHaveBeenCalledWith(
    expect.stringContaining(
      'Validate DD_AUTH_* values (for basic auth: DD_AUTH_BASIC_<NAME>_USER and DD_AUTH_BASIC_<NAME>_HASH).',
    ),
  );
});

test('initObservationOnly registers registries and watchers but no triggers, authentications or agents', async () => {
  registries = { hub: { private: { login: 'login', token: 'token' } } };
  triggers = { mock: { mock1: {} } };
  watchers = { watcher1: { host: 'host1' } };
  authentications = { basic: { john: { user: 'john', hash: TEST_BASIC_HASH } } };
  const onceSpy = vi.spyOn(process, 'once');

  await registry.initObservationOnly();

  expect(Object.keys(registry.getState().watcher)).toEqual(['docker.watcher1']);
  expect(Object.keys(registry.getState().registry)).toContain('hub.private');
  expect(registry.getState().trigger).toEqual({});
  expect(registry.getState().authentication).toEqual({});
  expect(registry.getState().agent).toEqual({});
  expect(onceSpy).not.toHaveBeenCalledWith('SIGINT', expect.anything());

  await registry.deregisterObservationOnly();

  expect(registry.getState().watcher).toEqual({});
  expect(registry.getState().registry).toEqual({});
});

test('init should register all components', async () => {
  registries = {
    hub: {
      private: {
        login: 'login',
        token: 'token',
      },
    },
    ecr: {
      private: {
        accesskeyid: 'key',
        secretaccesskey: 'secret',
        region: 'region',
      },
    },
  };
  triggers = {
    mock: {
      mock1: {},
      mock2: {},
    },
  };
  watchers = {
    watcher1: {
      host: 'host1',
    },
    watcher2: {
      host: 'host2',
    },
  };
  authentications = {
    basic: {
      john: {
        user: 'john',
        hash: TEST_BASIC_HASH,
      },
      jane: {
        user: 'jane',
        hash: TEST_BASIC_HASH,
      },
    },
  };
  await registry.init();
  // hub.public and ecr.public are suppressed because credentialed instances exist for those providers
  expect(Object.keys(registry.getState().registry).sort()).toEqual([
    'alicr.public',
    'codeberg.public',
    'dhi.public',
    'docr.public',
    'ecr.private',
    'elastic.public',
    'gar.public',
    'gcr.public',
    'ghcr.public',
    'gitea.public',
    'hub.private',
    'ibmcr.public',
    'linode.public',
    'lscr.public',
    'mau.public',
    'ocir.public',
    'quay.public',
    'scaleway.public',
    'trueforge.public',
  ]);
  // Registration is parallel (Promise.all), so state key order is not
  // guaranteed — assert the sorted set of registered names instead.
  expect(Object.keys(registry.getState().trigger).sort()).toEqual(['mock.mock1', 'mock.mock2']);
  expect(Object.keys(registry.getState().watcher).sort()).toEqual([
    'docker.watcher1',
    'docker.watcher2',
  ]);
  expect(Object.keys(registry.getState().authentication).sort()).toEqual([
    'basic.jane',
    'basic.john',
  ]);
});

test('init records whether this process is an agent for decisions that need the controller', async () => {
  const { isAgentProcess, setAgentProcess } = await import('../util/agent-process.js');
  try {
    await registry.init({ agent: true });
    expect(isAgentProcess()).toBe(true);
    await cleanupRegistry();
    await registry.init();
    expect(isAgentProcess()).toBe(false);
  } finally {
    setAgentProcess(false);
  }
});

test('init should reject and register nothing further when trigger configuration throws', async () => {
  watchers = {
    local: {},
  };
  mockGetTriggerConfigurations.mockImplementation(() => {
    throw new Error('Legacy DD_TRIGGER_* variables are no longer supported');
  });

  await expect(registry.init()).rejects.toThrow('Legacy DD_TRIGGER_* variables');

  expect(mockGetWatcherConfigurations).not.toHaveBeenCalled();
  expect(Object.keys(registry.getState().watcher)).toEqual([]);
});

test('init should prune local containers whose watcher no longer exists', async () => {
  watchers = {
    local: {},
  };
  agents = {
    'edge-agent': {
      host: 'http://10.0.0.2:3000',
      secret: 'mysecret',
    },
  };
  mockGetContainersRaw.mockReturnValue([
    {
      id: 'keep-local',
      watcher: 'local',
    },
    {
      id: 'stale-local',
      watcher: 'legacy',
    },
    {
      id: 'stale-missing-watcher',
    },
    {
      // Kept because edge-agent IS registered
      id: 'keep-agent',
      watcher: 'legacy',
      agent: 'edge-agent',
    },
  ]);

  await registry.init();

  expect(mockDeleteContainer).toHaveBeenCalledTimes(2);
  expect(mockDeleteContainer).toHaveBeenCalledWith('stale-local', {
    identityChangeExpected: true,
  });
  expect(mockDeleteContainer).toHaveBeenCalledWith('stale-missing-watcher', {
    identityChangeExpected: true,
  });
});

test('init should skip local orphan pruning when no local watchers are registered', async () => {
  watchers = {
    invalid: {
      fail: true,
    },
  };
  mockGetContainersRaw.mockReturnValue([
    {
      id: 'stale-local',
      watcher: 'legacy',
    },
  ]);

  await registry.init();

  // pruneOrphanedLocalContainers skips when no local watchers are registered
  // (the stale-local container is not deleted)
  expect(mockDeleteContainer).not.toHaveBeenCalled();
});

test('init should prune controller-owned containers when the local watcher is disabled', async () => {
  mockGetLocalWatcherEnabled.mockReturnValue(false);
  agents = {
    'edge-agent': {
      host: 'http://10.0.0.2:3000',
      secret: 'mysecret',
    },
  };
  mockGetContainersRaw.mockReturnValue([
    {
      // Controller-owned leftover from before DD_LOCAL_WATCHER=false; the agent
      // that now watches it cannot report it while this record survives.
      id: 'moved-to-agent',
      watcher: 'local',
    },
    {
      // Already owned by a registered agent
      id: 'kept-agent',
      watcher: 'local',
      agent: 'edge-agent',
    },
  ]);
  const warnSpy = vi.spyOn(registry.testable_log, 'warn');

  await registry.init();

  expect(Object.keys(registry.getState().watcher)).toEqual([]);
  expect(mockDeleteContainer).toHaveBeenCalledTimes(1);
  expect(mockDeleteContainer).toHaveBeenCalledWith('moved-to-agent', {
    identityChangeExpected: true,
  });
  expect(warnSpy).toHaveBeenCalledWith('Pruned 1 container entries from missing local watcher(s)');

  mockGetLocalWatcherEnabled.mockReturnValue(true);
});

test('init should keep the records of a configured watcher that failed to register while DD_LOCAL_WATCHER is false', async () => {
  // DD_LOCAL_WATCHER only decides whether the default 'local' watcher is added
  // when nothing else is configured, so with a watcher configured it is read by
  // nothing. What this pins is that the prune agrees: the guard is the number of
  // registrations attempted, not the flag. Keying it on the flag instead would
  // delete the records of 'invalid' here, which is a watcher the operator still
  // has configured and expects back once its configuration is fixed.
  mockGetLocalWatcherEnabled.mockReturnValue(false);
  watchers = {
    invalid: {
      fail: true,
    },
  };
  mockGetContainersRaw.mockReturnValue([
    {
      id: 'owned-by-failed-watcher',
      watcher: 'invalid',
    },
  ]);

  await registry.init();

  expect(Object.keys(registry.getState().watcher)).toEqual([]);
  expect(mockDeleteContainer).not.toHaveBeenCalled();

  mockGetLocalWatcherEnabled.mockReturnValue(true);
});

test('init should keep the records of a configured local watcher that failed to register while another registered', async () => {
  // DR-113: one of two configured local watchers fails (unreadable cafile, bad
  // socket, a configuration Joi rejects). The registered set is not empty, so the
  // all-failed guard does not fire, and keying the prune on it alone would delete
  // the failed watcher's records as though the operator had renamed it away. A
  // watcher that is still in DD_WATCHER_* is coming back once its configuration is
  // fixed, so its records are kept; only a watcher that is neither registered nor
  // configured is genuinely gone.
  watchers = {
    good: {},
    invalid: {
      fail: true,
    },
  };
  mockGetContainersRaw.mockReturnValue([
    {
      id: 'owned-by-registered-watcher',
      watcher: 'good',
    },
    {
      id: 'owned-by-failed-watcher',
      watcher: 'invalid',
    },
    {
      id: 'owned-by-removed-watcher',
      watcher: 'legacy',
    },
  ]);

  await registry.init();

  expect(Object.keys(registry.getState().watcher)).toEqual(['docker.good']);
  expect(mockDeleteContainer).toHaveBeenCalledTimes(1);
  expect(mockDeleteContainer).toHaveBeenCalledWith('owned-by-removed-watcher', {
    identityChangeExpected: true,
  });
});

test('init should stash the update policy of a pruned controller-owned record for its next owner', async () => {
  // DR-112: the prune deletes the record, but the physical container is still there
  // and about to be reported by an agent or by the renamed watcher under the same
  // Docker id. identityChangeExpected is what stashes its update-policy overrides
  // under that id so the incoming record inherits them.
  watchers = {
    local: {},
  };
  mockGetContainersRaw.mockReturnValue([
    {
      id: 'renamed-away',
      watcher: 'legacy',
    },
  ]);

  await registry.init();

  expect(mockDeleteContainer).toHaveBeenCalledWith('renamed-away', {
    identityChangeExpected: true,
  });
});

test('init should log and continue when orphan pruning fails', async () => {
  watchers = {
    local: {},
  };
  mockGetContainersRaw.mockImplementation(() => {
    throw new Error('container store unavailable');
  });

  const warnSpy = vi.spyOn(registry.testable_log, 'warn');
  const debugSpy = vi.spyOn(registry.testable_log, 'debug');

  await registry.init();

  expect(warnSpy).toHaveBeenCalledWith(
    'Unable to prune orphaned local containers (container store unavailable)',
  );
  expect(debugSpy).toHaveBeenCalled();
});

test('deregisterAll should deregister all components', async () => {
  registries = {
    hub: {
      login: 'login',
      token: 'token',
    },
    ecr: {
      accesskeyid: 'key',
      secretaccesskey: 'secret',
      region: 'region',
    },
  };
  triggers = {
    mock: {
      mock1: {},
      mock2: {},
    },
  };
  watchers = {
    watcher1: {
      host: 'host1',
    },
    watcher2: {
      host: 'host2',
    },
  };
  authentications = {
    basic: {
      john: {
        user: 'john',
        hash: TEST_BASIC_HASH,
      },
      jane: {
        user: 'jane',
        hash: TEST_BASIC_HASH,
      },
    },
  };
  await registry.init();
  await registry.testable_deregisterAll();
  expect(Object.keys(registry.getState().registry).length).toEqual(0);
  expect(Object.keys(registry.getState().trigger).length).toEqual(0);
  expect(Object.keys(registry.getState().watcher).length).toEqual(0);
  expect(Object.keys(registry.getState().authentication).length).toEqual(0);
});

test('shutdown should deregister all and exit 0', async () => {
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {});
  const securityScheduler = await import('../security/scheduler.js');
  const maturityScheduler = await import('../maturity/scheduler.js');
  const cleanupScheduler = await import('../cleanup/scheduler.js');
  const autohealExecutor = await import('../autoheal/executor.js');
  const reaper = await import('../security/scan-input-reaper.js');
  const cancelFollowUp = vi.spyOn(reaper, 'cancelStaleScanInputFollowUp');
  registry.getState().trigger = {};
  registry.getState().registry = {};
  registry.getState().watcher = {};
  registry.getState().authentication = {};
  await registry.testable_shutdown();
  expect(cancelFollowUp).toHaveBeenCalledTimes(1);
  cancelFollowUp.mockRestore();
  expect(store.save).toHaveBeenCalledTimes(1);
  expect(securityScheduler.shutdown).toHaveBeenCalledTimes(1);
  expect(maturityScheduler.shutdown).toHaveBeenCalledTimes(1);
  expect(cleanupScheduler.shutdown).toHaveBeenCalledTimes(1);
  expect(autohealExecutor.shutdown).toHaveBeenCalledTimes(1);
  expect(exitSpy).toHaveBeenCalledWith(0);
  exitSpy.mockRestore();
});

test('init should invoke scheduler shutdown from SIGTERM handler', async () => {
  const signalHandlers = new Map<string, (...args: any[]) => any>();
  const onSpy = vi.spyOn(process, 'on').mockImplementation(((event: string, listener: any) => {
    signalHandlers.set(event, listener);
    return process;
  }) as any);
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {});
  const securityScheduler = await import('../security/scheduler.js');
  const maturityScheduler = await import('../maturity/scheduler.js');

  await registry.init();

  expect(signalHandlers.has('SIGINT')).toBe(true);
  expect(signalHandlers.has('SIGTERM')).toBe(true);

  const sigtermHandler = signalHandlers.get('SIGTERM');
  await sigtermHandler?.();

  expect(securityScheduler.shutdown).toHaveBeenCalledTimes(1);
  expect(maturityScheduler.shutdown).toHaveBeenCalledTimes(1);
  expect(store.save).toHaveBeenCalledTimes(1);
  expect(exitSpy).toHaveBeenCalledWith(0);

  onSpy.mockRestore();
  exitSpy.mockRestore();
});

test('shutdown should exit 1 when deregisterAll throws', async () => {
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {});
  const component = new Component();
  component.deregister = () => {
    throw new Error('Fail!!!');
  };
  registry.getState().trigger = { [component.getId()]: component };
  await registry.testable_shutdown();
  expect(store.save).not.toHaveBeenCalled();
  expect(exitSpy).toHaveBeenCalledWith(1);
  exitSpy.mockRestore();
});

test('shutdown should exit 1 when store save throws', async () => {
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {});
  store.save.mockRejectedValueOnce(new Error('Save failed'));
  registry.getState().trigger = {};
  registry.getState().registry = {};
  registry.getState().watcher = {};
  registry.getState().authentication = {};
  await registry.testable_shutdown();
  expect(store.save).toHaveBeenCalledTimes(1);
  expect(exitSpy).toHaveBeenCalledWith(1);
  exitSpy.mockRestore();
});

test('deregisterAll should throw an error when any component fails to deregister', async () => {
  const component = new Component();
  component.deregister = () => {
    throw new Error('Fail!!!');
  };
  registry.getState().trigger = {
    [component.getId()]: component,
  };
  await expect(registry.testable_deregisterAll()).rejects.toThrowError(
    'Error when deregistering component .',
  );
});

test('deregisterRegistries should throw when errors occurred', async () => {
  const component = new Component();
  component.deregister = () => {
    throw new Error('Fail!!!');
  };
  registry.getState().registry = {
    [component.getId()]: component,
  };
  await expect(registry.testable_deregisterRegistries()).rejects.toThrowError(
    'Error when deregistering component .',
  );
});

test('deregisterTriggers should throw when errors occurred', async () => {
  const component = new Component();
  component.deregister = () => {
    throw new Error('Fail!!!');
  };
  registry.getState().trigger = {
    [component.getId()]: component,
  };
  await expect(registry.testable_deregisterTriggers()).rejects.toThrowError(
    'Error when deregistering component .',
  );
});

test('deregisterWatchers should throw when errors occurred', async () => {
  const component = new Component();
  component.deregister = () => {
    throw new Error('Fail!!!');
  };
  registry.getState().watcher = {
    [component.getId()]: component,
  };
  await expect(registry.testable_deregisterWatchers()).rejects.toThrowError(
    'Error when deregistering component .',
  );
});

// --- Hybrid Triggers / Trigger Group Defaults ---

test('applyTriggerGroupDefaults should return input unchanged when no group entries exist', () => {
  const configurations = {
    mock: {
      update: { mock: 'custom' },
    },
  };
  const result = registry.testable_applyTriggerGroupDefaults(configurations, 'triggers/providers');
  expect(result).toEqual(configurations);
});

test('applyTriggerGroupDefaults should extract trigger group and apply to matching triggers', () => {
  const configurations = {
    mock: {
      update: { mock: 'custom' },
    },
    discord: {
      update: { url: 'https://example.com' },
    },
    update: { threshold: 'minor' },
  };
  const result = registry.testable_applyTriggerGroupDefaults(configurations, 'triggers/providers');
  expect(result.mock.update).toEqual({ threshold: 'minor', mock: 'custom' });
  expect(result.discord.update).toEqual({
    threshold: 'minor',
    url: 'https://example.com',
  });
  // The "update" group entry should NOT be in the result as a provider
  expect(result.update).toBeUndefined();
});

test('applyTriggerGroupDefaults should not log raw trigger group values', () => {
  const infoSpy = vi.spyOn(registry.testable_log, 'info');
  const secretValue = 'super-secret-webhook-token';
  const configurations = {
    mock: {
      update: { mock: 'custom' },
    },
    update: { threshold: secretValue },
  };

  registry.testable_applyTriggerGroupDefaults(configurations, 'triggers/providers');

  const triggerGroupLog = infoSpy.mock.calls
    .map((call) => call[0])
    .find((message) => String(message).includes("Detected trigger group 'update'"));

  expect(triggerGroupLog).toBeDefined();
  expect(String(triggerGroupLog)).not.toContain(secretValue);
});

test('applyTriggerGroupDefaults should not override explicit trigger-level config', () => {
  const configurations = {
    mock: {
      update: { mock: 'custom', threshold: 'patch' },
    },
    discord: {
      update: { url: 'https://example.com' },
    },
    update: { threshold: 'minor' },
  };
  const result = registry.testable_applyTriggerGroupDefaults(configurations, 'triggers/providers');
  // mock.update has explicit threshold=patch, should NOT be overridden
  expect(result.mock.update.threshold).toEqual('patch');
  // discord.update has no explicit threshold, should get the group default
  expect(result.discord.update.threshold).toEqual('minor');
});

test('applyTriggerGroupDefaults should handle empty configurations', () => {
  expect(registry.testable_applyTriggerGroupDefaults({}, 'triggers/providers')).toEqual({});
  expect(registry.testable_applyTriggerGroupDefaults(null, 'triggers/providers')).toEqual(null);
});

test('applyTriggerGroupDefaults should support multiple shared keys', () => {
  const configurations = {
    mock: {
      notify: {},
    },
    notify: { threshold: 'major', once: 'false' },
  };
  const result = registry.testable_applyTriggerGroupDefaults(configurations, 'triggers/providers');
  expect(result.mock.notify).toEqual({ threshold: 'major', once: 'false' });
  expect(result.notify).toBeUndefined();
});

test('applyTriggerGroupDefaults should treat known providers case-insensitively from provider directory list', () => {
  const tempProviderPath = path.join(process.cwd(), 'tmp-test-trigger-providers');
  fs.mkdirSync(path.join(tempProviderPath, 'MockProvider'), { recursive: true });

  try {
    const result = registry.testable_applyTriggerGroupDefaults(
      {
        MockProvider: {
          update: {
            threshold: 'patch',
          },
        },
        update: {
          threshold: 'minor',
        },
      },
      'tmp-test-trigger-providers',
    );

    expect(result.MockProvider.update.threshold).toBe('patch');
    expect(result.update).toBeUndefined();
  } finally {
    fs.rmSync(tempProviderPath, { recursive: true, force: true });
  }
});

test('getKnownProviderSet should normalize provider names to lowercase', () => {
  const tempProviderPath = path.join(process.cwd(), 'tmp-test-provider-set');
  fs.mkdirSync(path.join(tempProviderPath, 'UpperOne'), { recursive: true });
  fs.mkdirSync(path.join(tempProviderPath, 'lowerTwo'), { recursive: true });

  try {
    const providerSet = registry.testable_getKnownProviderSet('tmp-test-provider-set');
    expect(providerSet.has('upperone')).toBe(true);
    expect(providerSet.has('lowertwo')).toBe(true);
  } finally {
    fs.rmSync(tempProviderPath, { recursive: true, force: true });
  }
});

test('getKnownProviderSet should invoke debug callback when provider path cannot be read', () => {
  const debugSpy = vi.spyOn(registry.testable_log, 'debug');

  const providers = registry.testable_getKnownProviderSet('tmp-provider-path-that-does-not-exist');

  expect(providers.size).toBe(0);
  expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('Unable to load providers under'));
});

test('applyTriggerGroupDefaults should handle non-record provider configs', () => {
  const configurations = {
    mock: 'not-a-record',
    update: { threshold: 'minor' },
  };
  const result = registry.testable_applyTriggerGroupDefaults(configurations, 'triggers/providers');
  // Non-record provider config should be passed through unchanged
  expect(result.mock).toBe('not-a-record');
});

test('applyTriggerGroupDefaults should handle non-record trigger within provider', () => {
  const configurations = {
    mock: {
      update: 'not-a-record',
      notify: { threshold: 'major' },
    },
    notify: { threshold: 'minor' },
  };
  const result = registry.testable_applyTriggerGroupDefaults(configurations, 'triggers/providers');
  // Non-record trigger config should be passed through
  expect(result.mock.update).toBe('not-a-record');
  expect(result.mock.notify.threshold).toBe('major');
});

test('applyTriggerGroupDefaults should handle trigger with no matching group', () => {
  const configurations = {
    mock: {
      update: { mock: 'custom' },
      unmatched: { foo: 'bar' },
    },
    update: { threshold: 'minor' },
  };
  const result = registry.testable_applyTriggerGroupDefaults(configurations, 'triggers/providers');
  expect(result.mock.update.threshold).toBe('minor');
  // unmatched should pass through unchanged since there's no group for it
  expect(result.mock.unmatched).toEqual({ foo: 'bar' });
});

test('applyTriggerGroupDefaults should not treat non-shared-key entries as groups', () => {
  // An entry with non-shared keys (e.g. url) should NOT be extracted as a group
  const configurations = {
    mock: {
      update: {},
    },
    unknownprovider: {
      update: { url: 'https://example.com', threshold: 'minor' },
    },
  };
  const result = registry.testable_applyTriggerGroupDefaults(configurations, 'triggers/providers');
  // unknownprovider has a key "update" that is a record with non-shared keys,
  // so it should remain as a normal provider entry (not extracted as a group)
  expect(result.unknownprovider).toBeDefined();
  expect(result.unknownprovider.update).toEqual({
    url: 'https://example.com',
    threshold: 'minor',
  });
});

test('registerTriggers should apply trigger group defaults across providers', async () => {
  triggers = {
    mock: {
      update: {},
    },
    discord: {
      update: {
        url: 'https://example.com',
      },
    },
    update: { threshold: 'minor' },
  };
  await registry.testable_registerTriggers();
  expect(registry.getState().trigger['mock.update'].configuration.threshold).toEqual('minor');
  expect(registry.getState().trigger['discord.update'].configuration.threshold).toEqual('minor');
});

test('registerTriggers should let explicit config override trigger group defaults', async () => {
  triggers = {
    mock: {
      update: { threshold: 'patch' },
    },
    discord: {
      update: {
        url: 'https://example.com',
      },
    },
    update: { threshold: 'minor' },
  };
  await registry.testable_registerTriggers();
  expect(registry.getState().trigger['mock.update'].configuration.threshold).toEqual('patch');
  expect(registry.getState().trigger['discord.update'].configuration.threshold).toEqual('minor');
});

test('init should register agents and their watchers/triggers', async () => {
  agents = {
    node1: {
      host: 'http://10.0.0.1:3000',
      secret: 'mysecret',
    },
  };
  triggers = {};
  watchers = {};
  registries = {};
  authentications = {};
  await registry.init();
  expect(Object.keys(registry.getState().agent)).toContain('dd.node1');
});

test('init in agent mode should skip authentications and agents registration', async () => {
  registry.getState().authentication = {};
  registry.getState().agent = {};
  triggers = {};
  watchers = {};
  registries = {};
  authentications = {
    basic: {
      john: {
        user: 'john',
        hash: TEST_BASIC_HASH,
      },
    },
  };
  agents = {
    node1: {
      host: 'http://10.0.0.1:3000',
      secret: 'mysecret',
    },
  };

  await registry.init({ agent: true });
  expect(Object.keys(registry.getState().authentication)).toEqual([]);
  expect(Object.keys(registry.getState().agent)).toEqual([]);
});

test('deregisterAgentComponents should remove agent-specific watchers and triggers', async () => {
  // Register a mock component as watcher and trigger with agent
  const watcherComponent = new Component();
  await watcherComponent.register('watcher', 'docker', 'agentw', {});
  watcherComponent.agent = 'myagent';
  registry.getState().watcher[watcherComponent.getId()] = watcherComponent;

  const triggerComponent = new Component();
  await triggerComponent.register('trigger', 'mock', 'agentt', {});
  triggerComponent.agent = 'myagent';
  registry.getState().trigger[triggerComponent.getId()] = triggerComponent;

  await registry.deregisterAgentComponents('myagent');

  expect(registry.getState().watcher[watcherComponent.getId()]).toBeUndefined();
  expect(registry.getState().trigger[triggerComponent.getId()]).toBeUndefined();
});

test('late cleanup of a disconnected agent does not delete a replacement component with the same id', async () => {
  let finishCleanup!: () => void;
  const oldComponent = new Component();
  await oldComponent.register('watcher', 'docker', 'docker', {});
  oldComponent.agent = 'myagent';
  oldComponent.deregister = vi.fn(
    () =>
      new Promise((resolve) => {
        finishCleanup = () => resolve(oldComponent);
      }),
  );
  registry.getState().watcher[oldComponent.getId()] = oldComponent;

  const cleanup = registry.deregisterAgentComponents('myagent');
  await Promise.resolve();
  const replacement = new Component();
  await replacement.register('watcher', 'docker', 'docker', {});
  replacement.agent = 'myagent';
  registry.getState().watcher[replacement.getId()] = replacement;

  finishCleanup();
  await cleanup;

  expect(registry.getState().watcher[replacement.getId()]).toBe(replacement);
});

test('registerTriggers in agent mode should filter out unsupported trigger types', async () => {
  // Clean all existing triggers first
  const state = registry.getState();
  Object.keys(state.trigger).forEach((key) => delete state.trigger[key]);

  triggers = {
    mock: {
      update: {},
    },
    portainer: {
      update: {},
    },
    docker: {
      update: {},
    },
  };
  await registry.testable_registerTriggers({ agent: true });
  // mock is not in the allowed list for agent mode
  expect(registry.getState().trigger['mock.update']).toBeUndefined();
  expect(registry.getState().trigger['portainer.update']).toBeUndefined();
  expect(registry.getState().trigger['docker.update']).toBeDefined();
});

test('registerTriggers in agent mode should warn when registration fails', async () => {
  const spyLog = vi.spyOn(registry.testable_log, 'warn');
  const state = registry.getState();
  Object.keys(state.trigger).forEach((key) => delete state.trigger[key]);

  triggers = {
    docker: {
      fail: {
        invalid: true, // This should cause registration failure
      },
    },
  };
  await registry.testable_registerTriggers({ agent: true });
  expect(spyLog).toHaveBeenCalledWith(expect.stringContaining('Some triggers failed to register'));
});

test('registerTriggers in agent mode should tolerate a falsy trigger configuration map', async () => {
  const state = registry.getState();
  Object.keys(state.trigger).forEach((key) => delete state.trigger[key]);
  mockGetTriggerConfigurations.mockReturnValueOnce(null as unknown as typeof triggers);

  await registry.testable_registerTriggers({ agent: true });

  expect(Object.keys(registry.getState().trigger)).toEqual([]);
});

test('init should handle agent registration failures gracefully', async () => {
  agents = {
    badagent: {
      // Missing required fields should cause failure
    },
  };
  triggers = {};
  watchers = {};
  registries = {};
  authentications = {};
  // Should not throw
  await registry.init();
  // The agent should not be registered
  expect(registry.getState().agent['dd.badagent']).toBeUndefined();
});

test('registerWatchers in agent mode should exit when no watchers configured', async () => {
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {});
  watchers = {};
  await registry.testable_registerWatchers({ agent: true });
  expect(exitSpy).toHaveBeenCalledWith(1);
  exitSpy.mockRestore();
});

test('pruneOrphanedAgentContainers should delete containers whose agent is no longer registered', async () => {
  // Seed state with one registered agent named 'active-agent'
  const activeAgentComponent = new Component();
  await activeAgentComponent.register('agent', 'dd', 'active-agent', {});
  registry.getState().agent[activeAgentComponent.getId()] = activeAgentComponent;

  mockGetContainersRaw.mockReturnValue([
    // Should be pruned — removed-agent is not registered
    { id: 'ghost-1', agent: 'removed-agent', watcher: 'docker.w' },
    // Should be kept — active-agent is registered
    { id: 'keep-1', agent: 'active-agent', watcher: 'docker.w' },
    // Should be kept — local container (no agent)
    { id: 'keep-local', watcher: 'docker.w' },
    // Should be kept — empty string agent treated as local
    { id: 'keep-empty', agent: '', watcher: 'docker.w' },
  ]);

  registry.testable_pruneOrphanedAgentContainers();

  expect(mockDeleteContainer).toHaveBeenCalledTimes(1);
  expect(mockDeleteContainer).toHaveBeenCalledWith('ghost-1', { identityChangeExpected: true });
});

test('pruneOrphanedAgentContainers should preserve containers of registered-but-disconnected agents', async () => {
  // Simulate a disconnected (still-registered) agent
  const disconnectedAgentComponent = new Component();
  await disconnectedAgentComponent.register('agent', 'dd', 'disconnected-agent', {});
  registry.getState().agent[disconnectedAgentComponent.getId()] = disconnectedAgentComponent;

  mockGetContainersRaw.mockReturnValue([
    { id: 'keep-disconnected', agent: 'disconnected-agent', watcher: 'docker.w' },
  ]);

  registry.testable_pruneOrphanedAgentContainers();

  expect(mockDeleteContainer).not.toHaveBeenCalled();
});

test('pruneOrphanedAgentContainers should not touch local containers (falsy agent)', async () => {
  mockGetContainersRaw.mockReturnValue([
    { id: 'local-1', watcher: 'docker.w' },
    { id: 'local-2', agent: undefined, watcher: 'docker.w' },
  ]);

  registry.testable_pruneOrphanedAgentContainers();

  expect(mockDeleteContainer).not.toHaveBeenCalled();
});

test('init should prune containers from removed agents after registerAgents', async () => {
  agents = {
    'current-agent': {
      host: 'http://10.0.0.1:3000',
      secret: 'mysecret',
    },
  };
  // Only agent-owned rows — local pruning is a separate concern tested elsewhere
  mockGetContainersRaw.mockReturnValue([
    // Belongs to removed agent — should be pruned
    { id: 'ghost-container', agent: 'old-agent', watcher: 'docker.w' },
    // Belongs to newly registered agent — should be kept
    { id: 'active-container', agent: 'current-agent', watcher: 'docker.w' },
  ]);

  await registry.init();

  expect(mockDeleteContainer).toHaveBeenCalledTimes(1);
  expect(mockDeleteContainer).toHaveBeenCalledWith('ghost-container', {
    identityChangeExpected: true,
  });
});

test('init should log and continue when pruneOrphanedAgentContainers throws', async () => {
  agents = {
    node1: {
      host: 'http://10.0.0.1:3000',
      secret: 'mysecret',
    },
  };
  // No local watchers configured, so pruneOrphanedLocalContainers returns early
  // without calling getContainersRaw. The first getContainersRaw call is from
  // pruneOrphanedAgentContainers — make it throw.
  mockGetContainersRaw.mockImplementation(() => {
    throw new Error('store unavailable');
  });

  const warnSpy = vi.spyOn(registry.testable_log, 'warn');
  const debugSpy = vi.spyOn(registry.testable_log, 'debug');

  await registry.init();

  expect(warnSpy).toHaveBeenCalledWith(
    'Unable to prune orphaned agent containers (store unavailable)',
  );
  expect(debugSpy).toHaveBeenCalled();
});

describe('reconcileComponentsWithConfiguration', () => {
  async function registerBaseline() {
    await registry.testable_registerWatchers();
    await registry.testable_registerRegistries();
    await registry.testable_registerTriggers();
  }

  test('leaves an unchanged component untouched: same instance, reported unchanged, never deregistered', async () => {
    triggers = { mock: { mock1: { mock: 'a' } } };
    await registerBaseline();
    const before = registry.getState().trigger['mock.mock1'];
    const deregisterSpy = vi.spyOn(before, 'deregisterComponent');

    const result = await registry.reconcileComponentsWithConfiguration();

    expect(registry.getState().trigger['mock.mock1']).toBe(before);
    expect(deregisterSpy).not.toHaveBeenCalled();
    expect(result.unchanged).toContain('trigger:mock.mock1');
    expect(result.changed).not.toContain('trigger:mock.mock1');
    expect(result.removed).not.toContain('trigger:mock.mock1');
  });

  test('registers an added trigger', async () => {
    triggers = {};
    await registerBaseline();

    triggers = { mock: { mock1: { mock: 'a' } } };
    const result = await registry.reconcileComponentsWithConfiguration();

    expect(result.added).toContain('trigger:mock.mock1');
    expect(registry.getState().trigger['mock.mock1']).toBeDefined();
  });

  test('registers components outside the request audit actor so armed timers stay actor-free', async () => {
    triggers = {};
    await registerBaseline();
    let timerActor: string | undefined = 'unset';
    const timerFired = new Promise<void>((resolve) => {
      vi.spyOn(Trigger.prototype, 'initTrigger').mockImplementation(async () => {
        // Stands in for a watcher's cron.schedule: the callback runs later and
        // inherits whatever async context was active when it was armed.
        setTimeout(() => {
          timerActor = getAuditActor();
          resolve();
        }, 0);
      });
    });

    triggers = { mock: { mock1: { mock: 'a' } } };
    await runWithAuditActor('admin', () => registry.reconcileComponentsWithConfiguration());
    await timerFired;

    expect(timerActor).toBeUndefined();
    vi.restoreAllMocks();
  });

  test('deregisters a removed trigger', async () => {
    triggers = { mock: { mock1: { mock: 'a' } } };
    await registerBaseline();

    triggers = {};
    const result = await registry.reconcileComponentsWithConfiguration();

    expect(result.removed).toContain('trigger:mock.mock1');
    expect(registry.getState().trigger['mock.mock1']).toBeUndefined();
  });

  test('a removed component whose deregister throws is reported as a remove error', async () => {
    triggers = { mock: { mock1: { mock: 'a' } } };
    await registerBaseline();
    const before = registry.getState().trigger['mock.mock1'];
    vi.spyOn(before, 'deregisterComponent').mockRejectedValueOnce(new Error('teardown boom'));

    triggers = {};
    const result = await registry.reconcileComponentsWithConfiguration();

    expect(result.errors).toContainEqual({
      kind: 'trigger',
      id: 'mock.mock1',
      action: 'remove',
      message: expect.stringContaining('teardown boom'),
    });
    expect(result.removed).not.toContain('trigger:mock.mock1');
  });

  test('deregisters the old instance and registers a new one when a trigger changes configuration', async () => {
    triggers = { mock: { mock1: { mock: 'a' } } };
    await registerBaseline();
    const before = registry.getState().trigger['mock.mock1'];
    const deregisterSpy = vi.spyOn(before, 'deregisterComponent');

    triggers = { mock: { mock1: { mock: 'b' } } };
    const result = await registry.reconcileComponentsWithConfiguration();

    const after = registry.getState().trigger['mock.mock1'];
    // Complete teardown ran on exactly the old instance — Trigger.ts's real
    // deregisterComponent() (unmocked here) is what clears every event
    // subscription the old instance held, so a spy proving it was invoked on
    // this specific object is the direct causal link to "old subscriptions
    // are gone".
    expect(deregisterSpy).toHaveBeenCalledTimes(1);
    expect(after).not.toBe(before);
    expect((after as unknown as { configuration: { mock: string } }).configuration.mock).toEqual(
      'b',
    );
    expect(result.changed).toContain('trigger:mock.mock1');
  });

  test('skips a trigger provider whose value is not an object (no name segment) rather than throwing', async () => {
    triggers = {};
    await registerBaseline();

    triggers = { mock: 'not-an-object' } as unknown as typeof triggers;
    const result = await registry.reconcileComponentsWithConfiguration();

    expect(result.errors).toStrictEqual([]);
    expect(result.added.filter((id) => id.startsWith('trigger:'))).toStrictEqual([]);
  });

  test('a deregister that throws is reported and does not block re-registering the changed component', async () => {
    triggers = { mock: { mock1: { mock: 'a' } } };
    await registerBaseline();
    const before = registry.getState().trigger['mock.mock1'];
    vi.spyOn(before, 'deregisterComponent').mockRejectedValueOnce(new Error('teardown boom'));

    triggers = { mock: { mock1: { mock: 'b' } } };
    const result = await registry.reconcileComponentsWithConfiguration();

    expect(result.errors).toContainEqual({
      kind: 'trigger',
      id: 'mock.mock1',
      action: 'remove',
      message: expect.stringContaining('teardown boom'),
    });
    const after = registry.getState().trigger['mock.mock1'];
    expect(after).not.toBe(before);
    expect((after as unknown as { configuration: { mock: string } }).configuration.mock).toEqual(
      'b',
    );
    expect(result.changed).toContain('trigger:mock.mock1');
  });

  test('a component that fails to register is reported as an add error', async () => {
    triggers = {};
    await registerBaseline();

    triggers = { trigger1: { fail: true } };
    const result = await registry.reconcileComponentsWithConfiguration();

    expect(result.errors).toContainEqual(
      expect.objectContaining({ kind: 'trigger', id: 'trigger1.fail', action: 'add' }),
    );
    expect(result.added.filter((id) => id.startsWith('trigger:'))).toStrictEqual([]);
  });

  test('a component that fails to re-register on change is reported, and ends up absent (no rollback)', async () => {
    triggers = { mock: { mock1: { mock: 'a' } } };
    await registerBaseline();

    triggers = { mock: { mock1: { mock: { nested: true } } } };
    const result = await registry.reconcileComponentsWithConfiguration();

    expect(result.errors).toContainEqual(
      expect.objectContaining({ kind: 'trigger', id: 'mock.mock1', action: 'change' }),
    );
    // No rollback: the old instance was already torn down before the
    // replacement's register() rejected, so the id is left absent rather
    // than restored to its previous configuration.
    expect(registry.getState().trigger['mock.mock1']).toBeUndefined();
  });

  test('reconciles watchers by difference: configuring an explicit watcher drops the implicit default and adds the new one', async () => {
    watchers = {};
    await registerBaseline();
    expect(registry.getState().watcher['docker.local']).toBeDefined();

    watchers = { remote: { host: 'example.invalid', port: 2375, protocol: 'http' } };
    const result = await registry.reconcileComponentsWithConfiguration();

    expect(result.removed).toContain('watcher:docker.local');
    expect(result.added).toContain('watcher:docker.remote');
    expect(registry.getState().watcher['docker.local']).toBeUndefined();
    expect(registry.getState().watcher['docker.remote']).toBeDefined();
  });

  test('reconciling a removed watcher does not prune its container rows', async () => {
    watchers = { remote: { host: 'example.invalid', port: 2375, protocol: 'http' } };
    await registerBaseline();

    mockGetContainersRaw.mockReturnValue([{ id: 'c1', watcher: 'docker.remote' }]);

    watchers = {};
    const result = await registry.reconcileComponentsWithConfiguration();

    expect(result.removed).toContain('watcher:docker.remote');
    expect(mockDeleteContainer).not.toHaveBeenCalled();
  });

  test('reconciling with no configuration change leaves every default registry unchanged', async () => {
    await registerBaseline();

    const result = await registry.reconcileComponentsWithConfiguration();

    const registryChanges = [...result.added, ...result.changed, ...result.removed].filter((id) =>
      id.startsWith('registry:'),
    );
    expect(registryChanges).toStrictEqual([]);
    expect(result.unchanged.filter((id) => id.startsWith('registry:')).length).toBeGreaterThan(0);
  });

  test('never invokes local or agent orphan pruning', async () => {
    triggers = { mock: { mock1: { mock: 'a' } } };
    watchers = { remote: { host: 'example.invalid', port: 2375, protocol: 'http' } };
    await registerBaseline();
    // The Docker watcher's own registration reads getContainersRaw() to seed
    // its in-memory image set (Docker.ts) — real activity that happens
    // before reconcile is even called. Clear it here so the assertions
    // below scope to what reconcile itself does, not baseline setup.
    mockGetContainersRaw.mockClear();
    mockDeleteContainer.mockClear();

    triggers = {};
    watchers = {};
    await registry.reconcileComponentsWithConfiguration();

    // pruneOrphanedLocalContainers/pruneOrphanedAgentContainers both read
    // via getContainersRaw and, when there's anything to prune, call
    // deleteContainer — neither is exported, so absence of any
    // store-container call is the observable proof reconcile never reaches
    // them, matching the equivalent watcher-removal assertion above.
    expect(mockGetContainersRaw).not.toHaveBeenCalled();
    expect(mockDeleteContainer).not.toHaveBeenCalled();
  });

  test('treats a component present in state but never registered through registerComponent as absent from the current set', async () => {
    // A component can end up in getState() without a componentRawConfigurations
    // entry only by bypassing registerComponent entirely (as several
    // pre-existing tests elsewhere in this file do to build fixtures
    // directly). Reconcile has to tolerate that rather than crash on a
    // missing raw-configuration lookup — this exercises the `raw !==
    // undefined` guard's false branch.
    const orphanComponent = new Component();
    orphanComponent.type = 'mock';
    orphanComponent.name = 'untracked';
    registry.getState().trigger[orphanComponent.getId()] = orphanComponent;

    triggers = {};
    const result = await registry.reconcileComponentsWithConfiguration();

    expect(result.unchanged).not.toContain('trigger:mock.untracked');
    expect(result.removed).not.toContain('trigger:mock.untracked');
  });

  test('a reload after init({ agent: true }) never desires the controller-only local watcher or a disallowed trigger', async () => {
    // Regression test for buildDesiredEntriesForKind passing a hardcoded `{}`
    // to buildWatcherProviderConfigurations/buildTriggerProviderConfigurations
    // instead of the options init() was actually called with: with the bug,
    // a reload's desired state is computed as if the process were never
    // started in agent mode, so it would report the controller-only
    // docker.local watcher and the disallowed 'mock' trigger as things to
    // ADD even though init() itself never registered either of them.
    watchers = {};
    triggers = { mock: { mock1: { mock: 'a' } } };
    await registry.init({ agent: true });

    expect(registry.getState().watcher['docker.local']).toBeUndefined();
    expect(registry.getState().trigger['mock.mock1']).toBeUndefined();

    const result = await registry.reconcileComponentsWithConfiguration();

    expect(result.added).not.toContain('watcher:docker.local');
    expect(result.added).not.toContain('trigger:mock.mock1');
    expect(registry.getState().watcher['docker.local']).toBeUndefined();
    expect(registry.getState().trigger['mock.mock1']).toBeUndefined();
  });
});

describe('agent enforcement for label-owned routing', () => {
  test('tells a traditional agent watcher from a Portwing controller transport', async () => {
    const { applyLabelOwnedState, buildLabelOwnedState, captureDeclaredFromFlat } = await import(
      '../model/label-owned.js'
    );
    const resolveExclude = (agent: string | undefined, watcher: string) => {
      const base = {
        id: 'c1',
        name: 'web',
        displayName: 'web',
        displayIcon: 'mdi:docker',
        watcher,
        agent,
        actionTriggerExclude: 'a',
      } as never;
      const overrides = {
        actionTriggerExclude: { value: ['b'], updatedAt: 'now', updatedBy: 'user:x' },
      };
      const declared = captureDeclaredFromFlat(base);
      const state = buildLabelOwnedState(declared, {} as never, overrides);
      return applyLabelOwnedState({ ...(base as object) } as never, state, overrides)
        .actionTriggerExclude;
    };
    const watchersState = registry.getState().watcher as Record<string, unknown>;
    watchersState['pw.docker.host'] = {
      type: 'docker',
      name: 'host',
      agent: 'pw',
      configuration: { transport: 'docker-api', execution: 'controller', events: 'portwing' },
    };
    try {
      expect(resolveExclude(undefined, 'local')).toBe('b');
      expect(resolveExclude('pw', 'host')).toBe('b');
      expect(resolveExclude('edge', 'local')).toBe('a,b');
    } finally {
      delete watchersState['pw.docker.host'];
    }
  });
});
