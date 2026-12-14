import { isDistributionEnvelope, parseDistributionWebhookPayload } from './distribution.js';

const DIGEST = 'sha256:5b0bcabd1ed22e9fb1310cf6c2dec7cdef19f0ad69efa1f392e94a4333501270';
const MANIFEST_V2 = 'application/vnd.docker.distribution.manifest.v2+json';

function pushEvent(
  target: Record<string, unknown>,
  request: Record<string, unknown> | undefined = { host: 'registry.example.com:5000' },
) {
  return {
    id: 'a3d2d8c8-3d4c-4b7e-9c1f-1d6a5d1d8c11',
    timestamp: '2026-12-01T10:00:00.000000000Z',
    action: 'push',
    target: { mediaType: MANIFEST_V2, size: 708, digest: DIGEST, length: 708, ...target },
    request,
    actor: {},
    source: { addr: 'registry-1:5000', instanceID: 'b7f1f8e4' },
  };
}

describe('parseDistributionWebhookPayload', () => {
  test('parses a registry:2 push envelope', () => {
    const payload = {
      events: [
        pushEvent({
          repository: 'library/nginx',
          tag: 'latest',
          url: `http://registry.example.com:5000/v2/library/nginx/manifests/${DIGEST}`,
        }),
      ],
    };

    expect(parseDistributionWebhookPayload(payload)).toStrictEqual([
      { image: 'registry.example.com:5000/library/nginx', tag: 'latest', digest: DIGEST },
    ]);
    expect(isDistributionEnvelope(payload)).toBe(true);
  });

  test('parses a GitLab container registry push envelope', () => {
    const payload = {
      events: [
        pushEvent(
          {
            repository: 'group/project/image',
            tag: 'v1.2.3',
            url: `https://registry.gitlab.example.com/v2/group/project/image/manifests/${DIGEST}`,
          },
          { host: 'registry.gitlab.example.com', method: 'PUT', useragent: 'docker/27.3.1' },
        ),
      ],
    };

    expect(parseDistributionWebhookPayload(payload)).toStrictEqual([
      { image: 'registry.gitlab.example.com/group/project/image', tag: 'v1.2.3', digest: DIGEST },
    ]);
  });

  test('keeps a digest-only manifest push without a tag', () => {
    const payload = {
      events: [pushEvent({ repository: 'library/redis' })],
    };

    expect(parseDistributionWebhookPayload(payload)).toStrictEqual([
      { image: 'registry.example.com:5000/library/redis', tag: '', digest: DIGEST },
    ]);
  });

  test('keeps a tag when the event carries no digest', () => {
    const payload = {
      events: [{ action: 'push', target: { repository: 'team/api', tag: '2.0' } }],
    };

    expect(parseDistributionWebhookPayload(payload)).toStrictEqual([
      { image: 'team/api', tag: '2.0', hostless: true },
    ]);
  });

  test('returns one reference per push event and drops duplicates', () => {
    const payload = {
      events: [
        pushEvent({ repository: 'library/nginx', tag: 'latest' }),
        pushEvent({ repository: 'library/nginx', tag: 'latest' }),
        pushEvent({ repository: 'library/nginx', tag: '1.27' }),
        pushEvent({ repository: 'library/redis', tag: '7' }),
        { ...pushEvent({ repository: 'library/ignored', tag: 'x' }), action: 'pull' },
      ],
    };

    expect(parseDistributionWebhookPayload(payload)).toStrictEqual([
      { image: 'registry.example.com:5000/library/nginx', tag: 'latest', digest: DIGEST },
      { image: 'registry.example.com:5000/library/nginx', tag: '1.27', digest: DIGEST },
      { image: 'registry.example.com:5000/library/redis', tag: '7', digest: DIGEST },
    ]);
  });

  test.each(['pull', 'delete', 'mount'])('ignores %s events', (action) => {
    const payload = {
      events: [{ ...pushEvent({ repository: 'library/nginx', tag: 'latest' }), action }],
    };

    expect(parseDistributionWebhookPayload(payload)).toStrictEqual([]);
    expect(isDistributionEnvelope(payload)).toBe(true);
  });

  test('ignores push events with no target repository', () => {
    const payload = {
      events: [
        { action: 'push' },
        { action: 'push', target: 'nope' },
        { action: 'push', target: { tag: 'latest' } },
        { action: 'push', target: { repository: '  ' } },
      ],
    };

    expect(parseDistributionWebhookPayload(payload)).toStrictEqual([]);
    expect(isDistributionEnvelope(payload)).toBe(true);
  });

  test('ignores a repository name that holds whitespace or control characters', () => {
    const payload = {
      events: [
        { action: 'push', target: { repository: 'a b', tag: 'latest' } },
        { action: 'push', target: { repository: 'a\nb', tag: 'latest' } },
        { action: 'push', target: { repository: 'a\u0000b', tag: 'latest' } },
        { action: 'push', target: { repository: ' a/b ', tag: 'latest' } },
      ],
    };

    expect(parseDistributionWebhookPayload(payload)).toStrictEqual([
      { image: 'a/b', tag: 'latest', hostless: true },
    ]);
  });

  test('ignores layer blob pushes but keeps manifest, index and unlabeled pushes', () => {
    const payload = {
      events: [
        pushEvent({
          repository: 'team/layer',
          mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip',
        }),
        pushEvent({ repository: 'team/blob', mediaType: 'application/octet-stream' }),
        pushEvent({
          repository: 'team/oci',
          tag: '1',
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
        }),
        pushEvent({
          repository: 'team/index',
          tag: '2',
          mediaType: 'application/vnd.oci.image.index.v1+json',
        }),
        pushEvent({
          repository: 'team/list',
          tag: '3',
          mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
        }),
        pushEvent({ repository: 'team/unlabeled', tag: '4', mediaType: undefined }),
      ],
    };

    expect(parseDistributionWebhookPayload(payload)).toStrictEqual([
      { image: 'registry.example.com:5000/team/oci', tag: '1', digest: DIGEST },
      { image: 'registry.example.com:5000/team/index', tag: '2', digest: DIGEST },
      { image: 'registry.example.com:5000/team/list', tag: '3', digest: DIGEST },
      { image: 'registry.example.com:5000/team/unlabeled', tag: '4', digest: DIGEST },
    ]);
  });

  describe('registry host', () => {
    test('falls back to the host of target.url when request.host is missing', () => {
      const payload = {
        events: [
          pushEvent(
            {
              repository: 'group/image',
              tag: 'latest',
              url: `https://gitea.example.com:3000/v2/group/image/manifests/${DIGEST}`,
            },
            { method: 'PUT' },
          ),
        ],
      };

      expect(parseDistributionWebhookPayload(payload)).toStrictEqual([
        { image: 'gitea.example.com:3000/group/image', tag: 'latest', digest: DIGEST },
      ]);
    });

    test('falls back to target.url when request.host is not a plain host', () => {
      const payload = {
        events: [
          pushEvent(
            {
              repository: 'group/image',
              tag: 'latest',
              url: `https://registry.example.com/v2/group/image/manifests/${DIGEST}`,
            },
            { host: 'evil.example.com/library' },
          ),
        ],
      };

      expect(parseDistributionWebhookPayload(payload)).toStrictEqual([
        { image: 'registry.example.com/group/image', tag: 'latest', digest: DIGEST },
      ]);
    });

    test.each([
      ['an unparsable url', 'not a url'],
      ['an IPv6 url host', 'http://[::1]:5000/v2/group/image/manifests/latest'],
      ['no url', undefined],
    ])('names no host for %s', (_name, url) => {
      const payload = {
        events: [pushEvent({ repository: 'group/image', tag: 'latest', url }, {})],
      };

      expect(parseDistributionWebhookPayload(payload)).toStrictEqual([
        { image: 'group/image', tag: 'latest', digest: DIGEST, hostless: true },
      ]);
    });

    test('marks a repository that looks like a host as hostless, never as a host', () => {
      const payload = {
        events: [pushEvent({ repository: 'registry.other.example.com/app', tag: '1' }, {})],
      };

      expect(parseDistributionWebhookPayload(payload)).toStrictEqual([
        { image: 'registry.other.example.com/app', tag: '1', digest: DIGEST, hostless: true },
      ]);
    });
  });

  describe('malformed envelopes', () => {
    const malformed: [string, unknown][] = [
      ['null', null],
      ['a string', 'events'],
      ['an array', [{ action: 'push' }]],
      ['an object without events', { notEvents: [] }],
      ['events that is not an array', { events: { action: 'push' } }],
      ['an empty events array', { events: [] }],
      ['events with a non-object entry', { events: [{ action: 'push' }, 'push'] }],
      ['events with a null entry', { events: [null] }],
      ['an event without an action', { events: [{ target: { repository: 'a/b' } }] }],
      ['an event with a non-string action', { events: [{ action: 1 }] }],
    ];

    test.each(malformed)('rejects %s', (_name, payload) => {
      expect(parseDistributionWebhookPayload(payload)).toStrictEqual([]);
      expect(isDistributionEnvelope(payload)).toBe(false);
    });
  });
});
