import {
  BuildRequestError,
  readBuildRequest,
  readPushRequest,
  readRebuildRequest,
  readRecreateRequest,
  readTagRequest,
} from './request.js';

const IMAGE_ID = `sha256:${'a'.repeat(64)}`;

function request(overrides: Record<string, unknown> = {}) {
  return {
    hostId: 'docker.local',
    source: { type: 'dockerfile', dockerfile: 'FROM alpine\n' },
    tag: 'me/app:1',
    ...overrides,
  };
}

function git(overrides: Record<string, unknown> = {}) {
  return request({
    source: { type: 'git', url: 'https://git.test/team/app.git', ...overrides },
  });
}

describe('build request', () => {
  test('reads a minimal inline build with defaults', () => {
    expect(readBuildRequest(request())).toEqual({
      hostId: 'docker.local',
      source: { type: 'dockerfile', dockerfile: 'FROM alpine\n', files: [] },
      tag: 'me/app:1',
      buildArgs: {},
      target: null,
      noCache: false,
      pull: false,
      replaceImageId: null,
      rememberArgs: false,
      secrets: [],
      gitAuth: null,
    });
  });

  test('reads every option', () => {
    expect(
      readBuildRequest(
        request({
          buildArgs: { VERSION: '1', EMPTY: '' },
          target: 'final',
          noCache: true,
          pull: true,
          replace: { imageId: IMAGE_ID },
          rememberArgs: true,
          secrets: [{ id: 'npm', value: 'secretpw' }],
        }),
      ),
    ).toMatchObject({
      buildArgs: { VERSION: '1', EMPTY: '' },
      target: 'final',
      noCache: true,
      pull: true,
      replaceImageId: IMAGE_ID,
      rememberArgs: true,
      secrets: [{ id: 'npm', value: 'secretpw' }],
    });
  });

  test('reads a Git source with its parts kept apart and a login', () => {
    expect(
      readBuildRequest({
        ...git({ ref: 'v1.0/x', subdirectory: 'a/b', dockerfilePath: 'docker/Dockerfile' }),
        gitAuth: { password: 'pat-value' },
      }),
    ).toMatchObject({
      source: {
        type: 'git',
        url: 'https://git.test/team/app.git',
        ref: 'v1.0/x',
        subdirectory: 'a/b',
        dockerfilePath: 'docker/Dockerfile',
      },
      gitAuth: { username: 'x-access-token', password: 'pat-value' },
    });
    expect(
      readBuildRequest({
        ...git({ ref: '', subdirectory: null, dockerfilePath: '100%/Dockerfile' }),
        gitAuth: { username: 'bob', password: 'p' },
      }),
    ).toMatchObject({
      source: { ref: null, subdirectory: null, dockerfilePath: '100%/Dockerfile' },
      gitAuth: { username: 'bob' },
    });
  });

  test('accepts side files in folders up to the total size', () => {
    const files = [
      { path: 'sub/dir/a.txt', content: 'a' },
      { path: 'sub/b.txt', content: '' },
      { path: '.dockerignore', content: 'x' },
    ];

    expect(
      readBuildRequest(
        request({ source: { type: 'dockerfile', dockerfile: 'FROM alpine', files } }),
      ).source,
    ).toMatchObject({ files });
  });

  test.each([
    ['a path that climbs', [{ path: '../a', content: '' }]],
    ['an encoded climb', [{ path: '%2e%2e/a', content: '' }]],
    ['an absolute path', [{ path: '/etc/passwd', content: '' }]],
    ['a backslash', [{ path: 'a\\b', content: '' }]],
    ['an empty segment', [{ path: 'a//b', content: '' }]],
    ['a dot segment', [{ path: './a', content: '' }]],
    ['a long path', [{ path: 'a'.repeat(101), content: '' }]],
    ['the Dockerfile name', [{ path: 'dockerfile', content: '' }]],
    [
      'a duplicate',
      [
        { path: 'a', content: '' },
        { path: 'A', content: '' },
      ],
    ],
    [
      'a file under a file',
      [
        { path: 'a', content: '' },
        { path: 'a/b', content: '' },
      ],
    ],
    [
      'a file over a folder',
      [
        { path: 'a/b', content: '' },
        { path: 'a', content: '' },
      ],
    ],
    ['binary content', [{ path: 'a', content: '\u0000' }]],
    ['no content', [{ path: 'a' }]],
    ['a link field', [{ path: 'a', content: '', link: '/etc' }]],
    ['too many files', Array.from({ length: 21 }, (_, at) => ({ path: `f${at}`, content: '' }))],
    ['too much text', [{ path: 'a', content: 'x'.repeat(200 * 1024) }]],
    ['something that is not a list', {}],
  ])('refuses %s', (_name, files) => {
    expect(() =>
      readBuildRequest(
        request({ source: { type: 'dockerfile', dockerfile: 'FROM alpine', files } }),
      ),
    ).toThrow(BuildRequestError);
  });

  test.each([
    ['a body that is not an object', []],
    ['an unknown field', request({ privileged: true })],
    ['no host', request({ hostId: undefined })],
    ['an unknown source type', request({ source: { type: 'url' } })],
    ['no source', request({ source: null })],
    ['an empty Dockerfile', request({ source: { type: 'dockerfile', dockerfile: ' ' } })],
    [
      'a huge Dockerfile',
      request({ source: { type: 'dockerfile', dockerfile: 'x'.repeat(128 * 1024 + 1) } }),
    ],
    ['a tag without a tag', request({ tag: 'me/app' })],
    ['a tag with a digest', request({ tag: `me/app:1@${IMAGE_ID}` })],
    ['an invalid tag', request({ tag: 'ME/app:1' })],
    ['the reserved repository', request({ tag: 'drydock-build:1' })],
    ['an argument name', request({ buildArgs: { 'a b': '' } })],
    ['an argument value', request({ buildArgs: { A: 1 } })],
    ['arguments that are a list', request({ buildArgs: [] })],
    [
      'too many arguments',
      request({
        buildArgs: Object.fromEntries(Array.from({ length: 51 }, (_, at) => [`A${at}`, ''])),
      }),
    ],
    ['oversized arguments', request({ buildArgs: { A: 'x'.repeat(64 * 1024 + 1) } })],
    ['a bad target', request({ target: '-x' })],
    ['a bad flag', request({ noCache: 'yes' })],
    ['a short replace id', request({ replace: { imageId: 'sha256:abc' } })],
    ['gitAuth with a Dockerfile', request({ gitAuth: { password: 'p' } })],
    ['a username with a colon', { ...git(), gitAuth: { username: 'a:b', password: 'p' } }],
    ['gitAuth with no password', { ...git(), gitAuth: {} }],
    ['secrets that are not a list', request({ secrets: {} })],
    [
      'a repeated secret',
      request({
        secrets: [
          { id: 'a', value: 'x' },
          { id: 'a', value: 'y' },
        ],
      }),
    ],
    ['a reserved secret', request({ secrets: [{ id: 'GIT_AUTH_TOKEN', value: 'x' }] })],
    ['a bad secret id', request({ secrets: [{ id: 'a/b', value: 'x' }] })],
    [
      'oversized secrets',
      request({
        secrets: [
          { id: 'a', value: 'x'.repeat(40 * 1024) },
          { id: 'b', value: 'x'.repeat(40 * 1024) },
        ],
      }),
    ],
  ])('refuses %s', (_name, body) => {
    expect(() => readBuildRequest(body)).toThrow(BuildRequestError);
  });

  test.each([
    'http://git.test/a.git',
    'git://git.test/a.git',
    'git@git.test:a.git',
    'https://user@git.test/a.git',
    'https://user:pw@git.test/a.git',
    'https://git.test/a.git?x=1',
    'https://git.test/a.git#main',
    'https://git.test/a.git#',
    'https://git.test/a',
    'https://git.test/a b.git',
    'https://git.test\\a.git',
    'https://',
    'HTTPS://git.test/a.git',
  ])('refuses the Git url %j', (url) => {
    expect(() => readBuildRequest(git({ url }))).toThrow(BuildRequestError);
  });

  test.each(['-x', 'a b', 'a:b', 'a..b', 'a#b', 'a\u0007'])('refuses the Git ref %j', (ref) => {
    expect(() => readBuildRequest(git({ ref }))).toThrow('Git ref');
  });

  test.each(['../x', '/x', 'a#b', 'a:b', '..', '%2e%2e'])('refuses the Git path %j', (path) => {
    expect(() => readBuildRequest(git({ subdirectory: path }))).toThrow(BuildRequestError);
    expect(() => readBuildRequest(git({ dockerfilePath: path }))).toThrow(BuildRequestError);
  });
});

