import { redactTriggerConfigurationInfrastructureDetails as redact } from './trigger-config-redaction.js';

const REDACTED = '[REDACTED]';

const INFRASTRUCTURE_KEYS = [
  'host',
  'hostname',
  'url',
  'proxy',
  'repository',
  'project',
  'variables',
  'urls',
  'webhook',
  'webhookurl',
  'channel',
  'channelid',
  'roomid',
  'apikey',
  'token',
  'bearer',
  'password',
  'username',
  'user',
  'botusername',
  'cmd',
];

describe('trigger config redaction mutants', () => {
  describe('which keys are infrastructure', () => {
    test.each(INFRASTRUCTURE_KEYS)('redacts a string value under %s', (key) => {
      expect(redact({ [key]: 'value' })).toStrictEqual({ [key]: REDACTED });
    });

    test.each(INFRASTRUCTURE_KEYS)(
      'matches %s case-insensitively and keeps the key spelling',
      (key) => {
        const spelled = key.toUpperCase();
        expect(redact({ [spelled]: 'value' })).toStrictEqual({ [spelled]: REDACTED });
      },
    );

    test.each(['threshold', 'mode', 'title', 'hosts', 'users', 'tokens', 'name'])(
      'leaves %s alone',
      (key) => {
        expect(redact({ [key]: 'value' })).toStrictEqual({ [key]: 'value' });
      },
    );
  });

  describe('value shapes under an infrastructure key', () => {
    test('empty and nullish values pass through unchanged', () => {
      expect(redact({ host: '' })).toStrictEqual({ host: '' });
      expect(redact({ host: null })).toStrictEqual({ host: null });
      expect(redact({ host: undefined })).toStrictEqual({ host: undefined });
    });

    test('numbers and bigints are redacted, including zero', () => {
      expect(redact({ host: 8080 })).toStrictEqual({ host: REDACTED });
      expect(redact({ host: 0 })).toStrictEqual({ host: REDACTED });
      expect(redact({ host: 10n })).toStrictEqual({ host: REDACTED });
    });

    test('booleans and objects are redacted', () => {
      expect(redact({ host: true })).toStrictEqual({ host: REDACTED });
      expect(redact({ host: false })).toStrictEqual({ host: REDACTED });
      expect(redact({ variables: { A: 'secret', B: { C: 'deep' } } })).toStrictEqual({
        variables: REDACTED,
      });
    });

    test('arrays are redacted element by element, keeping empties and nulls', () => {
      expect(redact({ urls: ['https://a.example', '', null, 5, true, { k: 'v' }] })).toStrictEqual({
        urls: [REDACTED, '', null, REDACTED, REDACTED, REDACTED],
      });
      expect(redact({ urls: [['https://a.example', '']] })).toStrictEqual({
        urls: [[REDACTED, '']],
      });
    });
  });

  describe('traversal', () => {
    test('recurses through nested objects and arrays of objects', () => {
      expect(
        redact({
          slack: { token: 'xoxb', mode: 'simple', nested: { url: 'https://hook.example' } },
          list: [{ password: 'pw', keep: 'x' }, 'plain'],
        }),
      ).toStrictEqual({
        slack: { token: REDACTED, mode: 'simple', nested: { url: REDACTED } },
        list: [{ password: REDACTED, keep: 'x' }, 'plain'],
      });
    });

    test('non-object configurations are returned as is', () => {
      expect(redact('text')).toBe('text');
      expect(redact(5)).toBe(5);
      expect(redact(null)).toBeNull();
      expect(redact(undefined)).toBeUndefined();
    });

    test('does not mutate its input', () => {
      const input = { host: 'h', nested: { user: 'u' }, urls: ['a'] };
      redact(input);
      expect(input).toStrictEqual({ host: 'h', nested: { user: 'u' }, urls: ['a'] });
    });

    test('a top-level array is mapped', () => {
      expect(redact([{ host: 'h' }, { mode: 'm' }])).toStrictEqual([
        { host: REDACTED },
        { mode: 'm' },
      ]);
    });
  });
});
