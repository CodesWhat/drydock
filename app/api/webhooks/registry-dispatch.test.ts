import { sanitizeLogParam } from '../../log/sanitize.js';

const { mockLogWarn } = vi.hoisted(() => ({
  mockLogWarn: vi.fn(),
}));

vi.mock('../../log/index.js', () => ({
  default: {
    child: () => ({
      warn: mockLogWarn,
    }),
  },
}));

import Acr from '../../registries/providers/acr/Acr.js';
import Ecr from '../../registries/providers/ecr/Ecr.js';
import Harbor from '../../registries/providers/harbor/Harbor.js';
import {
  findContainersForImageReferences,
  runRegistryWebhookDispatch,
} from './registry-dispatch.js';

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'c1',
    name: 'service',
    watcher: 'local',
    image: {
      registry: {
        url: 'https://registry-1.docker.io/v2',
      },
      name: 'library/nginx',
      tag: {
        value: '1.25.0',
      },
    },
    ...overrides,
  };
}

describe('findContainersForImageReferences', () => {
  test('matches containers by normalized image repository across registry aliases', () => {
    const containers = [
      createContainer({
        id: 'hub-container',
        image: {
          registry: {
            url: 'https://registry-1.docker.io/v2',
          },
          name: 'library/nginx',
          tag: {
            value: '1.25.0',
          },
        },
      }),
      createContainer({
        id: 'ghcr-container',
        image: {
          registry: {
            url: 'https://ghcr.io',
          },
          name: 'codeswhat/drydock',
          tag: {
            value: '1.4.0',
          },
        },
      }),
    ];

    const matches = findContainersForImageReferences(containers as any, [
      { image: 'nginx', tag: 'latest' },
      { image: 'ghcr.io/codeswhat/drydock', tag: '1.5.0' },
    ]);

    expect(matches.map((container) => container.id)).toStrictEqual([
      'hub-container',
      'ghcr-container',
    ]);
  });

  test('de-duplicates containers when multiple references match the same image', () => {
    const containers = [
      createContainer({
        id: 'hub-container',
      }),
    ];

    const matches = findContainersForImageReferences(containers as any, [
      { image: 'docker.io/library/nginx', tag: '1.25.0' },
      { image: 'registry-1.docker.io/library/nginx', tag: 'latest' },
    ]);

    expect(matches).toHaveLength(1);
    expect(matches[0].id).toBe('hub-container');
  });

  test('returns empty matches when either side has no candidates', () => {
    expect(
      findContainersForImageReferences([] as any, [{ image: 'nginx', tag: 'latest' }]),
    ).toEqual([]);
    expect(findContainersForImageReferences([createContainer() as any], [])).toEqual([]);
  });

  test('does not match a container whose registry host is malformed or not a string', () => {
    const containers = [
      createContainer({
        id: 'malformed-registry',
        image: {
          registry: {
            url: 'https://[broken-host',
          },
          name: 'library/nginx',
          tag: { value: 'latest' },
        },
      }),
      createContainer({
        id: 'non-string-registry',
        image: {
          registry: {
            url: 42,
          },
          name: 'library/nginx',
          tag: { value: 'latest' },
        },
      }),
      createContainer({
        id: 'missing-name',
        image: {
          registry: {
            url: 'https://registry-1.docker.io/v2',
          },
          tag: { value: 'latest' },
        },
      }),
    ];

    const matches = findContainersForImageReferences(containers as any, [
      { image: 'docker.io/library/nginx', tag: 'latest' },
    ]);

    expect(matches).toStrictEqual([]);
  });

  test('normalizes bare registry hosts when protocol is missing', () => {
    const containers = [
      createContainer({
        id: 'bare-host',
        image: {
          registry: {
            url: 'registry-1.docker.io',
          },
          name: 'library/nginx',
          tag: { value: 'latest' },
        },
      }),
    ];

    const matches = findContainersForImageReferences(containers as any, [
      { image: 'docker.io/library/nginx', tag: 'latest' },
    ]);

    expect(matches.map((container) => container.id)).toStrictEqual(['bare-host']);
  });

  test('treats a container without a registry url as Docker Hub', () => {
    const containers = [
      createContainer({
        id: 'no-url',
        image: { registry: {}, name: 'library/nginx', tag: { value: 'latest' } },
      }),
      createContainer({
        id: 'blank-url',
        image: { registry: { url: ' ' }, name: 'library/nginx', tag: { value: 'latest' } },
      }),
    ];

    const matches = findContainersForImageReferences(containers as any, [
      { image: 'nginx', tag: 'latest' },
    ]);

    expect(matches.map((container) => container.id)).toStrictEqual(['no-url', 'blank-url']);
  });

  test('does not match containers whose registry host cannot be resolved', () => {
    const containers = [
      createContainer({
        id: 'file-url',
        image: {
          registry: { url: 'file:///tmp' },
          name: 'library/nginx',
          tag: { value: 'latest' },
        },
      }),
      createContainer({
        id: 'empty-authority',
        image: {
          registry: { url: 'https:///' },
          name: 'library/nginx',
          tag: { value: 'latest' },
        },
      }),
    ];

    expect(
      findContainersForImageReferences(containers as any, [
        { image: 'library/nginx', tag: 'latest' },
      ]),
    ).toStrictEqual([]);
  });

  describe('registry origin binding', () => {
    const hubContainer = createContainer({
      id: 'hub',
      image: imageOn('https://registry-1.docker.io/v2', 'acme/app'),
    });
    const ghcrContainer = createContainer({
      id: 'ghcr',
      image: imageOn('https://ghcr.io', 'acme/app'),
    });
    const quayContainer = createContainer({
      id: 'quay',
      image: imageOn('https://quay.io', 'acme/app'),
    });
    const acrContainer = createContainer({
      id: 'acr',
      image: imageOn('https://myreg.azurecr.io/v2', 'acme/app'),
    });
    const ecrContainer = createContainer({
      id: 'ecr',
      image: imageOn('123456789012.dkr.ecr.us-east-1.amazonaws.com', 'acme/app'),
    });
    const harborContainer = createContainer({
      id: 'harbor',
      image: imageOn('https://harbor.example.com:8443', 'acme/app'),
    });
    const all = [
      hubContainer,
      ghcrContainer,
      quayContainer,
      acrContainer,
      ecrContainer,
      harborContainer,
    ] as any[];
    const ids = (matches: Array<{ id: string }>) => matches.map((container) => container.id);
    // Registry components as the registry state holds them: real match()
    // semantics, keyed by component id.
    const registries = {
      'acr.main': typed(new Acr(), 'acr'),
      'ecr.main': typed(new Ecr(), 'ecr'),
      'harbor.main': configuredHarbor('https://harbor.example.com:8443'),
    } as any;

    test('equal repository paths on another registry are not matched without a provider', () => {
      expect(ids(findContainersForImageReferences(all, [{ image: 'acme/app', tag: '1' }]))).toEqual(
        ['hub'],
      );
      expect(
        ids(findContainersForImageReferences(all, [{ image: 'ghcr.io/acme/app', tag: '1' }])),
      ).toEqual(['ghcr']);
    });

    test('a Docker Hub webhook cannot refresh an equal path on another registry', () => {
      expect(
        ids(findContainersForImageReferences(all, [{ image: 'acme/app', tag: '1' }], 'dockerhub')),
      ).toEqual(['hub']);
    });

    test('a GHCR webhook only reaches ghcr.io', () => {
      expect(
        ids(findContainersForImageReferences(all, [{ image: 'acme/app', tag: '1' }], 'ghcr')),
      ).toEqual(['ghcr']);
    });

    test('a Quay webhook only reaches quay.io', () => {
      expect(
        ids(findContainersForImageReferences(all, [{ image: 'acme/app', tag: '1' }], 'quay')),
      ).toEqual(['quay']);
    });

    test('an ACR webhook reaches azurecr.io registries only', () => {
      expect(
        ids(
          findContainersForImageReferences(
            all,
            [{ image: 'acme/app', tag: '1' }],
            'acr',
            registries,
          ),
        ),
      ).toEqual(['acr']);
    });

    test('an ECR webhook reaches AWS registries only', () => {
      expect(
        ids(
          findContainersForImageReferences(
            all,
            [{ image: 'acme/app', tag: '1' }],
            'ecr',
            registries,
          ),
        ),
      ).toEqual(['ecr']);
      const publicGallery = createContainer({
        id: 'gallery',
        image: imageOn('public.ecr.aws', 'acme/app'),
      });
      expect(
        ids(
          findContainersForImageReferences(
            [publicGallery as any],
            [{ image: 'acme/app', tag: '1' }],
            'ecr',
            registries,
          ),
        ),
      ).toEqual(['gallery']);
    });

    test('a Harbor webhook reaches self-hosted registries, not the public providers', () => {
      expect(
        ids(
          findContainersForImageReferences(
            all,
            [{ image: 'acme/app', tag: '1' }],
            'harbor',
            registries,
          ),
        ),
      ).toEqual(['harbor']);
    });

    test.each([
      ['dockerhub', 'ghcr.io/acme/app'],
      ['dockerhub', 'quay.io/acme/app'],
      ['ghcr', 'docker.io/acme/app'],
      ['quay', 'ghcr.io/acme/app'],
      ['acr', 'myreg.example.com/acme/app'],
      ['ecr', 'myreg.azurecr.io/acme/app'],
      ['harbor', 'ghcr.io/acme/app'],
    ] as const)('a %s webhook claiming %s is dropped', (provider, image) => {
      expect(
        findContainersForImageReferences(all, [{ image, tag: '1' }], provider, registries),
      ).toEqual([]);
    });

    test('an explicit host inside the provider policy is honoured', () => {
      expect(
        ids(
          findContainersForImageReferences(
            all,
            [{ image: 'myreg.azurecr.io/acme/app', tag: '1' }],
            'acr',
            registries,
          ),
        ),
      ).toEqual(['acr']);
      expect(
        ids(
          findContainersForImageReferences(
            all,
            [{ image: 'harbor.example.com:8443/acme/app', tag: '1' }],
            'harbor',
            registries,
          ),
        ),
      ).toEqual(['harbor']);
    });

    test('an unqualified Harbor payload never reaches hosted registries outside the configured Harbor', () => {
      const hosted = [
        ['lscr', 'https://lscr.io/v2', 'linuxserver/app'],
        ['gcr', 'https://gcr.io/v2', 'acme/app'],
        ['gar', 'https://us-docker.pkg.dev/v2', 'acme/app'],
        ['gitlab', 'https://registry.gitlab.com/v2', 'acme/app'],
        ['ibm', 'https://us.icr.io/v2', 'acme/app'],
      ].map(([id, url, name]) => createContainer({ id, image: imageOn(url, name) }));
      expect(
        findContainersForImageReferences(
          [...hosted, harborContainer] as any[],
          [
            { image: 'linuxserver/app', tag: '1' },
            { image: 'acme/app', tag: '1' },
          ],
          'harbor',
          registries,
        ).map((container) => container.id),
      ).toEqual(['harbor']);
    });

    test('a Harbor webhook reaches nothing when no Harbor registry is configured', () => {
      expect(
        findContainersForImageReferences(
          all,
          [{ image: 'acme/app', tag: '1' }],
          'harbor',
          {} as any,
        ),
      ).toEqual([]);
      expect(
        findContainersForImageReferences(all, [{ image: 'acme/app', tag: '1' }], 'harbor'),
      ).toEqual([]);
    });

    test('an ACR or ECR webhook reaches nothing without a configured component of its own type', () => {
      const references = [{ image: 'acme/app', tag: '1' }];
      expect(
        findContainersForImageReferences(all, references, 'acr', {
          'ecr.main': typed(new Ecr(), 'ecr'),
        } as any),
      ).toEqual([]);
      expect(
        findContainersForImageReferences(all, references, 'ecr', {
          'acr.main': typed(new Acr(), 'acr'),
        } as any),
      ).toEqual([]);
      expect(findContainersForImageReferences(all, references, 'acr', {} as any)).toEqual([]);
      expect(findContainersForImageReferences(all, references, 'ecr')).toEqual([]);
    });

    test('a component whose match throws serves nothing', () => {
      expect(
        findContainersForImageReferences(all, [{ image: 'acme/app', tag: '1' }], 'harbor', {
          'harbor.main': {
            type: 'harbor',
            match: () => {
              throw new Error('boom');
            },
          },
          'harbor.noop': { type: 'harbor' },
        } as any),
      ).toEqual([]);
    });

    test('a port mismatch on the same host does not match', () => {
      expect(
        findContainersForImageReferences(
          all,
          [{ image: 'harbor.example.com:9000/acme/app', tag: '1' }],
          'harbor',
          registries,
        ),
      ).toEqual([]);
    });

    test('references carrying tags or digests are matched by repository', () => {
      expect(
        ids(
          findContainersForImageReferences(
            all,
            [
              { image: 'ghcr.io/acme/app:1.2.3', tag: '1' },
              { image: 'quay.io/acme/app@sha256:abc', tag: '1' },
            ],
            undefined,
          ),
        ),
      ).toEqual(['ghcr', 'quay']);
    });

    test('an explicit host that is not a valid authority is dropped', () => {
      expect(
        findContainersForImageReferences(all, [{ image: 'bad_host.:/acme/app', tag: '1' }]),
      ).toEqual([]);
    });

    test('an ACR webhook covers the whole azurecr.io host family, since the component records no login server', () => {
      const vendor = createContainer({
        id: 'vendor',
        image: imageOn('https://vendor.azurecr.io/v2', 'acme/app'),
      }) as any;
      expect(
        ids(
          findContainersForImageReferences(
            [acrContainer, vendor, ghcrContainer] as any[],
            [{ image: 'acme/app', tag: '1' }],
            'acr',
            registries,
          ),
        ),
      ).toEqual(['acr', 'vendor']);
    });

    test('an image without a registry record is treated as Docker Hub', () => {
      const bare = createContainer({
        id: 'bare',
        image: { name: 'acme/app', tag: { value: '1.0.0' } },
      }) as any;
      expect(
        ids(findContainersForImageReferences([bare], [{ image: 'acme/app', tag: '1' }])),
      ).toEqual(['bare']);
    });

    test('a lookup-label mirror is refreshed by the registry its tags come from', () => {
      const mirror = createContainer({
        id: 'mirror',
        image: {
          registry: { url: 'https://registry.example.com/v2', lookupImage: 'acme/app' },
          name: 'acme/app',
          tag: { value: '1.0.0' },
        },
      }) as any;
      expect(
        ids(
          findContainersForImageReferences(
            [mirror],
            [{ image: 'acme/app', tag: '1' }],
            'dockerhub',
          ),
        ),
      ).toEqual(['mirror']);
      expect(
        ids(findContainersForImageReferences([mirror], [{ image: 'acme/app', tag: '1' }])),
      ).toEqual(['mirror']);
      // The deploy registry still matches on its own host.
      expect(
        ids(
          findContainersForImageReferences(
            [mirror],
            [{ image: 'registry.example.com/acme/app', tag: '1' }],
          ),
        ),
      ).toEqual(['mirror']);
    });

    test('a lookup mirror is not refreshed through a provider that does not own its lookup registry', () => {
      const mirror = createContainer({
        id: 'mirror',
        image: {
          registry: { url: 'https://registry.example.com/v2', lookupImage: 'acme/app' },
          name: 'acme/app',
          tag: { value: '1.0.0' },
        },
      }) as any;
      expect(
        findContainersForImageReferences([mirror], [{ image: 'acme/app', tag: '1' }], 'ghcr'),
      ).toEqual([]);
    });

    test('a lookup image on another host is matched by that host and path', () => {
      const mirror = createContainer({
        id: 'mirror',
        image: {
          registry: { url: 'https://registry.example.com/v2', lookupImage: 'ghcr.io/org/tool' },
          name: 'internal/tool',
          tag: { value: '1.0.0' },
        },
      }) as any;
      expect(
        ids(
          findContainersForImageReferences(
            [mirror],
            [{ image: 'ghcr.io/org/tool', tag: '1' }],
            'ghcr',
          ),
        ),
      ).toEqual(['mirror']);
      expect(
        findContainersForImageReferences(
          [mirror],
          [{ image: 'internal/tool', tag: '1' }],
          'dockerhub',
        ),
      ).toEqual([]);
    });

    test('a blank reference never matches', () => {
      expect(findContainersForImageReferences(all, [{ image: '  ', tag: '1' }])).toEqual([]);
    });
  });
});

