import { createHash } from 'node:crypto';
import { providers as iconProviders } from '../../../api/icons/providers.js';
import * as registry from '../../../registry/index.js';
import * as containerStore from '../../../store/container.js';
import * as mqttHassStore from '../../../store/mqtt-hass.js';
import * as requestUpdateModule from '../../../updates/request-update.js';
import { UpdateRequestError } from '../../../updates/request-update.js';
import Hass, { HASS_CONTAINER_STATE_TOPIC_TRACK_LIMIT } from './Hass.js';

vi.mock('../../../event/index.js', () => ({
  registerContainerAdded: vi.fn(),
  registerContainerUpdated: vi.fn(),
  registerContainerRemoved: vi.fn(),
  registerWatcherStart: vi.fn(),
  registerWatcherStop: vi.fn(),
}));

const { mockRecordAuditEvent, mockAreContainerActionsEnabled } = vi.hoisted(() => ({
  mockRecordAuditEvent: vi.fn(),
  mockAreContainerActionsEnabled: vi.fn(() => true),
}));
vi.mock('../../../api/audit-events.js', () => ({ recordAuditEvent: mockRecordAuditEvent }));
vi.mock('../../../api/container-update-dispatch.js', () => ({
  areContainerActionsEnabled: mockAreContainerActionsEnabled,
}));

const DEFAULT_PICTURE =
  'https://raw.githubusercontent.com/CodesWhat/drydock/main/docs/assets/whale-logo.png';

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeClient() {
  return {
    publish: vi.fn(() => {}),
    subscribeAsync: vi.fn().mockResolvedValue(undefined),
    unsubscribeAsync: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    removeListener: vi.fn(),
  };
}

function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
}

function makeHass({
  client = makeClient() as any,
  hass = {},
  isContainerAllowed = () => true,
  log = makeLog(),
  url = undefined as string | undefined,
}: {
  client?: any;
  hass?: Record<string, unknown>;
  isContainerAllowed?: () => boolean;
  log?: ReturnType<typeof makeLog>;
  url?: string;
} = {}) {
  const instance = new Hass({
    client,
    configuration: {
      topic: 'topic',
      url,
      hass: {
        discovery: true,
        prefix: 'homeassistant',
        ...hass,
      },
    },
    log,
    isContainerAllowed,
  });
  return { hass: instance as any, client, log };
}

function payloadsFor(client: { publish: ReturnType<typeof vi.fn> }, prefix: string) {
  return client.publish.mock.calls
    .filter(([topic]) => (topic as string).startsWith(prefix))
    .map(([topic, payload, options]) => ({
      topic: topic as string,
      raw: payload as string,
      payload: payload ? JSON.parse(payload as string) : '',
      options,
    }));
}

const container = {
  id: 'ctr-1',
  name: 'nginx',
  displayName: 'Nginx',
  watcher: 'local',
  image: { name: 'library/nginx' },
};

beforeEach(() => {
  vi.resetAllMocks();
  mockAreContainerActionsEnabled.mockReturnValue(true);
  vi.spyOn(containerStore, 'getContainers').mockReturnValue([] as any);
  vi.spyOn(containerStore, 'getContainersRaw').mockReturnValue([] as any);
  vi.spyOn(containerStore, 'getContainerCount').mockReturnValue(0);
});

describe('hass command capability detection', () => {
  test.each(['subscribeAsync', 'on', 'removeListener'])(
    'a client without %s is treated as publish-only',
    async (missing) => {
      const client: any = makeClient();
      const subscribeAsync = client.subscribeAsync;
      delete client[missing];
      const { hass, log } = makeHass({ client, hass: { commands: true } });

      await hass.initCommandSubscription();

      expect(log.warn).toHaveBeenCalledWith(
        'Home Assistant install commands or buttons are enabled but the MQTT client does not support subscriptions; skipping.',
      );
      expect(subscribeAsync).not.toHaveBeenCalled();
    },
  );
});

describe('unique id', () => {
  test('a container with no derivable identity hashes the empty string', async () => {
    const { hass, client } = makeHass();
    vi.spyOn(hass, 'updateContainerSensors').mockResolvedValue(undefined);

    await hass.addContainerSensor({ id: 'x1', name: 'nameless' });

    const [{ payload }] = payloadsFor(client, 'homeassistant/update/');
    expect(payload.unique_id).toBe(
      `dd_${createHash('sha256').update('').digest('hex').slice(0, 12)}`,
    );
    expect(payload.unique_id).toBe('dd_e3b0c44298fc');
  });

  test('a stored identity key is hashed as is', async () => {
    const { hass, client } = makeHass();
    vi.spyOn(hass, 'updateContainerSensors').mockResolvedValue(undefined);

    await hass.addContainerSensor({ ...container, identityKey: 'agent::local::stored-key' });

    const [{ payload }] = payloadsFor(client, 'homeassistant/update/');
    expect(payload.unique_id).toBe(
      `dd_${createHash('sha256').update('agent::local::stored-key').digest('hex').slice(0, 12)}`,
    );
  });
});

