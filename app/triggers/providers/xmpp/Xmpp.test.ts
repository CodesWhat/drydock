import { EventEmitter } from 'node:events';
import { client } from '@xmpp/client';
import joi from 'joi';
import Xmpp from './Xmpp.js';

vi.mock('@xmpp/client', () => ({
  client: vi.fn(),
  xml: vi.fn((name: string, attrs: object, ...children: unknown[]) => ({ name, attrs, children })),
}));

const container = {
  name: 'container1',
  updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
};
const required = {
  service: 'xmpp://xmpp.example:5222',
  user: 'drydock',
  password: 'secret',
  to: 'ops@example.com',
};

let xmppTrigger: Xmpp;
let session: EventEmitter & { start: any; stop: any; send: any };

function configure(overrides = {}) {
  xmppTrigger.configuration = xmppTrigger.validateConfiguration({ ...required, ...overrides });
}

type Stanza = { name: string; attrs: { id: string; to?: string } };

function reply(id: string, type: string, children: unknown[] = []) {
  setImmediate(() =>
    session.emit('stanza', {
      attrs: { id, type },
      getChild: (name: string) => (name === 'error' ? { children } : undefined),
    }),
  );
}

/** A server that answers neither the message nor the ping. */
function silentServer() {
  session.send.mockResolvedValue(undefined);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
  xmppTrigger = new Xmpp();
  session = Object.assign(new EventEmitter(), {
    start: vi.fn().mockImplementation(async () => {
      setImmediate(() => session.emit('online'));
    }),
    stop: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockImplementation(async (stanza: Stanza) => {
      if (stanza.name === 'iq') reply(stanza.attrs.id, 'result');
    }),
  });
  vi.mocked(client).mockReturnValue(session as never);
  vi.spyOn(xmppTrigger.log, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

test('validateConfiguration should apply defaults', () => {
  expect(xmppTrigger.validateConfiguration(required)).toMatchObject({
    ...required,
    timeout: 10000,
  });
});

test.each([{}, { ...required, service: 'http://x' }, { ...required, timeout: 0 }])(
  'validateConfiguration should reject %j',
  (configuration) => {
    expect(() => xmppTrigger.validateConfiguration(configuration)).toThrowError(
      joi.ValidationError,
    );
  },
);

test('maskConfiguration should mask the password', () => {
  configure();
  expect(xmppTrigger.maskConfiguration()).toMatchObject({
    user: 'drydock',
    password: '[REDACTED]',
    to: 'ops@example.com',
  });
});

test('trigger should send a chat message and close the session', async () => {
  configure({ domain: 'example.com' });
  await xmppTrigger.trigger(container);
  expect(client).toHaveBeenCalledWith({
    service: required.service,
    domain: 'example.com',
    username: 'drydock',
    password: 'secret',
  });
  expect(session.send).toHaveBeenCalledWith({
    name: 'message',
    attrs: { id: expect.any(String), type: 'chat', to: 'ops@example.com' },
    children: [
      {
        name: 'body',
        attrs: {},
        children: [
          'New tag found for container container1\n\nContainer container1 running with tag 1.0.0 can be updated to tag 2.0.0',
        ],
      },
    ],
  });
  expect(session.stop).toHaveBeenCalledTimes(1);
});

test('triggerBatch should send the batch title and body', async () => {
  configure();
  await xmppTrigger.triggerBatch([container, container]);
  const message = session.send.mock.calls[0][0];
  expect(message.children[0].children[0].startsWith('2 updates available\n\n')).toBe(true);
});

test('sendMessage should reject when sending fails and still close the session', async () => {
  configure();
  session.send.mockRejectedValue(new Error('send failed'));
  await expect(xmppTrigger.trigger(container)).rejects.toThrow('send failed');
  expect(session.stop).toHaveBeenCalledTimes(1);
});

test('sendMessage should ignore a failing stop', async () => {
  configure();
  session.stop.mockRejectedValue(new Error('already stopped'));
  await expect(xmppTrigger.trigger(container)).resolves.toBeUndefined();
});

test('sendMessage should reject on a session error event', async () => {
  configure();
  session.start.mockImplementation(async () => {
    setImmediate(() => session.emit('error', new Error('auth failed')));
  });
  await expect(xmppTrigger.trigger(container)).rejects.toThrow('auth failed');
  // @xmpp/reconnect would otherwise keep logging in every second.
  expect(session.stop).toHaveBeenCalledTimes(1);
});

test('sendMessage should reject when the session fails to start', async () => {
  configure();
  session.start.mockRejectedValue(new Error('connect refused'));
  await expect(xmppTrigger.trigger(container)).rejects.toThrow('connect refused');
  expect(session.stop).toHaveBeenCalledTimes(1);
});

test('sendMessage should not send when the session comes online after it already failed', async () => {
  configure();
  session.start.mockImplementation(async () => {
    setImmediate(() => session.emit('error', new Error('stream reset')));
  });
  await expect(xmppTrigger.trigger(container)).rejects.toThrow('stream reset');
  session.emit('online');
  await new Promise((resolve) => setImmediate(resolve));
  expect(session.send).not.toHaveBeenCalled();
});

test('sendMessage should ignore events after it settled', async () => {
  configure();
  session.start.mockImplementation(async () => {
    setImmediate(() => {
      session.emit('error', new Error('first'));
      session.emit('error', new Error('second'));
    });
  });
  await expect(xmppTrigger.trigger(container)).rejects.toThrow('first');
});

test('sendMessage should time out and stop the session', async () => {
  vi.useFakeTimers();
  configure({ timeout: 50 });
  session.start.mockReturnValue(new Promise(() => undefined));
  const result = xmppTrigger.trigger(container);
  const assertion = expect(result).rejects.toThrow('XMPP session timed out after 50ms');
  await vi.advanceTimersByTimeAsync(50);
  await assertion;
  expect(session.stop).toHaveBeenCalledTimes(1);
});

test('should ping its own server after the message and settle on the reply', async () => {
  configure({ domain: 'example.com' });
  await xmppTrigger.trigger(container);
  expect(session.send).toHaveBeenLastCalledWith({
    name: 'iq',
    attrs: { id: expect.any(String), type: 'get', to: 'example.com' },
    children: [{ name: 'ping', attrs: { xmlns: 'urn:xmpp:ping' }, children: [] }],
  });
  expect(session.stop).toHaveBeenCalledTimes(1);
});

test('should ping the domain of the session address', async () => {
  configure({ domain: 'configured.example' });
  session.start.mockImplementation(async () => {
    setImmediate(() => session.emit('online', { domain: 'session.example' }));
  });
  await xmppTrigger.trigger(container);
  expect(session.send.mock.calls[1][0].attrs.to).toBe('session.example');
});

test('should treat an error reply to the ping as a reply', async () => {
  configure();
  session.send.mockImplementation(async (stanza: Stanza) => {
    if (stanza.name === 'iq') reply(stanza.attrs.id, 'error');
  });
  await expect(xmppTrigger.trigger(container)).resolves.toBeUndefined();
});

test.each([
  [['\n', { name: 'text' }, { name: 'remote-server-not-found' }], 'remote-server-not-found'],
  [[], 'unknown error'],
])('should reject when the message bounces', async (children, condition) => {
  configure();
  session.send.mockImplementation(async (stanza: Stanza) => {
    if (stanza.name === 'message') reply(stanza.attrs.id, 'error', children);
  });
  await expect(xmppTrigger.trigger(container)).rejects.toThrow(
    `XMPP message to ops@example.com was not delivered (${condition})`,
  );
  expect(session.stop).toHaveBeenCalledTimes(1);
});

test('should not ping when the bounce arrives before the send resolves', async () => {
  configure();
  session.send.mockImplementation(async (stanza: Stanza) => {
    reply(stanza.attrs.id, 'error');
    await new Promise((resolve) => setImmediate(resolve));
  });
  await expect(xmppTrigger.trigger(container)).rejects.toThrow('was not delivered');
  await new Promise((resolve) => setImmediate(resolve));
  expect(session.send).toHaveBeenCalledTimes(1);
});

test('should ignore stanzas that answer something else', async () => {
  vi.useFakeTimers();
  configure();
  silentServer();
  session.start.mockImplementation(async () => {
    session.emit('online');
  });
  const result = xmppTrigger.trigger(container);
  session.emit('stanza', { attrs: { id: 'other', type: 'error' } });
  await vi.advanceTimersByTimeAsync(3_000);
  await expect(result).resolves.toBeUndefined();
});

test('should resolve a few seconds after sending when nothing answers', async () => {
  vi.useFakeTimers();
  configure({ timeout: 50 });
  silentServer();
  session.start.mockImplementation(async () => {
    session.emit('online');
  });
  let settled = false;
  const result = xmppTrigger.trigger(container).then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(2_999);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await result;
  expect(session.stop).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test('should resolve when the ping cannot be sent', async () => {
  configure();
  session.send.mockImplementation(async (stanza: Stanza) => {
    if (stanza.name === 'iq') throw new Error('socket closed');
  });
  await expect(xmppTrigger.trigger(container)).resolves.toBeUndefined();
  expect(session.stop).toHaveBeenCalledTimes(1);
});

test('should resolve when the session errors after the message was sent', async () => {
  configure();
  session.send.mockImplementation(async (stanza: Stanza) => {
    if (stanza.name === 'iq') setImmediate(() => session.emit('error', new Error('stream reset')));
  });
  await expect(xmppTrigger.trigger(container)).resolves.toBeUndefined();
  expect(session.stop).toHaveBeenCalledTimes(1);
});

test('should not send again when the session reconnects while waiting', async () => {
  configure();
  session.send.mockImplementation(async (stanza: Stanza) => {
    if (stanza.name === 'iq') {
      setImmediate(() => {
        session.emit('online');
        reply(stanza.attrs.id, 'result');
      });
    }
  });
  await xmppTrigger.trigger(container);
  expect(session.send).toHaveBeenCalledTimes(2);
});

function failAfterSend(error: Error) {
  session.send.mockImplementation(async (stanza: Stanza) => {
    if (stanza.name === 'iq') setImmediate(() => session.emit('error', error));
  });
}

test.each(['policy-violation', 'not-well-formed', 'invalid-from'])(
  'should reject when the server closes the stream with %s after the send',
  async (condition) => {
    configure();
    failAfterSend(Object.assign(new Error(condition), { condition }));
    await expect(xmppTrigger.trigger(container)).rejects.toThrow(condition);
    expect(session.stop).toHaveBeenCalledTimes(1);
  },
);

test('should resolve on a stream error that does not reject the message', async () => {
  configure();
  failAfterSend(Object.assign(new Error('system-shutdown'), { condition: 'system-shutdown' }));
  await expect(xmppTrigger.trigger(container)).resolves.toBeUndefined();
});
