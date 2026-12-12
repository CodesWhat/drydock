import Codeberg from './Codeberg.js';

const validAuth = Buffer.from('user:secret', 'utf-8').toString('base64');

describe('Codeberg configuration schema', () => {
  const codeberg = new Codeberg();

  test('accepts an empty auth value', () => {
    expect(codeberg.validateConfiguration({ auth: '' })).toStrictEqual({ auth: '' });
  });

  test('accepts a base64 auth value and rejects anything else', () => {
    expect(codeberg.validateConfiguration({ auth: validAuth })).toStrictEqual({ auth: validAuth });
    expect(() => codeberg.validateConfiguration({ auth: '!!not base64!!' })).toThrow();
  });

  test('requires login and password together', () => {
    expect(() => codeberg.validateConfiguration({ login: 'user' })).toThrow();
    expect(() => codeberg.validateConfiguration({ password: 'secret' })).toThrow();
  });

  test('rejects an auth value combined with login and password', () => {
    expect(() =>
      codeberg.validateConfiguration({ login: 'user', password: 'secret', auth: validAuth }),
    ).toThrow();
  });
});

describe('Codeberg init', () => {
  test('keeps an object configuration and only sets the url', () => {
    const codeberg = new Codeberg();
    codeberg.configuration = { login: 'user', password: 'secret' };

    codeberg.init();

    expect(codeberg.configuration).toStrictEqual({
      login: 'user',
      password: 'secret',
      url: 'https://codeberg.org',
    });
  });
});
