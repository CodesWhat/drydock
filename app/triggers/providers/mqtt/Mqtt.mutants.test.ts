import path from 'node:path';
import mqttClient from 'mqtt';
import { clearAllListenersForTests } from '../../../event/index.js';
import log from '../../../log/index.js';
import * as containerStore from '../../../store/container.js';
import * as updateOperationStore from '../../../store/update-operation.js';

vi.mock('mqtt');
vi.mock('node:fs/promises', () => {
  const readFile = vi.fn(async (file: string) => Buffer.from(`read:${file}`));
  return { default: { readFile }, readFile };
});

import fs from 'node:fs/promises';
import Trigger from '../Trigger.js';
import Hass from './Hass.js';
import Mqtt from './Mqtt.js';

type MqttInternals = {
  connectListener?: () => void;
  client?: unknown;
  endClient: () => Promise<void> | undefined;
  getActiveUpdateOperation: (container: unknown) => unknown;
};

const internals = (instance: Mqtt) => instance as unknown as MqttInternals;

const baseConfiguration = {
  url: 'mqtt://broker.example:1883',
  topic: 'dd/container',
  clientid: 'dd-test',
  exclude: '',
  agenttopicsegment: false,
  hass: {
    enabled: false,
    prefix: 'homeassistant',
    discovery: false,
    agenttopicsegment: true,
    commands: false,
    buttons: false,
    devicepercontainer: true,
    attributes: 'full',
    filter: { include: '', exclude: '' },
  },
  tls: { rejectunauthorized: true },
  mode: 'batch',
} as never;

function fakeBroker() {
  return {
    publish: vi.fn(),
    publishAsync: vi.fn().mockResolvedValue(undefined),
    endAsync: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    removeListener: vi.fn(),
  };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

let mqtt: Mqtt;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(fs.readFile).mockImplementation(async (file) => Buffer.from(`read:${String(file)}`));
  clearAllListenersForTests();
  mqtt = new Mqtt();
  mqtt.log = log;
});

afterEach(async () => {
  await mqtt.deregister();
  vi.restoreAllMocks();
});

describe('defaults', () => {
  test('a fresh instance carries the documented defaults', () => {
    expect(new Mqtt().configuration).toStrictEqual({
      url: '',
      topic: 'dd/container',
      clientid: '',
      exclude: '',
      agenttopicsegment: false,
      hass: {
        enabled: false,
        prefix: 'homeassistant',
        discovery: false,
        agenttopicsegment: true,
        commands: false,
        buttons: false,
        devicepercontainer: true,
        attributes: 'short',
        filter: { include: '', exclude: '' },
      },
      tls: { rejectunauthorized: true },
    });
  });

  test('an empty hass block gets disabled defaults', () => {
    const validated = mqtt.validateConfiguration({
      url: 'mqtt://broker.example:1883',
      clientid: 'dd',
      hass: {},
    } as never);
    expect(validated.hass.enabled).toBe(false);
    expect(validated.hass.discovery).toBe(false);
    expect(validated.hass.agenttopicsegment).toBe(true);
  });

  test('an empty hass.filter block gets empty-string defaults', () => {
    const validated = mqtt.validateConfiguration({
      url: 'mqtt://broker.example:1883',
      clientid: 'dd',
      hass: { filter: {} },
    } as never);
    expect(validated.hass.filter).toStrictEqual({ include: '', exclude: '' });
  });

  test('an empty tls block still verifies the broker certificate', () => {
    const validated = mqtt.validateConfiguration({
      url: 'mqtt://broker.example:1883',
      clientid: 'dd',
      tls: {},
    } as never);
    expect(validated.tls.rejectunauthorized).toBe(true);
  });
});

