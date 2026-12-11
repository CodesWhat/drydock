import { updateComposeServiceImageInText } from './ComposeFileParser.js';

describe('updateComposeServiceImageInText explicit-key services', () => {
  test('rewrites the image of a service declared with ? syntax', () => {
    const text = 'services:\n  ? web\n  : image: nginx:1.0\n';
    expect(updateComposeServiceImageInText(text, 'web', 'nginx:2.0')).toBe(
      'services:\n  ? web\n  : image: nginx:2.0\n',
    );
  });

  test('indents an inserted image from whitespace only when the first child key is explicit', () => {
    const text = 'services:\n  web:\n    ? cpu\n    : 1\n';
    expect(updateComposeServiceImageInText(text, 'web', 'nginx:2.0')).toBe(
      'services:\n  web:\n    image: nginx:2.0\n    ? cpu\n    : 1\n',
    );
  });

  test('refuses to insert an image into an explicit-key service without one', () => {
    const text = 'services:\n  ? web\n  : cpu: 1\n';
    expect(() => updateComposeServiceImageInText(text, 'web', 'nginx:2.0')).toThrow(/explicit-key/);
  });
});
