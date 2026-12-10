import { describe, expect, test } from 'vitest';
import Rocketchat from './Rocketchat.js';

function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    url: 'https://chat.example.test',
    user: { id: 'user-id-1' },
    auth: { token: 'auth-value-1' },
    channel: '#general',
    ...overrides,
  };
}

function validate(configuration: unknown) {
  return new Rocketchat().validateConfiguration(configuration as never) as Record<string, unknown>;
}

describe('Rocketchat configuration schema', () => {
  test('returns the full configuration with the disabletitle default of false', () => {
    expect(validate(baseConfig())).toMatchObject({
      url: 'https://chat.example.test',
      user: { id: 'user-id-1' },
      auth: { token: 'auth-value-1' },
      channel: '#general',
      disabletitle: false,
    });
  });

  test('accepts and keeps disabletitle set to true', () => {
    expect(validate(baseConfig({ disabletitle: true })).disabletitle).toBe(true);
  });

  test('strips one trailing slash from the url', () => {
    expect(validate(baseConfig({ url: 'https://chat.example.test/' })).url).toBe(
      'https://chat.example.test',
    );
  });

  test('accepts http and https urls only', () => {
    expect(() => validate(baseConfig({ url: 'http://chat.example.test' }))).not.toThrow();
    expect(() => validate(baseConfig({ url: 'ftp://chat.example.test' }))).toThrow();
    expect(() => validate(baseConfig({ url: 'chat.example.test' }))).toThrow();
  });

  test('trims the auth value and rejects a blank one', () => {
    expect(
      (validate(baseConfig({ auth: { token: '  padded  ' } })).auth as { token: string }).token,
    ).toBe('padded');
    expect(() => validate(baseConfig({ auth: { token: '   ' } }))).toThrow();
  });

  test('accepts the optional presentation fields and the parse.urls flag', () => {
    const result = validate(
      baseConfig({
        alias: 'drydock',
        avatar: 'https://img.example.test/a.png',
        emoji: ':ship:',
        parse: { urls: true },
      }),
    );
    expect(result).toMatchObject({
      alias: 'drydock',
      avatar: 'https://img.example.test/a.png',
      emoji: ':ship:',
      parse: { urls: true },
    });
  });

  test('rejects non-boolean parse.urls and unknown parse keys', () => {
    expect(() => validate(baseConfig({ parse: { urls: 'maybe' } }))).toThrow();
    expect(() => validate(baseConfig({ parse: { links: true } }))).toThrow();
  });

  test('rejects unknown top-level keys', () => {
    expect(() => validate(baseConfig({ surprise: true }))).toThrow();
  });

  test('requires the channel and a user id inside user', () => {
    expect(() => validate({ ...baseConfig(), channel: undefined })).toThrow();
    expect(() => validate(baseConfig({ user: {} }))).toThrow();
  });
});

describe('Rocketchat message body', () => {
  function bodyFor(configuration: Record<string, unknown>) {
    const rocketchat = new Rocketchat();
    rocketchat.configuration = baseConfig(configuration) as never;
    return rocketchat.buildMessageBody('hello');
  }

  test('carries only channel and text when nothing optional is configured', () => {
    const body = bodyFor({});
    expect(body).toStrictEqual({ channel: '#general', text: 'hello' });
    expect(Object.keys(body)).toEqual(['channel', 'text']);
  });

  test('adds each optional field only when it is set', () => {
    expect(Object.keys(bodyFor({ alias: 'drydock' }))).toEqual(['channel', 'text', 'alias']);
    expect(Object.keys(bodyFor({ avatar: 'https://img.example.test/a.png' }))).toEqual([
      'channel',
      'text',
      'avatar',
    ]);
    expect(Object.keys(bodyFor({ emoji: ':ship:' }))).toEqual(['channel', 'text', 'emoji']);
    expect(bodyFor({ parse: { urls: true } })).toStrictEqual({
      channel: '#general',
      text: 'hello',
      parseUrls: true,
    });
  });

  test('empty optional strings and parse.urls false add nothing', () => {
    expect(bodyFor({ alias: '', avatar: '', emoji: '', parse: { urls: false } })).toStrictEqual({
      channel: '#general',
      text: 'hello',
    });
    expect(bodyFor({ parse: {} })).toStrictEqual({ channel: '#general', text: 'hello' });
  });
});

describe('Rocketchat masking', () => {
  test('masks the user id and auth value and keeps everything else', () => {
    const rocketchat = new Rocketchat();
    rocketchat.configuration = baseConfig() as never;
    expect(rocketchat.maskConfiguration()).toStrictEqual({
      url: 'https://chat.example.test',
      user: { id: '[REDACTED]' },
      auth: { token: '[REDACTED]' },
      channel: '#general',
    });
  });
});

describe('Rocketchat required credentials', () => {
  test.each([
    [
      'user',
      { url: 'https://chat.example.test', auth: { token: ['a', 'b'].join('') }, channel: '#g' },
    ],
    [
      'auth',
      { url: 'https://chat.example.test', user: { id: ['u', '1'].join('') }, channel: '#g' },
    ],
  ])('rejects a configuration with no %s block', (_missing, config) => {
    expect(() => new Rocketchat().validateConfiguration(config)).toThrow();
  });
});