describe('entity icon and picture', () => {
  async function publishedUpdate(extra: Record<string, unknown>) {
    const { hass, client } = makeHass();
    vi.spyOn(hass, 'updateContainerSensors').mockResolvedValue(undefined);
    await hass.addContainerSensor({ ...container, ...extra });
    return payloadsFor(client, 'homeassistant/update/')[0].payload;
  }

  test.each(['mdi', 'fa', 'fab', 'far', 'fas', 'hl', 'sh', 'si'])(
    'rewrites a leading %s- to the colon form, case-insensitively',
    async (prefix) => {
      expect((await publishedUpdate({ displayIcon: `${prefix}-whale` })).icon).toBe(
        `${prefix}:whale`,
      );
      expect((await publishedUpdate({ displayIcon: `${prefix.toUpperCase()}-whale` })).icon).toBe(
        `${prefix}:whale`,
      );
    },
  );

  test.each(['mdi', 'fa', 'fab', 'far', 'fas', 'hl', 'sh', 'si'])(
    'leaves a %s- that is not at the start of the icon alone',
    async (prefix) => {
      expect((await publishedUpdate({ displayIcon: `x-${prefix}-whale` })).icon).toBe(
        `x-${prefix}-whale`,
      );
    },
  );

  test('an icon that merely ends with an http scheme is still normalised', async () => {
    expect((await publishedUpdate({ displayIcon: 'mdi-http://' })).icon).toBe('mdi:http://');
    expect((await publishedUpdate({ displayIcon: 'fa-https://' })).icon).toBe('fa:https://');
  });

  test('trims the icon and falls back to the docker icon when none is set', async () => {
    expect((await publishedUpdate({ displayIcon: '  mdi-home  ' })).icon).toBe('mdi:home');
    expect((await publishedUpdate({ displayIcon: undefined })).icon).toBe('mdi:docker');
    expect((await publishedUpdate({ displayIcon: 42 })).icon).toBe('mdi:docker');
  });

  test('keeps http and https icon urls untouched and uses them as the picture', async () => {
    const http = await publishedUpdate({ displayIcon: 'http://cdn.example.test/icon.png' });
    expect(http.icon).toBe('http://cdn.example.test/icon.png');
    expect(http.entity_picture).toBe('http://cdn.example.test/icon.png');
    const https = await publishedUpdate({ displayIcon: 'https://cdn.example.test/icon.png' });
    expect(https.entity_picture).toBe('https://cdn.example.test/icon.png');
  });

  test('maps sh, hl and si icons to their CDN picture', async () => {
    expect((await publishedUpdate({ displayIcon: 'sh-nginx' })).entity_picture).toBe(
      iconProviders.selfhst.url('nginx'),
    );
    expect((await publishedUpdate({ displayIcon: 'hl-nginx' })).entity_picture).toBe(
      iconProviders.homarr.url('nginx'),
    );
    expect((await publishedUpdate({ displayIcon: 'si-nginx' })).entity_picture).toBe(
      iconProviders.simple.url('nginx'),
    );
  });

  test('trims the slug of a provider icon', async () => {
    expect((await publishedUpdate({ displayIcon: 'sh: nginx' })).entity_picture).toBe(
      iconProviders.selfhst.url('nginx'),
    );
  });

  test('only a provider prefix at the start of the whole icon selects a CDN picture', async () => {
    expect((await publishedUpdate({ displayIcon: 'x-sh:nginx' })).entity_picture).toBe(
      DEFAULT_PICTURE,
    );
    expect((await publishedUpdate({ displayIcon: 'sh:ab\ncd' })).entity_picture).toBe(
      DEFAULT_PICTURE,
    );
  });

  test('a configured picture is trimmed and must be an http(s) url', async () => {
    expect(
      (await publishedUpdate({ displayPicture: '  https://pics.example.test/a.png  ' }))
        .entity_picture,
    ).toBe('https://pics.example.test/a.png');
    expect(
      (await publishedUpdate({ displayPicture: 'http://pics.example.test/a.png' })).entity_picture,
    ).toBe('http://pics.example.test/a.png');
    expect(
      (
        await publishedUpdate({
          labels: { 'dd.display.picture': 'http://pics.example.test/b.png' },
        })
      ).entity_picture,
    ).toBe('http://pics.example.test/b.png');
    expect(
      (await publishedUpdate({ displayPicture: 'ftp://pics.example.test/a.png' })).entity_picture,
    ).toBe(DEFAULT_PICTURE);
    expect((await publishedUpdate({ displayPicture: '   ' })).entity_picture).toBe(DEFAULT_PICTURE);
  });
});

describe('update entity release url', () => {
  test('omits release_url when the result carries neither a link nor release notes', async () => {
    const { hass, client } = makeHass();
    vi.spyOn(hass, 'updateContainerSensors').mockResolvedValue(undefined);

    await hass.addContainerSensor({ ...container, result: { tag: '2.0.0' } });

    const [{ payload }] = payloadsFor(client, 'homeassistant/update/');
    expect(payload).not.toHaveProperty('release_url');
    expect(payload).not.toHaveProperty('release_summary');
  });

  test('logs the sensor being added', async () => {
    const { hass, log } = makeHass();
    vi.spyOn(hass, 'updateContainerSensors').mockResolvedValue(undefined);

    await hass.addContainerSensor(container);

    expect(log.info).toHaveBeenCalledWith('Add hass container update sensor [topic/local/nginx]');
  });
});