function typed<T extends { type: string }>(component: T, type: string): T {
  component.type = type;
  return component;
}

function configuredHarbor(url: string) {
  const harbor = new Harbor();
  harbor.type = 'harbor';
  harbor.configuration = { url } as any;
  return harbor;
}

function imageOn(url: string, name: string) {
  return { registry: { url }, name, tag: { value: '1.0.0' } };
}

describe('runRegistryWebhookDispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('triggers immediate checks and marks fresh containers for scheduled poll skip', async () => {
    const containerOne = createContainer({ id: 'one', watcher: 'local' });
    const containerTwo = createContainer({
      id: 'two',
      watcher: 'edge',
      agent: 'agent-1',
      image: {
        registry: {
          url: 'https://ghcr.io',
        },
        name: 'codeswhat/drydock',
        tag: {
          value: '1.4.0',
        },
      },
    });

    const watcherLocal = {
      watchContainer: vi.fn().mockResolvedValue(undefined),
    };
    const watcherAgent = {
      watchContainer: vi.fn().mockRejectedValue(new Error('watch failed')),
    };
    const markFresh = vi.fn();

    const result = await runRegistryWebhookDispatch({
      references: [
        { image: 'library/nginx', tag: 'latest' },
        { image: 'ghcr.io/codeswhat/drydock', tag: '1.5.0' },
      ],
      containers: [containerOne as any, containerTwo as any],
      watchers: {
        'docker.local': watcherLocal as any,
        'agent-1.docker.edge': watcherAgent as any,
      },
      markContainerFresh: markFresh,
    });

    expect(watcherLocal.watchContainer).toHaveBeenCalledWith(containerOne);
    expect(watcherAgent.watchContainer).toHaveBeenCalledWith(containerTwo);
    expect(markFresh).toHaveBeenCalledTimes(1);
    expect(markFresh).toHaveBeenCalledWith('one');

    expect(result).toStrictEqual({
      referencesMatched: 2,
      containersMatched: 2,
      checksTriggered: 1,
      checksFailed: 1,
      watchersMissing: 0,
    });
  });

  test('a provider-scoped webhook triggers no check on another registry with the same path', async () => {
    const hubContainer = createContainer({
      id: 'hub',
      image: imageOn('https://registry-1.docker.io/v2', 'acme/app'),
    });
    const ghcrContainer = createContainer({
      id: 'ghcr',
      image: imageOn('https://ghcr.io', 'acme/app'),
    });
    const watcher = { watchContainer: vi.fn().mockResolvedValue(undefined) };

    const result = await runRegistryWebhookDispatch({
      references: [{ image: 'acme/app', tag: 'latest' }],
      provider: 'dockerhub',
      containers: [hubContainer as any, ghcrContainer as any],
      watchers: { 'docker.local': watcher as any },
      markContainerFresh: vi.fn(),
    });

    expect(watcher.watchContainer).toHaveBeenCalledTimes(1);
    expect(watcher.watchContainer).toHaveBeenCalledWith(hubContainer);
    expect(result.containersMatched).toBe(1);
  });

  test('passes the configured registries through to origin matching', async () => {
    const harbor = createContainer({
      id: 'harbor',
      image: imageOn('https://harbor.example.com:8443', 'acme/app'),
    });
    const lscr = createContainer({
      id: 'lscr',
      image: imageOn('https://lscr.io/v2', 'acme/app'),
    });
    const watcher = { watchContainer: vi.fn().mockResolvedValue(undefined) };

    const result = await runRegistryWebhookDispatch({
      references: [{ image: 'acme/app', tag: 'latest' }],
      provider: 'harbor',
      registries: { 'harbor.main': configuredHarbor('https://harbor.example.com:8443') } as any,
      containers: [harbor as any, lscr as any],
      watchers: { 'docker.local': watcher as any },
      markContainerFresh: vi.fn(),
    });

    expect(watcher.watchContainer).toHaveBeenCalledTimes(1);
    expect(watcher.watchContainer).toHaveBeenCalledWith(harbor);
    expect(result.containersMatched).toBe(1);
  });

  test('routes a container from a file watcher to the file watcher', async () => {
    const container = createContainer({ id: 'file-0123456789abcdef01234567', watcher: 'staging' });
    const fileWatcher = { watchContainer: vi.fn().mockResolvedValue(undefined) };

    const result = await runRegistryWebhookDispatch({
      references: [{ image: 'library/nginx', tag: 'latest' }],
      containers: [container as any],
      watchers: { 'file.staging': fileWatcher as any },
      markContainerFresh: vi.fn(),
    });

    expect(fileWatcher.watchContainer).toHaveBeenCalledWith(container);
    expect(result.checksTriggered).toBe(1);
  });

  test('counts missing watchers without attempting checks', async () => {
    const container = createContainer({ id: 'one', watcher: 'local' });

    const result = await runRegistryWebhookDispatch({
      references: [{ image: 'library/nginx', tag: 'latest' }],
      containers: [container as any],
      watchers: {},
      markContainerFresh: vi.fn(),
    });

    expect(result).toStrictEqual({
      referencesMatched: 1,
      containersMatched: 1,
      checksTriggered: 0,
      checksFailed: 0,
      watchersMissing: 1,
    });
  });

  test('logs details when triggering an immediate check fails', async () => {
    const container = createContainer({
      id: 'one\nid',
      watcher: 'local\nwatcher',
    });
    const markFresh = vi.fn();
    const rawErrorMessage = 'daemon offline\nfatal';
    const watcher = {
      watchContainer: vi.fn().mockRejectedValue(new Error(rawErrorMessage)),
    };
    const watcherId = `docker.${container.watcher}`;

    const result = await runRegistryWebhookDispatch({
      references: [{ image: 'library/nginx', tag: 'latest' }],
      containers: [container as any],
      watchers: {
        [watcherId]: watcher as any,
      },
      markContainerFresh: markFresh,
    });

    expect(result).toStrictEqual({
      referencesMatched: 1,
      containersMatched: 1,
      checksTriggered: 0,
      checksFailed: 1,
      watchersMissing: 0,
    });
    expect(markFresh).not.toHaveBeenCalled();
    expect(mockLogWarn).toHaveBeenCalledWith(
      `Error triggering immediate registry webhook check for container ${sanitizeLogParam(container.id)} via watcher ${sanitizeLogParam(watcherId)} (${sanitizeLogParam(rawErrorMessage)})`,
    );
  });
});

