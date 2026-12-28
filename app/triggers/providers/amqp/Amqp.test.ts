import amqp from 'amqplib';
import joi from 'joi';
import Amqp from './Amqp.js';

vi.mock('amqplib', () => ({ default: { connect: vi.fn() } }));

const container = {
  name: 'container1',
  updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
};
const url = 'amqp://user:pass@rabbit:5672';

let amqpTrigger: Amqp;
let channel: { assertExchange: any; publish: any; close: any; on: any };
let connection: { on: any; createChannel: any; createConfirmChannel: any; close: any };
let handlers: Record<string, (...args: any[]) => void>;
let channelHandlers: Record<string, (...args: any[]) => void>;

function configure(overrides = {}) {
  amqpTrigger.configuration = amqpTrigger.validateConfiguration({ url, ...overrides });
}

function publishedPayload(call = 0) {
  return JSON.parse((channel.publish.mock.calls[call][2] as Buffer).toString());
}

beforeEach(() => {
  vi.resetAllMocks();
  amqpTrigger = new Amqp();
  handlers = {};
  channelHandlers = {};
  channel = {
    on: vi.fn((event: string, handler: (...args: any[]) => void) => {
      channelHandlers[event] = handler;
    }),
    assertExchange: vi.fn().mockResolvedValue(undefined),
    publish: vi.fn((...args: any[]) => {
      const confirm = args[4];
      if (confirm) queueMicrotask(() => confirm(null));
      return true;
    }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  connection = {
    on: vi.fn((event: string, handler: (...args: any[]) => void) => {
      handlers[event] = handler;
    }),
    createChannel: vi.fn().mockResolvedValue(channel),
    createConfirmChannel: vi.fn().mockResolvedValue(channel),
    close: vi.fn().mockResolvedValue(undefined),
  };
  vi.mocked(amqp.connect).mockResolvedValue(connection as never);
});

test('validateConfiguration should apply defaults', () => {
  expect(amqpTrigger.validateConfiguration({ url })).toMatchObject({
    url,
    exchange: '',
    routingkey: 'drydock-container',
    exchangetype: 'topic',
    persistent: true,
    disabletitle: false,
  });
});

test.each([{}, { url: 'http://x' }, { url, exchangetype: 'bogus' }])(
  'validateConfiguration should reject %j',
  (configuration) => {
    expect(() => amqpTrigger.validateConfiguration(configuration)).toThrowError(
      joi.ValidationError,
    );
  },
);

test('maskConfiguration should mask the url credentials', () => {
  configure();
  expect(amqpTrigger.maskConfiguration()).toMatchObject({ url: '[REDACTED]' });
});

test('trigger should publish a simple payload to the default exchange', async () => {
  configure();
  await expect(amqpTrigger.trigger(container)).resolves.toBe(true);
  expect(amqp.connect).toHaveBeenCalledWith(url, { timeout: 10_000 });
  expect(channel.assertExchange).not.toHaveBeenCalled();
  expect(channel.publish).toHaveBeenCalledWith(
    '',
    'drydock-container',
    expect.any(Buffer),
    {
      persistent: true,
      contentType: 'application/json',
      mandatory: true,
      messageId: expect.any(String),
    },
    expect.any(Function),
  );
  expect(publishedPayload()).toEqual({
    title: 'New tag found for container container1',
    message: 'Container container1 running with tag 1.0.0 can be updated to tag 2.0.0',
    mode: 'simple',
    container,
  });
});

test('trigger should drop the title when disabled', async () => {
  configure({ disabletitle: true });
  await amqpTrigger.trigger(container);
  expect(publishedPayload().title).toBe('');
});

test('triggerBatch should publish a batch payload with the event kind', async () => {
  configure();
  await amqpTrigger.triggerBatch([container, container], { eventKind: 'security-alert-digest' });
  expect(publishedPayload()).toMatchObject({
    mode: 'batch',
    eventKind: 'security-alert-digest',
    count: 2,
    containers: [container, container],
  });
});

test('triggerBatch should drop the title when disabled', async () => {
  configure({ disabletitle: true });
  await amqpTrigger.triggerBatch([container]);
  expect(publishedPayload().title).toBe('');
});

test('should assert the configured exchange once and reuse the channel', async () => {
  configure({ exchange: 'drydock', exchangetype: 'fanout', routingkey: 'rk', persistent: false });
  await amqpTrigger.trigger(container);
  await amqpTrigger.trigger(container);
  expect(amqp.connect).toHaveBeenCalledTimes(1);
  expect(channel.assertExchange).toHaveBeenCalledTimes(1);
  expect(channel.assertExchange).toHaveBeenCalledWith('drydock', 'fanout', { durable: true });
  expect(channel.publish).toHaveBeenLastCalledWith(
    'drydock',
    'rk',
    expect.any(Buffer),
    { persistent: false, contentType: 'application/json' },
    expect.any(Function),
  );
});

test('should log connection errors and reconnect after the connection closes', async () => {
  configure();
  const warn = vi.spyOn(amqpTrigger.log, 'warn').mockImplementation(() => undefined);
  await amqpTrigger.trigger(container);
  handlers.error(new Error('reset'));
  expect(warn).toHaveBeenCalledWith('AMQP connection error (reset)');
  handlers.close();
  await amqpTrigger.trigger(container);
  expect(amqp.connect).toHaveBeenCalledTimes(2);
});

test('should listen for channel errors before asserting the exchange, so a broker close cannot crash the process', async () => {
  configure({ exchange: 'drydock' });
  channel.assertExchange.mockImplementation(async () => {
    expect(channelHandlers.error).toBeTypeOf('function');
    expect(channelHandlers.close).toBeTypeOf('function');
  });
  const warn = vi.spyOn(amqpTrigger.log, 'warn').mockImplementation(() => undefined);
  await amqpTrigger.trigger(container);
  channelHandlers.error(new Error('PRECONDITION_FAILED'));
  expect(warn).toHaveBeenCalledWith('AMQP channel error (PRECONDITION_FAILED)');
});

test('should open a fresh channel after the broker closes the current one', async () => {
  configure();
  await amqpTrigger.trigger(container);
  channelHandlers.close();
  await amqpTrigger.trigger(container);
  expect(amqp.connect).toHaveBeenCalledTimes(1);
  expect(connection.createConfirmChannel).toHaveBeenCalledTimes(2);
});

test('should ignore a close from a channel that was already replaced', async () => {
  configure();
  await amqpTrigger.trigger(container);
  const staleClose = channelHandlers.close;
  connection.createConfirmChannel.mockResolvedValueOnce({ ...channel });
  (amqpTrigger as any).channel = undefined;
  await amqpTrigger.trigger(container);
  staleClose();
  await amqpTrigger.trigger(container);
  expect(connection.createConfirmChannel).toHaveBeenCalledTimes(2);
});

test('should share one connection and channel between concurrent first triggers', async () => {
  configure({ exchange: 'drydock' });
  await Promise.all([amqpTrigger.trigger(container), amqpTrigger.trigger(container)]);
  expect(amqp.connect).toHaveBeenCalledTimes(1);
  expect(connection.createConfirmChannel).toHaveBeenCalledTimes(1);
  expect(channel.assertExchange).toHaveBeenCalledTimes(1);
  expect(channel.publish).toHaveBeenCalledTimes(2);
});

test('should retry the connection after a failed first attempt', async () => {
  configure();
  vi.mocked(amqp.connect).mockRejectedValueOnce(new Error('refused'));
  await expect(amqpTrigger.trigger(container)).rejects.toThrow('refused');
  await expect(amqpTrigger.trigger(container)).resolves.toBe(true);
  expect(amqp.connect).toHaveBeenCalledTimes(2);
});

test('should reuse an existing connection when only the channel is missing', async () => {
  configure();
  await amqpTrigger.trigger(container);
  (amqpTrigger as any).channel = undefined;
  await amqpTrigger.trigger(container);
  expect(amqp.connect).toHaveBeenCalledTimes(1);
  expect(connection.createConfirmChannel).toHaveBeenCalledTimes(2);
});

test('trigger should propagate connection failures', async () => {
  configure();
  vi.mocked(amqp.connect).mockRejectedValue(new Error('refused'));
  await expect(amqpTrigger.trigger(container)).rejects.toThrow('refused');
});

test('deregisterComponent should close the channel and connection', async () => {
  configure();
  await amqpTrigger.trigger(container);
  await amqpTrigger.deregisterComponent();
  expect(channel.close).toHaveBeenCalledTimes(1);
  expect(connection.close).toHaveBeenCalledTimes(1);
});

test('deregisterComponent should do nothing when never connected', async () => {
  configure();
  await expect(amqpTrigger.deregisterComponent()).resolves.toBeUndefined();
  expect(connection.close).not.toHaveBeenCalled();
});

test('deregisterComponent should swallow close errors', async () => {
  configure();
  await amqpTrigger.trigger(container);
  channel.close.mockRejectedValue(new Error('already closed'));
  const debug = vi.spyOn(amqpTrigger.log, 'debug').mockImplementation(() => undefined);
  await expect(amqpTrigger.deregisterComponent()).resolves.toBeUndefined();
  expect(debug).toHaveBeenCalledWith('Error closing AMQP connection (already closed)');
});

/** A publish whose confirm is held back until the test calls it. */
function holdConfirms() {
  const confirms: ((error: Error | null) => void)[] = [];
  channel.publish.mockImplementation((...args: any[]) => {
    confirms.push(args[4]);
    return true;
  });
  return confirms;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('trigger should reject when the broker nacks the message', async () => {
  configure();
  const confirms = holdConfirms();
  const result = amqpTrigger.trigger(container);
  await tick();
  confirms[0](new Error('message nacked'));
  await expect(result).rejects.toThrow('message nacked');
});

test('trigger should reject when the broker never confirms', async () => {
  vi.useFakeTimers();
  try {
    configure();
    holdConfirms();
    const assertion = expect(amqpTrigger.trigger(container)).rejects.toThrow(
      'AMQP broker did not confirm the message within 10000ms',
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test('trigger should reject when publishing throws', async () => {
  configure();
  channel.publish.mockImplementation(() => {
    throw new Error('Channel closed');
  });
  await expect(amqpTrigger.trigger(container)).rejects.toThrow('Channel closed');
});

test('trigger should reject only the message the broker returned as unroutable', async () => {
  configure();
  const confirms = holdConfirms();
  const first = amqpTrigger.trigger(container);
  const second = amqpTrigger.trigger(container);
  await tick();
  channelHandlers.return({ properties: { messageId: channel.publish.mock.calls[1][3].messageId } });
  channelHandlers.return({ properties: { messageId: 'someone-else' } });
  confirms[0](null);
  confirms[1](null);
  await expect(first).resolves.toBe(true);
  await expect(second).rejects.toThrow(
    'AMQP message was returned as unroutable: check that queue "drydock-container" exists',
  );
});

test('trigger should not require routing on a named exchange', async () => {
  configure({ exchange: 'drydock' });
  await expect(amqpTrigger.trigger(container)).resolves.toBe(true);
  expect(channel.publish.mock.calls[0][3]).not.toHaveProperty('mandatory');
});

test.each([503, 540])(
  'should publish without confirms, with one warning, when the broker refuses them (%i)',
  async (code) => {
    configure();
    const warn = vi.spyOn(amqpTrigger.log, 'warn').mockImplementation(() => undefined);
    connection.createConfirmChannel.mockRejectedValue(
      Object.assign(new Error('confirm.select refused'), { code }),
    );
    connection.close.mockRejectedValue(new Error('already closed'));

    await expect(amqpTrigger.trigger(container)).resolves.toBe(true);
    channelHandlers.close();
    await expect(amqpTrigger.trigger(container)).resolves.toBe(true);

    expect(connection.createConfirmChannel).toHaveBeenCalledTimes(1);
    expect(connection.createChannel).toHaveBeenCalledTimes(2);
    expect(channel.publish).toHaveBeenLastCalledWith('', 'drydock-container', expect.any(Buffer), {
      persistent: true,
      contentType: 'application/json',
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'AMQP broker refused publisher confirms (confirm.select refused); publishing without them, so undelivered messages are not detected',
    );
  },
);

test('should read the refusal code from the connection error when the broker drops the connection', async () => {
  configure();
  vi.spyOn(amqpTrigger.log, 'warn').mockImplementation(() => undefined);
  connection.createConfirmChannel.mockImplementation(async () => {
    handlers.error(Object.assign(new Error('NOT_IMPLEMENTED'), { code: 540 }));
    handlers.close();
    throw new Error('Channel ended, no reply will be forthcoming');
  });
  await expect(amqpTrigger.trigger(container)).resolves.toBe(true);
  expect(amqp.connect).toHaveBeenCalledTimes(2);
  expect(connection.createChannel).toHaveBeenCalledTimes(1);
});

test('should not give up on confirms after an ordinary failure to open the channel', async () => {
  configure();
  connection.createConfirmChannel.mockRejectedValueOnce(new Error('socket closed'));
  await expect(amqpTrigger.trigger(container)).rejects.toThrow('socket closed');
  await expect(amqpTrigger.trigger(container)).resolves.toBe(true);
  expect(connection.createChannel).not.toHaveBeenCalled();
});

test('should ignore a close from a connection that was already replaced', async () => {
  configure();
  await amqpTrigger.trigger(container);
  const staleClose = handlers.close;
  (amqpTrigger as any).connection = undefined;
  (amqpTrigger as any).channel = undefined;
  vi.mocked(amqp.connect).mockResolvedValue({ ...connection, on: vi.fn() } as never);
  await amqpTrigger.trigger(container);
  staleClose();
  await amqpTrigger.trigger(container);
  expect(amqp.connect).toHaveBeenCalledTimes(2);
});

const never = () => new Promise<never>(() => undefined);

describe('a broker that stops answering during setup', () => {
  let destroy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    destroy = vi.fn();
    Object.assign(connection, { connection: { stream: { destroy } } });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    ['confirm channel', () => connection.createConfirmChannel.mockImplementationOnce(never)],
    ['exchange assert', () => channel.assertExchange.mockImplementationOnce(never)],
  ])('should time out on the %s, drop the connection and reconnect', async (_, stall) => {
    configure({ exchange: 'drydock' });
    stall();
    const assertion = expect(amqpTrigger.trigger(container)).rejects.toThrow(
      'AMQP broker did not answer channel setup within 10000ms',
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;

    expect(destroy).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
    await expect(amqpTrigger.trigger(container)).resolves.toBe(true);
    expect(amqp.connect).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('should time out on the plain channel of a broker that refuses confirms', async () => {
    configure();
    vi.spyOn(amqpTrigger.log, 'warn').mockImplementation(() => undefined);
    connection.createConfirmChannel.mockRejectedValueOnce(
      Object.assign(new Error('refused'), { code: 540 }),
    );
    connection.close.mockImplementationOnce(never);
    connection.createChannel.mockImplementationOnce(never);
    const assertion = expect(amqpTrigger.trigger(container)).rejects.toThrow(
      'AMQP broker did not answer channel setup within 10000ms',
    );
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;

    await expect(amqpTrigger.trigger(container)).resolves.toBe(true);
    expect(connection.createConfirmChannel).toHaveBeenCalledTimes(2);
  });

  test('should cope with a connection that exposes no socket', async () => {
    configure();
    Object.assign(connection, { connection: undefined });
    connection.createConfirmChannel.mockImplementationOnce(never);
    const assertion = expect(amqpTrigger.trigger(container)).rejects.toThrow('did not answer');
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
  });
});

test('should try confirms again on a new connection after a refusal', async () => {
  configure();
  vi.spyOn(amqpTrigger.log, 'warn').mockImplementation(() => undefined);
  connection.createConfirmChannel.mockRejectedValueOnce(
    Object.assign(new Error('refused'), { code: 540 }),
  );
  await amqpTrigger.trigger(container);
  handlers.close();

  await amqpTrigger.trigger(container);

  expect(connection.createConfirmChannel).toHaveBeenCalledTimes(2);
  expect(channel.publish.mock.calls[1][3]).toMatchObject({ mandatory: true });
});
