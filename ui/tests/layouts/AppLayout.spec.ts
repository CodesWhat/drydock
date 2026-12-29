import { flushPromises, type VueWrapper } from '@vue/test-utils';
import { i18n, SUPPORTED_LOCALES, setI18nLocale } from '@/boot/i18n';
import { setCurrentAuthority } from '@/composables/useCan';
import { useShortcutsOverlay } from '@/composables/useShortcutsOverlay';
import AppLayout from '@/layouts/AppLayout.vue';
import { mountWithPlugins } from '../helpers/mount';

const {
  mockRoute,
  mockRouterPush,
  mockRouterReplace,
  mockGetAgents,
  mockGetUser,
  mockLogout,
  mockGetAllAuthentications,
  mockGetAllContainers,
  mockGetEffectiveDisplayIcon,
  mockGetApprovalSummary,
  mockGetAllNotificationRules,
  mockGetAllRegistries,
  mockGetServer,
  mockGetAllTriggers,
  mockGetAllWatchers,
  mockSseConnect,
  mockSseDisconnect,
  mockLoadRecentItems,
  mockSaveRecentItems,
} = vi.hoisted(() => ({
  mockRoute: { path: '/', name: 'dashboard', query: {}, params: {} },
  mockRouterPush: vi.fn(),
  mockRouterReplace: vi.fn(),
  mockGetAgents: vi.fn(),
  mockGetUser: vi.fn(),
  mockLogout: vi.fn(),
  mockGetAllAuthentications: vi.fn(),
  mockGetAllContainers: vi.fn(),
  mockGetEffectiveDisplayIcon: vi.fn(),
  mockGetApprovalSummary: vi.fn(),
  mockGetAllNotificationRules: vi.fn(),
  mockGetAllRegistries: vi.fn(),
  mockGetServer: vi.fn(),
  mockGetAllTriggers: vi.fn(),
  mockGetAllWatchers: vi.fn(),
  mockSseConnect: vi.fn(),
  mockSseDisconnect: vi.fn(),
  mockLoadRecentItems: vi.fn(),
  mockSaveRecentItems: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mockRouterPush, replace: mockRouterReplace }),
  useRoute: () => mockRoute,
}));

const mobile = vi.hoisted(() => ({ __v_isRef: true, value: false }));
vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({
    isMobile: mobile,
    windowNarrow: { __v_isRef: true, value: false },
  }),
}));

vi.mock('@/composables/useIcons', () => ({
  useIcons: () => ({
    icon: vi.fn(() => ''),
  }),
}));

vi.mock('@/theme/useTheme', () => ({
  useTheme: () => ({
    isDark: { value: false },
  }),
}));

vi.mock('@/layouts/recentStorage', () => ({
  loadRecentItems: (...args: unknown[]) => mockLoadRecentItems(...args),
  saveRecentItems: (...args: unknown[]) => mockSaveRecentItems(...args),
}));

vi.mock('@/services/agent', () => ({
  getAgents: (...args: unknown[]) => mockGetAgents(...args),
}));

vi.mock('@/services/auth', () => ({
  getUser: (...args: unknown[]) => mockGetUser(...args),
  logout: (...args: unknown[]) => mockLogout(...args),
}));

vi.mock('@/services/authentication', () => ({
  getAllAuthentications: (...args: unknown[]) => mockGetAllAuthentications(...args),
}));

vi.mock('@/services/container', () => ({
  getAllContainers: (...args: unknown[]) => mockGetAllContainers(...args),
}));

vi.mock('@/services/image-icon', () => ({
  getEffectiveDisplayIcon: (...args: unknown[]) => mockGetEffectiveDisplayIcon(...args),
}));

vi.mock('@/services/approval', () => ({
  getApprovalSummary: (...args: unknown[]) => mockGetApprovalSummary(...args),
}));

vi.mock('@/services/notification', () => ({
  getAllNotificationRules: (...args: unknown[]) => mockGetAllNotificationRules(...args),
}));

vi.mock('@/services/registry', () => ({
  getAllRegistries: (...args: unknown[]) => mockGetAllRegistries(...args),
}));

vi.mock('@/services/server', () => ({
  getServer: (...args: unknown[]) => mockGetServer(...args),
}));

vi.mock('@/services/trigger', () => ({
  getAllTriggers: (...args: unknown[]) => mockGetAllTriggers(...args),
}));

vi.mock('@/services/watcher', () => ({
  getAllWatchers: (...args: unknown[]) => mockGetAllWatchers(...args),
}));

vi.mock('@/services/sse', () => ({
  default: {
    connect: (...args: unknown[]) => mockSseConnect(...args),
    disconnect: (...args: unknown[]) => mockSseDisconnect(...args),
  },
}));

// Every layout listens on the window, so one left mounted would take the next test's keys.
const mountedWrappers: VueWrapper[] = [];

function mountLayout(stubs: Record<string, unknown> = {}, attachTo?: Element) {
  const wrapper = mountWithPlugins(AppLayout, {
    shallow: true,
    ...(attachTo ? { attachTo } : {}),
    global: {
      stubs: {
        RouterLink: true,
        AppButton: false,
        RouterView: true,
        NotificationBell: true,
        ThemeToggle: true,
        AnnouncementBanner: false,
        'i18n-t': false,
        ...stubs,
      },
    },
  });
  mountedWrappers.push(wrapper);
  return wrapper;
}

