import { findContainersForImageReferences } from './registry-origin.js';

function container(id: string, name: string | undefined, registryUrl: unknown, extra = {}) {
  return {
    id,
    name: id,
    image: { name, registry: { url: registryUrl, ...extra }, tag: { value: '1' } },
  } as never;
}

function ids(containers: unknown[], images: string[], provider?: never, registries?: never) {
  return findContainersForImageReferences(
    containers as never[],
    images.map((image) => ({ image, tag: 'latest' })),
    provider,
    registries,
  ).map((match) => match.id);
}

const alwaysMatch = () => true;

describe('registry origin: host aliases and hosted provider policies', () => {
  test('index.docker.io is folded into Docker Hub', () => {
    expect(
      ids(
        [container('hub', 'library/nginx', 'https://registry-1.docker.io/v2')],
        ['index.docker.io/library/nginx'],
      ),
    ).toEqual(['hub']);
  });

  test('the dockerhub provider accepts an explicit docker.io host and nothing else', () => {
    const hub = container('hub', 'acme/app', 'https://registry-1.docker.io/v2');
    const ghcr = container('ghcr', 'acme/app', 'https://ghcr.io');
    expect(ids([hub, ghcr], ['docker.io/acme/app'], 'dockerhub' as never)).toEqual(['hub']);
    expect(ids([hub, ghcr], ['ghcr.io/acme/app'], 'dockerhub' as never)).toEqual([]);
  });

  test('the quay provider accepts an explicit quay.io host and nothing else', () => {
    const quay = container('quay', 'acme/app', 'https://quay.io');
    const ghcr = container('ghcr', 'acme/app', 'https://ghcr.io');
    expect(ids([quay, ghcr], ['quay.io/acme/app'], 'quay' as never)).toEqual(['quay']);
    expect(ids([quay, ghcr], ['ghcr.io/acme/app'], 'quay' as never)).toEqual([]);
  });

  test('the ghcr provider refuses a quay.io reference naming the same repository', () => {
    const quay = container('quay', 'acme/app', 'https://quay.io');
    expect(ids([quay], ['quay.io/acme/app'], 'ghcr' as never)).toEqual([]);
  });

  test('a hosted provider attributes a host-less reference to its own registry only', () => {
    const quay = container('quay', 'acme/app', 'https://quay.io');
    const hub = container('hub', 'acme/app', 'https://registry-1.docker.io/v2');
    expect(ids([quay, hub], ['acme/app'], 'quay' as never)).toEqual(['quay']);
  });
});

describe('registry origin: configured providers (acr, ecr, harbor)', () => {
  test('only components of the webhook provider type vouch for a host', () => {
    const c = container('c', 'acme/app', 'https://reg.example.com');
    const registries = {
      other: { type: 'ecr', match: alwaysMatch },
      noMatch: { type: 'harbor' },
      harbor: {
        type: 'harbor',
        match: (image: { registry: { url: string } }) =>
          image.registry.url === 'https://reg.example.com/v2',
      },
    } as never;
    expect(ids([c], ['reg.example.com/acme/app'], 'harbor' as never, registries)).toEqual(['c']);
    expect(ids([c], ['reg.example.com/acme/app'], 'acr' as never, registries)).toEqual([]);
    expect(ids([c], ['reg.example.com/acme/app'], 'ecr' as never, registries)).toEqual(['c']);
  });

  test('asks the component in the provider-normalized url form and needs a strict true', () => {
    const seen: string[] = [];
    const registries = {
      harbor: {
        type: 'harbor',
        match: (image: { registry: { url: string } }) => {
          seen.push(image.registry.url);
          return 1 as unknown as boolean;
        },
      },
    } as never;
    const c = container('c', 'acme/app', 'https://reg.example.com');
    expect(ids([c], ['reg.example.com/acme/app'], 'harbor' as never, registries)).toEqual([]);
    expect(seen).toEqual(['https://reg.example.com/v2']);
  });

  test('a throwing component serves no host', () => {
    const registries = {
      harbor: {
        type: 'harbor',
        match: () => {
          throw new Error('boom');
        },
      },
    } as never;
    const c = container('c', 'acme/app', 'https://reg.example.com');
    expect(ids([c], ['reg.example.com/acme/app'], 'harbor' as never, registries)).toEqual([]);
  });

  test('empty or missing registries serve no host, and null entries are skipped', () => {
    const c = container('c', 'acme/app', 'https://reg.example.com');
    expect(ids([c], ['reg.example.com/acme/app'], 'harbor' as never, undefined)).toEqual([]);
    expect(ids([c], ['reg.example.com/acme/app'], 'harbor' as never, {} as never)).toEqual([]);
    const registries = {
      gone: null,
      missing: undefined,
      harbor: { type: 'harbor', match: alwaysMatch },
    } as never;
    expect(ids([c], ['reg.example.com/acme/app'], 'harbor' as never, registries)).toEqual(['c']);
  });

  test('a host-less reference matches by path on any host the provider components serve', () => {
    const served = container('served', 'acme/app', 'https://reg.example.com');
    const hub = container('hub', 'acme/app', 'https://registry-1.docker.io/v2');
    const registries = {
      harbor: {
        type: 'harbor',
        match: (image: { registry: { url: string } }) =>
          new URL(image.registry.url).hostname === 'reg.example.com',
      },
    } as never;
    expect(ids([served, hub], ['acme/app'], 'harbor' as never, registries)).toEqual(['served']);
  });

  test('a container whose registry url cannot be read is never attributed to a component host', () => {
    const registries = { harbor: { type: 'harbor', match: alwaysMatch } } as never;
    const bad = container('bad', 'acme/app', 42);
    const worse = container('worse', 'acme/app', 'bad host.io');
    expect(ids([bad, worse], ['acme/app'], 'harbor' as never, registries)).toEqual([]);
  });

  test('a path-only reference with an empty path matches nothing', () => {
    const registries = { harbor: { type: 'harbor', match: alwaysMatch } } as never;
    const slash = container('slash', '/', 'https://reg.example.com');
    expect(ids([slash], ['  '], 'harbor' as never, registries)).toEqual([]);
  });
});

