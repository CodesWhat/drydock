import joi from 'joi';
import { connect, nkeyAuthenticator } from 'nats';
import Nats from './Nats.js';

vi.mock('nats', () => ({
  connect: vi.fn(),
  nkeyAuthenticator: vi.fn(() => 'nkey-authenticator'),
  Events: { Error: 'error', Disconnect: 'disconnect' },
  ErrorCode: { PermissionsViolation: 'PERMISSIONS_VIOLATION' },
}));

const container = {
  name: 'container1',
  updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
};

let natsTrigger: Nats;
let connection: {
  publish: any;
  flush: any;
  drain: any;
  isClosed: any;
  status: any;
};
let pushStatus: (status: object) => void;

function configure(overrides = {}) {
  natsTrigger.configuration = natsTrigger.validateConfiguration({
    servers: 'nats://a:4222, nats://b:4222,',
    ...overrides,
  });
}

function publishedPayload(call = 0) {
  return JSON.parse(new TextDecoder().decode(connection.publish.mock.calls[call][1]));
}

/** Mimics the client's status iterator: entries arrive asynchronously. */
function statusFeed() {
  const queue: object[] = [];
  let wake: () => void = () => undefined;
  pushStatus = (status) => {
    queue.push(status);
    wake();
  };
  return (async function* () {
    for (;;) {
      while (queue.length > 0) yield queue.shift();
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  })();
}

/** The server's -ERR, which arrives ahead of the PONG that resolves the flush. */
function answerFlushWith(status: object) {
  connection.flush.mockImplementation(async () => pushStatus(status));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(nkeyAuthenticator).mockReturnValue('nkey-authenticator' as never);
  natsTrigger = new Nats();
  connection = {
    publish: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
    drain: vi.fn().mockResolvedValue(undefined),
    isClosed: vi.fn().mockReturnValue(false),
    status: vi.fn(() => statusFeed()),
  };
  vi.mocked(connect).mockResolvedValue(connection as never);
});

test('validateConfiguration should apply defaults', () => {
  expect(natsTrigger.validateConfiguration({ servers: 'nats://a:4222' })).toMatchObject({
    servers: 'nats://a:4222',
    subject: 'drydock.container',
    disabletitle: false,
  });
});

test.each([{}, { servers: 'a', subject: 5 }])(
  'validateConfiguration should reject %j',
  (configuration) => {
    expect(() => natsTrigger.validateConfiguration(configuration)).toThrowError(
      joi.ValidationError,
    );
  },
);

test('maskConfiguration should mask the password, token and nkey', () => {
  configure({ user: 'u', password: 'p', token: 't', nkey: 'SUABC' });
  expect(natsTrigger.maskConfiguration()).toMatchObject({
    user: 'u',
    password: '[REDACTED]',
    token: '[REDACTED]',
    nkey: '[REDACTED]',
  });
});

test('trigger should connect without credentials and publish a simple payload', async () => {
  configure();
  await natsTrigger.trigger(container);
  expect(connect).toHaveBeenCalledWith({ servers: ['nats://a:4222', 'nats://b:4222'] });
  expect(connection.publish).toHaveBeenCalledWith('drydock.container', expect.any(Uint8Array));
  expect(connection.flush).toHaveBeenCalledTimes(1);
  expect(publishedPayload()).toEqual({
    title: 'New tag found for container container1',
    message: 'Container container1 running with tag 1.0.0 can be updated to tag 2.0.0',
    mode: 'simple',
    container,
  });
});

test('trigger should drop the title when disabled', async () => {
  configure({ disabletitle: true, subject: 'custom.subject' });
  await natsTrigger.trigger(container);
  expect(connection.publish.mock.calls[0][0]).toBe('custom.subject');
  expect(publishedPayload().title).toBe('');
});

test('triggerBatch should publish a batch payload with the event kind', async () => {
  configure();
  await natsTrigger.triggerBatch([container, container], { eventKind: 'security-alert-digest' });
  expect(publishedPayload()).toMatchObject({
    mode: 'batch',
    eventKind: 'security-alert-digest',
    count: 2,
    containers: [container, container],
  });
});

test('triggerBatch should drop the title when disabled', async () => {
  configure({ disabletitle: true });
  await natsTrigger.triggerBatch([container]);
  expect(publishedPayload().title).toBe('');
});

test('connection should use user and password when both are set', async () => {
  configure({ user: 'u', password: 'p', token: 't' });
  await natsTrigger.trigger(container);
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({ user: 'u', pass: 'p' }));
  expect(vi.mocked(connect).mock.calls[0][0]).not.toHaveProperty('token');
});

test('connection should use the auth token when no user and password pair is set', async () => {
  configure({ user: 'u', token: 't' });
  await natsTrigger.trigger(container);
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({ token: 't' }));
});

test('connection should use an nkey authenticator built from the seed', async () => {
  configure({ nkey: 'SUABC' });
  await natsTrigger.trigger(container);
  expect(nkeyAuthenticator).toHaveBeenCalledWith(new TextEncoder().encode('SUABC'));
  expect(connect).toHaveBeenCalledWith(
    expect.objectContaining({ authenticator: 'nkey-authenticator' }),
  );
});