describe('other build requests', () => {
  test('rebuild defaults to pulling and an empty body', () => {
    expect(readRebuildRequest(undefined)).toEqual({
      argValues: {},
      secrets: [],
      gitAuth: null,
      pull: true,
      replaceImageId: null,
    });
    expect(
      readRebuildRequest({
        pull: false,
        argValues: { A: '1' },
        gitAuth: null,
        replace: null,
      }),
    ).toMatchObject({ pull: false, argValues: { A: '1' } });
  });

  test('tag reads the image being replaced', () => {
    expect(readTagRequest(undefined)).toEqual({ replaceImageId: null });
    expect(readTagRequest({ replace: { imageId: IMAGE_ID } })).toEqual({
      replaceImageId: IMAGE_ID,
    });
    expect(() => readTagRequest({ tag: 'x' })).toThrow(BuildRequestError);
  });

  test('push names a registry, repository and tag', () => {
    expect(readPushRequest({ registryId: 'hub.private', repository: 'me/app', tag: 'v1' })).toEqual(
      {
        registryId: 'hub.private',
        repository: 'me/app',
        tag: 'v1',
        replaceImageId: null,
      },
    );
    expect(() =>
      readPushRequest({ registryId: 'hub.private', repository: 'me/app', tag: 'a b' }),
    ).toThrow('not a valid image tag');
  });
});

