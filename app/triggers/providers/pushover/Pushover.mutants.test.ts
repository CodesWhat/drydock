const pushMock = vi.hoisted(() => ({
  constructed: [] as unknown[],
  sent: [] as unknown[],
  behavior: 'echo' as string,
  errorValue: undefined as unknown,
}));

vi.mock('pushover-notifications', () => ({
  default: class Push {
    onerror: ((error: unknown) => void) | undefined;
    constructor(options: unknown) {
      pushMock.constructed.push(options);
    }
    send(message: unknown, cb: (error: unknown, response: unknown) => void) {
      pushMock.sent.push(message);
      if (pushMock.behavior === 'echo') {
        cb(undefined, message);
      } else if (pushMock.behavior === 'callback-error') {
        cb(pushMock.errorValue, null);
      } else if (pushMock.behavior === 'onerror') {
        this.onerror?.(pushMock.errorValue);
      }
    }
  },
}));

import Pushover from './Pushover.js';

const baseConfiguration = {
  user: 'u'.repeat(12),
  token: 't'.repeat(12),
  priority: 0,
  sound: 'pushover',
  html: 0,
};

function validate(overrides: Record<string, unknown>) {
  return new Pushover().validateConfiguration({ ...baseConfiguration, ...overrides });
}

beforeEach(() => {
  pushMock.constructed.length = 0;
  pushMock.sent.length = 0;
  pushMock.behavior = 'echo';
  pushMock.errorValue = undefined;
});

describe('Pushover configuration schema', () => {
  test('rejects an empty sound string', () => {
    expect(() => validate({ sound: '' })).toThrow('"sound" is not allowed to be empty');
  });

  test('accepts the documented sounds and arbitrary non-empty sound names', () => {
    expect(validate({ sound: 'alien' }).sound).toBe('alien');
    expect(validate({ sound: 'vibrate' }).sound).toBe('vibrate');
    expect(validate({ sound: 'my-custom-sound' }).sound).toBe('my-custom-sound');
  });

  test.each([-2, -1, 0, 1])('accepts priority %i without retry or expire', (priority) => {
    expect(validate({ priority }).priority).toBe(priority);
  });

  test.each([-3, 3, 0.5])('rejects priority %s', (priority) => {
    expect(() => validate({ priority })).toThrow('"priority"');
  });

  test('accepts priority 2 with retry and expire', () => {
    expect(validate({ priority: 2, retry: 30, expire: 1 })).toMatchObject({
      priority: 2,
      retry: 30,
      expire: 1,
    });
  });

  test('retry must be an integer of at least 30', () => {
    expect(validate({ retry: 30 }).retry).toBe(30);
    expect(() => validate({ retry: 29 })).toThrow('"retry" must be greater than or equal to 30');
    expect(() => validate({ retry: 30.5 })).toThrow('"retry" must be an integer');
  });

  test('ttl must be a non-negative integer', () => {
    expect(validate({ ttl: 0 }).ttl).toBe(0);
    expect(validate({ ttl: 300 }).ttl).toBe(300);
    expect(() => validate({ ttl: -1 })).toThrow('"ttl" must be greater than or equal to 0');
    expect(() => validate({ ttl: 1.5 })).toThrow('"ttl" must be an integer');
  });

  test('expire must be an integer between 1 and 10800', () => {
    expect(validate({ expire: 1 }).expire).toBe(1);
    expect(validate({ expire: 10800 }).expire).toBe(10800);
    expect(() => validate({ expire: 0 })).toThrow('"expire" must be greater than or equal to 1');
    expect(() => validate({ expire: 10801 })).toThrow(
      '"expire" must be less than or equal to 10800',
    );
    expect(() => validate({ expire: 1.5 })).toThrow('"expire" must be an integer');
  });

  test('priority 2 without retry reports the retry message even when expire is set', () => {
    expect(() => validate({ priority: 2, expire: 100 })).toThrow(
      '"retry" is required when priority is 2',
    );
  });

  test('priority 2 with retry but without expire reports the expire message', () => {
    expect(() => validate({ priority: 2, retry: 60 })).toThrow(
      '"expire" is required when priority is 2',
    );
  });

  test('priority 2 without retry or expire reports the retry message first', () => {
    expect(() => validate({ priority: 2 })).toThrow('"retry" is required when priority is 2');
  });
});

