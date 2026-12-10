import Custom from './Custom.js';

function customWith(url: unknown) {
  const custom = new Custom();
  custom.configuration = { url } as never;
  return custom;
}

describe('Custom registry match mutant coverage', () => {
  test('matches the same host and port', () => {
    expect(
      customWith('http://reg.example.test:5000').match({
        registry: { url: 'reg.example.test:5000' },
      }),
    ).toBe(true);
  });

  test('does not match a different port or host', () => {
    const custom = customWith('http://reg.example.test:5000');
    expect(custom.match({ registry: { url: 'reg.example.test:5001' } })).toBe(false);
    expect(custom.match({ registry: { url: 'other.example.test:5000' } })).toBe(false);
  });

  test('does not match when no configuration is set', () => {
    const custom = new Custom();
    custom.configuration = undefined as never;
    expect(custom.match({ registry: { url: 'undefined' } })).toBe(false);
  });

  test('does not match when the configured url is missing, even if the image url spells "undefined"', () => {
    expect(customWith(undefined).match({ registry: { url: 'undefined' } })).toBe(false);
  });

  test('does not match when the configured url is not a string', () => {
    expect(customWith(123).match({ registry: { url: '123' } })).toBe(false);
  });

  test('does not match when the image has no registry or url', () => {
    const custom = customWith('http://undefined');
    expect(custom.match({})).toBe(false);
    expect(custom.match(undefined)).toBe(false);
    expect(custom.match({ registry: {} })).toBe(false);
    expect(custom.match({ registry: { url: undefined } })).toBe(false);
  });

  test('does not match when the image url is not a string', () => {
    expect(customWith('http://123').match({ registry: { url: 123 } })).toBe(false);
  });

  test('does not match two empty urls', () => {
    expect(customWith('').match({ registry: { url: '' } })).toBe(false);
  });

  test('does not match a configured empty url against a real image url', () => {
    expect(customWith('').match({ registry: { url: 'reg.example.test' } })).toBe(false);
  });
});