test('should reuse an open connection and reconnect after it closes', async () => {
  configure();
  await natsTrigger.trigger(container);
  await natsTrigger.trigger(container);
  expect(connect).toHaveBeenCalledTimes(1);
  connection.isClosed.mockReturnValue(true);
  await natsTrigger.trigger(container);
  expect(connect).toHaveBeenCalledTimes(2);
});

test('trigger should propagate connection failures', async () => {
  configure();
  vi.mocked(connect).mockRejectedValue(new Error('refused'));
  await expect(natsTrigger.trigger(container)).rejects.toThrow('refused');
});

test('deregisterComponent should drain an open connection', async () => {
  configure();
  await natsTrigger.trigger(container);
  await natsTrigger.deregisterComponent();
  expect(connection.drain).toHaveBeenCalledTimes(1);
});

test('deregisterComponent should skip a closed connection', async () => {
  configure();
  await natsTrigger.trigger(container);
  connection.isClosed.mockReturnValue(true);
  await natsTrigger.deregisterComponent();
  expect(connection.drain).not.toHaveBeenCalled();
});

test('deregisterComponent should do nothing when never connected', async () => {
  configure();
  await expect(natsTrigger.deregisterComponent()).resolves.toBeUndefined();
});

test('deregisterComponent should swallow drain errors', async () => {
  configure();
  await natsTrigger.trigger(container);
  connection.drain.mockRejectedValue(new Error('draining'));
  const debug = vi.spyOn(natsTrigger.log, 'debug').mockImplementation(() => undefined);
  await expect(natsTrigger.deregisterComponent()).resolves.toBeUndefined();
  expect(debug).toHaveBeenCalledWith('Error draining NATS connection (draining)');
});

const denied = (operation: string, subject: string) => ({
  type: 'error',
  data: 'PERMISSIONS_VIOLATION',
  permissionContext: { operation, subject },
});

test.each([
  ['with its context', denied('publish', 'drydock.container')],
  ['without a context', { type: 'error', data: 'PERMISSIONS_VIOLATION' }],
])('trigger should reject when the server denies the publish, %s', async (_, status) => {
  configure();
  vi.spyOn(natsTrigger.log, 'warn').mockImplementation(() => undefined);
  answerFlushWith(status);
  await expect(natsTrigger.trigger(container)).rejects.toThrow(
    'NATS server denied publishing to subject "drydock.container" (permissions violation)',
  );
});

test('trigger should recover once the permission is granted', async () => {
  configure();
  vi.spyOn(natsTrigger.log, 'warn').mockImplementation(() => undefined);
  answerFlushWith(denied('publish', 'drydock.container'));
  await expect(natsTrigger.trigger(container)).rejects.toThrow('permissions violation');
  connection.flush.mockResolvedValue(undefined);
  await expect(natsTrigger.trigger(container)).resolves.toBeUndefined();
  expect(connection.status).toHaveBeenCalledTimes(1);
});

test.each([
  ['another subject', denied('publish', 'other'), 'publish on other'],
  [
    'a subscription',
    denied('subscription', 'drydock.container'),
    'subscription on drydock.container',
  ],
])('trigger should only log a violation for %s', async (_, status, detail) => {
  configure();
  const warn = vi.spyOn(natsTrigger.log, 'warn').mockImplementation(() => undefined);
  answerFlushWith(status);
  await expect(natsTrigger.trigger(container)).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalledWith(`NATS server error (PERMISSIONS_VIOLATION: ${detail})`);
});

test('should log other status errors and ignore other status events', async () => {
  configure();
  const warn = vi.spyOn(natsTrigger.log, 'warn').mockImplementation(() => undefined);
  answerFlushWith({ type: 'disconnect', data: 'nats://a:4222' });
  await natsTrigger.trigger(container);
  answerFlushWith({ type: 'error', data: 'NATS_PROTOCOL_ERR' });
  await natsTrigger.trigger(container);
  expect(warn).toHaveBeenCalledExactlyOnceWith('NATS server error (NATS_PROTOCOL_ERR)');
});

test('should keep publishing when the status feed fails', async () => {
  configure();
  const debug = vi.spyOn(natsTrigger.log, 'debug').mockImplementation(() => undefined);
  connection.status.mockImplementation(() => {
    throw new Error('no status');
  });
  await expect(natsTrigger.trigger(container)).resolves.toBeUndefined();
  await new Promise((resolve) => setImmediate(resolve));
  expect(debug).toHaveBeenCalledWith('NATS status monitoring stopped (no status)');
});

test('should share one connection between concurrent first sends', async () => {
  configure();
  await Promise.all([natsTrigger.trigger(container), natsTrigger.trigger(container)]);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(connection.publish).toHaveBeenCalledTimes(2);
});

test('should connect again after a failed first attempt', async () => {
  configure();
  vi.mocked(connect).mockRejectedValueOnce(new Error('refused'));
  await expect(natsTrigger.trigger(container)).rejects.toThrow('refused');
  await expect(natsTrigger.trigger(container)).resolves.toBeUndefined();
  expect(connect).toHaveBeenCalledTimes(2);
});
