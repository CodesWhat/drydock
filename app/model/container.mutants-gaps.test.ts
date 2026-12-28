import * as container from './container.js';

function build(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'container-gaps-123456789',
    name: 'gaps',
    watcher: 'test',
    image: {
      id: 'image-gaps-123456789',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    ...overrides,
  };
}

describe('model/container validate input guards', () => {
  test.each([null, '', 0, 'text', 42])(
    'rejects the non-container %j with a validation error, not a TypeError',
    (value) => {
      expect(() => container.validate(value)).toThrow(/Error when validating container properties/);
    },
  );

  test.each(['text', 42, true])(
    'a primitive result %j fails schema validation instead of being rewritten',
    (result) => {
      expect(() => container.validate(build({ result }))).toThrow(
        /Error when validating container properties/,
      );
    },
  );

  test('drops an unsafe update release-notes url but keeps the rest of the result', () => {
    const validated = container.validate(
      build({
        result: {
          tag: '2.0.0',
          releaseNotes: {
            title: 't',
            body: 'b',
            url: 'javascript:alert(1)',
            publishedAt: '2026-01-01T00:00:00.000Z',
            provider: 'github',
          },
        },
      }),
    );
    expect(validated.result?.tag).toBe('2.0.0');
    expect(validated.result?.releaseNotes).toBeUndefined();
  });

  test('reads health off a truthy object and ignores an invalid value', () => {
    expect(container.validate(build({ health: 'healthy' })).health).toBe('healthy');
    expect(container.validate(build({ health: 'bogus' })).health).toBeUndefined();
  });
});
