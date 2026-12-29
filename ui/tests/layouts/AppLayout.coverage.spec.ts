import { flushPromises, type VueWrapper } from '@vue/test-utils';
import { i18n, setI18nLocale } from '@/boot/i18n';
import { setCurrentAuthority } from '@/composables/useCan';
import AppLayout from '@/layouts/AppLayout.vue';
import { preferences } from '@/preferences/store';
import { mountWithPlugins } from '../helpers/mount';

const ui = await vi.hoisted(async () => {
  const { reactive, ref } = await import('vue');
  return {
    route: reactive<{
      path: string;
      fullPath: string;
      name: string | undefined;
      query: object;
      params: object;
    }>({
      path: '/',
      fullPath: '/',
      name: 'dashboard',
      query: {},
      params: {},
    }),
    isMobile: ref(false),
    isDark: ref(false),
    routerPush: vi.fn(),
    routerReplace: vi.fn(),
    getAgents: vi.fn(),
    getUser: vi.fn(),
    logout: vi.fn(),
    getAllAuthentications: vi.fn(),
    getAllContainers: vi.fn(),
    getEffectiveDisplayIcon: vi.fn(),
    getApprovalSummary: vi.fn(),
    getAllNotificationRules: vi.fn(),
    getAllRegistries: vi.fn(),
    getServer: vi.fn(),
    getAllTriggers: vi.fn(),
    getAllWatchers: vi.fn(),
    sseConnect: vi.fn(),
    sseDisconnect: vi.fn(),
    loadRecentItems: vi.fn(),
    saveRecentItems: vi.fn(),
  };
});

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: ui.routerPush, replace: ui.routerReplace }),
  useRoute: () => ui.route,
}));

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({
    isMobile: ui.isMobile,
    windowNarrow: { __v_isRef: true, value: false },
  }),
}));

vi.mock('@/composables/useIcons', () => ({
  useIcons: () => ({ icon: vi.fn(() => '') }),
}));

vi.mock('@/theme/useTheme', () => ({
  useTheme: () => ({ isDark: ui.isDark }),
}));

vi.mock('@/layouts/recentStorage', () => ({
  loadRecentItems: (...args: unknown[]) => ui.loadRecentItems(...args),
  saveRecentItems: (...args: unknown[]) => ui.saveRecentItems(...args),
}));

vi.mock('@/services/agent', () => ({ getAgents: (...a: unknown[]) => ui.getAgents(...a) }));
vi.mock('@/services/auth', () => ({
  getUser: (...a: unknown[]) => ui.getUser(...a),
  logout: (...a: unknown[]) => ui.logout(...a),
}));
vi.mock('@/services/authentication', () => ({
  getAllAuthentications: (...a: unknown[]) => ui.getAllAuthentications(...a),
}));
vi.mock('@/services/container', () => ({
  getAllContainers: (...a: unknown[]) => ui.getAllContainers(...a),
}));
vi.mock('@/services/image-icon', () => ({
  getEffectiveDisplayIcon: (...a: unknown[]) => ui.getEffectiveDisplayIcon(...a),
}));
vi.mock('@/services/approval', () => ({
  getApprovalSummary: (...a: unknown[]) => ui.getApprovalSummary(...a),
}));
vi.mock('@/services/notification', () => ({
  getAllNotificationRules: (...a: unknown[]) => ui.getAllNotificationRules(...a),
}));
vi.mock('@/services/registry', () => ({
  getAllRegistries: (...a: unknown[]) => ui.getAllRegistries(...a),
}));
vi.mock('@/services/server', () => ({ getServer: (...a: unknown[]) => ui.getServer(...a) }));
vi.mock('@/services/trigger', () => ({
  getAllTriggers: (...a: unknown[]) => ui.getAllTriggers(...a),
}));
vi.mock('@/services/watcher', () => ({
  getAllWatchers: (...a: unknown[]) => ui.getAllWatchers(...a),
}));
vi.mock('@/services/sse', () => ({
  default: {
    connect: (...a: unknown[]) => ui.sseConnect(...a),
    disconnect: (...a: unknown[]) => ui.sseDisconnect(...a),
  },
}));

type Emit = (event: string, payload?: unknown) => void;

const buttonStub = {
  inheritAttrs: false,
  template: '<button v-bind="$attrs"><slot /></button>',
};

function mountLayout(
  stubs: Record<string, unknown> = {},
  errorHandler?: (error: unknown) => void,
  attachTo?: HTMLElement,
) {
  return mountWithPlugins(AppLayout, {
    shallow: true,
    attachTo,
    global: {
      config: { errorHandler },
      stubs: {
        RouterLink: true,
        RouterView: true,
        NotificationBell: true,
        ThemeToggle: true,
        AnnouncementBanner: false,
        'i18n-t': false,
        teleport: true,
        AppButton: false,
        AppIconButton: buttonStub,
        ...stubs,
      },
    },
  });
}