describe('runRegistryWebhookDispatch with a check that did not succeed', () => {
  async function dispatch(watchContainer: () => Promise<unknown>) {
    const markContainerFresh = vi.fn();
    const clearContainerFresh = vi.fn();
    const result = await runRegistryWebhookDispatch({
      references: [{ image: 'nginx', tag: 'latest' }],
      containers: [createContainer()] as any,
      watchers: { 'docker.local': { watchContainer } },
      markContainerFresh,
      clearContainerFresh,
    });
    return { result, markContainerFresh, clearContainerFresh };
  }

  test('counts a resolved report carrying a lookup error as failed', async () => {
    mockLogWarn.mockClear();
    const { result, markContainerFresh, clearContainerFresh } = await dispatch(async () => ({
      container: { id: 'c1', error: { message: 'Request failed with status code 429' } },
    }));

    expect(result).toMatchObject({ checksTriggered: 0, checksFailed: 1 });
    expect(markContainerFresh).not.toHaveBeenCalled();
    expect(clearContainerFresh).toHaveBeenCalledWith('c1');
    expect(mockLogWarn).toHaveBeenCalledWith(expect.stringContaining('status code 429'));
  });

  test('clears an earlier freshness marker when the watcher throws', async () => {
    const { result, clearContainerFresh } = await dispatch(async () => {
      throw new Error('boom');
    });

    expect(result).toMatchObject({ checksTriggered: 0, checksFailed: 1 });
    expect(clearContainerFresh).toHaveBeenCalledWith('c1');
  });

  test.each([
    ['no report', undefined],
    ['a report without an error', { container: { id: 'c1' } }],
  ])('counts %s as triggered', async (_label, report) => {
    const { result, markContainerFresh, clearContainerFresh } = await dispatch(async () => report);

    expect(result).toMatchObject({ checksTriggered: 1, checksFailed: 0 });
    expect(markContainerFresh).toHaveBeenCalledWith('c1');
    expect(clearContainerFresh).not.toHaveBeenCalled();
  });

  test('works without a way to clear the freshness marker', async () => {
    const result = await runRegistryWebhookDispatch({
      references: [{ image: 'nginx', tag: 'latest' }],
      containers: [createContainer()] as any,
      watchers: {
        'docker.local': {
          watchContainer: async () => ({ container: { error: { message: 'x' } } }),
        },
      },
      markContainerFresh: vi.fn(),
    });

    expect(result.checksFailed).toBe(1);
  });
});
