import { findContainersForImageReferences } from './registry-origin.js';

function container(id: string, name: string, registryUrl: string) {
  return {
    id,
    name: id,
    image: { name, registry: { url: registryUrl }, tag: { value: '1' } },
  } as never;
}

function matchIds(
  containers: unknown[],
  image: string,
  provider: 'distribution' | 'harbor',
  registries: unknown,
) {
  return findContainersForImageReferences(
    containers as never[],
    [{ image, tag: 'latest' }],
    provider,
    registries as never,
  ).map((match) => match.id);
}

const hostMatcher = (host: string) => (image: { registry: { url: string } }) =>
  new URL(image.registry.url).host === host;

describe('registry origin: distribution provider', () => {
  const gitlab = container('gitlab', 'group/project/image', 'https://registry.gitlab.example.com');
  const hub = container('hub', 'group/project/image', 'https://registry-1.docker.io/v2');

  test('covers the hosts of configured self-hosted registry components', () => {
    const registries = {
      gitlab: { type: 'gitlab', match: hostMatcher('registry.gitlab.example.com') },
    };
    expect(
      matchIds(
        [gitlab, hub],
        'registry.gitlab.example.com/group/project/image',
        'distribution',
        registries,
      ),
    ).toEqual(['gitlab']);
  });

  test.each(['custom', 'gitlab', 'gitea', 'forgejo', 'nexus', 'artifactory', 'proget'])(
    'a %s component vouches for its host',
    (type) => {
      const registries = { only: { type, match: hostMatcher('registry.gitlab.example.com') } };
      expect(
        matchIds(
          [gitlab],
          'registry.gitlab.example.com/group/project/image',
          'distribution',
          registries,
        ),
      ).toEqual(['gitlab']);
    },
  );

  test('never vouches for Docker Hub, GHCR, Quay or cloud registry components', () => {
    const registries = {
      hub: { type: 'hub', match: () => true },
      ghcr: { type: 'ghcr', match: () => true },
      quay: { type: 'quay', match: () => true },
      ecr: { type: 'ecr', match: () => true },
      harbor: { type: 'harbor', match: () => true },
    };
    expect(
      matchIds(
        [gitlab, hub],
        'registry.gitlab.example.com/group/project/image',
        'distribution',
        registries,
      ),
    ).toEqual([]);
    expect(matchIds([hub], 'docker.io/group/project/image', 'distribution', registries)).toEqual(
      [],
    );
  });

  test('refuses a host no self-hosted component serves', () => {
    const registries = {
      gitlab: { type: 'gitlab', match: hostMatcher('registry.gitlab.example.com') },
    };
    const other = container('other', 'group/project/image', 'https://registry.other.example.com');
    expect(
      matchIds(
        [other],
        'registry.other.example.com/group/project/image',
        'distribution',
        registries,
      ),
    ).toEqual([]);
  });

  test('a host-less reference matches by path on the hosts the components serve', () => {
    const registries = {
      gitlab: { type: 'gitlab', match: hostMatcher('registry.gitlab.example.com') },
    };
    expect(matchIds([gitlab, hub], 'group/project/image', 'distribution', registries)).toEqual([
      'gitlab',
    ]);
  });

  describe('host-less events', () => {
    const other = container('other', 'group/project/image', 'https://registry.other.example.com');
    const twoRegistries = {
      gitlab: { type: 'gitlab', match: hostMatcher('registry.gitlab.example.com') },
      other: { type: 'custom', match: hostMatcher('registry.other.example.com') },
    };
    const hostless = (image: string) =>
      findContainersForImageReferences(
        [gitlab, other, hub] as never[],
        [{ image, tag: 'latest', hostless: true }],
        'distribution',
        twoRegistries as never,
      ).map((match) => match.id);

    test('match nothing when more than one distribution registry is configured', () => {
      expect(hostless('group/project/image')).toEqual([]);
    });

    test('still match an explicit host when more than one registry is configured', () => {
      expect(
        matchIds(
          [gitlab, other],
          'registry.other.example.com/group/project/image',
          'distribution',
          twoRegistries,
        ),
      ).toEqual(['other']);
    });

    test('match nothing when no distribution registry is configured', () => {
      expect(
        findContainersForImageReferences(
          [gitlab] as never[],
          [{ image: 'group/project/image', tag: 'latest', hostless: true }],
          'distribution',
          { hub: { type: 'hub', match: () => true } } as never,
        ),
      ).toEqual([]);
    });

    test('resolve to the one configured registry only', () => {
      const registries = {
        gitlab: { type: 'gitlab', match: hostMatcher('registry.gitlab.example.com') },
        harbor: { type: 'harbor', match: hostMatcher('registry.other.example.com') },
      };
      expect(
        findContainersForImageReferences(
          [gitlab, other, hub] as never[],
          [{ image: 'group/project/image', tag: 'latest', hostless: true }],
          'distribution',
          registries as never,
        ).map((match) => match.id),
      ).toEqual(['gitlab']);
    });

    test('never read the first segment of the repository as a host', () => {
      const lookalike = container(
        'lookalike',
        'registry.other.example.com/group/project/image',
        'https://registry.gitlab.example.com',
      );
      const registries = {
        gitlab: { type: 'gitlab', match: hostMatcher('registry.gitlab.example.com') },
      };
      expect(
        findContainersForImageReferences(
          [gitlab, other, lookalike] as never[],
          [
            {
              image: 'registry.other.example.com/group/project/image',
              tag: 'latest',
              hostless: true,
            },
          ],
          'distribution',
          registries as never,
        ).map((match) => match.id),
      ).toEqual(['lookalike']);
    });
  });

  test('a harbor component does not serve the distribution provider and the reverse', () => {
    const registries = {
      harbor: { type: 'harbor', match: hostMatcher('registry.gitlab.example.com') },
    };
    expect(
      matchIds(
        [gitlab],
        'registry.gitlab.example.com/group/project/image',
        'distribution',
        registries,
      ),
    ).toEqual([]);
    expect(
      matchIds([gitlab], 'registry.gitlab.example.com/group/project/image', 'harbor', registries),
    ).toEqual(['gitlab']);
  });

  test('without registries no host is served', () => {
    expect(
      matchIds(
        [gitlab],
        'registry.gitlab.example.com/group/project/image',
        'distribution',
        undefined,
      ),
    ).toEqual([]);
  });
});