describe('button discovery', () => {
  async function advertisedButtons(hassOptions: Record<string, unknown> = {}) {
    const made = makeHass({ hass: { buttons: true, devicepercontainer: true, ...hassOptions } });
    await made.hass.initCommandSubscription();
    vi.spyOn(made.hass, 'updateContainerSensors').mockResolvedValue(undefined);
    await made.hass.addContainerSensor(container);
    return { ...made, buttons: payloadsFor(made.client, 'homeassistant/button/') };
  }

  test('button entities carry the button kind, ids and per-action icons', async () => {
    const { buttons } = await advertisedButtons();
    const [check, update] = buttons.map((b) => b.payload);
    expect(check.default_entity_id).toBe('button.topic_local_nginx_check');
    expect(update.default_entity_id).toBe('button.topic_local_nginx_update');
    expect(check.icon).toBe('mdi:refresh');
    expect(update.icon).toBe('mdi:download');
    expect(check.unique_id).toMatch(/^dd_[0-9a-f]{12}_check$/);
    expect(update.unique_id).toMatch(/^dd_[0-9a-f]{12}_update$/);
    expect(check.state_topic).toBeUndefined();
    expect(buttons.map((b) => b.options)).toEqual([{ retain: true }, { retain: true }]);
  });

  test('nothing is published to the button topics while discovery is off', async () => {
    const { client } = await advertisedButtons({ discovery: false });
    expect(client.publish).not.toHaveBeenCalled();
  });
});

describe('command message routing', () => {
  async function commandHass(hassOptions: Record<string, unknown> = {}) {
    const made = makeHass({ hass: { commands: true, ...hassOptions } });
    await made.hass.initCommandSubscription();
    const listener = made.client.on.mock.calls.find(([event]) => event === 'message')?.[1];
    const send = async (topic: string, payload = 'install') => {
      listener(topic, Buffer.from(payload), { retain: false });
      await flush();
    };
    return { ...made, send };
  }

  test('a topic that is not a command topic never reaches the container store', async () => {
    const { send } = await commandHass();
    await send('topic/local/nginx/other');
    await send('elsewhere/local/nginx/cmd');
    expect(containerStore.getContainers).not.toHaveBeenCalled();
  });

  test('install commands are rate limited by container id', async () => {
    const { hass, send } = await commandHass();
    vi.spyOn(containerStore, 'getContainers').mockReturnValue([container] as any);
    vi.spyOn(requestUpdateModule, 'requestContainerUpdate').mockResolvedValue({
      operationId: 'op-1',
    } as any);
    const tryConsume = vi.spyOn(hass.commandRateLimiter, 'tryConsume');

    await send('topic/local/nginx/cmd');

    expect(tryConsume).toHaveBeenCalledWith('ctr-1');
  });

  test('install commands for a container without an id are rate limited by state topic', async () => {
    const { hass, send } = await commandHass();
    vi.spyOn(containerStore, 'getContainers').mockReturnValue([
      { ...container, id: undefined },
    ] as any);
    vi.spyOn(requestUpdateModule, 'requestContainerUpdate').mockResolvedValue({
      operationId: 'op-1',
    } as any);
    const tryConsume = vi.spyOn(hass.commandRateLimiter, 'tryConsume');

    await send('topic/local/nginx/cmd');

    expect(tryConsume).toHaveBeenCalledWith('topic/local/nginx');
  });
});

