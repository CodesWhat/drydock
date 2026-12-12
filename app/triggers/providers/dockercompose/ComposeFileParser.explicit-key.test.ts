import yaml from 'yaml';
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

  test('refuses an explicit-key service whose ? indicator sits alone on its line', () => {
    const text = 'services:\n  ?\n    web\n  : cpu: 1\n';
    expect(() => updateComposeServiceImageInText(text, 'web', 'nginx:2.0')).toThrow(
      /Unable to insert compose image for explicit-key service web/,
    );
  });

  test('refuses an own-line ? service with a null value', () => {
    const text = 'services:\n  ?\n    web\n  :\n  other:\n    image: a\n';
    expect(() => updateComposeServiceImageInText(text, 'web', 'nginx:2.0')).toThrow(/explicit-key/);
  });

  test('indents an inserted image from the own-line ? of the first child key', () => {
    const text = 'services:\n  web:\n    ?\n      cpu\n    : 1\n';
    const updated = updateComposeServiceImageInText(text, 'web', 'nginx:2.0');
    expect(updated).toBe('services:\n  web:\n    image: nginx:2.0\n    ?\n      cpu\n    : 1\n');
    expect(yaml.parse(updated).services.web).toEqual({ image: 'nginx:2.0', cpu: 1 });
  });

  test('inserts into a service whose first child key has an anchor', () => {
    const text = 'services:\n  web:\n    &k cpu: 1\n';
    const updated = updateComposeServiceImageInText(text, 'web', 'nginx:2.0');
    expect(yaml.parse(updated).services.web).toEqual({ image: 'nginx:2.0', cpu: 1 });
  });

  test('inserts after a sibling with an empty explicit key', () => {
    const text = 'services:\n  ?\n  : x\n  web:\n    cpu: 1\n';
    const updated = updateComposeServiceImageInText(text, 'web', 'nginx:2.0');
    expect(updated).toBe('services:\n  ?\n  : x\n  web:\n    image: nginx:2.0\n    cpu: 1\n');
  });

  test('still refuses a same-line ? service when the document has no source tokens', () => {
    const text = 'services:\n  ? web\n  : cpu: 1\n';
    const doc = yaml.parseDocument(text);
    expect(() => updateComposeServiceImageInText(text, 'web', 'nginx:2.0', doc as any)).toThrow(
      /explicit-key/,
    );
  });

  test('does not mistake a previous line ending in ? for an explicit key', () => {
    const text = 'services:\n  other:\n    image: a\n    command: what?\n  web:\n    cpu: 1\n';
    expect(updateComposeServiceImageInText(text, 'web', 'nginx:2.0')).toBe(
      'services:\n  other:\n    image: a\n    command: what?\n  web:\n    image: nginx:2.0\n    cpu: 1\n',
    );
  });

  test('rewrites an existing image of an own-line ? service', () => {
    const text = 'services:\n  ?\n    web\n  : image: nginx:1.0\n';
    expect(updateComposeServiceImageInText(text, 'web', 'nginx:2.0')).toBe(
      'services:\n  ?\n    web\n  : image: nginx:2.0\n',
    );
  });
});
