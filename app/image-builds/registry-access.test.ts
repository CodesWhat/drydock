import {
  findCredentialOwner,
  getFixedHost,
  getLogin,
  getPathScope,
  hasCredentials,
  listPushRegistries,
  ownsAuthority,
  type RegistryComponent,
  resolvePushDestination,
} from './registry-access.js';

function registry(
  type: string,
  configuration: unknown,
  extra: Partial<RegistryComponent> & { name?: string } = {},
): RegistryComponent {
  const name = extra.name ?? 'private';
  return { type, name, configuration, getId: () => `${type}.${name}`, ...extra };
}

const login = { login: 'bob', password: 'hunter2!' };
const hub = registry('hub', login);
const custom = registry('custom', { url: 'http://127.0.0.1:20001', ...login });

describe('registry hosts', () => {
  test.each([
    ['hub', login, 'docker.io'],
    ['ghcr', login, 'ghcr.io'],
    ['quay', login, 'quay.io'],
    ['custom', { url: 'https://Reg.Example:443/v2' }, 'reg.example'],
    ['harbor', { url: 'reg.example:8443' }, 'reg.example:8443'],
    ['gitlab', {}, 'registry.gitlab.com'],
    ['custom', {}, undefined],
    ['custom', { url: '' }, undefined],
    ['custom', { url: 'https://[bad' }, undefined],
    ['custom', { url: 'https://under_score' }, undefined],
    ['gar', login, undefined],
    ['unknown', login, undefined],
    ['toString', login, undefined],
  ])('pins %s with %j to %s', (type, configuration, host) => {
    expect(getFixedHost(registry(type, configuration))).toBe(host);
  });

  test('takes ECR and ACR hosts from the instance only', () => {
    const acr = registry('acr', login, { getInstanceHost: () => 'mine.azurecr.io' });

    expect(ownsAuthority(acr, 'mine.azurecr.io')).toBe(true);
    expect(ownsAuthority(acr, 'other.azurecr.io')).toBe(false);
    expect(getFixedHost(registry('ecr', login, { getInstanceHost: () => undefined }))).toBe(
      undefined,
    );
  });

  test('owns every Docker Hub spelling and no lookalike', () => {
    for (const host of ['docker.io', 'index.docker.io', 'registry-1.docker.io']) {
      expect(ownsAuthority(hub, host)).toBe(true);
    }
    for (const host of [
      'evil.docker.io',
      'docker.io.evil.test',
      'docker.io:443',
      'https://x',
      '',
    ]) {
      expect(ownsAuthority(hub, host)).toBe(false);
    }
  });

  test('keeps the port', () => {
    expect(ownsAuthority(custom, '127.0.0.1:20001')).toBe(true);
    expect(ownsAuthority(custom, '127.0.0.1:20002')).toBe(false);
    expect(ownsAuthority(custom, '127.0.0.1')).toBe(false);
  });

  test.each([
    ['gcr', 'eu.gcr.io', 'evil.gcr.io.test'],
    ['gar', 'us-central1-docker.pkg.dev', 'pkg.dev'],
    ['ocir', 'iad.ocir.io', 'ocir.io.evil.test'],
    ['ibmcr', 'us.icr.io', 'icr.io.evil.test'],
    ['alicr', 'registry.cn-hangzhou.aliyuncs.com', 'bucket.oss-cn-hangzhou.aliyuncs.com'],
    ['scaleway', 'rg.fr-par.scw.cloud', 'site.functions.fnc.fr-par.scw.cloud'],
  ])('covers only the registry names of the %s family', (type, owned, refused) => {
    expect(ownsAuthority(registry(type, login), owned)).toBe(true);
    expect(ownsAuthority(registry(type, login), refused)).toBe(false);
  });

  test('reads a path scope from the url', () => {
    expect(getPathScope(registry('custom', { url: 'https://r.test/team/repo/' }))).toBe(
      'team/repo',
    );
    expect(getPathScope(registry('custom', { url: 'https://r.test/v2/' }))).toBe('');
    expect(getPathScope(registry('custom', {}))).toBe('');
    expect(getPathScope(hub)).toBe('');
  });
});