describe('button command handling', () => {
  async function buttonHass(options: Parameters<typeof makeHass>[0] = {}) {
    const made = makeHass({ hass: { buttons: true }, ...options });
    await made.hass.initCommandSubscription();
    const listener = made.client.on.mock.calls.find(([event]) => event === 'message')?.[1];
    const press = async (action: 'check' | 'update') => {
      listener(`topic/local/nginx/cmd/${action}`, Buffer.from('PRESS'), { retain: false });
      await flush();
    };
    const result = (action: string) => {
      const call = made.client.publish.mock.calls
        .filter(([topic]) => topic === `topic/local/nginx/cmd/${action}/result`)
        .at(-1);
      return call ? JSON.parse(call[1] as string) : undefined;
    };
    return { ...made, press, result };
  }

  function seed(overrides: Record<string, unknown> = {}) {
    const seeded = { ...container, ...overrides };
    vi.spyOn(containerStore, 'getContainers').mockReturnValue([seeded] as any);
    return seeded;
  }

  function seedWatcher(watcher: Record<string, unknown>) {
    vi.spyOn(registry, 'getState').mockReturnValue({
      watcher: { 'docker.local': watcher },
    } as any);
  }

  test('rate limit keys: update shares the id, check appends :check', async () => {
    const { hass, press } = await buttonHass();
    seed();
    vi.spyOn(requestUpdateModule, 'requestContainerUpdate').mockResolvedValue({
      operationId: 'op-1',
    } as any);
    seedWatcher({ watchContainer: vi.fn().mockResolvedValue({ container: {} }) });
    const tryConsume = vi.spyOn(hass.commandRateLimiter, 'tryConsume');

    await press('update');
    await press('check');

    expect(tryConsume.mock.calls.map(([key]) => key)).toEqual(['ctr-1', 'ctr-1:check']);
  });

  test('rate limit keys fall back to the state topic without a container id', async () => {
    const { hass, press } = await buttonHass();
    seed({ id: undefined });
    vi.spyOn(requestUpdateModule, 'requestContainerUpdate').mockResolvedValue({
      operationId: 'op-1',
    } as any);
    seedWatcher({ watchContainer: vi.fn().mockResolvedValue({ container: {} }) });
    const tryConsume = vi.spyOn(hass.commandRateLimiter, 'tryConsume');

    await press('update');
    await press('check');

    expect(tryConsume.mock.calls.map(([key]) => key)).toEqual([
      'topic/local/nginx',
      'topic/local/nginx:check',
    ]);
  });

  test('disabled container actions only block the update button, not check', async () => {
    const { press, result } = await buttonHass();
    seed();
    mockAreContainerActionsEnabled.mockReturnValue(false);
    const watchContainer = vi.fn().mockResolvedValue({ container: { updateAvailable: true } });
    seedWatcher({ watchContainer });

    await press('check');

    expect(watchContainer).toHaveBeenCalledTimes(1);
    expect(result('check')).toMatchObject({ status: 'checked', update_available: true });
  });

  test('check watches the stored container whose id matches, not just the first one', async () => {
    const { press } = await buttonHass();
    seed();
    const stored = { ...container, displayName: 'stored copy' };
    const watchContainer = vi.fn().mockResolvedValue({ container: {} });
    seedWatcher({
      getContainers: vi.fn().mockResolvedValue([{ ...container, id: 'other' }, stored]),
      watchContainer,
    });

    await press('check');

    expect(watchContainer).toHaveBeenCalledWith(stored, { emitBatchEvent: true });
  });

  test('check reports an error when the watcher no longer lists the container', async () => {
    const { press, result } = await buttonHass();
    seed();
    seedWatcher({
      getContainers: vi.fn().mockResolvedValue([{ ...container, id: 'other' }]),
      watchContainer: vi.fn(),
    });

    await press('check');

    expect(result('check')).toMatchObject({ status: 'error', reason: 'Container not found' });
  });

  test('check logs completion', async () => {
    const { press, log } = await buttonHass();
    seed();
    seedWatcher({ watchContainer: vi.fn().mockResolvedValue({ container: {} }) });

    await press('check');

    expect(log.info).toHaveBeenCalledWith('Hass check button completed for container [nginx]');
  });

  test('check logs a failing watch and publishes the generic reason', async () => {
    const { press, log, result } = await buttonHass();
    seed();
    seedWatcher({ watchContainer: vi.fn().mockRejectedValue(new Error('registry down')) });

    await press('check');

    expect(log.warn).toHaveBeenCalledWith(
      'Unexpected error handling hass check button for container [nginx] (registry down)',
    );
    expect(result('check')).toMatchObject({ status: 'error', reason: 'Update check failed' });
  });

  test('update logs and audits the accepted operation', async () => {
    const { press, log } = await buttonHass();
    const seeded = seed();
    vi.spyOn(requestUpdateModule, 'requestContainerUpdate').mockResolvedValue({
      operationId: 'op-7',
    } as any);

    await press('update');

    expect(log.info).toHaveBeenCalledWith(
      'Accepted hass update button for container [nginx] (operation op-7)',
    );
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'mqtt-command-update',
      container: seeded,
      status: 'success',
      details: 'operation op-7',
    });
  });

  test('update logs and audits a rejected request', async () => {
    const { press, log } = await buttonHass();
    const seeded = seed();
    vi.spyOn(requestUpdateModule, 'requestContainerUpdate').mockRejectedValue(
      new UpdateRequestError(409, 'Update requires approval'),
    );

    await press('update');

    expect(log.info).toHaveBeenCalledWith(
      'Hass update button rejected for container [nginx] (Update requires approval)',
    );
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'mqtt-command-update',
      container: seeded,
      status: 'error',
      details: 'Update requires approval',
    });
  });

  test('update logs and audits an unexpected failure without leaking the detail', async () => {
    const { press, log } = await buttonHass();
    const seeded = seed();
    vi.spyOn(requestUpdateModule, 'requestContainerUpdate').mockRejectedValue(
      new Error('socket hang up'),
    );

    await press('update');

    expect(log.warn).toHaveBeenCalledWith(
      'Unexpected error handling hass update button for container [nginx] (socket hang up)',
    );
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'mqtt-command-update',
      container: seeded,
      status: 'error',
      details: 'Unexpected error',
    });
  });

  test('refusals are logged and published with their reason', async () => {
    const ambiguous = await buttonHass();
    vi.spyOn(containerStore, 'getContainers').mockReturnValue([
      { ...container, id: 'a' },
      { ...container, id: 'b' },
    ] as any);
    await ambiguous.press('update');
    expect(ambiguous.log.warn).toHaveBeenCalledWith(
      'Ambiguous hass button topic [topic/local/nginx/cmd/update] matches 2 containers; ignoring.',
    );

    const excluded = await buttonHass({ isContainerAllowed: () => false });
    seed();
    await excluded.press('update');
    expect(excluded.log.warn).toHaveBeenCalledWith(
      'Ignoring hass update button for [nginx]: container is excluded from this trigger',
    );

    const disabled = await buttonHass();
    seed();
    mockAreContainerActionsEnabled.mockReturnValue(false);
    await disabled.press('update');
    expect(disabled.log.warn).toHaveBeenCalledWith(
      'Ignoring hass update button for [nginx]: container actions are disabled',
    );
  });

  test('a rate limited press is logged and published with the retry hint', async () => {
    const { hass, press, log, result } = await buttonHass();
    seed();
    vi.spyOn(hass.commandRateLimiter, 'tryConsume').mockReturnValue(false);

    await press('update');

    expect(log.warn).toHaveBeenCalledWith('Ignoring hass update button for [nginx]: rate limited');
    expect(result('update')).toMatchObject({
      status: 'refused',
      reason: 'Rate limited, try again shortly',
    });
  });
});

