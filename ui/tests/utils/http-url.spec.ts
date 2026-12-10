import { isHttpUrl } from '@/utils/http-url';

describe('isHttpUrl', () => {
  it.each([
    'http://example.com/notes',
    'https://example.com/notes',
    '  HTTPS://example.com/notes  ',
  ])('accepts %s', (value) => {
    expect(isHttpUrl(value)).toBe(true);
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,hi',
    'ftp://example.com/notes',
    'https://',
    'not a url',
    '',
  ])('rejects %s', (value) => {
    expect(isHttpUrl(value)).toBe(false);
  });

  it.each(['\u00a0https://example.com/notes', '\u2003https://example.com'])(
    'rejects Unicode whitespace the URL parser keeps (%j)',
    (value) => {
      expect(isHttpUrl(value)).toBe(false);
    },
  );

  it.each([undefined, null, 42, {}])('rejects the non-string %s', (value) => {
    expect(isHttpUrl(value)).toBe(false);
  });
});