describe('Pushover client wiring', () => {
  function pushover(overrides: Record<string, unknown> = {}) {
    const instance = new Pushover();
    instance.configuration = { ...baseConfiguration, ...overrides } as never;
    return instance;
  }

  test('constructs the client with exactly the configured user and token', async () => {
    await pushover().sendMessage({ title: 't', message: 'm' });
    expect(pushMock.constructed).toStrictEqual([
      { user: baseConfiguration.user, token: baseConfiguration.token },
    ]);
  });

  test('passes the configured device, sound and html through to the payload', async () => {
    await pushover({ device: 'phone', sound: 'siren', html: 1, priority: 1 }).sendMessage({
      title: 'Title',
      message: 'Body',
    });
    expect(pushMock.sent).toStrictEqual([
      {
        title: 'Title',
        message: 'Body',
        sound: 'siren',
        device: 'phone',
        priority: 1,
        html: 1,
      },
    ]);
  });

  test('omits ttl when it is 0 and retry/expire when priority is below 2', async () => {
    await pushover({ ttl: 0, retry: 60, expire: 600, priority: 1 }).sendMessage({
      title: 't',
      message: 'm',
    });
    const [sent] = pushMock.sent as Record<string, unknown>[];
    expect(sent).not.toHaveProperty('ttl');
    expect(sent).not.toHaveProperty('retry');
    expect(sent).not.toHaveProperty('expire');
  });

  test('does not leak the credentials into the payload', async () => {
    await pushover().sendMessage({ title: 't', message: 'm' });
    const serialized = JSON.stringify(pushMock.sent);
    expect(serialized).not.toContain(baseConfiguration.user);
    expect(serialized).not.toContain(baseConfiguration.token);
  });

  test('masks user and token in the configuration output', () => {
    const masked = pushover().maskConfiguration() as Record<string, unknown>;
    expect(masked.user).toBe('[REDACTED]');
    expect(masked.token).toBe('[REDACTED]');
  });
});

describe('Pushover error normalization', () => {
  function pushover() {
    const instance = new Pushover();
    instance.configuration = { ...baseConfiguration } as never;
    return instance;
  }

  test('an Error from the send callback is reported through Error.toString()', async () => {
    pushMock.behavior = 'callback-error';
    pushMock.errorValue = new Error('send failed');
    const rejection = await pushover()
      .sendMessage({ title: 't', message: 'm' })
      .catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toBe('Error: send failed');
  });

  test('an Error from onerror is reported through Error.toString()', async () => {
    pushMock.behavior = 'onerror';
    pushMock.errorValue = new TypeError('socket hang up');
    const rejection = await pushover()
      .sendMessage({ title: 't', message: 'm' })
      .catch((error: unknown) => error);
    expect((rejection as Error).message).toBe('TypeError: socket hang up');
  });

  test('a string from the send callback becomes the message verbatim', async () => {
    pushMock.behavior = 'callback-error';
    pushMock.errorValue = 'user key invalid';
    const rejection = await pushover()
      .sendMessage({ title: 't', message: 'm' })
      .catch((error: unknown) => error);
    expect((rejection as Error).message).toBe('user key invalid');
  });

  test('an undefined onerror payload becomes an empty message', async () => {
    pushMock.behavior = 'onerror';
    pushMock.errorValue = undefined;
    const rejection = await pushover()
      .sendMessage({ title: 't', message: 'm' })
      .catch((error: unknown) => error);
    expect((rejection as Error).message).toBe('');
  });

  test('an error whose toString throws becomes "Unknown error"', async () => {
    pushMock.behavior = 'callback-error';
    pushMock.errorValue = {
      toString() {
        throw new Error('boom');
      },
    };
    const rejection = await pushover()
      .sendMessage({ title: 't', message: 'm' })
      .catch((error: unknown) => error);
    expect((rejection as Error).message).toBe('Unknown error');
  });
});