describe('credential ownership', () => {
  test('knows an anonymous registry from a login', () => {
    expect(hasCredentials(registry('hub', ''))).toBe(false);
    expect(hasCredentials(registry('hub', null))).toBe(false);
    expect(hasCredentials(registry('custom', { url: 'https://r.test', password: '' }))).toBe(false);
    expect(hasCredentials(hub)).toBe(true);
  });

  test('offers the single owner of a host', () => {
    expect(findCredentialOwner([hub, custom], '127.0.0.1:20001')).toEqual({ component: custom });
  });

  test('offers nothing for an unowned host, two owners, a path scope or an agent registry', () => {
    const second = registry('hub', login, { name: 'second' });
    const scoped = registry('custom', { url: 'https://r.test/team', ...login });
    const agent = registry('ghcr', login, { agent: 'edge' });

    expect(findCredentialOwner([hub], 'evil.test')).toEqual({ refused: 'none' });
    expect(findCredentialOwner([hub, second], 'docker.io')).toEqual({ refused: 'ambiguous' });
    expect(findCredentialOwner([scoped], 'r.test')).toEqual({ refused: 'path-scoped' });
    expect(findCredentialOwner([agent], 'ghcr.io')).toEqual({ refused: 'none' });
  });

  test('reads a login for the host and ignores one with no password', async () => {
    const getAuthPull = vi.fn().mockResolvedValue({ password: 'secretpw' });

    await expect(getLogin(registry('ghcr', login, { getAuthPull }), 'ghcr.io')).resolves.toEqual({
      username: '',
      password: 'secretpw',
    });
    expect(getAuthPull).toHaveBeenCalledWith({ registryUrl: 'https://ghcr.io' });
    await expect(
      getLogin(
        registry('ghcr', login, {
          getAuthPull: async () => ({ username: 'u', password: 'p' }),
        }),
        'ghcr.io',
      ),
    ).resolves.toEqual({ username: 'u', password: 'p' });
    await expect(
      getLogin(registry('ghcr', login, { getAuthPull: async () => ({ password: '' }) }), 'ghcr.io'),
    ).resolves.toBeUndefined();
    await expect(getLogin(registry('ghcr', login), 'ghcr.io')).resolves.toBeUndefined();
  });

  test('lists controller logins only, sorted', () => {
    expect(
      listPushRegistries([
        registry('hub', login),
        registry('gar', login),
        registry('ghcr', ''),
        registry('quay', login, { agent: 'edge' }),
      ]),
    ).toEqual([
      { id: 'gar.private', name: 'private', host: '' },
      { id: 'hub.private', name: 'private', host: 'docker.io' },
    ]);
  });
});

describe('push destination', () => {
  test('adds the registry host to a bare repository', () => {
    expect(resolvePushDestination(custom, 'team/app', 'v1')).toEqual({
      host: '127.0.0.1:20001',
      repository: '127.0.0.1:20001/team/app',
      tag: 'v1',
    });
    expect(resolvePushDestination(hub, 'me/app', 'v1')).toEqual({
      host: 'docker.io',
      repository: 'docker.io/me/app',
      tag: 'v1',
    });
  });

  test('accepts the registry host written out', () => {
    expect(resolvePushDestination(custom, '127.0.0.1:20001/team/app', 'v1')).toMatchObject({
      repository: '127.0.0.1:20001/team/app',
    });
    expect(resolvePushDestination(hub, 'index.docker.io/me/app', 'v1')).toMatchObject({
      repository: 'docker.io/me/app',
    });
    expect(
      resolvePushDestination(registry('gar', login), 'us-docker.pkg.dev/p/r/app', 'v1'),
    ).toMatchObject({ host: 'us-docker.pkg.dev' });
  });

  test.each([
    ['another host', custom, 'evil.test/team/app', 'v1', 'not served by this registry'],
    ['an invalid repository', custom, 'Team/App', 'v1', 'not a valid image reference'],
    ['a tag with a digest', custom, 'app', `v1@sha256:${'a'.repeat(64)}`, 'not a valid'],
    ['a family with no host', registry('gar', login), 'p/r/app', 'v1', 'no single host'],
    [
      'outside the path scope',
      registry('custom', { url: 'https://r.test/team' }),
      'other/app',
      'v1',
      'under team/',
    ],
    [
      'outside the quay namespace',
      registry('quay', { namespace: 'acme', account: 'bot', token: 'x' }),
      'other/app',
      'v1',
      'under acme/',
    ],
  ])('refuses %s', (_name, component, repository, tag, reason) => {
    expect(resolvePushDestination(component, repository, tag)).toEqual({
      error: expect.stringContaining(reason),
    });
  });

  test('allows the quay namespace and an anonymous quay', () => {
    const quay = registry('quay', { namespace: 'acme', account: 'bot', token: 'x' });

    expect(resolvePushDestination(quay, 'acme/app', 'v1')).toMatchObject({
      repository: 'quay.io/acme/app',
    });
    expect(resolvePushDestination(registry('quay', ''), 'x/app', 'v1')).toMatchObject({
      repository: 'quay.io/x/app',
    });
  });
});
