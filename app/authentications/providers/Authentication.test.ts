import Authentication from './Authentication.js';

describe('Authentication Base Class', () => {
  let authentication;

  beforeEach(async () => {
    authentication = new Authentication();
    await authentication.register('authentication', 'test', 'test-auth', {
      key: 'value',
    });
  });

  test('should create instance with default values', async () => {
    expect(authentication).toBeDefined();
    expect(authentication.kind).toBe('authentication');
    expect(authentication.type).toBe('test');
    expect(authentication.name).toBe('test-auth');
    expect(authentication.configuration).toEqual({ key: 'value' });
  });

  test('should get id correctly', async () => {
    expect(authentication.getId()).toBe('test.test-auth');
  });

  test('should throw error when getAuthenticator is called on base class', async () => {
    expect(() => authentication.getAuthenticator()).toThrow('getAuthenticator must be implemented');
  });

  test('should throw error when getStrategyDescription is called on base class', async () => {
    expect(() => authentication.getStrategyDescription()).toThrow(
      'getStrategyDescription must be implemented',
    );
  });

  test('init runs and awaits the provider initAuthentication hook', async () => {
    let finished = false;
    class SlowAuthentication extends Authentication {
      async initAuthentication() {
        await Promise.resolve();
        finished = true;
      }
    }
    const slow = new SlowAuthentication();

    await slow.init();

    expect(finished).toBe(true);
  });
});