describe('recreate request', () => {
  const containers = ['a'.repeat(64), 'b'.repeat(64)];

  test('reads the confirmed image and the selected containers', () => {
    expect(readRecreateRequest({ imageId: IMAGE_ID, containers })).toStrictEqual({
      imageId: IMAGE_ID,
      containers,
    });
    const most = Array.from({ length: 100 }, (_, index) => index.toString(16).padStart(64, '0'));
    expect(readRecreateRequest({ imageId: IMAGE_ID, containers: most }).containers).toHaveLength(
      100,
    );
  });

  test.each([
    [null, 'The request must be an object'],
    [{ imageId: IMAGE_ID, containers, image: 'me/app:1' }, 'unsupported field: image'],
    [{ containers }, 'imageId'],
    [{ imageId: 'me/app:1', containers }, 'imageId must be a full image ID'],
    [{ imageId: IMAGE_ID }, 'containers must list 1 to 100 container IDs'],
    [{ imageId: IMAGE_ID, containers: [] }, 'containers must list 1 to 100 container IDs'],
    [
      { imageId: IMAGE_ID, containers: Array.from({ length: 101 }, () => containers[0]) },
      'containers must list 1 to 100 container IDs',
    ],
    [{ imageId: IMAGE_ID, containers: ['abc'] }, 'containers must hold full container IDs'],
    [{ imageId: IMAGE_ID, containers: [42] }, 'containers must hold full container IDs'],
    [
      { imageId: IMAGE_ID, containers: [containers[0], containers[0]] },
      'containers must not repeat an ID',
    ],
  ])('rejects %j', (body, message) => {
    expect(() => readRecreateRequest(body)).toThrow(BuildRequestError);
    expect(() => readRecreateRequest(body)).toThrow(message);
  });
});