describe('AppLayout branch coverage', () => {
  const mounted: VueWrapper[] = [];
  let mockFetch: ReturnType<typeof vi.fn>;

  async function mountReady(
    stubs: Record<string, unknown> = {},
    errorHandler?: (error: unknown) => void,
    attachTo?: HTMLElement,
  ) {
    const wrapper = mountLayout(stubs, errorHandler, attachTo);
    mounted.push(wrapper);
    await flushPromises();
    return wrapper;
  }

  const emitter = () => ui.sseConnect.mock.calls[0][0].emit as Emit;
  const stateOf = (wrapper: VueWrapper) => wrapper.vm as unknown as Record<string, any>;
  const t = (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {});

  beforeEach(() => {
    vi.clearAllMocks();
    ui.route.path = '/';
    ui.route.fullPath = '/';
    ui.route.name = 'dashboard';
    ui.isMobile.value = false;
    ui.isDark.value = false;
    preferences.layout.sidebarCollapsed = false;
    setI18nLocale('en');
    localStorage.clear();
    sessionStorage.clear();
    mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
    ui.getAllContainers.mockResolvedValue([]);
    ui.getAgents.mockResolvedValue([]);
    ui.getAllTriggers.mockResolvedValue([]);
    ui.getAllWatchers.mockResolvedValue([]);
    ui.getAllRegistries.mockResolvedValue([]);
    ui.getServer.mockResolvedValue({ compatibility: {} });
    ui.getAllAuthentications.mockResolvedValue([]);
    ui.getApprovalSummary.mockResolvedValue({ pending: 0, deferred: 0, decidedToday: 0 });
    ui.getAllNotificationRules.mockResolvedValue([]);
    ui.getEffectiveDisplayIcon.mockReturnValue('docker');
    ui.getUser.mockResolvedValue(null);
    ui.loadRecentItems.mockReturnValue([]);
    ui.routerPush.mockResolvedValue(undefined);
  });

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) {
      wrapper.unmount();
    }
    setCurrentAuthority(undefined);
    preferences.layout.sidebarCollapsed = false;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  describe('mobile shell', () => {
    it('opens and closes the menu from the hamburger and the overlay', async () => {
      ui.isMobile.value = true;
      const wrapper = await mountReady();
      const burger = wrapper.get('header button[aria-label="Open menu"]');
      expect(burger.attributes('aria-expanded')).toBe('false');
      expect(wrapper.find('.sidebar-overlay').exists()).toBe(false);
      expect(wrapper.get('aside').classes()).toContain('-translate-x-full');

      await burger.trigger('click');
      expect(
        wrapper.get('header button[aria-label="Close menu"]').attributes('aria-expanded'),
      ).toBe('true');
      expect(wrapper.get('aside').classes()).toContain('translate-x-0');

      await wrapper.get('.sidebar-overlay').trigger('click');
      expect(wrapper.find('.sidebar-overlay').exists()).toBe(false);
    });

    it('closes the menu from the sidebar close button and after navigating', async () => {
      ui.isMobile.value = true;
      const wrapper = await mountReady();
      await wrapper.get('button[aria-label="Open menu"]').trigger('click');
      await wrapper
        .get(`aside button[aria-label="${t('appShell.layout.sidebar.closeMobileMenu')}"]`)
        .trigger('click');
      expect(stateOf(wrapper).isMobileMenuOpen).toBe(false);

      await wrapper.get('button[aria-label="Open menu"]').trigger('click');
      await wrapper.get('.nav-item-wrapper').trigger('click');
      expect(ui.routerPush).toHaveBeenCalledWith('/');
      expect(stateOf(wrapper).isMobileMenuOpen).toBe(false);
    });

    it('closes the menu when the sidebar search button opens search', async () => {
      ui.isMobile.value = true;
      const wrapper = await mountReady();
      await wrapper.get('button[aria-label="Open menu"]').trigger('click');
      await wrapper
        .get(`button[aria-label="${t('appShell.layout.sidebar.searchAriaLabel')}"]`)
        .trigger('click');
      expect(stateOf(wrapper).isMobileMenuOpen).toBe(false);
      expect(stateOf(wrapper).showSearch).toBe(true);
    });

    it('closes the menu when the route changes on mobile but leaves it on desktop', async () => {
      ui.isMobile.value = true;
      const wrapper = await mountReady();
      await wrapper.get('button[aria-label="Open menu"]').trigger('click');
      ui.route.path = '/containers';
      await flushPromises();
      expect(stateOf(wrapper).isMobileMenuOpen).toBe(false);

      stateOf(wrapper).isMobileMenuOpen = true;
      ui.isMobile.value = false;
      await flushPromises();
      expect(stateOf(wrapper).isMobileMenuOpen).toBe(false);

      stateOf(wrapper).isMobileMenuOpen = true;
      ui.route.path = '/audit';
      await flushPromises();
      expect(stateOf(wrapper).isMobileMenuOpen).toBe(true);
    });

    it('keeps the menu closed when the viewport shrinks to mobile', async () => {
      const wrapper = await mountReady();
      ui.isMobile.value = true;
      await flushPromises();
      expect(stateOf(wrapper).isMobileMenuOpen).toBe(false);
      expect(wrapper.find('header button[aria-label="Open menu"]').exists()).toBe(true);
    });

    it('keeps desktop navigation from touching the mobile menu state', async () => {
      const wrapper = await mountReady();
      stateOf(wrapper).isMobileMenuOpen = true;
      await wrapper.get('.nav-item-wrapper').trigger('click');
      expect(stateOf(wrapper).isMobileMenuOpen).toBe(true);
    });
  });

  describe('collapsed sidebar and theme', () => {
    it('collapses group labels, badges and the search hint, and toggles back', async () => {
      ui.getAllContainers.mockResolvedValue([{ id: 'a', name: 'a' }]);
      preferences.layout.sidebarCollapsed = true;
      const wrapper = await mountReady();
      expect(wrapper.get('aside').classes()).toContain('sidebar-collapsed');
      expect(wrapper.find('aside nav .uppercase').exists()).toBe(false);
      expect(wrapper.findAll('aside nav .rounded-full').length).toBeGreaterThan(0);
      expect(wrapper.find('aside .badge').exists()).toBe(false);
      expect(wrapper.find('aside kbd').exists()).toBe(false);

      await wrapper
        .get(`button[aria-label="${t('appShell.layout.sidebar.expandSidebar')}"]`)
        .trigger('click');
      expect(preferences.layout.sidebarCollapsed).toBe(false);
      expect(wrapper.find('aside nav .uppercase').exists()).toBe(true);
      expect(wrapper.find('aside .badge').exists()).toBe(true);

      await wrapper
        .get(`button[aria-label="${t('appShell.layout.sidebar.collapseSidebar')}"]`)
        .trigger('click');
      expect(preferences.layout.sidebarCollapsed).toBe(true);
    });

    it('never collapses on mobile and hides the collapse toggle', async () => {
      preferences.layout.sidebarCollapsed = true;
      ui.isMobile.value = true;
      const wrapper = await mountReady();
      expect(wrapper.get('aside').classes()).not.toContain('sidebar-collapsed');
      expect(
        wrapper
          .find(`button[aria-label="${t('appShell.layout.sidebar.collapseSidebar')}"]`)
          .exists(),
      ).toBe(false);
      expect(
        wrapper.find(`button[aria-label="${t('appShell.layout.sidebar.expandSidebar')}"]`).exists(),
      ).toBe(false);
    });

    it('applies dark theme classes and inverts the logos', async () => {
      ui.isDark.value = true;
      const wrapper = await mountReady();
      expect(wrapper.classes()).toContain('dark');
      expect(wrapper.get('aside img').attributes('style')).toContain('invert(1)');

      await wrapper.get('button[aria-label="About Drydock"]').trigger('click');
      expect(wrapper.get('img.about-swim').attributes('style')).toContain('invert(1)');

      stateOf(wrapper).showAbout = false;
      emitter()('self-update', { opId: 'abcdef1234' });
      await flushPromises();
      expect(wrapper.get('.disconnect-bounce img').attributes('style')).toContain('invert(1)');
    });

    it('flips the collapsed logo horizontally', async () => {
      preferences.layout.sidebarCollapsed = true;
      const wrapper = await mountReady();
      expect(wrapper.get('aside img').attributes('style')).toContain('scaleX(-1)');
    });
  });

  it('closes the shortcuts menu when a workspace tab changes the route', async () => {
    ui.route.path = ui.route.fullPath = '/containers';
    const wrapper = await mountReady();
    const menu = wrapper.get('details:has(summary[aria-label="Page shortcuts"])');
    menu.element.setAttribute('open', '');
    const images = wrapper.findAll('.workspace-tabs button').find((tab) => tab.text() === 'Images');
    await images!.trigger('click');
    expect(ui.routerPush).toHaveBeenCalledWith('/images');

    ui.route.path = ui.route.fullPath = '/images';
    await flushPromises();
    expect(menu.element.hasAttribute('open')).toBe(false);
    expect(wrapper.get('.workspace-tabs [aria-current]').text()).toBe('Images');
  });

  describe('top bar and user menu', () => {
    it('falls back to the dashboard label and icon on routes without a nav entry', async () => {
      ui.route.path = '/nowhere';
      ui.route.name = undefined;
      const wrapper = await mountReady();
      expect(wrapper.get('[data-test="topbar-title"]').text()).toBe(
        t('appShell.layout.nav.dashboardFallback'),
      );
      expect(wrapper.get('main').attributes('data-route-name')).toBe('');
    });

    it('shows the label of the current nav route', async () => {
      ui.route.path = '/audit';
      const wrapper = await mountReady();
      expect(wrapper.get('[data-test="topbar-title"]').text()).toBe(
        t('appShell.layout.nav.activity'),
      );
    });

    it.each([
      [{ username: 'avery', displayName: 'Avery D' }, 'AV', 'avery'],
      [{ displayName: 'Zed Person' }, 'ZE', 'Zed Person'],
    ])('shows initials and name for %j', async (user, initials, name) => {
      ui.getUser.mockResolvedValue(user);
      const wrapper = await mountReady();
      expect(wrapper.get('button[aria-label="User menu"]').text()).toContain(initials);
      await wrapper.get('button[aria-label="User menu"]').trigger('click');
      expect(wrapper.get('.user-menu-wrapper .truncate').text()).toBe(name);
    });

    it('uses a placeholder avatar before the user is known', async () => {
      const wrapper = await mountReady();
      expect(wrapper.get('button[aria-label="User menu"]').text()).toContain('U');
    });

    it('toggles the menu, closes it on an outside press and keeps it for an inside press', async () => {
      const wrapper = await mountReady();
      // The outside-press listener lives on the document, so the layout must be attached to it.
      document.body.append(wrapper.element);
      const button = wrapper.get('button[aria-label="User menu"]');
      await button.trigger('click');
      expect(button.attributes('aria-expanded')).toBe('true');
      expect(
        wrapper.get('.user-menu-wrapper .truncate').element.parentElement?.getAttribute('style'),
      ).toContain('position: fixed');

      wrapper
        .get('.user-menu-wrapper .truncate')
        .element.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      await flushPromises();
      expect(button.attributes('aria-expanded')).toBe('true');

      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      await flushPromises();
      expect(button.attributes('aria-expanded')).toBe('false');

      await button.trigger('click');
      await button.trigger('click');
      expect(button.attributes('aria-expanded')).toBe('false');
    });

    it.each([
      ['viewer', 'roleViewer'],
      ['operator', 'roleOperator'],
      ['admin', 'roleAdmin'],
    ])('names the %s role in the user menu', async (role, key) => {
      setCurrentAuthority({ role, scopes: ['read'] });
      const wrapper = await mountReady();
      await wrapper.get('button[aria-label="User menu"]').trigger('click');
      expect(wrapper.get('[data-testid="user-role-chip"]').text()).toBe(
        t(`appShell.layout.topbar.${key}`),
      );
    });

    it('omits the role chip when the role is unknown', async () => {
      const wrapper = await mountReady();
      await wrapper.get('button[aria-label="User menu"]').trigger('click');
      expect(wrapper.find('[data-testid="user-role-chip"]').exists()).toBe(false);
    });

    it('opens the profile settings from the menu', async () => {
      const wrapper = await mountReady();
      await wrapper.get('button[aria-label="User menu"]').trigger('click');
      const profile = wrapper
        .findAll('.user-menu-wrapper button')
        .find((b) => b.text() === t('appShell.layout.topbar.profile'));
      await profile?.trigger('click');
      expect(ui.routerPush).toHaveBeenCalledWith({ path: '/config', query: { tab: 'profile' } });
      expect(wrapper.get('button[aria-label="User menu"]').attributes('aria-expanded')).toBe(
        'false',
      );
    });

    it('signs out and returns to the login page', async () => {
      ui.logout.mockResolvedValue(undefined);
      const wrapper = await mountReady();
      await wrapper.get('button[aria-label="User menu"]').trigger('click');
      const signOut = wrapper
        .findAll('.user-menu-wrapper button')
        .find((b) => b.text() === t('appShell.layout.topbar.signOut'));
      await signOut?.trigger('click');
      await flushPromises();
      expect(ui.logout).toHaveBeenCalledTimes(1);
      expect(ui.routerPush).toHaveBeenCalledWith('/login');
    });

    it('still returns to the login page when the logout request fails', async () => {
      ui.logout.mockRejectedValue(new Error('boom'));
      const errorHandler = vi.fn();
      const wrapper = await mountReady({}, errorHandler);
      await wrapper.get('button[aria-label="User menu"]').trigger('click');
      const signOut = wrapper
        .findAll('.user-menu-wrapper button')
        .find((b) => b.text() === t('appShell.layout.topbar.signOut'));
      await signOut?.trigger('click');
      await flushPromises();
      expect(ui.routerPush).toHaveBeenCalledWith('/login');
      expect(errorHandler).toHaveBeenCalledTimes(1);
    });
  });

  describe('about dialog', () => {
    it('closes from the close button and from a backdrop press', async () => {
      const wrapper = await mountReady();
      await wrapper.get('button[aria-label="About Drydock"]').trigger('click');
      expect(wrapper.find('#about-dialog-title').exists()).toBe(true);
      await wrapper
        .get(`button[aria-label="${t('appShell.layout.about.close')}"]`)
        .trigger('click');
      expect(wrapper.find('#about-dialog-title').exists()).toBe(false);

      await wrapper.get('button[aria-label="About Drydock"]').trigger('click');
      await wrapper.get('.fixed.inset-0.z-overlay').trigger('pointerdown');
      expect(wrapper.find('#about-dialog-title').exists()).toBe(false);

      await wrapper.get('button[aria-label="About Drydock"]').trigger('click');
      await wrapper.get('.pt-\\[20vh\\]').trigger('pointerdown');
      expect(wrapper.find('#about-dialog-title').exists()).toBe(false);
    });

    it('keeps the dialog open for a press inside it', async () => {
      const wrapper = await mountReady();
      await wrapper.get('button[aria-label="About Drydock"]').trigger('click');
      await wrapper.get('#about-dialog-title').trigger('pointerdown');
      expect(wrapper.find('#about-dialog-title').exists()).toBe(true);
    });
  });

  describe('search overlay', () => {
    const containers = [
      {
        id: 'web',
        name: 'web',
        displayName: 'Web Frontend',
        status: 'running',
        agent: 'edge',
        image: { name: 'nginx', tag: { value: '1.27' } },
      },
      { id: 'db', name: 'db', status: 'exited', watcher: 'local', image: { name: 'postgres' } },
    ];

    async function openSearch(wrapper: VueWrapper) {
      await wrapper
        .get(`button[aria-label="${t('appShell.layout.sidebar.searchAriaLabel')}"]`)
        .trigger('click');
      await flushPromises();
      return wrapper.get('[role="dialog"] input[type="text"]');
    }

    const chip = (wrapper: VueWrapper, index: number) =>
      wrapper.findAll('[role="dialog"] button[aria-pressed]')[index];

    const resultTitles = (wrapper: VueWrapper) =>
      wrapper.findAll('[role="dialog"] .text-xs.font-semibold.truncate').map((el) => el.text());

    it('opens from the sidebar button, focuses the input and resets prior state', async () => {
      ui.getAllContainers.mockResolvedValue(containers);
      // Focus only lands on a node attached to the document, and the default teleport stub
      // re-creates its content on every render, so this test attaches the layout to the body
      // and lets the search dialog teleport for real.
      const wrapper = await mountReady({ teleport: false }, undefined, document.body);
      stateOf(wrapper).searchQuery = 'stale';
      await wrapper
        .get(`button[aria-label="${t('appShell.layout.sidebar.searchAriaLabel')}"]`)
        .trigger('click');
      await flushPromises();

      const input = document.body.querySelector<HTMLInputElement>(
        '[role="dialog"] input[type="text"]',
      );
      expect(input).not.toBeNull();
      expect(document.activeElement).toBe(input);
      expect(input?.value).toBe('');
      expect(stateOf(wrapper).searchScope).toBe('all');
      expect(stateOf(wrapper).searchActiveIndex).toBe(0);
      expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(
        t('appShell.layout.search.typeHint').trim(),
      );
    });

    it('toggles with Ctrl+K and Cmd+K but ignores a bare K', async () => {
      const wrapper = await mountReady();
      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
      await flushPromises();
      expect(stateOf(wrapper).showSearch).toBe(true);
      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true }));
      await flushPromises();
      expect(stateOf(wrapper).showSearch).toBe(false);
      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'k' }));
      await flushPromises();
      expect(stateOf(wrapper).showSearch).toBe(false);
    });

    it('closes on Escape in the input and on either backdrop press', async () => {
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      await input.trigger('keydown', { key: 'Escape' });
      expect(stateOf(wrapper).showSearch).toBe(false);

      await openSearch(wrapper);
      await wrapper.get('.fixed.inset-0.z-overlay').trigger('pointerdown');
      expect(stateOf(wrapper).showSearch).toBe(false);

      await openSearch(wrapper);
      await wrapper.get('.fixed.inset-0.z-overlay > div').trigger('pointerdown');
      expect(stateOf(wrapper).showSearch).toBe(false);

      await openSearch(wrapper);
      await wrapper.get('[role="dialog"]').trigger('pointerdown');
      expect(stateOf(wrapper).showSearch).toBe(true);
    });

    it('moves the selection with the arrow keys and wraps at both ends', async () => {
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      const total = stateOf(wrapper).searchResults.length;
      expect(total).toBeGreaterThan(2);
      await input.trigger('keydown', { key: 'ArrowUp' });
      expect(stateOf(wrapper).searchActiveIndex).toBe(total - 1);
      await input.trigger('keydown', { key: 'ArrowDown' });
      expect(stateOf(wrapper).searchActiveIndex).toBe(0);
      await input.trigger('keydown', { key: 'ArrowDown' });
      expect(stateOf(wrapper).searchActiveIndex).toBe(1);
      await input.trigger('keydown', { key: 'a' });
      expect(stateOf(wrapper).searchActiveIndex).toBe(1);
    });

    it('ignores arrows and Enter when nothing matches', async () => {
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      await input.setValue('zzzz-no-such-thing');
      await input.trigger('keydown', { key: 'ArrowDown' });
      await input.trigger('keydown', { key: 'Enter' });
      expect(stateOf(wrapper).searchActiveIndex).toBe(0);
      expect(ui.routerPush).not.toHaveBeenCalled();
      expect(stateOf(wrapper).showSearch).toBe(true);
      expect(wrapper.find('[role="dialog"]').text()).toContain(
        t('appShell.layout.search.noMatches', { query: 'zzzz-no-such-thing' }),
      );
    });

    it('opens the active result with Enter and remembers it', async () => {
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      await input.setValue('audit');
      await input.trigger('keydown', { key: 'Enter' });
      await flushPromises();
      expect(ui.routerPush).toHaveBeenCalledWith({ path: '/audit', query: undefined });
      expect(ui.saveRecentItems).toHaveBeenCalledWith(
        'dd-cmdk-recent',
        expect.arrayContaining([expect.objectContaining({ id: 'page:/audit' })]),
      );
      expect(stateOf(wrapper).showSearch).toBe(false);
    });

    it('opens a clicked container result with its query and highlights on hover', async () => {
      ui.getAllContainers.mockResolvedValue([
        ...containers,
        { id: 'web2', name: 'web-replica', displayName: 'Web Replica', status: 'running' },
      ]);
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      await input.setValue('web');
      expect(resultTitles(wrapper).slice(0, 2)).toEqual(['Web Frontend', 'Web Replica']);
      expect(wrapper.find('[role="dialog"] .container-icon-stub').exists()).toBe(true);
      expect(wrapper.find('[role="dialog"]').text()).toContain('nginx:1.27');

      // Re-query after each change: the teleport stub re-creates the dialog DOM on render.
      const rows = () =>
        wrapper.findAll('[role="dialog"] button').filter((b) => b.find('.truncate').exists());
      expect(stateOf(wrapper).searchActiveIndex).toBe(0);
      expect(rows()[0].classes()).toContain('dd-bg-elevated');
      expect(rows()[1].classes()).not.toContain('dd-bg-elevated');

      // Hover the second, non-selected row: the selection moves from 0 to 1.
      await rows()[1].trigger('mouseenter');
      expect(stateOf(wrapper).searchActiveIndex).toBe(1);
      expect(rows()[1].classes()).toContain('dd-bg-elevated');
      expect(rows()[0].classes()).not.toContain('dd-bg-elevated');
      await rows()[0].trigger('click');
      await flushPromises();
      expect(ui.routerPush).toHaveBeenCalledWith({
        path: '/containers',
        query: { q: 'Web Frontend' },
      });
    });

    it('shows a plain icon for containers without a resolved icon', async () => {
      ui.getEffectiveDisplayIcon.mockReturnValue('');
      ui.getAllContainers.mockResolvedValue(containers);
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      await input.setValue('web');
      expect(wrapper.find('[role="dialog"] .container-icon-stub').exists()).toBe(false);
    });

    it('cycles scopes with Tab and Shift+Tab, and chips apply a scope', async () => {
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      await input.trigger('keydown', { key: 'Tab' });
      expect(stateOf(wrapper).effectiveSearchScope).toBe('pages');
      await input.trigger('keydown', { key: 'Tab', shiftKey: true });
      expect(stateOf(wrapper).effectiveSearchScope).toBe('all');
      await input.trigger('keydown', { key: 'Tab', shiftKey: true });
      expect(stateOf(wrapper).effectiveSearchScope).toBe('config');

      expect(wrapper.findAll('[role="dialog"] button[aria-pressed]')).toHaveLength(5);
      expect(chip(wrapper, 4).attributes('aria-pressed')).toBe('true');
      await chip(wrapper, 2).trigger('click');
      expect(stateOf(wrapper).effectiveSearchScope).toBe('containers');
      expect(chip(wrapper, 2).attributes('aria-pressed')).toBe('true');
      await chip(wrapper, 0).trigger('click');
      expect(stateOf(wrapper).effectiveSearchScope).toBe('all');
    });

    it('lets a chip replace a typed scope prefix', async () => {
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      await input.setValue('@ agent');
      expect(stateOf(wrapper).effectiveSearchScope).toBe('runtime');
      expect(wrapper.find('[role="dialog"]').text()).toContain(
        t('appShell.layout.search.prefixScopeHint'),
      );
      await chip(wrapper, 1).trigger('click');
      expect(
        (wrapper.get('[role="dialog"] input[type="text"]').element as HTMLInputElement).value,
      ).toBe('agent');
      expect(stateOf(wrapper).effectiveSearchScope).toBe('pages');
      expect(stateOf(wrapper).scopePrefixLabel).toBe('');
    });

    it('treats an unrecognised leading character as plain text', async () => {
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      await input.setValue('  audit ');
      expect(stateOf(wrapper).parsedSearchQuery).toEqual({ text: 'audit' });
      await input.setValue('   ');
      expect(stateOf(wrapper).parsedSearchQuery).toEqual({ text: '' });
      await input.setValue('#');
      expect(stateOf(wrapper).scopePrefixLabel.startsWith('#')).toBe(true);
    });

    it('ranks exact, prefix, contains, subtitle and keyword matches in that order', async () => {
      // Alphabetical order here is 4, 3, 1, 2, the reverse of match quality, so only
      // the score can put them in 1, 2, 3, 4 order.
      ui.getAllContainers.mockResolvedValue([
        { id: '1', name: 'audit', displayName: 'audit' },
        { id: '2', name: 'audit-two', displayName: 'audit-two' },
        { id: '3', name: 'aaa-audit', displayName: 'aaa-audit' },
        { id: '4', name: 'aaa', displayName: 'aaa', image: { name: 'audit/image' } },
      ]);
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      await input.setValue('audit');
      const ranked = stateOf(wrapper).rankedSearchResults.map((r: { id: string }) => r.id);
      const containerOrder = ranked.filter((id: string) => id.startsWith('container:'));
      expect(containerOrder).toEqual(['container:1', 'container:2', 'container:3', 'container:4']);

      await input.setValue('config');
      const keyword = stateOf(wrapper).rankedSearchResults.find(
        (r: { id: string }) => r.id === 'settings:appearance',
      );
      expect(keyword).toBeDefined();
      await input.setValue('credentials');
      expect(stateOf(wrapper).rankedSearchResults.map((r: { id: string }) => r.id)).toContain(
        'settings:api-keys',
      );
    });

    it('shows the refreshing message while resources load', async () => {
      const wrapper = await mountReady();
      let release: (value: unknown[]) => void = () => {};
      ui.getAgents.mockReturnValue(new Promise<unknown[]>((resolve) => (release = resolve)));
      const input = await openSearch(wrapper);
      await input.setValue('zzzz-nothing');
      expect(wrapper.find('[role="dialog"]').text()).toContain(
        t('appShell.layout.search.refreshing'),
      );
      release([]);
      await flushPromises();
      expect(wrapper.find('[role="dialog"]').text()).toContain(
        t('appShell.layout.search.noMatches', { query: 'zzzz-nothing' }),
      );
    });

    it('shows the typing hint when the scope has nothing to list', async () => {
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      await chip(wrapper, 2).trigger('click');
      await input.setValue('');
      expect(wrapper.find('[role="dialog"]').text()).toContain(t('appShell.layout.search.hint'));
    });

    it('lists recent results first, scoped and de-duplicated, hydrated from live data', async () => {
      const auditEntry = {
        id: 'page:/audit',
        title: 'Stale title',
        subtitle: 's',
        icon: 'audit',
        route: '/audit',
        kind: 'page',
        searchable: '',
      };
      ui.loadRecentItems.mockReturnValue([
        auditEntry,
        { ...auditEntry },
        {
          id: 'gone:1',
          title: 'Gone container',
          subtitle: 's',
          icon: 'containers',
          route: '/containers',
          kind: 'container',
          searchable: '',
        },
      ]);
      const wrapper = await mountReady();
      await openSearch(wrapper);
      const groups = stateOf(wrapper).groupedSearchResults;
      expect(groups[0].id).toBe('recent');
      expect(groups[0].items.map((i: { title: string }) => i.title)).toEqual([
        t('appShell.layout.nav.audit'),
        'Gone container',
      ]);
      expect(
        groups
          .slice(1)
          .flatMap((g: { items: { id: string }[] }) => g.items)
          .some((i: { id: string }) => i.id === 'page:/audit'),
      ).toBe(false);
      expect(wrapper.find('[role="dialog"]').text()).toContain(
        t('appShell.layout.search.recentGroup'),
      );

      await chip(wrapper, 2).trigger('click');
      expect(
        stateOf(wrapper).groupedSearchResults[0].items.map((i: { id: string }) => i.id),
      ).toEqual(['gone:1']);
    });

    it('clamps the active index to the last result when the results shrink', async () => {
      ui.getAllContainers.mockResolvedValue([
        { id: 'q1', name: 'quokka-a' },
        { id: 'q2', name: 'quokka-b' },
      ]);
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      await input.trigger('keydown', { key: 'ArrowUp' });
      expect(stateOf(wrapper).searchActiveIndex).toBeGreaterThan(2);

      await input.setValue('quokka');
      expect(stateOf(wrapper).searchResults).toHaveLength(2);
      expect(stateOf(wrapper).searchActiveIndex).toBe(1);
    });

    it('resets the active index when no result matches and when the overlay closes', async () => {
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      await input.trigger('keydown', { key: 'ArrowUp' });
      expect(stateOf(wrapper).searchActiveIndex).toBeGreaterThan(2);
      await input.setValue('zzzz-nothing');
      expect(stateOf(wrapper).searchResults).toHaveLength(0);
      expect(stateOf(wrapper).searchActiveIndex).toBe(0);

      stateOf(wrapper).searchActiveIndex = 3;
      stateOf(wrapper).showSearch = false;
      await flushPromises();
      expect(stateOf(wrapper).searchActiveIndex).toBe(0);
    });

    it('ignores a hover on a result that is no longer listed', async () => {
      const wrapper = await mountReady();
      await openSearch(wrapper);
      stateOf(wrapper).setActiveSearchResult('missing');
      expect(stateOf(wrapper).searchActiveIndex).toBe(0);
    });

    it('limits query results to 24 and groups them by kind', async () => {
      ui.getAllContainers.mockResolvedValue(
        Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, name: `match-${i}` })),
      );
      const wrapper = await mountReady();
      const input = await openSearch(wrapper);
      await input.setValue('match');
      expect(stateOf(wrapper).searchResults).toHaveLength(24);
    });

    it('indexes every resource kind with fallback names and types', async () => {
      ui.getAgents.mockResolvedValue([{ id: 'only-id', host: 'h' }, {}]);
      ui.getAllTriggers.mockResolvedValue([{}]);
      ui.getAllWatchers.mockResolvedValue([{}]);
      ui.getAllRegistries.mockResolvedValue([{}]);
      ui.getAllAuthentications.mockResolvedValue([{}]);
      ui.getAllNotificationRules.mockResolvedValue([{}, { name: 'rule' }]);
      const wrapper = await mountReady();
      const ids = stateOf(wrapper).searchResourceResults.map((r: { id: string }) => r.id);
      expect(ids).toEqual([
        'agent:only-id',
        'agent:agent',
        'trigger:unknown.trigger',
        'watcher:unknown.watcher',
        'registry:unknown.registry',
        'auth:unknown.authentication',
        'notification:notification',
        'notification:rule',
      ]);
    });

    it('treats a non-array resource response as empty and survives failed fetches', async () => {
      ui.getAgents.mockResolvedValue('nope');
      ui.getAllTriggers.mockRejectedValue(new Error('x'));
      ui.getAllWatchers.mockRejectedValue(new Error('x'));
      ui.getAllRegistries.mockRejectedValue(new Error('x'));
      ui.getAllAuthentications.mockRejectedValue(new Error('x'));
      ui.getAllNotificationRules.mockRejectedValue(new Error('x'));
      const wrapper = await mountReady();
      expect(stateOf(wrapper).searchResourceResults).toEqual([]);
      expect(stateOf(wrapper).searchResourcesLoading).toBe(false);
    });

    it('formats agent hosts with and without a port', async () => {
      ui.getAgents.mockResolvedValue([
        { name: 'a', host: 'srv', port: 99, connected: true },
        { name: 'b', host: 'srv' },
      ]);
      const wrapper = await mountReady();
      const [first, second] = stateOf(wrapper).searchResourceResults;
      expect(first.subtitle).toContain('srv:99');
      expect(second.subtitle).toContain('srv');
      expect(second.subtitle).not.toContain('srv:');
    });
  });

  describe('recent searches and defensive guards', () => {
    const entry = {
      id: 'page:/audit',
      title: 'Audit',
      subtitle: 's',
      icon: 'audit',
      route: '/audit',
      kind: 'page',
    };

    it('only accepts well-formed stored recent results', async () => {
      const candidates = [
        null,
        'text',
        {},
        { ...entry, id: 1 },
        { ...entry, title: 1 },
        { ...entry, subtitle: 1 },
        { ...entry, icon: 1 },
        { ...entry, route: 1 },
        { ...entry, kind: 1 },
        entry,
      ];
      let accepted: unknown[] = [];
      ui.loadRecentItems.mockImplementation((options: { validate: (item: unknown) => boolean }) => {
        accepted = candidates.filter(options.validate);
        return accepted;
      });
      await mountReady();
      expect(accepted).toEqual([entry]);
    });

    it('moves a result that is already in the recents to the front instead of duplicating it', async () => {
      ui.loadRecentItems.mockReturnValue([{ ...entry, id: 'page:/logs' }, entry]);
      const wrapper = await mountReady();
      stateOf(wrapper).recordRecentSearchResult({ ...entry });
      expect(ui.saveRecentItems).toHaveBeenCalledWith('dd-cmdk-recent', [
        expect.objectContaining({ id: 'page:/audit' }),
        expect.objectContaining({ id: 'page:/logs' }),
      ]);
    });

    it('treats an unknown scope as matching everything and cycles from the first scope', async () => {
      const wrapper = await mountReady();
      expect(stateOf(wrapper).isSearchResultInScope({ kind: 'page' }, 'bogus')).toBe(true);
      stateOf(wrapper).showSearch = true;
      await flushPromises();
      stateOf(wrapper).searchScope = 'bogus';
      await wrapper.get('[role="dialog"] input[type="text"]').trigger('keydown', { key: 'Tab' });
      expect(stateOf(wrapper).effectiveSearchScope).toBe('pages');
    });

    it('falls back to empty previews and zero counts when no legacy summary exists', async () => {
      const wrapper = await mountReady();
      expect(stateOf(wrapper).legacyEnvKeysPreview).toBe('');
      expect(stateOf(wrapper).legacyLabelKeysPreview).toBe('');
      expect(stateOf(wrapper).legacyApiCallerLines).toEqual([]);
      expect(stateOf(wrapper).legacyConfigBannerTitle).toBe(
        t('appShell.banners.legacyConfigTitlePlural', { total: 0 }),
      );
      expect(stateOf(wrapper).legacyApiPathBannerTitle).toBe(
        t('appShell.banners.legacyApiPathTitle', { total: 0 }),
      );
    });

    it('keeps the user fields empty when the user request fails', async () => {
      ui.getUser.mockRejectedValue(new Error('401'));
      ui.getAgents.mockRejectedValue(new Error('x'));
      const wrapper = await mountReady();
      expect(stateOf(wrapper).currentUser).toBeNull();
      expect(stateOf(wrapper).searchResourceResults).toEqual([]);
    });

    it('names a container without any identity "container"', async () => {
      ui.getAllContainers.mockResolvedValue([{}]);
      const wrapper = await mountReady();
      expect(stateOf(wrapper).searchContainers[0]).toMatchObject({
        id: 'container',
        displayName: 'container',
      });
    });

    it('lists an image without a tag by its name alone', async () => {
      ui.getAllContainers.mockResolvedValue([{ id: 'a', image: { name: 'redis' } }]);
      const wrapper = await mountReady();
      expect(stateOf(wrapper).searchContainers[0].image).toBe('redis');
    });
  });

  describe('permissions and nav', () => {
    it('hides general settings for non-admins and names the route label from the remaining nav', async () => {
      setCurrentAuthority({ role: 'viewer', scopes: ['read'] });
      ui.route.path = '/config';
      const wrapper = await mountReady();
      expect(wrapper.get('[data-test="topbar-title"]').text()).toBe(
        t('appShell.layout.topbar.profile'),
      );
    });
  });

  describe('sidebar data', () => {
    const approvalsNavItem = (wrapper: VueWrapper) => {
      const item = wrapper
        .findAll('aside nav .nav-item')
        .find((entry) => entry.text().includes(t('appShell.layout.nav.approvals')));
      if (!item) throw new Error('Missing approvals nav item');
      return item;
    };

    it('treats a non-array container response as empty', async () => {
      ui.getAllContainers.mockResolvedValue({ unexpected: true });
      const wrapper = await mountReady();
      expect(stateOf(wrapper).searchContainers).toEqual([]);
    });

    it('treats a failed container fetch as empty', async () => {
      ui.getAllContainers.mockRejectedValue(new Error('x'));
      const wrapper = await mountReady();
      expect(stateOf(wrapper).searchContainers).toEqual([]);
      expect(stateOf(wrapper).sidebarDataLoading).toBe(false);
    });

    it('keeps the sidebar working when a container entry cannot be built', async () => {
      ui.getAllContainers.mockResolvedValue([{ id: 'a' }]);
      ui.getEffectiveDisplayIcon.mockImplementation(() => {
        throw new Error('icon failure');
      });
      const wrapper = await mountReady();
      expect(stateOf(wrapper).sidebarDataLoading).toBe(false);
      expect(wrapper.find('aside').exists()).toBe(true);
    });

    it('shows security issue and container badges and drops the security badge at zero', async () => {
      ui.getAllContainers.mockResolvedValue([
        { id: 'a', name: 'a', security: { scan: { summary: { high: 1 } } } },
        { id: 'b', name: 'b', security: { scan: { summary: { critical: 0, high: 0 } } } },
      ]);
      const wrapper = await mountReady();
      expect(stateOf(wrapper).containerCount).toBe('2');
      expect(stateOf(wrapper).securityIssueCount).toBe('1');
      const badges = wrapper.findAll('aside .badge').map((b) => b.text());
      expect(badges).toEqual(expect.arrayContaining(['2', '1']));
    });

    it('fills the approvals badge from the summary', async () => {
      ui.getApprovalSummary.mockResolvedValue({ pending: 3, deferred: 0, decidedToday: 0 });
      const wrapper = await mountReady();
      expect(stateOf(wrapper).approvalCount).toBe('3');
      expect(approvalsNavItem(wrapper).get('.badge').text()).toBe('3');
    });

    it('shows no approvals badge or count when nothing is pending', async () => {
      ui.getApprovalSummary.mockResolvedValue({ pending: 0, deferred: 2, decidedToday: 4 });
      const wrapper = await mountReady();
      expect(stateOf(wrapper).approvalCount).toBe('');
      expect(approvalsNavItem(wrapper).text()).toContain(t('appShell.layout.nav.approvals'));
      expect(approvalsNavItem(wrapper).find('.badge').exists()).toBe(false);
    });

    it('keeps rendering when a startup request throws unexpectedly', async () => {
      ui.getServer.mockResolvedValue({
        get compatibility(): never {
          throw new Error('bad payload');
        },
      });
      ui.getUser.mockResolvedValue({ username: 'late' });
      const wrapper = await mountReady();
      expect(wrapper.find('aside').exists()).toBe(true);
      expect(stateOf(wrapper).currentUser).toBeNull();
    });

    it('tolerates a failed server info request', async () => {
      ui.getServer.mockRejectedValue(new Error('offline'));
      const wrapper = await mountReady();
      expect(wrapper.find('[data-testid="legacy-config-deprecation-banner"]').exists()).toBe(false);
    });
  });

  describe('SSE events', () => {
    function listen(name: string) {
      const listener = vi.fn();
      globalThis.addEventListener(name, listener);
      return {
        listener,
        stop: () => globalThis.removeEventListener(name, listener),
      };
    }

    it.each([
      ['scan-started', 'dd:sse-scan-started', { id: 1 }],
      ['scan-completed', 'dd:sse-scan-completed', { id: 2 }],
      ['container-changed', 'dd:sse-container-changed', { id: 3 }],
      ['container-added', 'dd:sse-container-added', { id: 'x' }],
      ['container-updated', 'dd:sse-container-updated', { id: 'x' }],
      ['container-removed', 'dd:sse-container-removed', { id: 'x' }],
    ])('forwards %s to %s', async (event, windowEvent, payload) => {
      await mountReady();
      const { listener, stop } = listen(windowEvent);
      emitter()(event, payload);
      stop();
      expect(listener).toHaveBeenCalledOnce();
      expect((listener.mock.calls[0][0] as CustomEvent).detail).toEqual(payload);
    });

    it.each([
      ['update-operation-changed', 'dd:sse-update-operation-changed'],
      ['update-applied', 'dd:sse-update-applied'],
      ['update-failed', 'dd:sse-update-failed'],
      ['batch-update-completed', 'dd:sse-batch-update-completed'],
    ])(
      'does not relay %s as %s (consumers use the event stream store)',
      async (event, windowEvent) => {
        await mountReady();
        const { listener, stop } = listen(windowEvent);
        emitter()(event, { id: 1 });
        stop();
        expect(listener).not.toHaveBeenCalled();
      },
    );

    it('forwards agent status changes without a payload', async () => {
      await mountReady();
      const { listener, stop } = listen('dd:sse-agent-status-changed');
      emitter()('agent-status-changed', { ignored: true });
      stop();
      expect(listener).toHaveBeenCalledOnce();
      expect((listener.mock.calls[0][0] as CustomEvent).detail).toBeNull();
    });

    it('forwards the resync reason, defaulting to a boot mismatch', async () => {
      await mountReady();
      const { listener, stop } = listen('dd:sse-resync-required');
      emitter()('resync-required', { reason: 'gap' });
      emitter()('resync-required', {});
      emitter()('resync-required');
      stop();
      expect(listener.mock.calls.map((c) => (c[0] as CustomEvent).detail)).toEqual([
        { reason: 'gap' },
        { reason: 'boot-mismatch' },
        { reason: 'boot-mismatch' },
      ]);
    });

    it('announces reconnection', async () => {
      await mountReady();
      const { listener, stop } = listen('dd:sse-connected');
      emitter()('sse:connected');
      stop();
      expect(listener).toHaveBeenCalledOnce();
    });

    it('ignores unknown events', async () => {
      const wrapper = await mountReady();
      expect(() => emitter()('totally-unknown', {})).not.toThrow();
      expect(stateOf(wrapper).connectionLost).toBe(false);
    });

    it('falls back to a full refresh when a container payload cannot be patched', async () => {
      vi.useFakeTimers();
      const wrapper = await mountReady();
      const baseline = ui.getAllContainers.mock.calls.length;
      const emit = emitter();
      for (const event of ['container-added', 'container-updated', 'container-removed']) {
        emit(event, null);
        emit(event, 'text');
        emit(event, {});
        emit(event, { id: 5 });
      }
      expect(stateOf(wrapper).searchContainers).toEqual([]);
      await vi.advanceTimersByTimeAsync(800);
      expect(ui.getAllContainers.mock.calls.length).toBe(baseline + 1);
    });

    it('matches containers by name and ignores removal of an unknown one', async () => {
      ui.getAllContainers.mockResolvedValue([{ id: 'a', name: 'alpha', status: 'running' }]);
      const wrapper = await mountReady();
      const emit = emitter();
      emit('container-updated', { name: 'alpha', status: 'exited' });
      expect(stateOf(wrapper).searchContainers).toHaveLength(1);
      expect(stateOf(wrapper).searchContainers[0].status).toBe('exited');
      emit('container-removed', { id: 'unknown' });
      expect(stateOf(wrapper).searchContainers).toHaveLength(1);
      emit('container-removed', { name: 'alpha' });
      expect(stateOf(wrapper).searchContainers).toHaveLength(0);
      expect(stateOf(wrapper).containerCount).toBe('0');
    });

    it('builds sidebar entries from sparse payloads', async () => {
      const wrapper = await mountReady();
      emitter()('container-added', { name: 'bare' });
      emitter()('container-added', { id: 'idonly', image: { name: 'img', tag: { value: '' } } });
      const [first, second] = stateOf(wrapper).searchContainers;
      expect(first).toMatchObject({ id: 'bare', displayName: 'bare', status: 'unknown', host: '' });
      expect(second).toMatchObject({ id: 'idonly', image: 'img', name: 'idonly' });
    });

    it('uses the display name, watcher and security counts from a full payload', async () => {
      const wrapper = await mountReady();
      emitter()('container-added', {
        id: 'x',
        name: 'x',
        displayName: 'Shown',
        displayIcon: 'sh:icon',
        watcher: 'w1',
        security: { scan: { summary: { critical: 1 } } },
      });
      expect(stateOf(wrapper).searchContainers[0]).toMatchObject({
        displayName: 'Shown',
        host: 'w1',
        hasSecurityIssues: true,
      });
      expect(ui.getEffectiveDisplayIcon).toHaveBeenCalledWith('sh:icon', '');
    });

    it('names the container fallback when a payload has no name at all', async () => {
      const wrapper = await mountReady();
      stateOf(wrapper).applySidebarContainerPatch({ name: 'n' }, 'added');
      expect(stateOf(wrapper).searchContainers[0].displayName).toBe('n');
    });

    it('ignores approval events without a numeric count', async () => {
      const wrapper = await mountReady();
      emitter()('approval-decided', { pendingCount: 5 });
      expect(stateOf(wrapper).approvalCount).toBe('5');
      emitter()('approval-decided', null);
      emitter()('approval-decided', { pendingCount: '9' });
      expect(stateOf(wrapper).approvalCount).toBe('5');
    });
  });

  describe('connectivity', () => {
    it('does not start a second poll for repeated connection-lost events', async () => {
      vi.useFakeTimers();
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      await mountReady();
      emitter()('connection-lost');
      emitter()('connection-lost');
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      setIntervalSpy.mockRestore();
    });

    it('is harmless to reconnect when nothing was polling', async () => {
      const wrapper = await mountReady();
      emitter()('sse:connected');
      expect(stateOf(wrapper).connectionLost).toBe(false);
    });

    it('does nothing when a stale poll fires after the connection recovered', async () => {
      const wrapper = await mountReady();
      emitter()('connection-lost');
      expect(stateOf(wrapper).connectionLost).toBe(true);
      emitter()('sse:connected');
      expect(stateOf(wrapper).connectionLost).toBe(false);

      mockFetch.mockClear();
      await stateOf(wrapper).checkConnectivity();
      expect(mockFetch).not.toHaveBeenCalled();
      expect(ui.sseDisconnect).not.toHaveBeenCalled();
      expect(stateOf(wrapper).connectionLost).toBe(false);
    });

    it('keeps polling when the server is still unreachable', async () => {
      vi.useFakeTimers();
      mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));
      const wrapper = await mountReady();
      mockFetch.mockClear();
      emitter()('connection-lost');
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(stateOf(wrapper).connectionLost).toBe(true);
      expect(ui.sseDisconnect).not.toHaveBeenCalled();
    });

    it('recovers when the server answers 401 and holds on other failures', async () => {
      vi.useFakeTimers();
      await mountReady();
      mockFetch.mockResolvedValue({ ok: false, status: 503 } as Response);
      emitter()('connection-lost');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ui.sseDisconnect).not.toHaveBeenCalled();

      mockFetch.mockResolvedValue({ ok: false, status: 401 } as Response);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ui.sseDisconnect).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a null body', null],
      ['a body without a status', {}],
      ['a non-string status', { status: 7 }],
    ])(
      'keeps holding during a self-update when the status endpoint returns %s',
      async (_n, body) => {
        vi.useFakeTimers();
        mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => body } as Response);
        await mountReady();
        emitter()('self-update', { opId: 'op1' });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mockFetch).toHaveBeenCalledWith('/api/v1/self-update/op1/status', expect.anything());
        expect(ui.sseDisconnect).not.toHaveBeenCalled();
      },
    );

    it.each(['queued', 'in-progress'])('keeps holding while the update is %s', async (status) => {
      vi.useFakeTimers();
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ status }),
      } as Response);
      await mountReady();
      emitter()('self-update', { opId: 'op1' });
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      const statusPolls = mockFetch.mock.calls.filter(
        ([url]) => url === '/api/v1/self-update/op1/status',
      );
      expect(statusPolls).toHaveLength(2);
      expect(ui.sseDisconnect).not.toHaveBeenCalled();
    });

    it('shows the operation id in the overlay only when one is known', async () => {
      const wrapper = await mountReady();
      emitter()('self-update', { opId: 'abcdef123456' });
      await flushPromises();
      expect(wrapper.text()).toContain('(abcdef12)');

      emitter()('self-update', 'not-an-object');
      await flushPromises();
      expect(wrapper.text()).not.toContain('(abcdef12)');

      emitter()('self-update', { opId: '' });
      await flushPromises();
      expect(stateOf(wrapper).selfUpdateOperationId).toBeUndefined();
      expect(wrapper.find('.disconnect-bounce').exists()).toBe(true);
    });
  });

  describe('deprecation banners', () => {
    const legacy = (legacyInputs: unknown, curl?: unknown) =>
      ui.getServer.mockResolvedValue({
        compatibility: { legacyInputs, curlHealthcheckOverride: curl },
      });

    it('uses the singular title for exactly one legacy input', async () => {
      legacy({
        total: 1,
        env: { total: 1, keys: ['DD_TRIGGER_A'] },
        label: { total: 0, keys: [] },
      });
      const wrapper = await mountReady();
      expect(wrapper.get('[data-testid="legacy-config-deprecation-banner"]').text()).toContain(
        t('appShell.banners.legacyConfigTitleSingular', { total: 1 }),
      );
    });

    it('counts distinct env and label keys even after repeated detections', async () => {
      legacy({
        total: 5,
        env: { total: 2, keys: ['b', 'a', 'a', 7] },
        label: { total: 3, keys: ['l1'] },
      });
      const wrapper = await mountReady();
      const banner = wrapper.get('[data-testid="legacy-config-deprecation-banner"]');
      expect(banner.text()).toContain(t('appShell.banners.legacyConfigTitlePlural', { total: 3 }));
      expect(banner.text()).toContain('a, b');
      expect(banner.text()).toContain('l1');
    });

    it('shows the singular API path title and caller lines with timestamps', async () => {
      legacy({
        total: 1,
        env: { total: 0, keys: [] },
        label: { total: 0, keys: [] },
        api: {
          total: 1,
          keys: ['/api/a/* via homepage'],
          lastSeen: { '/api/a/* via homepage': new Date().toISOString(), skipped: 3 },
        },
      });
      const wrapper = await mountReady();
      const banner = wrapper.get('[data-testid="legacy-api-path-deprecation-banner"]');
      expect(banner.text()).toContain(t('appShell.banners.legacyApiPathTitle', { total: 1 }));
      expect(banner.findAll('[data-testid="legacy-api-path-caller"]')).toHaveLength(1);
    });

    it.each(['path', 'paths'])('reads removed API usage from the %s alias', async (alias) => {
      legacy({ total: 2, [alias]: { total: 2, keys: ['/api/x'] } });
      const wrapper = await mountReady();
      expect(wrapper.get('[data-testid="legacy-api-path-deprecation-banner"]').text()).toContain(
        '/api/x',
      );
    });

    it('shows the API banner when keys are reported without a total', async () => {
      legacy({ total: 0, api: { total: 0, keys: ['/api/y'] } });
      const wrapper = await mountReady();
      expect(wrapper.find('[data-testid="legacy-api-path-deprecation-banner"]').exists()).toBe(
        true,
      );
    });

    it('derives totals when the reported total is missing or invalid', async () => {
      legacy({
        total: 'many',
        env: { total: -4, keys: ['k'] },
        label: { total: 'x', keys: ['l'] },
        api: { keys: ['/api/z'] },
      });
      const wrapper = await mountReady();
      expect(wrapper.find('[data-testid="legacy-config-deprecation-banner"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="legacy-api-path-deprecation-banner"]').exists()).toBe(
        true,
      );
    });

    it.each([null, 'text', 5])('ignores a non-object legacy summary %j', async (value) => {
      legacy(value, value);
      const wrapper = await mountReady();
      expect(wrapper.find('[data-testid="legacy-config-deprecation-banner"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="curl-healthcheck-deprecation-banner"]').exists()).toBe(
        false,
      );
    });

    it('ignores a summary whose counts are all zero', async () => {
      legacy({ total: 0, env: {}, label: {} });
      const wrapper = await mountReady();
      expect(wrapper.find('[data-testid="legacy-config-deprecation-banner"]').exists()).toBe(false);
    });

    it('renders the curl banner without a command preview and ignores a non-string preview', async () => {
      legacy(undefined, { detected: true, commandPreview: 42 });
      const wrapper = await mountReady();
      const banner = wrapper.get('[data-testid="curl-healthcheck-deprecation-banner"]');
      expect(banner.text()).not.toContain(
        t('appShell.banners.healthcheckCommandLabel', { command: '' }).trim(),
      );
    });

    it('does not flag an override that is not detected', async () => {
      legacy(undefined, { detected: false, commandPreview: 'x' });
      const wrapper = await mountReady();
      expect(wrapper.find('[data-testid="curl-healthcheck-deprecation-banner"]').exists()).toBe(
        false,
      );
    });

    it('dismisses the API path and curl banners independently', async () => {
      legacy(
        { total: 1, api: { total: 1, keys: ['/api/q'] } },
        { detected: true, commandPreview: 'curl x' },
      );
      const wrapper = await mountReady({ AppButton: true });
      await wrapper
        .get('[data-testid="legacy-api-path-deprecation-banner-dismiss-session"]')
        .trigger('click');
      expect(wrapper.find('[data-testid="legacy-api-path-deprecation-banner"]').exists()).toBe(
        false,
      );
      expect(wrapper.find('[data-testid="curl-healthcheck-deprecation-banner"]').exists()).toBe(
        true,
      );
      await wrapper
        .get(
          '[data-testid="curl-healthcheck-deprecation-banner-dismiss-forever"] input[type="checkbox"]',
        )
        .setValue(true);
      await wrapper
        .get('[data-testid="curl-healthcheck-deprecation-banner-dismiss-session"]')
        .trigger('click');
      expect(wrapper.find('[data-testid="curl-healthcheck-deprecation-banner"]').exists()).toBe(
        false,
      );
      expect(localStorage.getItem('dd-banner-curl-healthcheck-v1')).toBe('true');
    });
  });
});