describe('registry origin: host parsing', () => {
  test('a registry authority with stray characters is rejected, not trimmed down to a valid tail', () => {
    // 'bad host.io' still ends in a valid-looking host and 'host.io bad' starts with one.
    expect(ids([container('c', 'app', 'bad host.io')], ['bad host.io/app'])).toEqual([]);
    expect(ids([container('c', 'app', 'host.io bad')], ['host.io bad/app'])).toEqual([]);
  });

  test('surrounding whitespace on a stored registry url is ignored', () => {
    expect(ids([container('c', 'acme/app', '  https://ghcr.io  ')], ['ghcr.io/acme/app'])).toEqual([
      'c',
    ]);
  });

  test('a registry port is part of the host identity', () => {
    const c = container('c', 'acme/app', 'https://reg.example.com:5000');
    expect(ids([c], ['reg.example.com:5000/acme/app'])).toEqual(['c']);
    expect(ids([c], ['reg.example.com:5001/acme/app'])).toEqual([]);
    expect(ids([c], ['reg.example.com/acme/app'])).toEqual([]);
  });

  test('localhost is a registry host even without a dot or a port', () => {
    const c = container('c', 'app', 'localhost');
    expect(ids([c], ['localhost/app'])).toEqual(['c']);
  });

  test('whitespace around a reference does not hide its registry host', () => {
    const c = container('c', 'app', 'localhost');
    expect(ids([c], ['  localhost/app  '])).toEqual(['c']);
  });

  test('a first segment that is not a host is a Docker Hub namespace', () => {
    const hub = container('hub', 'myteam/app', 'https://registry-1.docker.io/v2');
    expect(ids([hub], ['myteam/app'])).toEqual(['hub']);
  });

  test('a single segment containing a dot is an image name, not a host', () => {
    const hub = container('hub', 'my.app', 'https://registry-1.docker.io/v2');
    expect(ids([hub], ['my.app'])).toEqual(['hub']);
  });

  test('a reference with an empty repository path matches nothing', () => {
    const slash = container('slash', '/', 'https://ghcr.io');
    expect(ids([slash], ['ghcr.io/'])).toEqual([]);
    const hubSlash = container('hubslash', '/', 'https://registry-1.docker.io/v2');
    expect(ids([hubSlash], [''])).toEqual([]);
  });
});