describe('button command debug logs', () => {
  async function pressWith(payload: string) {
    const made = makeHass({ hass: { buttons: true } });
    await made.hass.initCommandSubscription();
    const listener = made.client.on.mock.calls.find(([event]) => event === 'message')?.[1];
    listener('topic/local/nginx/cmd/update', Buffer.from(payload), { retain: false });
    await flush();
    return made;
  }

  test('a button message with an unexpected payload is logged and ignored', async () => {
    const { log } = await pressWith('RELEASE');
    expect(log.debug).toHaveBeenCalledWith(
      'Ignoring hass button message on [topic/local/nginx/cmd/update] with unexpected payload',
    );
    expect(containerStore.getContainers).not.toHaveBeenCalled();
  });

  test('a button press for an untracked container is logged and ignored', async () => {
    const { log } = await pressWith('PRESS');
    expect(log.debug).toHaveBeenCalledWith(
      'No tracked container for hass button topic [topic/local/nginx/cmd/update]',
    );
  });
});

describe('active state topics per agent', () => {
  const stored = [
    { id: 'c1', name: 'web', watcher: 'local', agent: 'a1' },
    { id: 'c2', name: 'db', watcher: 'local', agent: 'a2' },
    { id: 'c3', name: 'api', watcher: 'local' },
    { id: 'c4', name: 'cache', watcher: 'local', agent: 'a1' },
  ];

  test('with the agent topic segment on, only containers of the same agent count', () => {
    const { hass } = makeHass({ hass: { agenttopicsegment: true } });
    vi.spyOn(containerStore, 'getContainers').mockReturnValue(stored as any);

    expect(
      hass.getActiveContainerStateTopicsForWatcher({ watcherName: 'local', agentValue: 'a1' }),
    ).toEqual(new Set(['topic/agent/a1/local/web', 'topic/agent/a1/local/cache']));
    expect(
      hass.getActiveContainerStateTopicsForWatcher({ watcherName: 'local', agentValue: undefined }),
    ).toEqual(new Set(['topic/local/api']));
    expect(
      hass.getActiveContainerStateTopicsForWatcher({
        watcherName: 'local',
        agentValue: 'a1',
        excludingContainerId: 'c1',
      }),
    ).toEqual(new Set(['topic/agent/a1/local/cache']));
  });

  test('with the agent topic segment off, every container of the watcher counts', () => {
    const { hass } = makeHass({ hass: { agenttopicsegment: false } });
    vi.spyOn(containerStore, 'getContainers').mockReturnValue(stored as any);

    expect(
      hass.getActiveContainerStateTopicsForWatcher({ watcherName: 'local', agentValue: 'a1' }),
    ).toEqual(
      new Set(['topic/local/web', 'topic/local/db', 'topic/local/api', 'topic/local/cache']),
    );
  });
});

describe('container id helpers', () => {
  test('getContainerId ignores missing, empty and non-string ids', () => {
    const { hass } = makeHass();
    expect(hass.getContainerId(null)).toBeUndefined();
    expect(hass.getContainerId(undefined)).toBeUndefined();
    expect(hass.getContainerId({})).toBeUndefined();
    expect(hass.getContainerId({ id: '' })).toBeUndefined();
    expect(hass.getContainerId({ id: 12 })).toBeUndefined();
    expect(hass.getContainerId({ id: 'abc' })).toBe('abc');
  });

  test('getContainerSyncKey prefers the id and falls back to the state topic', () => {
    const { hass } = makeHass();
    expect(hass.getContainerSyncKey({ id: 'abc', watcher: 'w', name: 'n' })).toBe('abc');
    expect(hass.getContainerSyncKey({ id: '', watcher: 'w', name: 'n' })).toBe('topic/w/n');
  });
});

