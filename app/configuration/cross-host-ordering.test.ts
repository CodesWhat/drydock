import * as configuration from './index.js';

afterEach(() => {
  delete configuration.ddEnvVars.DD_UPDATE_CROSS_HOST_ORDERING;
});

describe('DD_UPDATE_CROSS_HOST_ORDERING', () => {
  test('is off when unset', () => {
    expect(configuration.getCrossHostOrderingEnabled()).toBe(false);
  });

  test.each([
    ['true', true],
    ['TRUE', true],
    [' true ', true],
    ['false', false],
    ['', false],
    ['yes', false],
    ['1', false],
  ])('reads %j as %s', (value, expected) => {
    configuration.ddEnvVars.DD_UPDATE_CROSS_HOST_ORDERING = value;
    expect(configuration.getCrossHostOrderingEnabled()).toBe(expected);
  });
});