describe('registry origin: repository path normalisation', () => {
  test('reference case and surrounding whitespace do not matter', () => {
    const c = container('c', 'acme/app', 'https://ghcr.io');
    expect(ids([c], ['  GHCR.IO/Acme/App:Latest  '])).toEqual(['c']);
  });

  test('tags and digests are stripped from a reference', () => {
    const c = container('c', 'acme/app', 'https://ghcr.io');
    expect(ids([c], ['ghcr.io/acme/app:1.2.3'])).toEqual(['c']);
    expect(ids([c], ['ghcr.io/acme/app@sha256:abc'])).toEqual(['c']);
  });

  test('a registry port is not mistaken for a tag', () => {
    const c = container('c', 'acme/app', 'https://reg.example.com:5000');
    expect(ids([c], ['reg.example.com:5000/acme/app:1'])).toEqual(['c']);
  });

  test('a stored image name is trimmed, lowercased and stripped of surrounding slashes', () => {
    const c = container('c', ' //Acme/App// ', 'https://ghcr.io');
    expect(ids([c], ['ghcr.io/acme/app'])).toEqual(['c']);
  });

  test('a nested repository path keeps its separators', () => {
    const c = container('c', 'acme/team/app', 'https://ghcr.io');
    expect(ids([c], ['ghcr.io/acme/team/app'])).toEqual(['c']);
    expect(ids([c], ['ghcr.io/acme/app'])).toEqual([]);
  });

  test('the library/ prefix is only folded away on Docker Hub', () => {
    const hub = container('hub', 'library/nginx', 'https://registry-1.docker.io/v2');
    const ghcr = container('ghcr', 'library/app', 'https://ghcr.io');
    const ghcrPlain = container('ghcrplain', 'app', 'https://ghcr.io');
    expect(ids([hub], ['nginx'])).toEqual(['hub']);
    expect(ids([ghcr, ghcrPlain], ['ghcr.io/app'])).toEqual(['ghcrplain']);
    expect(ids([ghcr, ghcrPlain], ['ghcr.io/library/app'])).toEqual(['ghcr']);
  });

  test('the same repository path on a different host is not matched', () => {
    const c = container('c', 'acme/app', 'https://ghcr.io');
    expect(ids([c], ['quay.io/acme/app'])).toEqual([]);
  });

  test('a different repository path on the same host is not matched', () => {
    const c = container('c', 'acme/app', 'https://ghcr.io');
    expect(ids([c], ['ghcr.io/acme/other'])).toEqual([]);
    const registries = { harbor: { type: 'harbor', match: alwaysMatch } } as never;
    const reg = container('reg', 'acme/app', 'https://reg.example.com');
    expect(ids([reg], ['acme/other'], 'harbor' as never, registries)).toEqual([]);
  });
});

describe('registry origin: container images', () => {
  test('a container without an image, or with a blank name, matches nothing', () => {
    const noImage = { id: 'noimage', name: 'noimage' } as never;
    const blank = container('blank', '   ', 'https://registry-1.docker.io/v2');
    const unnamed = container('unnamed', undefined, 'https://registry-1.docker.io/v2');
    expect(ids([noImage, blank, unnamed], ['nginx'])).toEqual([]);
  });

  test('an image without a registry is pulled from Docker Hub', () => {
    const noRegistry = { id: 'hub', name: 'hub', image: { name: 'nginx' } } as never;
    const blankUrl = container('blank', 'nginx', '   ');
    const nullUrl = container('null', 'nginx', null);
    expect(ids([noRegistry], ['nginx'])).toEqual(['hub']);
    expect(ids([blankUrl, nullUrl], ['nginx'])).toEqual(['blank', 'null']);
  });

  test('a lookup image that points at another repository on the same host also matches', () => {
    const c = container('c', 'acme/app', 'https://ghcr.io', { lookupImage: 'ghcr.io/acme/other' });
    expect(ids([c], ['ghcr.io/acme/app'])).toEqual(['c']);
    expect(ids([c], ['ghcr.io/acme/other'])).toEqual(['c']);
    expect(ids([c], ['ghcr.io/acme/unrelated'])).toEqual([]);
  });

  test('a lookup image on another registry matches that registry only', () => {
    const c = container('c', 'acme/app', 'https://ghcr.io', { lookupImage: 'quay.io/acme/app' });
    expect(ids([c], ['quay.io/acme/app'])).toEqual(['c']);
    expect(ids([c], ['ghcr.io/acme/app'])).toEqual(['c']);
    expect(ids([c], ['docker.io/acme/app'])).toEqual([]);
  });

  test('a container matched by several references is returned once, in order', () => {
    const a = container('a', 'acme/app', 'https://ghcr.io');
    const b = container('b', 'acme/other', 'https://ghcr.io');
    expect(ids([a, b], ['ghcr.io/acme/other', 'ghcr.io/acme/app', 'ghcr.io/acme/app'])).toEqual([
      'a',
      'b',
    ]);
  });
});
