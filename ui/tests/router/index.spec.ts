const mocks = vi.hoisted(() => {
  let guard: ((to: any) => Promise<unknown>) | undefined;
  let errorHandler: ((error: unknown) => void) | undefined;
  let afterHandler: ((failure?: unknown) => void) | undefined;
  let routes: any[] = [];

  return {
    getGuard: () => guard,
    getErrorHandler: () => errorHandler,
    getAfterHandler: () => afterHandler,
    getRoutes: () => routes,
    createRouter: vi.fn((options: { routes?: any[] }) => {
      routes = options?.routes ?? [];
      return {
        beforeEach: vi.fn((fn: (to: any) => Promise<unknown>) => {
          guard = fn;
        }),
        onError: vi.fn((fn: (error: unknown) => void) => {
          errorHandler = fn;
        }),
        afterEach: vi.fn((fn: (_to: unknown, _from: unknown, failure?: unknown) => void) => {
          afterHandler = (failure?: unknown) => fn({}, {}, failure);
        }),
      };
    }),
    createWebHistory: vi.fn(() => ({ kind: 'history' })),
    getUser: vi.fn(),
    hydrateFromServer: vi.fn(),
    syncAuthenticatedUser: vi.fn(),
    requestStaleChunkReload: vi.fn(),
    clearStaleChunkReloadGuard: vi.fn(),
  };
});

vi.mock('vue-router', () => ({
  createRouter: mocks.createRouter,
  createWebHistory: mocks.createWebHistory,
}));

vi.mock('@/services/auth', () => ({
  getUser: mocks.getUser,
  acknowledgeApiKeyReview: vi.fn(),
}));
vi.mock('@/preferences/sync', () => ({
  hydrateFromServer: mocks.hydrateFromServer,
  syncAuthenticatedUser: mocks.syncAuthenticatedUser,
}));
vi.mock('@/bootstrap/stale-chunk-recovery', () => ({
  requestStaleChunkReload: mocks.requestStaleChunkReload,
  clearStaleChunkReloadGuard: mocks.clearStaleChunkReloadGuard,
}));

import { useApiKeyReview } from '@/composables/useApiKeyReview';
import { can, setCurrentAuthority } from '@/composables/useCan';
import router from '@/router';