describe('AppLayout', () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mobile.value = false;
    mockRoute.path = '/';
    // Module-level state: a test that presses '?' would leave it open for the next.
    useShortcutsOverlay().close();
    setI18nLocale('en');
    localStorage.clear();
    sessionStorage.clear();
    mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
    mockGetAllContainers.mockResolvedValue([]);
    mockGetAgents.mockResolvedValue([]);
    mockGetAllTriggers.mockResolvedValue([]);
    mockGetAllWatchers.mockResolvedValue([]);
    mockGetAllRegistries.mockResolvedValue([]);
    mockGetServer.mockResolvedValue({
      compatibility: {
        legacyInputs: {
          total: 0,
          env: { total: 0, keys: [] },
          label: { total: 0, keys: [] },
        },
        curlHealthcheckOverride: {
          detected: false,
        },
      },
    });
    mockGetAllAuthentications.mockResolvedValue([]);
    mockGetApprovalSummary.mockResolvedValue({ pending: 0, deferred: 0, decidedToday: 0 });
    mockGetAllNotificationRules.mockResolvedValue([]);
    mockGetEffectiveDisplayIcon.mockReturnValue('docker');
    mockGetUser.mockResolvedValue(null);
    mockLoadRecentItems.mockReturnValue([]);
  });

  afterEach(() => {
    for (const wrapper of new Set(mountedWrappers.splice(0))) {
      wrapper.unmount();
    }
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe('search localization', () => {
    it.each(['fr', 'ar'] as const)(
      'updates all cached resource results and recents in %s without refetching',
      async (locale) => {
        mockGetAgents.mockResolvedValue([
          { name: 'remote', connected: true, host: 'server', port: 3000 },
          { name: 'offline', connected: false },
        ]);
        mockGetAllTriggers.mockResolvedValue([
          { id: 'slack.notice', name: 'notice', type: 'slack' },
        ]);
        mockGetAllWatchers.mockResolvedValue([
          { id: 'docker.local', name: 'local', type: 'docker' },
        ]);
        mockGetAllRegistries.mockResolvedValue([{ id: 'hub.public', name: 'public', type: 'hub' }]);
        mockGetAllAuthentications.mockResolvedValue([
          { id: 'oidc.auth', name: 'auth', type: 'oidc' },
        ]);
        mockGetAllNotificationRules.mockResolvedValue([{ id: 'updates', name: 'updates' }]);
        const wrapper = mountLayout({ teleport: true, AppButton: false });
        mountedWrappers.push(wrapper);
        await flushPromises();
        const state = wrapper.vm as unknown as {
          showSearch: boolean;
          searchQuery: string;
          searchResourceResults: { id: string; subtitle: string; query: { q: string } }[];
          hydratedRecentSearchResults: { subtitle: string }[];
          searchResults: { id: string }[];
          recordRecentSearchResult: (result: unknown) => void;
        };
        state.showSearch = true;
        await flushPromises();
        const fetchers = [
          mockGetAgents,
          mockGetAllTriggers,
          mockGetAllWatchers,
          mockGetAllRegistries,
          mockGetAllAuthentications,
          mockGetAllNotificationRules,
        ];
        const calls = fetchers.map((fetcher) => fetcher.mock.calls.length);
        const originalQueries = state.searchResourceResults.map((result) => result.query);
        state.recordRecentSearchResult(state.searchResourceResults[0]);
        setI18nLocale(locale);
        await flushPromises();
        const { t } = i18n.global;
        const expected = [
          t('appShell.layout.search.agentSubtitle', {
            status: t('agentsView.list.status.connected'),
            host: 'server:3000',
          }),
          t('appShell.layout.search.agentSubtitle', {
            status: t('agentsView.list.status.disconnected'),
            host: t('appShell.layout.search.unknownHost'),
          }),
          t('appShell.layout.search.triggerSubtitle', { type: 'slack' }),
          t('appShell.layout.search.watcherSubtitle', { type: 'docker' }),
          t('appShell.layout.search.registrySubtitle', { type: 'hub' }),
          t('appShell.layout.search.authSubtitle', { type: 'oidc' }),
          t('appShell.layout.search.notificationSubtitle', { id: 'updates' }),
        ];
        expect(state.searchResourceResults.map((result) => result.subtitle)).toEqual(expected);
        expect(state.hydratedRecentSearchResults[0].subtitle).toBe(expected[0]);
        expect(state.searchResourceResults.map((result) => result.query)).toEqual(originalQueries);
        state.searchQuery = 'remote';
        await flushPromises();
        expect(wrapper.find('[role="dialog"]').text()).toContain(expected[0]);
        for (const query of [t('agentsView.list.status.connected'), 'connected']) {
          state.searchQuery = query;
          await flushPromises();
          expect(state.searchResults).toContainEqual(
            expect.objectContaining({ id: 'agent:remote' }),
          );
        }
        expect(fetchers.map((fetcher) => fetcher.mock.calls.length)).toEqual(calls);
      },
    );

    it.each([
      ['/', 'pages'],
      ['@', 'runtime'],
      ['#', 'config'],
    ])('localizes the %s prefix badge while preserving its %s filter', async (prefix, scope) => {
      const wrapper = mountLayout({ teleport: true, AppButton: false });
      mountedWrappers.push(wrapper);
      await flushPromises();
      const state = wrapper.vm as unknown as {
        showSearch: boolean;
        searchQuery: string;
        scopePrefixLabel: string;
        effectiveSearchScope: string;
      };
      state.showSearch = true;
      await flushPromises();
      state.searchQuery = `${prefix} web`;
      for (const locale of ['fr', 'ar'] as const) {
        setI18nLocale(locale);
        await flushPromises();
        const expected = `${prefix} ${i18n.global.t(`appShell.layout.search.scope.${scope}`)}`;
        expect(state.scopePrefixLabel).toBe(expected);
        expect(state.effectiveSearchScope).toBe(scope);
        expect(wrapper.find('[role="dialog"]').text()).toContain(expected);
      }
    });

    it.each(['trigger', 'watcher', 'registry', 'auth'] as const)(
      'localizes missing %s type without changing identity or a literal provider name',
      async (kind) => {
        setI18nLocale('fr');
        const mock = {
          trigger: mockGetAllTriggers,
          watcher: mockGetAllWatchers,
          registry: mockGetAllRegistries,
          auth: mockGetAllAuthentications,
        }[kind];
        mock.mockResolvedValue([{ name: 'missing' }, { name: 'named', type: 'unknown' }]);
        const wrapper = mountLayout();
        mountedWrappers.push(wrapper);
        await flushPromises();
        const state = wrapper.vm as unknown as {
          searchResourceResults: { id: string; subtitle: string }[];
        };
        expect(state.searchResourceResults[0]).toMatchObject({
          id: `${kind}:unknown.missing`,
          subtitle: i18n.global.t(`appShell.layout.search.${kind}Subtitle`, {
            type: i18n.global.t('common.unknown'),
          }),
        });
        expect(state.searchResourceResults[1]).toMatchObject({
          id: `${kind}:unknown.named`,
          subtitle: i18n.global.t(`appShell.layout.search.${kind}Subtitle`, { type: 'unknown' }),
        });
      },
    );

    it.each(SUPPORTED_LOCALES)('localizes status and missing metadata in %s', async (locale) => {
      setI18nLocale(locale);
      mockGetAllContainers.mockResolvedValue([
        { id: 'web', name: 'web', status: 'running' },
        { id: 'sparse', name: 'sparse' },
      ]);
      const wrapper = mountLayout({ teleport: true, AppButton: false });
      mountedWrappers.push(wrapper);
      await flushPromises();
      const state = wrapper.vm as unknown as {
        showSearch: boolean;
        searchQuery: string;
        containerSearchResults: { subtitle: string }[];
      };
      const { t, te } = i18n.global;
      expect(te('appShell.layout.search.unknownImage', locale)).toBe(true);
      expect(te('appShell.layout.search.localHost', locale)).toBe(true);
      const expected = t('appShell.layout.search.containerSubtitle', {
        image: t('appShell.layout.search.unknownImage'),
        status: t('containersView.status.running'),
        host: t('appShell.layout.search.localHost'),
      });
      expect(state.containerSearchResults[0].subtitle).toBe(expected);
      expect(state.containerSearchResults[1].subtitle).toContain(t('common.unknown'));
      state.showSearch = true;
      state.searchQuery = 'web';
      await flushPromises();
      expect(wrapper.find('[role="dialog"]').text()).toContain(expected);
    });

    it('relocalizes current and recent results without refetching or translating resource names', async () => {
      mockGetAllContainers.mockResolvedValue([
        {
          id: 'web',
          name: 'web',
          status: 'running',
          agent: 'local',
          image: { name: 'unknown image' },
        },
      ]);
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();
      const state = wrapper.vm as unknown as {
        searchQuery: string;
        containerSearchResults: { id: string; subtitle: string }[];
        hydratedRecentSearchResults: { subtitle: string }[];
        searchResults: { id: string }[];
        recordRecentSearchResult: (result: unknown) => void;
      };
      state.recordRecentSearchResult(state.containerSearchResults[0]);
      const calls = mockGetAllContainers.mock.calls.length;
      for (const locale of ['fr', 'ar'] as const) {
        setI18nLocale(locale);
        await flushPromises();
        const status = i18n.global.t('containersView.status.running');
        const expected = i18n.global.t('appShell.layout.search.containerSubtitle', {
          image: 'unknown image',
          status,
          host: 'local',
        });
        expect(state.containerSearchResults[0].subtitle).toBe(expected);
        expect(state.hydratedRecentSearchResults[0].subtitle).toBe(expected);
        state.searchQuery = status;
        await flushPromises();
        expect(state.searchResults).toContainEqual(
          expect.objectContaining({ id: 'container:web' }),
        );
        state.searchQuery = 'running';
        await flushPromises();
        expect(state.searchResults).toContainEqual(
          expect.objectContaining({ id: 'container:web' }),
        );
      }
      expect(mockGetAllContainers).toHaveBeenCalledTimes(calls);
    });

    it('localizes SSE replacements and preserves an unfamiliar status and watcher name', async () => {
      setI18nLocale('fr');
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();
      const emit = mockSseConnect.mock.calls[0][0].emit;
      const state = wrapper.vm as unknown as { containerSearchResults: { subtitle: string }[] };
      emit('container-added', { id: 'web', status: 'paused', watcher: 'local' });
      await flushPromises();
      expect(state.containerSearchResults[0].subtitle).toBe(
        i18n.global.t('appShell.layout.search.containerSubtitle', {
          image: i18n.global.t('appShell.layout.search.unknownImage'),
          status: i18n.global.t('containersView.status.paused'),
          host: 'local',
        }),
      );
      emit('container-updated', { id: 'web', status: 'future-state', watcher: 'local' });
      await flushPromises();
      expect(state.containerSearchResults[0].subtitle).toContain('future-state');
      expect(state.containerSearchResults[0].subtitle).toContain('local');
    });
  });

  describe('layout fallback localization', () => {
    it.each([
      ['ar', 'مستخدم'],
      ['de', 'Benutzer'],
      ['it', 'Utente'],
      ['ja', 'ユーザー'],
      ['ko', '사용자'],
      ['nl', 'Gebruiker'],
      ['pl', 'Użytkownik'],
      ['pt-BR', 'Usuário'],
      ['tr', 'Kullanıcı'],
      ['uk', 'Користувач'],
      ['vi', 'Người dùng'],
      ['zh-CN', '用户'],
      ['zh-TW', '使用者'],
    ] as const)(
      'updates mounted fallback labels in %s without refetching',
      async (locale, user) => {
        mockRoute.path = '/containers/example/logs';
        const wrapper = mountLayout({ AppButton: false });
        mountedWrappers.push(wrapper);
        await flushPromises();
        await wrapper.get('button[aria-label="User menu"]').trigger('click');
        expect(wrapper.get('.user-menu-wrapper .truncate').text()).toBe('User');

        setI18nLocale(locale);
        await flushPromises();

        expect(wrapper.get('[data-test="topbar-title"]').text()).toBe(
          i18n.global.t('appShell.layout.nav.activity'),
        );
        expect(wrapper.get('.user-menu-wrapper .truncate').text()).toBe(user);
        expect(mockGetUser).toHaveBeenCalledTimes(1);
        expect(mockRouterPush).not.toHaveBeenCalled();
        expect(mockLogout).not.toHaveBeenCalled();
      },
    );

    it.each([
      { username: 'User', displayName: 'Dashboard', expected: 'User' },
      { displayName: 'User', expected: 'User' },
    ])('preserves the supplied identity $expected across locale changes', async (user) => {
      mockGetUser.mockResolvedValue(user);
      const wrapper = mountLayout({ AppButton: false });
      mountedWrappers.push(wrapper);
      await flushPromises();
      await wrapper.get('button[aria-label="User menu"]').trigger('click');

      for (const locale of ['fr', 'ar'] as const) {
        setI18nLocale(locale);
        await flushPromises();
        expect(wrapper.get('.user-menu-wrapper .truncate').text()).toBe(user.expected);
      }
      expect(mockGetUser).toHaveBeenCalledTimes(1);
      expect(mockLogout).not.toHaveBeenCalled();
    });
  });

  describe('page shortcuts', () => {
    afterEach(() => {
      setCurrentAuthority(undefined);
      Object.assign(mockRoute, { query: {} });
    });

    async function mountPage(path: string) {
      mockRoute.path = path;
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();
      return wrapper;
    }

    const menuFor = (wrapper: VueWrapper) =>
      wrapper.get('details:has(summary[aria-label="Page shortcuts"])');

    it.each([
      ['/notifications', 'Failed deliveries', '/notifications/outbox?status=dead-letter'],
      ['/triggers', 'Failed deliveries', '/notifications/outbox?status=dead-letter'],
      ['/watchers', 'Registries', '/registries'],
      ['/registries', 'Watchers', '/watchers'],
      ['/security', 'Images', '/images'],
      ['/images', 'Security', '/security'],
      ['/config', 'Auth', '/auth'],
      ['/config', 'API Explorer', '/api-explorer'],
      ['/auth', 'Profile', '/config?tab=profile'],
    ])('offers %s a %s shortcut', async (path, label, destination) => {
      const wrapper = await mountPage(path);
      const menu = menuFor(wrapper);
      menu.element.setAttribute('open', '');
      const button = menu.findAll('button').find((option) => option.text() === label);
      expect(button).toBeDefined();
      await button!.trigger('click');
      expect(mockRouterPush).toHaveBeenCalledWith(destination);
      expect(menu.element.hasAttribute('open')).toBe(false);
    });

    it.each([
      { role: 'admin', scopes: ['read', 'admin'], seesPolicies: true },
      { role: 'viewer', scopes: ['read'], seesPolicies: false },
    ])('offers approval shortcuts for a $role', async ({ role, scopes, seesPolicies }) => {
      setCurrentAuthority({ role, scopes });
      const wrapper = await mountPage('/approvals');
      const menu = menuFor(wrapper);
      const labels = menu.findAll('button').map((button) => button.text());
      expect(labels).toEqual(
        seesPolicies ? ['Group policies', 'Audit', 'Containers'] : ['Audit', 'Containers'],
      );
      if (seesPolicies) {
        await menu.get('button').trigger('click');
        expect(mockRouterPush).toHaveBeenCalledWith('/config?tab=groupPolicies');
      }
    });

    it('offers an operator their keys from API Explorer', async () => {
      setCurrentAuthority({ role: 'operator', scopes: ['read'] });
      const wrapper = await mountPage('/api-explorer');
      const button = menuFor(wrapper).get('button');
      expect(button.text()).toBe('API keys');
      await button.trigger('click');
      expect(mockRouterPush).toHaveBeenCalledWith('/config?tab=apiKeys');
    });

    it('has no key shortcut for a viewer in API Explorer', async () => {
      setCurrentAuthority({ role: 'viewer', scopes: ['read'] });
      const wrapper = await mountPage('/api-explorer');
      expect(wrapper.find('summary[aria-label="Page shortcuts"]').exists()).toBe(false);
    });

    it.each([
      ['apiKeys', 'API keys'],
      ['appearance', 'Appearance'],
      ['profile', 'Profile'],
      ['groupPolicies', 'Group policies'],
      ['users', 'Users'],
    ])('titles the %s settings tab', async (tab, title) => {
      Object.assign(mockRoute, { query: { tab } });
      const wrapper = await mountPage('/config');
      expect(wrapper.get('[data-test="topbar-title"]').text()).toBe(title);
    });

    it('dismisses an open menu outside and returns focus to its summary on Escape', async () => {
      const wrapper = await mountPage('/watchers');
      document.body.appendChild(wrapper.element);
      const menu = menuFor(wrapper);
      const summary = menu.get('summary');
      try {
        menu.element.setAttribute('open', '');
        await menu.get('button').trigger('pointerdown');
        expect(menu.element.hasAttribute('open')).toBe(true);
        await wrapper.get('main').trigger('pointerdown');
        expect(menu.element.hasAttribute('open')).toBe(false);

        menu.element.setAttribute('open', '');
        await menu.get('button').trigger('keydown', { key: 'Escape' });
        expect(menu.element.hasAttribute('open')).toBe(false);
        expect(document.activeElement).toBe(summary.element);
      } finally {
        wrapper.element.remove();
      }
    });
  });

  describe('layout spacing', () => {
    it('opens fleet health from the grouped Fleet entry', async () => {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();

      const navItem = wrapper
        .findAll('.nav-item-wrapper')
        .find((candidate) => candidate.text().includes('Fleet'));

      expect(navItem).toBeDefined();
      await navItem?.trigger('click');
      expect(mockRouterPush).toHaveBeenCalledWith('/fleet');
    });

    it.each([
      ['/notifications/outbox', 'Activity', 'Outbox'],
      ['/agents', 'Fleet', 'Agents'],
      ['/images', 'Inventory', 'Images'],
      ['/images/builds/build-1', 'Inventory', 'Builds'],
      ['/triggers', 'Automation', 'Triggers'],
      ['/containers/abc123/logs', 'Activity', 'System logs'],
    ])('groups %s and marks the active tab', async (path, group, tab) => {
      const previous = mockRoute.path;
      mockRoute.path = path;
      try {
        const wrapper = mountLayout();
        mountedWrappers.push(wrapper);
        await flushPromises();
        expect(wrapper.get('aside nav [aria-current]').text()).toContain(group);
        expect(wrapper.get('.workspace-tabs [aria-current]').text()).toBe(tab);
        expect(wrapper.get('[data-test="topbar-title"]').text()).toBe(group);
        const menu = wrapper.get('details');
        menu.element.setAttribute('open', '');
        await menu.trigger('keydown', { key: 'Escape' });
        expect(menu.element.hasAttribute('open')).toBe(false);
      } finally {
        mockRoute.path = previous;
      }
    });

    it('loads the build activity badge for an admin when image builds are enabled', async () => {
      mockRoute.path = '/images';
      setCurrentAuthority({ role: 'admin', scopes: ['admin'] });
      mockGetServer.mockResolvedValue({ configuration: { feature: { imagebuilds: true } } });
      const admin = mountLayout();
      mountedWrappers.push(admin);
      await flushPromises();
      expect(admin.find('.workspace-tabs build-activity-badge-stub').exists()).toBe(true);

      setCurrentAuthority({ role: 'viewer', scopes: ['read'] });
      const viewer = mountLayout();
      mountedWrappers.push(viewer);
      await flushPromises();
      expect(viewer.find('.workspace-tabs build-activity-badge-stub').exists()).toBe(false);
    });

    it('applies asymmetric horizontal padding on main: ps-6 start, pe-[9px] end', async () => {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();

      const main = wrapper.find('main');
      expect(main.exists()).toBe(true);
      expect(main.classes()).toContain('sm:ps-6');
      expect(main.classes()).toContain('sm:pe-[9px]');
    });

    it('renders the top-bar page title as the page h1', async () => {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();

      const title = wrapper.get('[data-test="topbar-title"]');
      expect(title.element.tagName).toBe('H1');
      expect(wrapper.findAll('h1')).toHaveLength(1);
    });

    it('leaves the h1 to the container logs page, which renders its own', async () => {
      const originalPath = mockRoute.path;
      mockRoute.path = '/containers/abc123/logs';
      try {
        const wrapper = mountLayout();
        mountedWrappers.push(wrapper);
        await flushPromises();

        expect(wrapper.get('[data-test="topbar-title"]').element.tagName).toBe('SPAN');
        expect(wrapper.findAll('h1')).toHaveLength(0);
      } finally {
        mockRoute.path = originalPath;
      }
    });

    it('exposes the matched route name on the main content landmark', async () => {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();

      expect(wrapper.find('main').attributes('data-route-name')).toBe('dashboard');
    });

    it('does not use symmetric horizontal padding on main', async () => {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();

      const main = wrapper.find('main');
      expect(main.classes()).not.toContain('sm:px-6');
    });

    it('truncates long usernames in the user menu header', async () => {
      const longUsername = 'avery-long-username-that-should-not-expand-the-menu';
      mockGetUser.mockResolvedValue({ username: longUsername });

      const wrapper = mountLayout({
        AppButton: {
          inheritAttrs: false,
          template: '<button v-bind="$attrs"><slot /></button>',
        },
      });
      mountedWrappers.push(wrapper);
      await flushPromises();

      const userMenuButton = wrapper.find('button[aria-label="User menu"]');
      expect(userMenuButton.exists()).toBe(true);
      await userMenuButton.trigger('click');
      await flushPromises();

      const header = wrapper
        .findAll('div')
        .find((candidate) => candidate.text().trim() === longUsername);

      expect(header).toBeDefined();
      expect(header?.classes()).toContain('max-w-[220px]');
      expect(header?.classes()).toContain('truncate');
    });
  });

  it('starts connectivity polling only after a disconnect event', async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    try {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();

      expect(setIntervalSpy).not.toHaveBeenCalled();

      const emit = mockSseConnect.mock.calls[0]?.[0]?.emit as
        | ((event: string, payload?: unknown) => void)
        | undefined;
      expect(emit).toBeTypeOf('function');

      emit?.('connection-lost');
      await flushPromises();

      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 5_000);
    } finally {
      setIntervalSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  describe('role gating', () => {
    const navRoutes = (wrapper: VueWrapper) =>
      (
        wrapper.vm as unknown as { navGroups: Array<{ items: Array<{ route: string }> }> }
      ).navGroups.flatMap((group) => group.items.map((item) => item.route));

    afterEach(() => setCurrentAuthority(undefined));

    it('hides the general settings entry and names the role for a viewer', async () => {
      setCurrentAuthority({ role: 'viewer', scopes: ['read'] });
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();
      expect(navRoutes(wrapper)).not.toContain('/config');
      expect(navRoutes(wrapper)).toContain('/containers');
      expect((wrapper.vm as unknown as { roleLabel: string }).roleLabel).toBe('Viewer');
    });

    describe('API keys entry in the user menu', () => {
      async function openUserMenu() {
        const wrapper = mountLayout({ AppButton: false });
        mountedWrappers.push(wrapper);
        await flushPromises();
        await wrapper.get('button[aria-label="User menu"]').trigger('click');
        return wrapper;
      }

      it('gives an operator a way to their own keys, since they have no settings entry', async () => {
        setCurrentAuthority({
          role: 'operator',
          scopes: ['read', 'containers:watch', 'containers:update'],
        });
        const wrapper = await openUserMenu();
        expect(navRoutes(wrapper)).not.toContain('/config');

        const item = wrapper.get('[data-testid="user-menu-api-keys"]');
        expect(item.text()).toBe('API keys');
        await item.trigger('click');
        expect(mockRouterPush).toHaveBeenCalledWith({
          path: '/config',
          query: { tab: 'apiKeys' },
        });
      });

      it.each([
        ['a viewer', { role: 'viewer', scopes: ['read'] }],
        [
          'an admin, who has the settings entry',
          { role: 'admin', scopes: ['read', 'admin', 'api-keys:manage'] },
        ],
      ])('is not offered to %s', async (_label, authority) => {
        setCurrentAuthority(authority);
        const wrapper = await openUserMenu();
        expect(wrapper.find('[data-testid="user-menu-api-keys"]').exists()).toBe(false);
      });
    });

    it('keeps the API explorer in the nav for a viewer, who can read the API', async () => {
      setCurrentAuthority({ role: 'viewer', scopes: ['read'] });
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();

      expect(navRoutes(wrapper)).toContain('/api-explorer');
      const navItem = wrapper
        .findAll('.nav-item-wrapper')
        .find((candidate) => candidate.text().includes('API Explorer'));
      expect(navItem).toBeDefined();
      await navItem?.trigger('click');
      expect(mockRouterPush).toHaveBeenCalledWith('/api-explorer');
    });

    it('keeps the settings entry for an admin and when the role is unknown', async () => {
      setCurrentAuthority({ role: 'admin', scopes: ['admin'] });
      const admin = mountLayout();
      mountedWrappers.push(admin);
      await flushPromises();
      expect(navRoutes(admin)).toContain('/config');
      expect((admin.vm as unknown as { roleLabel: string }).roleLabel).toBe('Admin');

      setCurrentAuthority(undefined);
      const unknown = mountLayout();
      mountedWrappers.push(unknown);
      await flushPromises();
      expect(navRoutes(unknown)).toContain('/config');
      expect((unknown.vm as unknown as { roleLabel: string }).roleLabel).toBe('');
    });
  });

  describe('approvals sidebar badge', () => {
    it('renders the pending count fetched on mount', async () => {
      mockGetApprovalSummary.mockResolvedValue({ pending: 4, deferred: 1, decidedToday: 0 });
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();
      expect(wrapper.text()).toContain('4');
      // aria-label replaces the button's text, so the count has to be part of it.
      expect(wrapper.find('aside nav button[aria-label="Approvals 4"]').exists()).toBe(true);
    });

    it('shows no badge when there are no pending approvals', async () => {
      mockGetApprovalSummary.mockResolvedValue({ pending: 0, deferred: 0, decidedToday: 0 });
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();
      expect(wrapper.vm).toBeTruthy();
    });

    it('stays empty when the summary fetch fails', async () => {
      mockGetApprovalSummary.mockRejectedValue(new Error('network error'));
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();
      expect(wrapper.vm).toBeTruthy();
    });

    it.each([
      ['approval-created', 'dd:sse-approval-created'],
      ['approval-decided', 'dd:sse-approval-decided'],
      ['approval-resolved', 'dd:sse-approval-resolved'],
    ])(
      'forwards %s bus events to %s and updates the badge count',
      async (busEvent, windowEvent) => {
        const listener = vi.fn();
        window.addEventListener(windowEvent, listener);
        const wrapper = mountLayout();
        mountedWrappers.push(wrapper);
        await flushPromises();
        const emit = mockSseConnect.mock.calls[0]?.[0]?.emit as (
          event: string,
          payload?: unknown,
        ) => void;
        emit(busEvent, {
          id: 'approval-1',
          containerId: 'container-1',
          containerName: 'app',
          decision: 'pending',
          pendingCount: 7,
        });
        await flushPromises();
        expect(listener).toHaveBeenCalledOnce();
        expect(wrapper.text()).toContain('7');
        window.removeEventListener(windowEvent, listener);
      },
    );

    it('clears the badge when a resolved event carries a zero pending count', async () => {
      mockGetApprovalSummary.mockResolvedValue({ pending: 2, deferred: 0, decidedToday: 0 });
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();
      expect(wrapper.text()).toContain('2');
      const emit = mockSseConnect.mock.calls[0]?.[0]?.emit as (
        event: string,
        payload?: unknown,
      ) => void;
      emit('approval-resolved', {
        id: 'approval-1',
        containerId: 'container-1',
        containerName: 'app',
        decision: 'pending',
        pendingCount: 0,
      });
      await flushPromises();
      expect(wrapper.text()).not.toContain('2');
    });

    it('ignores a malformed approval payload', async () => {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();
      const emit = mockSseConnect.mock.calls[0]?.[0]?.emit as (
        event: string,
        payload?: unknown,
      ) => void;
      expect(() => emit('approval-created', undefined)).not.toThrow();
      expect(() => emit('approval-created', 'not-an-object')).not.toThrow();
      expect(() => emit('approval-created', { pendingCount: 'nope' })).not.toThrow();
    });
  });

  it('forwards preference update bus events to a window CustomEvent', async () => {
    const listener = vi.fn();
    window.addEventListener('dd:sse-preferences-updated', listener);
    const wrapper = mountLayout();
    mountedWrappers.push(wrapper);
    await flushPromises();
    const emit = mockSseConnect.mock.calls[0]?.[0]?.emit as (
      event: string,
      payload: unknown,
    ) => void;
    emit('preferences-updated', { username: 'alice' });
    expect(listener).toHaveBeenCalledOnce();
    expect((listener.mock.calls[0][0] as CustomEvent).detail).toEqual({ username: 'alice' });
    window.removeEventListener('dd:sse-preferences-updated', listener);
  });

  it('stops connectivity polling when SSE reconnects', async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    try {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();

      const emit = mockSseConnect.mock.calls[0]?.[0]?.emit as
        | ((event: string, payload?: unknown) => void)
        | undefined;
      expect(emit).toBeTypeOf('function');

      emit?.('connection-lost');
      await flushPromises();

      const pollTimer = setIntervalSpy.mock.results[0]?.value;
      emit?.('sse:connected');
      await flushPromises();

      expect(clearIntervalSpy).toHaveBeenCalledWith(pollTimer);
    } finally {
      clearIntervalSpy.mockRestore();
      setIntervalSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('flags the server unreachable and shows no blocking overlay unless a self-update is running', async () => {
    const { useConnectivity } = await import('@/composables/useConnectivity');
    const wrapper = mountLayout({ teleport: false, Transition: false });
    mountedWrappers.push(wrapper);
    await flushPromises();
    const emit = mockSseConnect.mock.calls[0]?.[0]?.emit as (
      event: string,
      payload?: unknown,
    ) => void;

    emit('connection-lost');
    await flushPromises();
    expect(useConnectivity().status.value).toBe('server-unreachable');
    expect(document.body.innerHTML).not.toContain('disconnect-bounce');

    emit('sse:connected');
    await flushPromises();
    expect(useConnectivity().status.value).toBe('online');

    emit('self-update', { opId: 'abc12345' });
    await flushPromises();
    expect(document.body.innerHTML).toContain('disconnect-bounce');
  });

  it('stops connectivity polling when connectivity check succeeds', async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    mockFetch.mockResolvedValue({ ok: true, status: 200 } as Response);

    try {
      const wrapper = mountLayout({ teleport: false });
      mountedWrappers.push(wrapper);
      await flushPromises();

      const emit = mockSseConnect.mock.calls[0]?.[0]?.emit as
        | ((event: string, payload?: unknown) => void)
        | undefined;
      expect(emit).toBeTypeOf('function');

      emit?.('connection-lost');
      await flushPromises();

      const pollTimer = setIntervalSpy.mock.results[0]?.value;

      vi.advanceTimersByTime(5_000);
      await flushPromises();

      expect(mockFetch).toHaveBeenCalledWith('/auth/user', {
        credentials: 'include',
        redirect: 'manual',
      });
      expect(mockSseDisconnect).toHaveBeenCalledTimes(1);
      expect(clearIntervalSpy).toHaveBeenCalledWith(pollTimer);
    } finally {
      clearIntervalSpy.mockRestore();
      setIntervalSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('patches sidebar image and security counts through real SSE callbacks without a reload', async () => {
    const wrapper = mountLayout();
    mountedWrappers.push(wrapper);
    await flushPromises();
    const emit = mockSseConnect.mock.calls[0][0].emit;
    const baselineCalls = mockGetAllContainers.mock.calls.length;
    const state = wrapper.vm as unknown as {
      searchContainers: { id: string; image: string; hasSecurityIssues: boolean }[];
      containerCount: string;
      securityIssueCount: string;
    };

    emit('container-added', {
      id: 'web',
      name: 'web',
      image: { name: 'library/nginx', tag: { value: '1.27' } },
      security: { scan: { summary: { critical: '2', high: 0 } } },
    });
    await flushPromises();
    expect(state.searchContainers).toEqual([
      expect.objectContaining({ id: 'web', image: 'library/nginx:1.27', hasSecurityIssues: true }),
    ]);
    expect(state.containerCount).toBe('1');
    expect(state.securityIssueCount).toBe('1');
    expect(
      wrapper
        .findAll('.nav-item-wrapper')
        .find((item) => item.text().includes('Security'))
        ?.text(),
    ).toContain('1');

    emit('container-updated', { id: 'web' });
    await flushPromises();
    expect(state.searchContainers).toEqual([
      expect.objectContaining({ id: 'web', image: '', hasSecurityIssues: false }),
    ]);
    expect(state.securityIssueCount).toBe('');
    emit('container-added', { name: 'name-only', image: { name: 'redis' } });
    emit('container-removed', { id: 'web' });
    await flushPromises();
    expect(state.searchContainers).toEqual([
      expect.objectContaining({ id: 'name-only', image: 'redis' }),
    ]);
    expect(state.containerCount).toBe('1');
    expect(mockGetAllContainers).toHaveBeenCalledTimes(baselineCalls);
  });

  it.each([
    { image: null, security: null },
    { image: 'nginx:latest', security: false },
    { image: [], security: [] },
    { image: { name: 'nginx', tag: 3 }, security: { scan: 'pending' } },
    { image: { name: 'nginx', tag: { value: '' } }, security: { scan: { summary: null } } },
  ])('keeps malformed nested SSE fields at their existing sidebar defaults: %j', async (nested) => {
    const wrapper = mountLayout();
    mountedWrappers.push(wrapper);
    await flushPromises();
    const emit = mockSseConnect.mock.calls[0][0].emit;
    const baselineCalls = mockGetAllContainers.mock.calls.length;
    expect(() => emit('container-added', { id: 'sparse', ...nested })).not.toThrow();
    await flushPromises();
    const state = wrapper.vm as unknown as {
      searchContainers: { image: string; hasSecurityIssues: boolean }[];
    };
    expect(state.searchContainers[0]).toMatchObject({
      image:
        typeof nested.image === 'object' && nested.image && 'name' in nested.image ? 'nginx' : '',
      hasSecurityIssues: false,
    });
    expect(mockGetAllContainers).toHaveBeenCalledTimes(baselineCalls);
  });

  it('keeps identity-free SSE payloads on the debounced refresh path', async () => {
    vi.useFakeTimers();
    const wrapper = mountLayout();
    mountedWrappers.push(wrapper);
    await flushPromises();
    const emit = mockSseConnect.mock.calls[0][0].emit;
    const baselineCalls = mockGetAllContainers.mock.calls.length;
    emit('container-updated', { image: { name: 'unowned' } });
    await flushPromises();
    expect(mockGetAllContainers).toHaveBeenCalledTimes(baselineCalls);
    await vi.advanceTimersByTimeAsync(800);
    expect(mockGetAllContainers).toHaveBeenCalledTimes(baselineCalls + 1);
  });

  it('debounces burst scan/container SSE events into one sidebar refresh', async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();

      const emit = mockSseConnect.mock.calls[0]?.[0]?.emit as
        | ((event: string, payload?: unknown) => void)
        | undefined;
      expect(emit).toBeTypeOf('function');

      const baselineCalls = mockGetAllContainers.mock.calls.length;

      emit?.('container-changed');
      emit?.('scan-completed');
      emit?.('container-changed');
      await flushPromises();

      expect(mockGetAllContainers).toHaveBeenCalledTimes(baselineCalls);

      vi.advanceTimersByTime(799);
      await flushPromises();
      expect(mockGetAllContainers).toHaveBeenCalledTimes(baselineCalls);

      vi.advanceTimersByTime(1);
      await flushPromises();
      expect(mockGetAllContainers).toHaveBeenCalledTimes(baselineCalls + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears pending SSE sidebar refresh on unmount', async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();

      const emit = mockSseConnect.mock.calls[0]?.[0]?.emit as
        | ((event: string, payload?: unknown) => void)
        | undefined;
      expect(emit).toBeTypeOf('function');

      const baselineCalls = mockGetAllContainers.mock.calls.length;

      emit?.('scan-completed');
      await flushPromises();
      wrapper.unmount();

      vi.advanceTimersByTime(800);
      await flushPromises();
      expect(mockGetAllContainers).toHaveBeenCalledTimes(baselineCalls);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not render retired OIDC or password-hash banners from stale metadata', async () => {
    mockGetAllAuthentications.mockResolvedValue([
      {
        id: 'oidc.legacy',
        type: 'oidc',
        configuration: { discovery: 'http://legacy.example.com' },
      },
      {
        id: 'basic.legacy',
        type: 'basic',
        metadata: { usesLegacyHash: true },
      },
    ]);

    const wrapper = mountLayout();
    mountedWrappers.push(wrapper);
    await flushPromises();

    expect(wrapper.find('[data-testid="oidc-http-compat-banner"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="sha-hash-deprecation-banner"]').exists()).toBe(false);
  });

  it.each([{ keys: [] }, { keys: ['dd.trigger.include'] }])(
    'routes Trivy to worker guidance independently of labels %j',
    async ({ keys }) => {
      mockGetServer.mockResolvedValue({
        compatibility: {
          legacyInputs: {
            total: 1 + keys.length,
            env: { total: 1, keys: ['DD_SECURITY_SCANNER=trivy'] },
            label: { total: keys.length, keys },
          },
        },
      });
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();
      const scanner = wrapper.get('[data-testid="scanner-deprecation-banner"]');
      expect(scanner.text()).toContain('Trivy');
      expect(scanner.get('a').attributes('href')).toContain('#bundled-trivy-cosign');
      const legacy = wrapper.find('[data-testid="legacy-config-deprecation-banner"]');
      expect(legacy.exists()).toBe(keys.length > 0);
      if (keys.length) {
        expect(legacy.text()).toContain(keys[0]);
        expect(legacy.text()).not.toContain('DD_SECURITY_SCANNER');
      }
    },
  );

  it('shows a legacy trigger env banner with truncated key preview', async () => {
    mockGetServer.mockResolvedValue({
      compatibility: {
        legacyInputs: {
          total: 20,
          env: {
            total: 20,
            keys: [
              'DD_TRIGGER_DOCKER_LOCAL_AUTO',
              'DD_TRIGGER_DOCKER_LOCAL_PRUNE',
              'DD_TRIGGER_DOCKER_LOCAL_INCLUDE',
              'DD_TRIGGER_DOCKER_LOCAL_EXCLUDE',
              'DD_TRIGGER_DOCKER_LOCAL_NOTIFY',
              'DD_TRIGGER_DOCKER_LOCAL_INTERVAL',
              'DD_TRIGGER_DOCKER_LOCAL_TIMEOUT',
              'DD_TRIGGER_DOCKER_LOCAL_MODE',
            ],
          },
          label: { total: 0, keys: [] },
        },
      },
    });

    const wrapper = mountLayout();
    mountedWrappers.push(wrapper);
    await flushPromises();

    const banner = wrapper.find('[data-testid="legacy-config-deprecation-banner"]');
    expect(banner.exists()).toBe(true);
    expect(banner.text()).toContain('8 legacy trigger inputs detected');
    expect(banner.text()).toContain('Env keys (8):');
    expect(banner.text()).toContain('DD_TRIGGER_DOCKER_LOCAL_AUTO');
    expect(banner.text()).toContain('(+2 more)');
    expect(banner.text()).toContain('DD_ACTION_*');
    expect(banner.text()).toContain('DD_NOTIFICATION_*');
    expect(banner.text()).toContain('View migration guide');

    const link = wrapper.find('[data-testid="legacy-config-deprecation-banner-link"]');
    expect(link.attributes('href')).toBe(
      'https://getdrydock.com/docs/deprecations#legacy-trigger-prefix',
    );
  });

  it('renders the legacy trigger banner title in the active non-English locale', async () => {
    setI18nLocale('de');
    mockGetServer.mockResolvedValue({
      compatibility: {
        legacyInputs: {
          total: 2,
          env: { total: 2, keys: ['DD_TRIGGER_DOCKER_LOCAL_AUTO'] },
          label: { total: 0, keys: [] },
        },
      },
    });

    const wrapper = mountLayout();
    mountedWrappers.push(wrapper);
    await flushPromises();

    const banner = wrapper.find('[data-testid="legacy-config-deprecation-banner"]');
    expect(banner.text()).toContain('1 Legacy-Konfigurationsalias erkannt');
    expect(banner.text()).not.toContain('1 legacy trigger input detected');
  });

  it('shows consolidated legacy config banner when only labels are detected', async () => {
    mockGetServer.mockResolvedValue({
      compatibility: {
        legacyInputs: {
          total: 3,
          env: { total: 0, keys: [] },
          label: {
            total: 3,
            keys: ['dd.trigger.include', 'dd.trigger.exclude'],
          },
        },
      },
    });

    const wrapper = mountLayout();
    mountedWrappers.push(wrapper);
    await flushPromises();

    const banner = wrapper.find('[data-testid="legacy-config-deprecation-banner"]');
    expect(banner.exists()).toBe(true);
    expect(banner.text()).toContain('2 legacy trigger inputs detected');
    expect(banner.text()).toContain('Label keys (2):');
    expect(banner.text()).toContain('dd.trigger.include');
  });

  it('shows a legacy API path deprecation banner when server reports API path usage', async () => {
    mockGetServer.mockResolvedValue({
      compatibility: {
        legacyInputs: {
          total: 7,
          env: { total: 0, keys: [] },
          label: { total: 0, keys: [] },
          api: {
            total: 7,
            keys: ['/api/containers', '/api/settings'],
          },
        },
      },
    });

    const wrapper = mountLayout();
    mountedWrappers.push(wrapper);
    await flushPromises();

    const banner = wrapper.find('[data-testid="legacy-api-path-deprecation-banner"]');
    expect(banner.exists()).toBe(true);
    expect(banner.text()).toContain('Unversioned API requests (7)');
    expect(banner.text()).toContain('/api/containers');
    expect(banner.text()).toContain('/api/*');
    expect(banner.text()).toContain('410');
    expect(banner.text()).toContain('/api/v1/*');
    expect(banner.text()).toContain('DD_COMPAT_WUDCARD=true');
    expect(banner.text()).toContain('View migration guide');

    const link = wrapper.find('[data-testid="legacy-api-path-deprecation-banner-link"]');
    expect(link.attributes('href')).toBe(
      'https://getdrydock.com/docs/deprecations#unversioned-api-paths',
    );
  });

  it('names the resource, client and last-seen time for removed API path hits', async () => {
    const lastSeen = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    mockGetServer.mockResolvedValue({
      compatibility: {
        legacyInputs: {
          total: 4,
          env: { total: 0, keys: [] },
          label: { total: 0, keys: [] },
          api: {
            total: 4,
            keys: [
              '/api/containers/* via homepage',
              '/api/app/* via none',
              '/api/store/* via other',
              '/api/log/* via curl',
              'unmatched via browser',
              '/api/icons/* via wget',
              '/api/stats/* via node',
              '/api/watchers/* via python',
            ],
            lastSeen: {
              '/api/containers/* via homepage': lastSeen,
              '/api/app/* via none': 42,
              '/api/store/* via other': lastSeen,
            },
          },
        },
      },
    });

    const wrapper = mountLayout();
    mountedWrappers.push(wrapper);
    await flushPromises();

    const banner = wrapper.find('[data-testid="legacy-api-path-deprecation-banner"]');
    const text = banner.text();
    expect(text).toContain('/api/containers/* from homepage, last seen');
    expect(text).toContain('/api/app/* from no user agent');
    expect(text).not.toContain('/api/app/* from no user agent, last seen');
    expect(text).toContain('/api/store/* from other client, last seen');
    expect(text).toContain('(+2 more)');
    expect(text).toContain('server log');
    expect(banner.findAll('[data-testid="legacy-api-path-caller"]').length).toBe(7);
  });

  it('shows legacy api keys without a client suffix as recorded and ignores malformed last-seen data', async () => {
    mockGetServer.mockResolvedValue({
      compatibility: {
        legacyInputs: {
          total: 1,
          env: { total: 0, keys: [] },
          label: { total: 0, keys: [] },
          api: { total: 1, keys: ['/api/containers/'], lastSeen: ['nope'] },
        },
      },
    });

    const wrapper = mountLayout();
    mountedWrappers.push(wrapper);
    await flushPromises();

    const banner = wrapper.find('[data-testid="legacy-api-path-deprecation-banner"]');
    expect(banner.text()).toContain('/api/containers/');
    expect(banner.text()).not.toContain('last seen');
  });

  it('shows a curl healthcheck deprecation banner when server reports a custom override', async () => {
    mockGetServer.mockResolvedValue({
      compatibility: {
        legacyInputs: {
          total: 0,
          env: { total: 0, keys: [] },
          label: { total: 0, keys: [] },
        },
        curlHealthcheckOverride: {
          detected: true,
          commandPreview: 'CMD-SHELL curl --fail http://localhost:3000/health || exit 1',
        },
      },
    });

    const wrapper = mountLayout();
    mountedWrappers.push(wrapper);
    await flushPromises();

    const banner = wrapper.find('[data-testid="curl-healthcheck-deprecation-banner"]');
    expect(banner.exists()).toBe(true);
    expect(banner.text()).toContain('custom curl-based healthcheck override');
    expect(banner.text()).toContain('v1.7.0');
    expect(banner.text()).toContain('/bin/healthcheck');
    expect(banner.text()).toContain('View migration guide');

    const link = wrapper.find('[data-testid="curl-healthcheck-deprecation-banner-link"]');
    expect(link.attributes('href')).toBe(
      'https://getdrydock.com/docs/deprecations#curl-healthcheck-override',
    );
  });

  it('dismisses consolidated legacy config banner', async () => {
    mockGetServer.mockResolvedValue({
      compatibility: {
        legacyInputs: {
          total: 2,
          env: { total: 1, keys: ['DD_TRIGGER_DOCKER_LOCAL_AUTO'] },
          label: { total: 1, keys: ['wud.watch'] },
        },
      },
    });

    const wrapper = mountLayout({ AppButton: true });
    mountedWrappers.push(wrapper);
    await flushPromises();

    expect(wrapper.find('[data-testid="legacy-config-deprecation-banner"]').exists()).toBe(true);

    await wrapper
      .find(
        '[data-testid="legacy-config-deprecation-banner-dismiss-forever"] input[type="checkbox"]',
      )
      .setValue(true);
    await wrapper
      .find('[data-testid="legacy-config-deprecation-banner-dismiss-session"]')
      .trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="legacy-config-deprecation-banner"]').exists()).toBe(false);
    expect(localStorage.getItem('dd-banner-legacy-config-v1')).toBe('true');
  });

  describe('self-update connectivity polling', () => {
    function setupSelfUpdateTest() {
      vi.useFakeTimers();
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
      return { setIntervalSpy, clearIntervalSpy };
    }

    function getEmit(wrapper: VueWrapper) {
      void wrapper;
      return mockSseConnect.mock.calls[0]?.[0]?.emit as
        | ((event: string, payload?: unknown) => void)
        | undefined;
    }

    it('polls status endpoint (not /auth/user) when self-update mode is active with opId', async () => {
      const { setIntervalSpy, clearIntervalSpy } = setupSelfUpdateTest();
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ status: 'in-progress' }),
      } as unknown as Response);

      try {
        const wrapper = mountLayout();
        mountedWrappers.push(wrapper);
        await flushPromises();

        const emit = getEmit(wrapper);
        expect(emit).toBeTypeOf('function');

        emit?.('self-update', { opId: 'abc-123' });
        await flushPromises();

        vi.advanceTimersByTime(5_000);
        await flushPromises();

        expect(mockFetch).toHaveBeenCalledWith('/api/v1/self-update/abc-123/status', {
          credentials: 'include',
          redirect: 'manual',
        });
        expect(mockFetch).not.toHaveBeenCalledWith('/auth/user', expect.anything());
      } finally {
        clearIntervalSpy.mockRestore();
        setIntervalSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('does not recover when status is in-progress — keeps polling', async () => {
      const { setIntervalSpy, clearIntervalSpy } = setupSelfUpdateTest();
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ status: 'in-progress' }),
      } as unknown as Response);

      try {
        const wrapper = mountLayout();
        mountedWrappers.push(wrapper);
        await flushPromises();

        const emit = getEmit(wrapper);
        emit?.('self-update', { opId: 'abc-123' });
        await flushPromises();

        const pollTimer = setIntervalSpy.mock.results[0]?.value;
        const fetchCallsBefore = mockFetch.mock.calls.length;

        vi.advanceTimersByTime(5_000);
        await flushPromises();

        expect(mockSseDisconnect).not.toHaveBeenCalled();
        expect(clearIntervalSpy).not.toHaveBeenCalledWith(pollTimer);

        // A second poll tick still fires.
        vi.advanceTimersByTime(5_000);
        await flushPromises();

        expect(mockFetch.mock.calls.length - fetchCallsBefore).toBe(2);
        expect(mockSseDisconnect).not.toHaveBeenCalled();
      } finally {
        clearIntervalSpy.mockRestore();
        setIntervalSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it.each([['succeeded'], ['rolled-back'], ['expired']])(
      'recovers when status is %s',
      async (terminalStatus) => {
        const { setIntervalSpy, clearIntervalSpy } = setupSelfUpdateTest();
        mockFetch.mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ status: terminalStatus }),
        } as unknown as Response);

        try {
          const wrapper = mountLayout();
          mountedWrappers.push(wrapper);
          await flushPromises();

          const emit = getEmit(wrapper);
          emit?.('self-update', { opId: 'abc-123' });
          await flushPromises();

          const pollTimer = setIntervalSpy.mock.results[0]?.value;

          vi.advanceTimersByTime(5_000);
          await flushPromises();

          expect(mockSseDisconnect).toHaveBeenCalledTimes(1);
          expect(clearIntervalSpy).toHaveBeenCalledWith(pollTimer);
        } finally {
          clearIntervalSpy.mockRestore();
          setIntervalSpy.mockRestore();
          vi.useRealTimers();
        }
      },
    );

    it('recovers on 404 (operation unknown)', async () => {
      const { setIntervalSpy, clearIntervalSpy } = setupSelfUpdateTest();
      mockFetch.mockResolvedValue({ ok: false, status: 404 } as Response);

      try {
        const wrapper = mountLayout();
        mountedWrappers.push(wrapper);
        await flushPromises();

        const emit = getEmit(wrapper);
        emit?.('self-update', { opId: 'abc-123' });
        await flushPromises();

        const pollTimer = setIntervalSpy.mock.results[0]?.value;

        vi.advanceTimersByTime(5_000);
        await flushPromises();

        expect(mockSseDisconnect).toHaveBeenCalledTimes(1);
        expect(clearIntervalSpy).toHaveBeenCalledWith(pollTimer);
      } finally {
        clearIntervalSpy.mockRestore();
        setIntervalSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('does not recover on 500 — keeps polling', async () => {
      const { setIntervalSpy, clearIntervalSpy } = setupSelfUpdateTest();
      mockFetch.mockResolvedValue({ ok: false, status: 500 } as Response);

      try {
        const wrapper = mountLayout();
        mountedWrappers.push(wrapper);
        await flushPromises();

        const emit = getEmit(wrapper);
        emit?.('self-update', { opId: 'abc-123' });
        await flushPromises();

        const pollTimer = setIntervalSpy.mock.results[0]?.value;

        vi.advanceTimersByTime(5_000);
        await flushPromises();

        expect(mockSseDisconnect).not.toHaveBeenCalled();
        expect(clearIntervalSpy).not.toHaveBeenCalledWith(pollTimer);
      } finally {
        clearIntervalSpy.mockRestore();
        setIntervalSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('does not recover on fetch rejection (mid-restart network error)', async () => {
      const { setIntervalSpy, clearIntervalSpy } = setupSelfUpdateTest();
      mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

      try {
        const wrapper = mountLayout();
        mountedWrappers.push(wrapper);
        await flushPromises();

        const emit = getEmit(wrapper);
        emit?.('self-update', { opId: 'abc-123' });
        await flushPromises();

        const pollTimer = setIntervalSpy.mock.results[0]?.value;

        vi.advanceTimersByTime(5_000);
        await flushPromises();

        expect(mockSseDisconnect).not.toHaveBeenCalled();
        expect(clearIntervalSpy).not.toHaveBeenCalledWith(pollTimer);
      } finally {
        clearIntervalSpy.mockRestore();
        setIntervalSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('does not recover when response body is unparseable', async () => {
      const { setIntervalSpy, clearIntervalSpy } = setupSelfUpdateTest();
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token');
        },
      } as unknown as Response);

      try {
        const wrapper = mountLayout();
        mountedWrappers.push(wrapper);
        await flushPromises();

        const emit = getEmit(wrapper);
        emit?.('self-update', { opId: 'abc-123' });
        await flushPromises();

        const pollTimer = setIntervalSpy.mock.results[0]?.value;

        vi.advanceTimersByTime(5_000);
        await flushPromises();

        expect(mockSseDisconnect).not.toHaveBeenCalled();
        expect(clearIntervalSpy).not.toHaveBeenCalledWith(pollTimer);
      } finally {
        clearIntervalSpy.mockRestore();
        setIntervalSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('falls back to /auth/user when self-update event has no opId, and recovers on 200', async () => {
      const { setIntervalSpy, clearIntervalSpy } = setupSelfUpdateTest();
      mockFetch.mockResolvedValue({ ok: true, status: 200 } as Response);

      try {
        const wrapper = mountLayout();
        mountedWrappers.push(wrapper);
        await flushPromises();

        const emit = getEmit(wrapper);
        // Emit self-update without opId
        emit?.('self-update', {});
        await flushPromises();

        const pollTimer = setIntervalSpy.mock.results[0]?.value;

        vi.advanceTimersByTime(5_000);
        await flushPromises();

        expect(mockFetch).toHaveBeenCalledWith('/auth/user', {
          credentials: 'include',
          redirect: 'manual',
        });
        expect(mockFetch).not.toHaveBeenCalledWith(
          expect.stringContaining('/api/v1/self-update'),
          expect.anything(),
        );
        expect(mockSseDisconnect).toHaveBeenCalledTimes(1);
        expect(clearIntervalSpy).toHaveBeenCalledWith(pollTimer);
      } finally {
        clearIntervalSpy.mockRestore();
        setIntervalSpy.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  it('renders search hint footer connector text through i18n keys', async () => {
    // Un-stub Teleport so the search overlay (teleported to body) actually renders its content.
    const wrapper = mountLayout({ teleport: false });
    mountedWrappers.push(wrapper);
    await flushPromises();

    // Open the search overlay by setting the reactive state directly (deterministic in shallow mount).
    (wrapper.vm as unknown as { showSearch: boolean }).showSearch = true;
    await flushPromises();

    // With no scope prefix the v-else branch renders the connector fragments via i18n keys
    // (slashComma / atOrConnector / hashSemicolon).
    const rendered = `${document.body.textContent ?? ''}${wrapper.html()}`;
    expect(rendered).toContain(', or');
    expect(rendered).toContain('; use');
  });

  describe('sidebar landmark', () => {
    it('names the sidebar navigation so it can be told apart from the other landmarks', async () => {
      const wrapper = await mountLayout();
      expect(wrapper.find('aside nav').attributes('aria-label')).toBe('Navigation');
    });
  });

  describe('about dialog keyboard access', () => {
    it('takes focus, then closes on Escape and hands focus back', async () => {
      const wrapper = mountLayout(
        {
          teleport: false,
          AppIconButton: {
            inheritAttrs: false,
            template: '<button v-bind="$attrs"><slot /></button>',
          },
        },
        document.body,
      );
      mountedWrappers.push(wrapper);
      await flushPromises();
      const trigger = wrapper.get('button[aria-label="About Drydock"]')
        .element as HTMLButtonElement;
      trigger.focus();
      trigger.click();
      await flushPromises();
      const dialog = document.querySelector('[aria-labelledby="about-dialog-title"]');
      expect(dialog?.contains(document.activeElement)).toBe(true);

      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flushPromises();

      expect(document.querySelector('[aria-labelledby="about-dialog-title"]')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });
  });

  describe('overlay Escape', () => {
    const teleported = {
      teleport: false,
      AppIconButton: {
        inheritAttrs: false,
        template: '<button v-bind="$attrs"><slot /></button>',
      },
    };

    function pressEscapeWithListenerBehind() {
      const behind = vi.fn();
      globalThis.addEventListener('keydown', behind);
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      globalThis.removeEventListener('keydown', behind);
      return behind;
    }

    it.each([
      ['About', 'button[aria-label="About Drydock"]'],
      ['user menu', 'button[aria-label="User menu"]'],
      ['mobile menu', 'button[aria-label="Open menu"]'],
    ])('closes the %s without reaching what is behind it', async (name, selector) => {
      mobile.value = name === 'mobile menu';
      const wrapper = mountLayout(teleported, document.body);
      mountedWrappers.push(wrapper);
      await flushPromises();
      await wrapper.get(selector).trigger('click');
      await flushPromises();

      const behind = pressEscapeWithListenerBehind();
      await flushPromises();

      expect(behind).not.toHaveBeenCalled();
      // Closed, so the next Escape belongs to the page again.
      expect(pressEscapeWithListenerBehind()).toHaveBeenCalledTimes(1);
    });

    it('closes the search overlay without reaching what is behind it', async () => {
      const wrapper = mountLayout(teleported, document.body);
      mountedWrappers.push(wrapper);
      await flushPromises();
      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true }));
      await flushPromises();

      expect(pressEscapeWithListenerBehind()).not.toHaveBeenCalled();
      await flushPromises();
      expect(pressEscapeWithListenerBehind()).toHaveBeenCalledTimes(1);
    });

    it('closes the page shortcuts menu without reaching what is behind it', async () => {
      mockRoute.path = '/registries';
      const wrapper = mountLayout(teleported, document.body);
      mountedWrappers.push(wrapper);
      await flushPromises();
      const menu = wrapper.get('details').element as HTMLDetailsElement;
      menu.open = true;

      expect(pressEscapeWithListenerBehind()).not.toHaveBeenCalled();
      expect(menu.open).toBe(false);
    });

    it('closes the keyboard shortcuts overlay first', async () => {
      const wrapper = mountLayout(teleported, document.body);
      mountedWrappers.push(wrapper);
      await flushPromises();
      await wrapper.get('button[aria-label="About Drydock"]').trigger('click');
      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: '?' }));
      await flushPromises();

      expect(pressEscapeWithListenerBehind()).not.toHaveBeenCalled();
      await flushPromises();
      expect(document.querySelector('[aria-labelledby="about-dialog-title"]')).not.toBeNull();
      expect(pressEscapeWithListenerBehind()).not.toHaveBeenCalled();
      await flushPromises();
      expect(document.querySelector('[aria-labelledby="about-dialog-title"]')).toBeNull();
    });
  });

  describe('about dialog version', () => {
    async function openAboutDialog(appInfos: Record<string, unknown>) {
      mockFetch.mockImplementation(async (url: string) =>
        url === '/api/v1/app' ? { ok: true, json: async () => appInfos } : undefined,
      );

      // Un-stub Teleport so the about dialog (teleported to body) renders its content.
      const wrapper = mountLayout({
        teleport: false,
        AppIconButton: {
          inheritAttrs: false,
          template: '<button v-bind="$attrs"><slot /></button>',
        },
      });
      mountedWrappers.push(wrapper);
      await flushPromises();

      await wrapper.find('button[aria-label="About Drydock"]').trigger('click');
      await flushPromises();

      return `${document.body.textContent ?? ''}${wrapper.text()}`;
    }

    it('links to star the repo on GitHub with a safe rel', async () => {
      await openAboutDialog({ name: 'drydock', version: '1.6.1' });
      const link = document.body.querySelector('a[data-test="about-star-link"]');
      expect(link?.getAttribute('href')).toBe('https://github.com/CodesWhat/drydock');
      expect(link?.getAttribute('target')).toBe('_blank');
      expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
      expect(link?.textContent?.trim()).toBe('Like Drydock? Star it on GitHub');
    });

    it('shows the base version as the headline and the build beneath it', async () => {
      const rendered = await openAboutDialog({
        name: 'drydock',
        version: '1.6.1',
        build: '1.6.1-rc.15',
      });

      expect(rendered).toContain('v1.6.1');
      expect(rendered).not.toContain('v1.6.1-rc.15');
      expect(rendered).toContain('Build 1.6.1-rc.15');
    });

    it('renders the build value in its own left-to-right element', async () => {
      await openAboutDialog({ name: 'drydock', version: '1.6.1', build: '1.6.1-rc.15' });

      const value = Array.from(document.body.querySelectorAll('[dir="ltr"]')).find(
        (el) => el.textContent === '1.6.1-rc.15',
      );
      expect(value).toBeDefined();
      expect(value?.parentElement?.textContent).toBe('Build 1.6.1-rc.15');
    });

    it('shows no build when it matches the version', async () => {
      const rendered = await openAboutDialog({ name: 'drydock', version: '1.6.1', build: '1.6.1' });

      expect(rendered).toContain('v1.6.1');
      expect(rendered).not.toContain('Build');
    });

    it('shows no build when an older server reports only a version', async () => {
      const rendered = await openAboutDialog({ name: 'drydock', version: '1.6.1-rc.15' });

      expect(rendered).toContain('v1.6.1-rc.15');
      expect(rendered).not.toContain('Build');
    });

    it('shows no version or build when app infos carry no version', async () => {
      const rendered = await openAboutDialog({});

      expect(rendered).toContain('Docker container update manager');
      expect(rendered).not.toContain('Build');
    });
  });

  describe('keyboard shortcuts wiring', () => {
    it('pressing "/" outside a text input opens the search overlay', async () => {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();

      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: '/' }));
      await flushPromises();

      expect((wrapper.vm as unknown as { showSearch: boolean }).showSearch).toBe(true);
    });

    it('pressing "/" closes an open mobile menu before opening search, matching the sidebar search button', async () => {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();

      (wrapper.vm as unknown as { isMobileMenuOpen: boolean }).isMobileMenuOpen = true;
      await flushPromises();

      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: '/' }));
      await flushPromises();

      expect((wrapper.vm as unknown as { isMobileMenuOpen: boolean }).isMobileMenuOpen).toBe(false);
      expect((wrapper.vm as unknown as { showSearch: boolean }).showSearch).toBe(true);
    });

    it('returns focus to the menu button when the drawer closes to show search', async () => {
      mobile.value = true;
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();
      const menu = wrapper.get('header button[aria-label="Open menu"]');
      expect(wrapper.get('aside').attributes('inert')).toBeDefined();
      await menu.trigger('click');
      expect(wrapper.get('aside').attributes('inert')).toBeUndefined();
      const focus = vi.spyOn(menu.element as HTMLButtonElement, 'focus');
      await wrapper.get('aside button[aria-label="Search"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('aside').attributes('inert')).toBeDefined();
      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flushPromises();
      expect(focus).toHaveBeenCalledOnce();
    });

    it('returns focus to the sidebar search control after Escape', async () => {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();
      const trigger = wrapper.get('aside button[aria-label="Search"]');
      const focus = vi.spyOn(trigger.element as HTMLButtonElement, 'focus');
      await trigger.trigger('click');
      await flushPromises();
      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flushPromises();
      expect(focus).toHaveBeenCalledOnce();
    });

    it('pressing Escape closes the search overlay via the shortcuts composable', async () => {
      const wrapper = mountLayout();
      mountedWrappers.push(wrapper);
      await flushPromises();

      (wrapper.vm as unknown as { showSearch: boolean }).showSearch = true;
      await flushPromises();

      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flushPromises();

      expect((wrapper.vm as unknown as { showSearch: boolean }).showSearch).toBe(false);
    });
  });
});