describe('connection options', () => {
  async function connectOptions(overrides: Record<string, unknown>) {
    mqtt.configuration = { ...(baseConfiguration as object), ...overrides } as never;
    const connectSpy = vi
      .spyOn(mqttClient, 'connectAsync')
      .mockResolvedValue(fakeBroker() as never);
    await mqtt.initTrigger();
    return connectSpy.mock.calls[0] as [string, Record<string, unknown>];
  }

  test('without credentials or TLS files only the client id and verification flag are sent', async () => {
    const [url, options] = await connectOptions({});
    expect(url).toBe('mqtt://broker.example:1883');
    expect(Object.keys(options).sort()).toStrictEqual(['clientId', 'rejectUnauthorized']);
    expect(options.clientId).toBe('dd-test');
    expect(options.rejectUnauthorized).toBe(true);
  });

  test('forces simple mode on the configuration', async () => {
    await connectOptions({});
    expect(mqtt.configuration.mode).toBe('simple');
  });

  test('sends only the username when no password is configured', async () => {
    const [, options] = await connectOptions({ user: 'dd-user' });
    expect(options.username).toBe('dd-user');
    expect(Object.keys(options)).not.toContain('password');
  });

  test('sends only the password when no user is configured', async () => {
    const password = 'p'.repeat(24);
    const [, options] = await connectOptions({ password });
    expect(options.password).toBe(password);
    expect(Object.keys(options)).not.toContain('username');
  });

  test('sends both credentials when both are configured', async () => {
    const password = 's'.repeat(24);
    const [, options] = await connectOptions({ user: 'dd-user', password });
    expect(options.username).toBe('dd-user');
    expect(options.password).toBe(password);
  });

  test('never writes the password to any log level', async () => {
    const password = 'q'.repeat(24);
    const spies = (['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const)
      .filter((level) => typeof (mqtt.log as Record<string, unknown>)[level] === 'function')
      .map((level) => vi.spyOn(mqtt.log as never, level as never));
    await connectOptions({ user: 'dd-user', password });
    const broker = internals(mqtt).client as ReturnType<typeof fakeBroker>;
    broker.endAsync.mockRejectedValue(new Error('close failed'));
    await mqtt.deregisterComponent();
    for (const spy of spies) {
      expect(
        JSON.stringify((spy as unknown as { mock: { calls: unknown[] } }).mock.calls),
      ).not.toContain(password);
    }
  });

  test('maskConfiguration hides the password but keeps the user', () => {
    const password = 'm'.repeat(24);
    mqtt.configuration = { ...(baseConfiguration as object), user: 'dd-user', password } as never;
    const masked = mqtt.maskConfiguration() as { user: string; password: string };
    expect(masked.user).toBe('dd-user');
    expect(masked.password).not.toBe(password);
    expect(masked.password).toBe('[REDACTED]');
  });

  test('reads the client key, certificate and CA chain from the configured paths', async () => {
    const [, options] = await connectOptions({
      tls: {
        clientkey: '/certs/client.key',
        clientcert: '/certs/client.crt',
        cachain: '/certs/ca.pem',
        rejectunauthorized: false,
      },
    });
    expect(options.key).toStrictEqual(Buffer.from('read:/certs/client.key'));
    expect(options.cert).toStrictEqual(Buffer.from('read:/certs/client.crt'));
    expect(options.ca).toStrictEqual([Buffer.from('read:/certs/ca.pem')]);
    expect(options.rejectUnauthorized).toBe(false);
  });

  test('relative TLS paths resolve against the working directory', async () => {
    await connectOptions({ tls: { clientkey: 'certs/client.key', rejectunauthorized: true } });
    expect(fs.readFile).toHaveBeenCalledWith(path.resolve(process.cwd(), 'certs/client.key'));
  });

  test.each([
    ['clientkey', 'key', 'cert', 'ca'],
    ['clientcert', 'cert', 'key', 'ca'],
    ['cachain', 'ca', 'key', 'cert'],
  ])('%s alone sets only %s', async (field, present, absentA, absentB) => {
    const [, options] = await connectOptions({
      tls: { [field]: '/certs/only.pem', rejectunauthorized: true },
    });
    expect(Object.keys(options)).toContain(present);
    expect(Object.keys(options)).not.toContain(absentA);
    expect(Object.keys(options)).not.toContain(absentB);
  });

  test.each([
    ['clientkey', 'MQTT client key path'],
    ['clientcert', 'MQTT client certificate path'],
    ['cachain', 'MQTT CA chain path'],
  ])('a blank %s path fails naming "%s"', async (field, label) => {
    mqtt.configuration = {
      ...(baseConfiguration as object),
      tls: { [field]: '   ', rejectunauthorized: true },
    } as never;
    vi.spyOn(mqttClient, 'connectAsync').mockResolvedValue(fakeBroker() as never);
    await expect(mqtt.initTrigger()).rejects.toThrow(`${label} cannot be empty`);
  });
});

describe('closing the previous connection', () => {
  function gate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  test('re-init waits for the old client to close before connecting again', async () => {
    mqtt.configuration = baseConfiguration;
    const oldBroker = fakeBroker();
    const closing = gate();
    oldBroker.endAsync.mockReturnValue(closing.promise);
    const connectSpy = vi
      .spyOn(mqttClient, 'connectAsync')
      .mockResolvedValueOnce(oldBroker as never)
      .mockResolvedValueOnce(fakeBroker() as never);

    await mqtt.initTrigger();
    const second = mqtt.initTrigger();
    await flush();
    expect(oldBroker.endAsync).toHaveBeenCalledWith(true);
    expect(connectSpy).toHaveBeenCalledTimes(1);

    closing.release();
    await second;
    expect(connectSpy).toHaveBeenCalledTimes(2);
  });

  test('deregisterComponent waits for the client to close before finishing', async () => {
    mqtt.configuration = baseConfiguration;
    const broker = fakeBroker();
    const closing = gate();
    broker.endAsync.mockReturnValue(closing.promise);
    vi.spyOn(mqttClient, 'connectAsync').mockResolvedValue(broker as never);
    const superDeregister = vi
      .spyOn(Trigger.prototype, 'deregisterComponent')
      .mockResolvedValue(undefined);

    await mqtt.initTrigger();
    const deregistering = mqtt.deregisterComponent();
    await flush();
    expect(broker.endAsync).toHaveBeenCalledWith(true);
    expect(superDeregister).not.toHaveBeenCalled();

    closing.release();
    await deregistering;
    expect(superDeregister).toHaveBeenCalledTimes(1);
  });

  test('without Home Assistant a re-init still detaches the reconnect listener', async () => {
    mqtt.configuration = baseConfiguration;
    const broker = fakeBroker();
    vi.spyOn(mqttClient, 'connectAsync').mockResolvedValue(broker as never);

    await mqtt.initTrigger();
    const [, listener] = broker.on.mock.calls[0];
    await mqtt.initTrigger();

    expect(broker.removeListener).toHaveBeenCalledWith('connect', listener);
  });

  test('a leftover listener on a missing client is dropped without throwing', () => {
    internals(mqtt).connectListener = () => undefined;
    expect(() => internals(mqtt).endClient()).not.toThrow();
    expect(internals(mqtt).connectListener).toBeUndefined();
  });

  test('a client without removeListener or endAsync closes as a no-op', () => {
    internals(mqtt).client = {};
    internals(mqtt).connectListener = () => undefined;
    expect(internals(mqtt).endClient()).toBeUndefined();
    expect(internals(mqtt).connectListener).toBeUndefined();
  });

  test('deregistering an instance that never connected does not throw', async () => {
    vi.spyOn(Trigger.prototype, 'deregisterComponent').mockResolvedValue(undefined);
    await expect(mqtt.deregisterComponent()).resolves.toBeUndefined();
  });
});

describe('filter paths', () => {
  test('the legacy exclude list is trimmed and drops blank entries', () => {
    mqtt.configuration = { ...(baseConfiguration as object), exclude: ' a.b , ,c ,' } as never;
    expect(mqtt.getFilterConfig()).toStrictEqual({
      mode: 'exclude',
      stage: 'container',
      paths: ['a.b', 'c'],
    });
  });

  test('the hass include list is trimmed and drops blank entries', () => {
    mqtt.configuration = {
      ...(baseConfiguration as object),
      hass: {
        ...(baseConfiguration as { hass: object }).hass,
        filter: { include: ' x , ,y', exclude: '' },
      },
    } as never;
    expect(mqtt.getFilterConfig()).toStrictEqual({
      mode: 'include',
      stage: 'flattened',
      paths: ['x', 'y'],
    });
  });

  test('the hass exclude list is trimmed and drops blank entries', () => {
    mqtt.configuration = {
      ...(baseConfiguration as object),
      hass: {
        ...(baseConfiguration as { hass: object }).hass,
        filter: { include: '', exclude: ' x , ,y' },
      },
    } as never;
    expect(mqtt.getFilterConfig()).toStrictEqual({
      mode: 'exclude',
      stage: 'flattened',
      paths: ['x', 'y'],
    });
  });

  test('a list of only separators counts as empty and falls through to the next source', () => {
    mqtt.configuration = {
      ...(baseConfiguration as object),
      exclude: 'legacy.path',
      hass: {
        ...(baseConfiguration as { hass: object }).hass,
        filter: { include: ',', exclude: ' , ' },
      },
    } as never;
    expect(mqtt.getFilterConfig()).toStrictEqual({
      mode: 'exclude',
      stage: 'container',
      paths: ['legacy.path'],
    });
  });

  test.each([
    ['no hass block', undefined],
    ['an empty hass block', {}],
  ])('%s falls back to the short attribute preset', (_label, hass) => {
    mqtt.configuration = { ...(baseConfiguration as object), hass } as never;
    const config = mqtt.getFilterConfig();
    expect(config.mode).toBe('exclude');
    expect(config.stage).toBe('container');
    expect(config.paths).toContain('labels');
    expect(config.paths).toContain('details');
  });
});

describe('published payload', () => {
  const container = {
    id: 'c1',
    name: 'web',
    watcher: 'local',
    image: {
      id: 'sha256:abc',
      registry: { url: 'docker.io' },
      name: 'nginx',
      tag: { value: '1.25', semver: true },
      digest: { watch: false },
      architecture: 'amd64',
      os: 'linux',
    },
  };

  test('a container-stage exclude is not applied a second time to the flattened keys', async () => {
    mqtt.configuration = { ...(baseConfiguration as object), exclude: 'image_tag_value' } as never;
    const broker = fakeBroker();
    mqtt.client = broker as never;
    await mqtt.trigger(container);
    const payload = JSON.parse(broker.publishAsync.mock.calls[0][1]);
    expect(payload.image_tag_value).toBe('1.25');
  });

  test('publishing logs the topic the state lands on', async () => {
    mqtt.configuration = baseConfiguration;
    mqtt.client = fakeBroker() as never;
    const debug = vi.spyOn(mqtt.log, 'debug');
    await mqtt.trigger(container);
    expect(debug).toHaveBeenCalledWith('Publish container result to dd/container/local/web');
  });

  test('a container-stage exclude still removes the nested path', async () => {
    mqtt.configuration = { ...(baseConfiguration as object), exclude: 'image.tag' } as never;
    const broker = fakeBroker();
    mqtt.client = broker as never;
    await mqtt.trigger(container);
    const payload = JSON.parse(broker.publishAsync.mock.calls[0][1]);
    expect(payload).not.toHaveProperty('image_tag_value');
    expect(payload.image_name).toBe('nginx');
    expect(broker.publishAsync.mock.calls[0][0]).toBe('dd/container/local/web');
    expect(broker.publishAsync.mock.calls[0][2]).toStrictEqual({ qos: 1, retain: true });
  });
});

describe('Home Assistant update state', () => {
  const hassConfiguration = {
    ...(baseConfiguration as object),
    hass: { ...(baseConfiguration as { hass: object }).hass, enabled: true },
  } as never;

  function publishedState(broker: ReturnType<typeof fakeBroker>) {
    return JSON.parse(broker.publishAsync.mock.calls[0][1]).update_state;
  }

  test.each([
    ['no image at all', { id: 'c1', name: 'web', watcher: 'local' }],
    [
      'an image without a tag',
      { id: 'c1', name: 'web', watcher: 'local', image: { name: 'nginx' } },
    ],
  ])('a container with %s publishes no installed_version', async (_label, container) => {
    mqtt.configuration = hassConfiguration;
    const broker = fakeBroker();
    mqtt.client = broker as never;
    vi.spyOn(updateOperationStore, 'getActiveOperationByContainerId').mockReturnValue(undefined);

    await mqtt.trigger(container);

    expect(publishedState(broker)).toStrictEqual({ in_progress: false, update_percentage: null });
  });

  test('a missing container yields an idle update state instead of throwing', () => {
    mqtt.configuration = hassConfiguration;
    vi.spyOn(updateOperationStore, 'getActiveOperationByContainerId').mockReturnValue(undefined);
    const state = (
      mqtt as unknown as { getHassUpdateState: (container: unknown) => unknown }
    ).getHassUpdateState(undefined);
    expect(state).toStrictEqual({ in_progress: false, update_percentage: null });
  });

  test('a missing container has no active update operation and skips the store', () => {
    const lookup = vi.spyOn(updateOperationStore, 'getActiveOperationByContainerId');
    expect(internals(mqtt).getActiveUpdateOperation(undefined)).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  describe('resolving the container of an operation event', () => {
    const payload = {
      operationId: 'op-1',
      containerName: 'web',
      containerId: 'old-id',
      status: 'in-progress',
      phase: 'new-started',
    } as never;

    test.each([
      ['undefined', undefined],
      ['empty', ''],
      ['a number', 42],
    ])('a %s replacement id is skipped and only the original id is looked up', (_label, newId) => {
      const lookup = vi.spyOn(containerStore, 'getContainer').mockReturnValue(undefined);
      mqtt.handleUpdateOperationChangedEvent({
        ...(payload as object),
        newContainerId: newId,
      } as never);
      expect(lookup.mock.calls).toStrictEqual([['old-id']]);
    });

    test('an empty original id is never looked up', () => {
      const lookup = vi.spyOn(containerStore, 'getContainer').mockReturnValue(undefined);
      mqtt.handleUpdateOperationChangedEvent({
        ...(payload as object),
        containerId: '',
        newContainerId: 'new-id',
      } as never);
      expect(lookup.mock.calls).toStrictEqual([['new-id']]);
    });

    test('a found replacement id stops the lookup', () => {
      const lookup = vi
        .spyOn(containerStore, 'getContainer')
        .mockReturnValue({ id: 'new-id' } as never);
      const handle = vi.spyOn(mqtt, 'handleContainerEvent').mockImplementation(() => undefined);
      mqtt.handleUpdateOperationChangedEvent({
        ...(payload as object),
        newContainerId: 'new-id',
      } as never);
      expect(lookup.mock.calls).toStrictEqual([['new-id']]);
      expect(handle).toHaveBeenCalledWith({ id: 'new-id' });
    });
  });
});

describe('reconnect handling', () => {
  test('a Home Assistant init registers one connect listener and tears it down on deregister', async () => {
    mqtt.configuration = {
      ...(baseConfiguration as object),
      hass: { ...(baseConfiguration as { hass: object }).hass, enabled: true, discovery: true },
    } as never;
    const broker = fakeBroker();
    vi.spyOn(mqttClient, 'connectAsync').mockResolvedValue(broker as never);
    vi.spyOn(Hass.prototype, 'initCommandSubscription').mockResolvedValue(undefined);
    vi.spyOn(Hass.prototype, 'resyncDiscovery').mockResolvedValue(undefined);
    vi.spyOn(Trigger.prototype, 'deregisterComponent').mockResolvedValue(undefined);

    await mqtt.initTrigger();
    const [, listener] = broker.on.mock.calls[0];
    expect(internals(mqtt).connectListener).toBe(listener);

    await mqtt.deregisterComponent();
    expect(broker.removeListener).toHaveBeenCalledWith('connect', listener);
    expect(internals(mqtt).connectListener).toBeUndefined();
  });
});