describe('router auth guard', () => {
  beforeEach(() => {
    mocks.getUser.mockReset();
    mocks.hydrateFromServer.mockReset();
    mocks.syncAuthenticatedUser.mockReset();
    mocks.requestStaleChunkReload.mockReset();
    mocks.clearStaleChunkReloadGuard.mockReset();
  });

  it('routes lazy chunk failures through the one-shot recovery handler', () => {
    const error = new TypeError('Failed to fetch dynamically imported module');
    mocks.getErrorHandler()?.(error);

    expect(mocks.requestStaleChunkReload).toHaveBeenCalledWith(error);
  });

  it('clears the reload guard after a successful navigation', () => {
    mocks.getAfterHandler()?.();

    expect(mocks.clearStaleChunkReloadGuard).toHaveBeenCalledTimes(1);
  });

  it('keeps the reload guard when navigation itself failed', () => {
    mocks.getAfterHandler()?.(new Error('navigation failed'));

    expect(mocks.clearStaleChunkReloadGuard).not.toHaveBeenCalled();
  });

  it.each(['builds', 'build-new', 'build-detail'])('requires an admin for %s', async (name) => {
    mocks.getUser.mockResolvedValue({
      username: 'viewer',
      role: 'viewer',
      scopes: ['container:read'],
    });
    const route = { name, path: '/images/builds', query: {} };
    expect(await mocks.getGuard()?.(route)).toEqual({ path: '/images' });

    mocks.getUser.mockResolvedValue({ username: 'admin', role: 'admin', scopes: ['admin'] });
    expect(await mocks.getGuard()?.(route)).toBe(true);
  });

  it('registers a beforeEach guard', () => {
    expect(router).toBeDefined();
    expect(mocks.createRouter).toHaveBeenCalledTimes(1);
    expect(mocks.createWebHistory).toHaveBeenCalledTimes(1);
    expect(mocks.getGuard()).toBeTypeOf('function');
  });

  it('defines lazy view loaders for all named routes', async () => {
    const routes = mocks.getRoutes();
    const topLevelLoaders = routes
      .filter((route) => typeof route?.component === 'function')
      .map((route) => route.component as () => Promise<unknown>);
    const childLoaders = routes
      .flatMap((route) => (Array.isArray(route?.children) ? route.children : []))
      .filter((route) => typeof route?.component === 'function')
      .map((route) => route.component as () => Promise<unknown>);
    const loaders = [...topLevelLoaders, ...childLoaders];

    expect(loaders).toHaveLength(23);
    await Promise.all(loaders.map((loader) => loader()));
  });

  it('allows access to login route without auth checks', async () => {
    const guard = mocks.getGuard();
    if (!guard) throw new Error('Missing route guard');

    const result = await guard({
      name: 'login',
      query: {},
      path: '/login',
    });

    expect(result).toBe(true);
    expect(mocks.getUser).not.toHaveBeenCalled();
  });

  it('redirects unauthenticated users to login with next path', async () => {
    const guard = mocks.getGuard();
    if (!guard) throw new Error('Missing route guard');
    mocks.getUser.mockResolvedValue(undefined);

    const result = await guard({
      name: 'containers',
      query: {},
      path: '/containers',
      fullPath: '/containers',
    });

    expect(mocks.getUser).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      name: 'login',
      query: { next: '/containers' },
    });
    expect(mocks.hydrateFromServer).not.toHaveBeenCalled();
  });

  it('keeps the query string and hash in the login next path', async () => {
    const guard = mocks.getGuard();
    if (!guard) throw new Error('Missing route guard');
    mocks.getUser.mockResolvedValue(undefined);

    const result = await guard({
      name: 'config',
      query: { tab: 'groupPolicies', group: 'web' },
      path: '/config',
      fullPath: '/config?tab=groupPolicies&group=web#editor',
    });

    expect(result).toEqual({
      name: 'login',
      query: { next: '/config?tab=groupPolicies&group=web#editor' },
    });
  });

  it('skips preference sync for a user record without a username', async () => {
    const guard = mocks.getGuard();
    if (!guard) throw new Error('Missing route guard');
    mocks.getUser.mockResolvedValue({ id: 'u-2' });

    await guard({ name: 'dashboard', query: {}, path: '/' });

    expect(mocks.syncAuthenticatedUser).not.toHaveBeenCalled();
    expect(mocks.hydrateFromServer).not.toHaveBeenCalled();
  });

  it('does not hydrate preferences for the anonymous sentinel user', async () => {
    const guard = mocks.getGuard();
    if (!guard) throw new Error('Missing route guard');
    mocks.getUser.mockResolvedValue({ username: 'anonymous' });

    await guard({ name: 'dashboard', query: {}, path: '/' });

    expect(mocks.hydrateFromServer).not.toHaveBeenCalled();
  });

  it('allows authenticated users to follow a safe next query path', async () => {
    const guard = mocks.getGuard();
    if (!guard) throw new Error('Missing route guard');
    mocks.getUser.mockResolvedValue({ id: 'u-1', username: 'alice' });

    const result = await guard({
      name: 'dashboard',
      query: { next: '/security' },
      path: '/',
    });

    expect(result).toBe('/security');
    expect(mocks.hydrateFromServer).toHaveBeenCalledWith('alice');
  });

  it('ignores unsafe next query values for authenticated users', async () => {
    const guard = mocks.getGuard();
    if (!guard) throw new Error('Missing route guard');
    mocks.getUser.mockResolvedValue({ id: 'u-1', username: 'alice' });

    const result = await guard({
      name: 'dashboard',
      query: { next: '//evil.example' },
      path: '/',
    });

    expect(result).toBe(true);
  });

  it('allows authenticated users without next query to continue normally', async () => {
    const guard = mocks.getGuard();
    if (!guard) throw new Error('Missing route guard');
    mocks.getUser.mockResolvedValue({ id: 'u-1', username: 'alice' });

    const result = await guard({
      name: 'dashboard',
      query: {},
      path: '/',
    });

    expect(result).toBe(true);
  });

  it('does not wait for preference hydration before resolving navigation', async () => {
    const guard = mocks.getGuard();
    if (!guard) throw new Error('Missing route guard');
    mocks.getUser.mockResolvedValue({ username: 'alice' });
    mocks.hydrateFromServer.mockReturnValue(new Promise(() => {}));

    await expect(guard({ name: 'dashboard', query: {}, path: '/' })).resolves.toBe(true);
    expect(mocks.hydrateFromServer).toHaveBeenCalledWith('alice');
  });
  describe('API key review after a recovery-code sign-in', () => {
    const reviewLocation = { path: '/config', query: { tab: 'apiKeys' } };

    beforeEach(() => {
      useApiKeyReview().setApiKeyReviewPending(false);
    });

    it('sends every other route to the API keys view', async () => {
      const guard = mocks.getGuard();
      if (!guard) throw new Error('Missing route guard');
      mocks.getUser.mockResolvedValue({ username: 'alice', apiKeyReviewPending: true });

      await expect(guard({ name: 'dashboard', query: {}, path: '/' })).resolves.toEqual(
        reviewLocation,
      );
      await expect(
        guard({ name: 'config', query: { tab: 'profile' }, path: '/config' }),
      ).resolves.toEqual(reviewLocation);
      await expect(guard({ name: 'config', query: {}, path: '/config' })).resolves.toEqual(
        reviewLocation,
      );
      expect(useApiKeyReview().pending.value).toBe(true);
    });

    it('tells the preference sync who signed in before redirecting to the review', async () => {
      const guard = mocks.getGuard();
      if (!guard) throw new Error('Missing route guard');
      mocks.getUser.mockResolvedValue({ username: 'bob', apiKeyReviewPending: true });

      await expect(guard({ name: 'dashboard', query: {}, path: '/' })).resolves.toEqual(
        reviewLocation,
      );
      expect(mocks.syncAuthenticatedUser).toHaveBeenCalledWith('bob');
      expect(mocks.hydrateFromServer).not.toHaveBeenCalled();
    });

    it('lets the API keys view through and ignores a next path while pending', async () => {
      const guard = mocks.getGuard();
      if (!guard) throw new Error('Missing route guard');
      mocks.getUser.mockResolvedValue({ username: 'alice', apiKeyReviewPending: true });

      await expect(
        guard({ name: 'config', query: { tab: 'apiKeys', next: '/security' }, path: '/config' }),
      ).resolves.toBe(true);
      expect(mocks.hydrateFromServer).toHaveBeenCalledWith('alice');
    });

    it('keeps the login route reachable', async () => {
      const guard = mocks.getGuard();
      if (!guard) throw new Error('Missing route guard');

      await expect(guard({ name: 'login', query: {}, path: '/login' })).resolves.toBe(true);
    });

    it('releases the guard once the server stops reporting the flag', async () => {
      const guard = mocks.getGuard();
      if (!guard) throw new Error('Missing route guard');
      useApiKeyReview().setApiKeyReviewPending(true);
      mocks.getUser.mockResolvedValue({ username: 'alice' });

      await expect(guard({ name: 'dashboard', query: {}, path: '/' })).resolves.toBe(true);
      expect(useApiKeyReview().pending.value).toBe(false);
    });
  });

  describe('role gating', () => {
    const viewer = { username: 'v', role: 'viewer', scopes: ['read'] };
    const admin = { username: 'a', role: 'admin', scopes: ['read', 'admin'] };
    const config = (query: Record<string, unknown> = {}) => ({
      name: 'config',
      query,
      path: '/config',
    });

    afterEach(() => setCurrentAuthority(undefined));

    it('records the role and scopes from /auth/user', async () => {
      mocks.getUser.mockResolvedValue(viewer);
      await mocks.getGuard()?.({ name: 'containers', query: {}, path: '/containers' });
      expect(can('read')).toBe(true);
      expect(can('containers:update')).toBe(false);
    });

    it('sends a viewer away from settings but not from profile or appearance', async () => {
      const guard = mocks.getGuard();
      mocks.getUser.mockResolvedValue(viewer);
      expect(await guard?.(config())).toEqual({ path: '/' });
      expect(await guard?.(config({ tab: ['apiKeys'] }))).toEqual({ path: '/' });
      expect(await guard?.(config({ tab: 'profile' }))).not.toEqual({ path: '/' });
      expect(await guard?.(config({ tab: 'appearance' }))).not.toEqual({ path: '/' });
    });

    it('never holds a viewer or operator on an API key review they cannot open', async () => {
      const guard = mocks.getGuard();
      for (const role of [viewer, { username: 'o', role: 'operator', scopes: ['read'] }]) {
        mocks.getUser.mockResolvedValue({ ...role, apiKeyReviewPending: true });
        await expect(guard?.({ name: 'dashboard', query: {}, path: '/' })).resolves.toBe(true);
        expect(useApiKeyReview().pending.value).toBe(false);
      }
    });

    it('lets an operator open their API keys but nothing else in settings, and still refuses a viewer', async () => {
      const guard = mocks.getGuard();
      mocks.getUser.mockResolvedValue({
        username: 'o',
        role: 'operator',
        scopes: ['read', 'containers:update'],
      });
      expect(await guard?.(config({ tab: 'apiKeys' }))).not.toEqual({ path: '/' });
      expect(await guard?.(config({ tab: ['apiKeys'] }))).not.toEqual({ path: '/' });
      expect(await guard?.(config({ tab: 'groupPolicies' }))).toEqual({ path: '/' });
      expect(await guard?.(config())).toEqual({ path: '/' });

      mocks.getUser.mockResolvedValue(viewer);
      expect(await guard?.(config({ tab: 'apiKeys' }))).toEqual({ path: '/' });
    });

    it('still holds an admin who can manage keys on the review', async () => {
      const guard = mocks.getGuard();
      mocks.getUser.mockResolvedValue({
        username: 'a',
        role: 'admin',
        scopes: ['read', 'admin', 'api-keys:manage'],
        apiKeyReviewPending: true,
      });
      await expect(guard?.({ name: 'dashboard', query: {}, path: '/' })).resolves.toEqual({
        path: '/config',
        query: { tab: 'apiKeys' },
      });
    });

    it('lets an admin, and a server that sends no role, into settings', async () => {
      const guard = mocks.getGuard();
      mocks.getUser.mockResolvedValue(admin);
      expect(await guard?.(config())).not.toEqual({ path: '/' });
      mocks.getUser.mockResolvedValue({ username: 'old' });
      expect(await guard?.(config())).not.toEqual({ path: '/' });
    });
  });
});