describe('stale and tracked state topics', () => {
  test('getStaleContainerStateTopics returns an empty list without a watcher', () => {
    const { hass } = makeHass();
    const recreated = { id: 'abcdef012345aaaa', name: 'abcdef012345_web' };
    expect(
      hass.getStaleContainerStateTopics({ container: recreated, currentStateTopic: 'topic/x' }),
    ).toEqual([]);
    expect(
      hass.getStaleContainerStateTopics({ container: null, currentStateTopic: 'topic/x' }),
    ).toEqual([]);
  });

  test('getActiveContainerStateTopicsForWatcher skips the store for an empty watcher name', () => {
    const { hass } = makeHass();
    vi.spyOn(containerStore, 'getContainers').mockReturnValue([container] as any);

    expect(hass.getActiveContainerStateTopicsForWatcher({ watcherName: '' })).toEqual(new Set());
    expect(containerStore.getContainers).not.toHaveBeenCalled();
  });

  test('getActiveContainerStateTopicsForWatcher queries the watcher and excludes the removed id', () => {
    const { hass } = makeHass();
    vi.spyOn(containerStore, 'getContainers').mockReturnValue([
      container,
      { ...container, id: 'ctr-2', name: 'web' },
    ] as any);

    const active = hass.getActiveContainerStateTopicsForWatcher({
      watcherName: 'local',
      excludingContainerId: 'ctr-1',
    });

    expect(containerStore.getContainers).toHaveBeenCalledWith({ watcher: 'local' });
    expect(active).toEqual(new Set(['topic/local/web']));
  });

  test('getTrackedContainerStateTopicsForWatcher is empty for an empty watcher name', () => {
    const { hass } = makeHass();
    hass.containerStateTopicById.set('c1', 'topic//orphan');

    expect(hass.getTrackedContainerStateTopicsForWatcher({ watcherName: '' })).toEqual(new Set());
  });

  test('getTrackedContainerStateTopicsForWatcher only returns the watcher prefix, minus the excluded id', () => {
    const { hass } = makeHass();
    hass.containerStateTopicById.set('a', 'topic/w1/x');
    hass.containerStateTopicById.set('b', 'topic/w2/y');
    hass.containerStateTopicById.set('c', 'topic/w1/z');

    expect(hass.getTrackedContainerStateTopicsForWatcher({ watcherName: 'w1' })).toEqual(
      new Set(['topic/w1/x', 'topic/w1/z']),
    );
    expect(
      hass.getTrackedContainerStateTopicsForWatcher({
        watcherName: 'w1',
        excludingContainerId: 'a',
      }),
    ).toEqual(new Set(['topic/w1/z']));
  });

  test('getTrackedContainerStateTopicsForWatcher honours the agent topic segment', () => {
    const { hass } = makeHass({ hass: { agenttopicsegment: true } });
    hass.containerStateTopicById.set('a', 'topic/agent/a1/w1/x');
    hass.containerStateTopicById.set('b', 'topic/w1/y');

    expect(
      hass.getTrackedContainerStateTopicsForWatcher({ watcherName: 'w1', agentValue: 'a1' }),
    ).toEqual(new Set(['topic/agent/a1/w1/x']));
  });
});

describe('container state topic tracking', () => {
  test('a container without an id is not tracked', () => {
    const { hass } = makeHass();
    hass.trackContainerStateTopic({}, 'topic/w/n');
    hass.trackContainerStateTopic({ id: '' }, 'topic/w/n');
    expect(hass.containerStateTopicById.size).toBe(0);
  });

  test('re-tracking a container moves it to the newest position', () => {
    const { hass } = makeHass();
    hass.trackContainerStateTopic({ id: 'a' }, 'topic/w/a');
    hass.trackContainerStateTopic({ id: 'b' }, 'topic/w/b');
    hass.trackContainerStateTopic({ id: 'a' }, 'topic/w/a2');

    expect(Array.from(hass.containerStateTopicById.entries())).toEqual([
      ['b', 'topic/w/b'],
      ['a', 'topic/w/a2'],
    ]);
  });

  test('exactly the track limit keeps everything, one past it evicts only the oldest', () => {
    const { hass } = makeHass();
    for (let index = 0; index < HASS_CONTAINER_STATE_TOPIC_TRACK_LIMIT; index += 1) {
      hass.trackContainerStateTopic({ id: `id-${index}` }, `topic/w/${index}`);
    }
    expect(hass.containerStateTopicById.size).toBe(HASS_CONTAINER_STATE_TOPIC_TRACK_LIMIT);
    expect(hass.containerStateTopicById.has('id-0')).toBe(true);

    hass.trackContainerStateTopic({ id: 'one-more' }, 'topic/w/one-more');

    expect(hass.containerStateTopicById.size).toBe(HASS_CONTAINER_STATE_TOPIC_TRACK_LIMIT);
    expect(hass.containerStateTopicById.has('id-0')).toBe(false);
    expect(hass.containerStateTopicById.has('id-1')).toBe(true);
    expect(hass.containerStateTopicById.has('one-more')).toBe(true);
  });

  test('clearTrackedContainerStateTopic drops the container and tolerates a missing id', () => {
    const { hass } = makeHass();
    hass.trackContainerStateTopic({ id: 'a' }, 'topic/w/a');
    hass.trackContainerStateTopic({ id: 'b' }, 'topic/w/b');

    hass.clearTrackedContainerStateTopic({ id: 'a' });
    hass.clearTrackedContainerStateTopic({});

    expect(Array.from(hass.containerStateTopicById.keys())).toEqual(['b']);
  });

  test('removing a container sensor forgets its tracked topic', async () => {
    const { hass } = makeHass();
    vi.spyOn(hass, 'updateContainerSensors').mockResolvedValue(undefined);
    await hass.addContainerSensor(container);
    expect(hass.containerStateTopicById.get('ctr-1')).toBe('topic/local/nginx');

    await hass.removeContainerSensor(container);

    expect(hass.containerStateTopicById.has('ctr-1')).toBe(false);
  });
});

