import * as container from './container.js';

function createContainer(overrides: Record<string, unknown> = {}, tag = '2024.03.07') {
  return {
    id: 'container-links-123456789',
    name: 'links-test',
    watcher: 'test',
    image: {
      id: 'image-links-123456789',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: tag, semver: true },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    ...overrides,
  };
}

describe('container link labels', () => {
  test('renders doc, changelog and upstream from their templates', () => {
    const validated = container.validate(
      createContainer({
        linkDocTemplate: 'https://docs.test/${major}',
        linkChangelogTemplate: 'https://changes.test/${major}.${minor}.${patch}',
        linkUpstreamTemplate: 'https://github.test/org/repo',
      }),
    );

    expect(validated.links).toEqual({
      doc: 'https://docs.test/2024',
      changelog: 'https://changes.test/2024.03.07',
      upstream: 'https://github.test/org/repo',
    });
  });

  test('keeps the zeros of a version component and pads on request', () => {
    const validated = container.validate(
      createContainer({
        linkDocTemplate: 'https://docs.test/${major}/${minor}/${patch}',
        linkChangelogTemplate: 'https://changes.test/${minor:4}-${patch:1}',
      }),
    );

    expect(validated.links).toEqual({
      doc: 'https://docs.test/2024/03/07',
      changelog: 'https://changes.test/0003-07',
    });
  });

  test('pads a component that has no zeros of its own', () => {
    const validated = container.validate(
      createContainer({ linkDocTemplate: 'https://docs.test/${minor:2}' }, '1.2.3'),
    );

    expect(validated.links).toEqual({ doc: 'https://docs.test/02' });
  });

  test('uses the transformed tag for the version components', () => {
    const validated = container.validate(
      createContainer(
        {
          transformTags: '^release-(.*) => $1',
          linkDocTemplate: 'https://docs.test/${transformed}/${original}',
        },
        'release-1.2.3',
      ),
    );

    expect(validated.links).toEqual({ doc: 'https://docs.test/1.2.3/release-1.2.3' });
  });

  test('leaves the existing link template numeric behaviour alone for plain versions', () => {
    const validated = container.validate(
      createContainer({ linkTemplate: 'https://rel.test/${major}.${minor}.${patch}' }, '1.2.3'),
    );

    expect(validated.link).toBe('https://rel.test/1.2.3');
  });

  test('keeps the written zeros in dd.link.template too', () => {
    const validated = container.validate(
      createContainer({ linkTemplate: 'https://rel.test/${major}.${minor}.${patch}' }),
    );

    expect(validated.link).toBe('https://rel.test/2024.03.07');
  });

  test('renders a hostile placeholder as empty or literal text and never evaluates it', () => {
    const validated = container.validate(
      createContainer({
        linkDocTemplate: 'https://docs.test/${constructor}/${toString}',
        linkChangelogTemplate: 'https://changes.test/${process.env}',
      }),
    );

    expect(validated.links).toEqual({
      doc: 'https://docs.test//',
      changelog: 'https://changes.test/${process.env}',
    });
  });

  test('drops a link whose template renders to a non-http url', () => {
    const validated = container.validate(
      createContainer({
        linkDocTemplate: 'javascript:alert(1)',
        linkChangelogTemplate: '${original}://x.test',
        linkUpstreamTemplate: 'https://github.test/org/repo',
      }),
    );

    expect(validated.links).toEqual({ upstream: 'https://github.test/org/repo' });
  });

  test('drops a link that renders to an invalid url', () => {
    const validated = container.validate(
      createContainer({ linkDocTemplate: 'https://${prerelease}' }),
    );

    expect(validated.links).toBeUndefined();
  });

  test('has no links when no template is set', () => {
    expect(container.validate(createContainer()).links).toBeUndefined();
  });

  test('never trusts a links value that came in with the input', () => {
    const validated = container.validate(
      createContainer({ links: { doc: 'javascript:alert(1)' } }),
    );

    expect(validated.links).toBeUndefined();
  });

  test('recomputes links when the container is validated again', () => {
    const first = container.validate(
      createContainer({ linkDocTemplate: 'https://docs.test/${patch}' }),
    );
    const second = container.validate({ ...first, linkDocTemplate: undefined });

    expect(first.links).toEqual({ doc: 'https://docs.test/07' });
    expect(second.links).toBeUndefined();
  });

  test('leaves version components empty for a tag that is not semver', () => {
    const validated = container.validate({
      ...createContainer({ linkDocTemplate: 'https://docs.test/${major}/${original}' }, 'latest'),
      image: {
        ...createContainer().image,
        tag: { value: 'latest', semver: false },
      },
    });

    expect(validated.links).toEqual({ doc: 'https://docs.test//latest' });
  });
});