describe('agent-less topic layout warning', () => {
  test('a container without a watcher never queries the store or warns', () => {
    const { hass, log } = makeHass();
    vi.spyOn(containerStore, 'getContainers').mockReturnValue([
      { watcher: 'mutants-none', agent: 'a1' },
      { watcher: 'mutants-none', agent: 'a2' },
    ] as any);

    hass.warnIfAgentlessHassTopicLayoutCollides({});
    hass.warnIfAgentlessHassTopicLayoutCollides(null);

    expect(containerStore.getContainers).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('only containers of the same watcher count toward the collision', () => {
    const { hass, log } = makeHass();
    const all = [
      { watcher: 'mutants-solo', agent: undefined },
      { watcher: 'mutants-other', agent: 'a1' },
      { watcher: 'mutants-other', agent: 'a2' },
    ];
    vi.spyOn(containerStore, 'getContainers').mockImplementation(((query: any) =>
      all.filter((c) => !query?.watcher || c.watcher === query.watcher)) as any);

    hass.warnIfAgentlessHassTopicLayoutCollides({ watcher: 'mutants-solo' });

    expect(containerStore.getContainers).toHaveBeenCalledWith({ watcher: 'mutants-solo' });
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('two distinct agents on one watcher warn once', () => {
    const { hass, log } = makeHass();
    vi.spyOn(containerStore, 'getContainers').mockReturnValue([
      { watcher: 'mutants-clash', agent: 'a1' },
      { watcher: 'mutants-clash', agent: 'a2' },
    ] as any);

    hass.warnIfAgentlessHassTopicLayoutCollides({ watcher: 'mutants-clash' });
    hass.warnIfAgentlessHassTopicLayoutCollides({ watcher: 'mutants-clash' });

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Multiple agents share watcher name "mutants-clash"'),
    );
  });

  test('a local container next to one agent also counts as a collision', () => {
    const { hass, log } = makeHass();
    vi.spyOn(containerStore, 'getContainers').mockReturnValue([
      { watcher: 'mutants-mixed' },
      { watcher: 'mutants-mixed', agent: 'a1' },
    ] as any);

    hass.warnIfAgentlessHassTopicLayoutCollides({ watcher: 'mutants-mixed' });

    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

describe('container sync queue', () => {
  test('the queue entry is released once the sync settles', async () => {
    const { hass } = makeHass();

    await hass.enqueueContainerSync(container, async () => undefined);

    expect(hass.containerSyncQueueByKey.size).toBe(0);
  });

  test('a finished sync keeps the entry of a newer queued sync so later syncs stay ordered', async () => {
    const { hass } = makeHass();
    const order: string[] = [];
    let release1!: () => void;
    let release2!: () => void;
    const first = hass.enqueueContainerSync(
      container,
      () => new Promise<void>((resolve) => (release1 = resolve)),
    );
    const second = hass.enqueueContainerSync(container, () => {
      order.push('second');
      return new Promise<void>((resolve) => (release2 = resolve));
    });
    await flush();

    release1();
    await first;
    await flush();
    expect(hass.containerSyncQueueByKey.size).toBe(1);

    const third = hass.enqueueContainerSync(container, async () => {
      order.push('third');
    });
    await flush();
    expect(order).toEqual(['second']);

    release2();
    await Promise.all([second, third]);
    expect(order).toEqual(['second', 'third']);
    expect(hass.containerSyncQueueByKey.size).toBe(0);
  });
});

describe('removeContainerSensor', () => {
  test('logs the removal of the canonical sensor', async () => {
    const { hass, log } = makeHass();

    await hass.removeContainerSensor(container);

    expect(log.info).toHaveBeenCalledWith(
      'Remove hass container update sensor [topic/local/nginx]',
    );
  });

  test('keeps the canonical sensor while another container still uses it and lists the stale aliases', async () => {
    const { hass, log, client } = makeHass();
    const removed = { id: 'abcdef012345aaaa', name: 'nginx', watcher: 'local' };
    hass.containerStateTopicById.set(removed.id, 'topic/local/old');
    vi.spyOn(containerStore, 'getContainers').mockReturnValue([
      { id: 'other', name: 'nginx', watcher: 'local' },
    ] as any);

    await hass.removeContainerSensor(removed);

    expect(log.info).toHaveBeenCalledWith(
      'Preserve canonical hass container update sensor [topic/local/nginx]; removing stale alias topics [topic/local/old, topic/local/abcdef012345_nginx]',
    );
    expect(
      client.publish.mock.calls
        .filter(([topic, payload]) => payload === '' && /\/(update|button)\//.test(topic as string))
        .map(([topic]) => topic),
    ).toEqual([
      'homeassistant/update/topic_local_old/config',
      'homeassistant/update/topic_local_abcdef012345_nginx/config',
      'homeassistant/button/topic_local_old_check/config',
      'homeassistant/button/topic_local_abcdef012345_nginx_check/config',
      'homeassistant/button/topic_local_old_update/config',
      'homeassistant/button/topic_local_abcdef012345_nginx_update/config',
    ]);
  });

  test('logs a skipped removal when nothing is left to remove', async () => {
    const { hass, log } = makeHass();
    vi.spyOn(containerStore, 'getContainers').mockReturnValue([
      { id: 'other', name: 'nginx', watcher: 'local' },
    ] as any);

    await hass.removeContainerSensor(container);

    expect(log.info).toHaveBeenCalledWith(
      'Skip hass container update sensor removal [topic/local/nginx]',
    );
  });

  test('a container without a watcher does not scan the store for active topics', async () => {
    const { hass } = makeHass();

    await hass.removeContainerSensor({ id: 'x1', name: 'nameless' });

    expect(containerStore.getContainers).not.toHaveBeenCalled();
  });
});

describe('aggregate sensors', () => {
  function publishedStates(client: { publish: ReturnType<typeof vi.fn> }) {
    return Object.fromEntries(
      client.publish.mock.calls
        .filter(([topic]) => !(topic as string).startsWith('homeassistant/'))
        .map(([topic, payload]) => [topic, payload]),
    );
  }

  test('update status sensors report true while updates are pending', async () => {
    const { hass, client } = makeHass();
    const row = (updateAvailable: boolean) => ({ id: 'x', watcher: 'local', updateAvailable });
    vi.spyOn(containerStore, 'getContainersRaw').mockImplementation(((query: any) =>
      query?.watcher
        ? [row(true), row(false), row(false)]
        : [row(true), row(true), row(false), row(false), row(false)]) as any);

    await hass.updateContainerSensors(container);

    expect(publishedStates(client)).toEqual({
      'topic/total_count': '5',
      'topic/update_count': '2',
      'topic/update_status': 'true',
      'topic/local/total_count': '3',
      'topic/local/update_count': '1',
      'topic/local/update_status': 'true',
    });
    expect(client.publish.mock.calls.filter(([, payload]) => payload === '')).toEqual([]);
  });

  test('update status sensors report false and an empty watcher is removed from discovery', async () => {
    const { hass, client } = makeHass();

    await hass.updateContainerSensors(container);

    expect(publishedStates(client)['topic/update_status']).toBe('false');
    expect(publishedStates(client)['topic/local/update_status']).toBe('false');
    expect(
      client.publish.mock.calls.filter(([, payload]) => payload === '').map(([topic]) => topic),
    ).toEqual([
      'homeassistant/sensor/topic_local_total_count/config',
      'homeassistant/sensor/topic_local_update_count/config',
      'homeassistant/binary_sensor/topic_local_update_status/config',
    ]);
  });

  test('an empty watcher is not removed from discovery while discovery is off', async () => {
    const { hass, client } = makeHass({ hass: { discovery: false } });

    await hass.updateContainerSensors(container);

    expect(client.publish.mock.calls.filter(([, payload]) => payload === '')).toEqual([]);
  });
});

describe('identity topic cleanup route key', () => {
  test.each([
    [undefined, false],
    [false, false],
    [true, true],
  ])('agenttopicsegment %s is passed on as %s', async (configured, expected) => {
    const { hass } = makeHass({
      hass: { agenttopicsegment: configured },
      url: 'mqtt://broker.test:1883',
    });
    const routeKey = vi
      .spyOn(mqttHassStore, 'getHassIdentityTopicCleanupRouteKey')
      .mockReturnValue('route');
    vi.spyOn(mqttHassStore, 'hasRunHassIdentityTopicCleanup').mockReturnValue(true);

    await hass.resyncDiscovery();

    expect(routeKey).toHaveBeenCalledWith({
      brokerUrl: 'mqtt://broker.test:1883',
      baseTopic: 'topic',
      discoveryPrefix: 'homeassistant',
      agentTopicSegment: expected,
    });
  });
});

describe('legacy identity topic cleanup', () => {
  test('getLegacyContainerStateTopics is empty without a watcher', () => {
    const { hass } = makeHass();

    expect(hass.getLegacyContainerStateTopics(null)).toEqual([]);
    expect(hass.getLegacyContainerStateTopics({ id: 'x1', name: 'nameless' })).toEqual([]);
    expect(hass.getLegacyContainerStateTopics({ id: 'x1', name: 'nameless', watcher: 7 })).toEqual(
      [],
    );
  });

  test('the one-shot sweep publishes nothing for a container without a watcher', async () => {
    const { hass, client } = makeHass();
    vi.spyOn(mqttHassStore, 'getHassIdentityTopicCleanupRouteKey').mockReturnValue('route');
    vi.spyOn(mqttHassStore, 'hasRunHassIdentityTopicCleanup').mockReturnValue(false);
    const markComplete = vi
      .spyOn(mqttHassStore, 'markHassIdentityTopicCleanupComplete')
      .mockImplementation(() => {});

    await hass.cleanupLegacyIdentityTopics([{ id: 'x1', name: 'nameless' }]);

    expect(client.publish).not.toHaveBeenCalled();
    expect(markComplete).toHaveBeenCalledWith('route');
  });

  test('the one-shot sweep clears the pre-identity name topics of a watched container', async () => {
    const { hass, client } = makeHass();
    vi.spyOn(mqttHassStore, 'getHassIdentityTopicCleanupRouteKey').mockReturnValue('route');
    vi.spyOn(mqttHassStore, 'hasRunHassIdentityTopicCleanup').mockReturnValue(false);
    vi.spyOn(mqttHassStore, 'markHassIdentityTopicCleanupComplete').mockImplementation(() => {});
    const composeContainer = {
      id: 'abcdef012345aaaa',
      name: 'stack-web-1',
      watcher: 'local',
      labels: {
        'com.docker.compose.project': 'stack',
        'com.docker.compose.service': 'web',
      },
    };

    await hass.cleanupLegacyIdentityTopics([composeContainer]);

    expect(client.publish.mock.calls).toEqual([
      ['homeassistant/update/topic_local_stack-web-1/config', '', { retain: true }],
      ['homeassistant/update/topic_local_abcdef012345_stack-web-1/config', '', { retain: true }],
    ]);
  });
});
