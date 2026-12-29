import { defineComponent, nextTick, ref } from 'vue';

const mockGetServer = vi.fn();
const mockGetStore = vi.fn();
const mockGetAppInfos = vi.fn();
const mockUpdateSettings = vi.fn();
const mockClearIconCache = vi.fn();
const mockDownloadDebugDump = vi.fn();
const mockGetUser = vi.fn();
const mockPushInitialSync = vi.fn();
const mockTransitionTheme = vi.fn((change: () => void, _event?: MouseEvent) => change());

vi.mock('@/services/app', () => ({
  getAppInfos: (...args: any[]) => mockGetAppInfos(...args),
}));

vi.mock('@/services/server', () => ({
  getServer: (...args: any[]) => mockGetServer(...args),
}));

vi.mock('@/services/store', () => ({
  getStore: (...args: any[]) => mockGetStore(...args),
}));

vi.mock('@/services/settings', () => ({
  updateSettings: (...args: any[]) => mockUpdateSettings(...args),
  clearIconCache: (...args: any[]) => mockClearIconCache(...args),
}));

vi.mock('@/services/debug', () => ({
  downloadDebugDump: (...args: any[]) => mockDownloadDebugDump(...args),
}));

vi.mock('@/services/auth', () => ({
  getUser: (...args: any[]) => mockGetUser(...args),
}));
vi.mock('@/preferences/sync', () => ({
  pushInitialSync: (...args: any[]) => mockPushInitialSync(...args),
}));

const mockListApiKeys = vi.fn();
vi.mock('@/services/api-key', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api-key')>();
  return {
    ...actual,
    listApiKeys: (...args: any[]) => mockListApiKeys(...args),
    createApiKey: vi.fn(),
    revokeApiKey: vi.fn(),
  };
});

const mockListUsers = vi.fn();
vi.mock('@/services/users', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/users')>();
  return { ...actual, listUsers: (...args: any[]) => mockListUsers(...args) };
});

const mockListGroupPolicies = vi.fn();
vi.mock('@/services/group-policy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/group-policy')>();
  return { ...actual, listGroupPolicies: (...args: any[]) => mockListGroupPolicies(...args) };
});
vi.mock('@/services/container', () => ({ getContainerGroups: vi.fn().mockResolvedValue([]) }));
vi.mock('@/services/trigger', () => ({ getAllTriggers: vi.fn().mockResolvedValue([]) }));

const mockDisableIconifyApi = vi.fn();
vi.mock('@/boot/icons', () => ({
  disableIconifyApi: (...args: any[]) => mockDisableIconifyApi(...args),
}));

const mockRouteQuery = vi.hoisted(() => ({ value: {} as Record<string, string | string[]> }));

const {
  mockFontOptions,
  mockActiveFont,
  mockFontLoading,
  mockSetFont,
  mockIsFontLoaded,
  resetMockFontState,
} = vi.hoisted(() => {
  const mockFontOptions = [
    {
      id: 'ibm-plex-mono',
      label: 'IBM Plex Mono',
      family: '"IBM Plex Mono", monospace',
      weights: [300, 400, 500, 600, 700],
      bundled: true,
    },
    {
      id: 'jetbrains-mono',
      label: 'JetBrains Mono',
      family: '"JetBrains Mono", monospace',
      weights: [300, 400, 500, 600, 700],
      bundled: false,
    },
    {
      id: 'source-code-pro',
      label: 'Source Code Pro',
      family: '"Source Code Pro", monospace',
      weights: [300, 400, 500, 600, 700],
      bundled: false,
    },
    {
      id: 'inconsolata',
      label: 'Inconsolata',
      family: '"Inconsolata", monospace',
      weights: [300, 400, 500, 600, 700],
      bundled: false,
    },
    {
      id: 'commit-mono',
      label: 'Commit Mono',
      family: '"Commit Mono", monospace',
      weights: [400],
      bundled: false,
    },
    {
      id: 'comic-mono',
      label: 'Comic Mono',
      family: '"Comic Mono", monospace',
      weights: [400],
      bundled: false,
    },
  ] as const;

  const mockActiveFont = { value: 'ibm-plex-mono', __v_isRef: true as const };
  const mockFontLoading = { value: false, __v_isRef: true as const };
  const fontClassPrefix = 'dd-font-';
  const fontClassNames = mockFontOptions.map((font) => `${fontClassPrefix}${font.id}`);

  const applyMockFontClass = (fontId: string) => {
    for (const className of fontClassNames) {
      document.documentElement.classList.remove(className);
    }
    document.documentElement.classList.add(`${fontClassPrefix}${fontId}`);
  };

  const mockSetFont = vi.fn(async (id: string) => {
    const selected = mockFontOptions.find((font) => font.id === id);
    if (!selected) {
      return;
    }
    mockActiveFont.value = selected.id;
    localStorage.setItem('drydock-font-family-v1', selected.id);
    applyMockFontClass(selected.id);
  });
  const mockIsFontLoaded = vi.fn(() => true);

  const resetMockFontState = () => {
    mockActiveFont.value = 'ibm-plex-mono';
    mockFontLoading.value = false;
    mockSetFont.mockClear();
    mockIsFontLoaded.mockClear();
    localStorage.removeItem('drydock-font-family-v1');
    applyMockFontClass('ibm-plex-mono');
  };

  return {
    mockFontOptions,
    mockActiveFont,
    mockFontLoading,
    mockSetFont,
    mockIsFontLoaded,
    resetMockFontState,
  };
});

vi.mock('vue-router', async () => {
  const { reactive } = await import('vue');
  const routeState = reactive({ query: {} as Record<string, string | string[]> });
  return {
    useRoute: () => {
      // Sync reactive state from hoisted ref (clear stale keys first)
      for (const key of Object.keys(routeState.query)) delete routeState.query[key];
      Object.assign(routeState.query, mockRouteQuery.value);
      return routeState;
    },
    useRouter: () => ({
      replace: (to: { query?: Record<string, string | string[]> }) => {
        if (to.query) {
          for (const key of Object.keys(routeState.query)) delete routeState.query[key];
          Object.assign(routeState.query, to.query);
          mockRouteQuery.value = { ...to.query };
        }
      },
    }),
  };
});

vi.mock('@/theme/useTheme', () => ({
  useTheme: () => ({
    themeFamily: { value: 'one-dark', __v_isRef: true },
    themeVariant: { value: 'dark', __v_isRef: true },
    isDark: { value: true, __v_isRef: true },
    setThemeFamily: vi.fn(),
    transitionTheme: mockTransitionTheme,
  }),
}));

vi.mock('@/composables/useFont', () => ({
  useFont: () => ({
    activeFont: mockActiveFont,
    setFont: mockSetFont,
    fontLoading: mockFontLoading,
    isFontLoaded: mockIsFontLoaded,
  }),
  fontOptions: mockFontOptions,
}));

vi.mock('@/composables/useIcons', () => ({
  useIcons: () => ({
    iconLibrary: { value: 'ph-duotone', __v_isRef: true },
    setIconLibrary: vi.fn(),
    iconScale: { value: 1, __v_isRef: true },
    setIconScale: vi.fn(),
  }),
}));

// useUpdateMode caches its fetched settings in a module-level singleton (see
// src/composables/useUpdateMode.ts): `loaded` only flips true once, for the
// lifetime of the module instance, regardless of which component mounted it.
// ConfigView previously pulled in the *real* composable here, so its own
// direct getSettings() call (for internetlessMode) and useUpdateMode's
// internal getSettings() call (for updateMode) both fired on a cold module —
// 2 calls where the "on mount" test expects 1. Every other real consumer of
// useUpdateMode (ContainerUpdateDialog.spec.ts, DashboardView.spec.ts,
// SecurityView.spec.ts) already mocks it out for exactly this reason; this
// file was the one gap. Mocking it here removes both the redundant fetch and
// the singleton's cross-test-order dependency.
//
// ConfigView no longer calls getSettings() directly at all (drydock#780):
// internetlessMode is now sourced from the same loadUpdateMode() fetch that
// useUpdateMode already performs, so mockLoadUpdateMode below stands in for
// the single shared settings request.
const mockUpdateModeValue = ref<'notify' | 'manual' | 'auto'>('manual');
const mockInternetlessMode = ref(false);
const mockUpdateModeLoaded = ref(true);
const mockUpdateModeSaving = ref(false);
const mockUpdateModeError = ref<string | null>(null);
const mockSetUpdateMode = vi.fn();
const mockLoadUpdateMode = vi.fn();
const mockSetInternetlessMode = vi.fn((value: boolean) => {
  mockInternetlessMode.value = value;
});

vi.mock('@/composables/useUpdateMode', () => ({
  useUpdateMode: () => ({
    updateMode: mockUpdateModeValue,
    internetlessMode: mockInternetlessMode,
    loaded: mockUpdateModeLoaded,
    saving: mockUpdateModeSaving,
    error: mockUpdateModeError,
    setUpdateMode: mockSetUpdateMode,
    loadUpdateMode: mockLoadUpdateMode,
    setInternetlessMode: mockSetInternetlessMode,
  }),
}));

vi.mock('@/icons', () => ({
  libraryLabels: { 'ph-duotone': 'Phosphor Duotone', lucide: 'Lucide' },
  iconMap: {
    dashboard: { 'ph-duotone': 'ph:squares-four-duotone', lucide: 'lucide:layout-dashboard' },
  },
}));

vi.mock('@/theme/palettes', () => ({
  themeFamilies: [
    {
      id: 'one-dark',
      label: 'One Dark',
      description: 'Clean and balanced',
      swatchDark: '#282c34',
      swatchLight: '#fafafa',
      accent: '#8ab0ff',
    },
    {
      id: 'github',
      label: 'GitHub',
      description: 'Clean',
      swatchDark: '#0d1117',
      swatchLight: '#fff',
      accent: '#58a6ff',
    },
  ],
}));

import { mount } from '@vue/test-utils';
import { i18n, setI18nLocale } from '@/boot/i18n';
import ToggleSwitch from '@/components/ToggleSwitch.vue';
import { setCurrentAuthority } from '@/composables/useCan';
import { flushPreferences, preferences, resetPreferences } from '@/preferences/store';
import ConfigView from '@/views/ConfigView.vue';

const stubs: Record<string, any> = {
  DataViewLayout: defineComponent({
    template: '<div class="data-view-layout-stub"><slot /></div>',
  }),
  AppIcon: defineComponent({
    props: ['name', 'size'],
    template: '<span class="app-icon-stub" :data-icon="name" />',
  }),
  ThemeToggle: defineComponent({
    props: ['size'],
    template: '<div class="theme-toggle-stub" />',
  }),
  'iconify-icon': defineComponent({
    props: ['icon', 'width', 'height'],
    template: '<span class="iconify-stub" />',
  }),
};

function factory() {
  return mount(ConfigView, { global: { stubs, components: { ToggleSwitch } }, shallow: false });
}

describe('ConfigView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRouteQuery.value = {};
    resetPreferences();
    setI18nLocale('en');
    resetMockFontState();
    mockUpdateModeValue.value = 'manual';
    mockInternetlessMode.value = false;
    mockUpdateModeLoaded.value = true;
    mockUpdateModeSaving.value = false;
    mockUpdateModeError.value = null;
    mockLoadUpdateMode.mockResolvedValue(undefined);
    mockGetUser.mockResolvedValue({
      username: 'admin',
    });
    mockGetAppInfos.mockResolvedValue({ version: '1.4.0' });
    mockGetStore.mockResolvedValue({ configuration: { path: '/store', file: 'dd.json' } });
    mockDownloadDebugDump.mockResolvedValue({
      blob: new Blob(['{}'], { type: 'application/json' }),
      filename: 'drydock-debug-dump.json',
    });
  });

  describe('on mount', () => {
    it('fetches server info, store info, and settings', async () => {
      mockGetServer.mockResolvedValue({
        configuration: {
          port: 3000,
          feature: { containeractions: true, delete: false },
          webhook: { enabled: true },
          trustproxy: false,
        },
      });

      factory();
      await vi.waitFor(() => {
        expect(mockGetServer).toHaveBeenCalledOnce();
        expect(mockGetStore).toHaveBeenCalledOnce();
        expect(mockGetAppInfos).toHaveBeenCalledOnce();
        expect(mockLoadUpdateMode).toHaveBeenCalledOnce();
      });
    });

    it('displays server fields after loading', async () => {
      mockGetServer.mockResolvedValue({
        configuration: {
          port: 8080,
          feature: { containeractions: false, delete: true },
          webhook: { enabled: false },
          trustproxy: true,
          metrics: { auth: false },
        },
      });

      const w = factory();
      await vi.waitFor(() => {
        expect(w.text()).not.toContain('Loading');
      });

      const text = w.text();
      expect(text).toContain('1.4.0');
      expect(text).toContain('8080');
      expect(text).toContain('Enabled'); // trustproxy
      expect(text).toContain('Metrics Auth');
    });

    it('shows the build next to the version when the build is a release candidate', async () => {
      mockGetServer.mockResolvedValue({ configuration: { port: 3000 } });
      mockGetAppInfos.mockResolvedValue({ version: '1.6.1', build: '1.6.1-rc.15' });

      const w = factory();
      await vi.waitFor(() => {
        expect(w.text()).not.toContain('Loading');
      });

      const text = w.text();
      expect(text).toContain('Version');
      expect(text).toContain('1.6.1');
      expect(text).toContain('Build');
      expect(text).toContain('1.6.1-rc.15');
    });

    it.each([
      ['matches the version', { version: '1.6.1', build: '1.6.1' }],
      ['is not reported by an older server', { version: '1.6.1' }],
    ])('hides the build when it %s', async (_label, appInfos) => {
      mockGetServer.mockResolvedValue({ configuration: { port: 3000 } });
      mockGetAppInfos.mockResolvedValue(appInfos);

      const w = factory();
      await vi.waitFor(() => {
        expect(w.text()).not.toContain('Loading');
      });

      const text = w.text();
      expect(text).toContain('1.6.1');
      expect(text).not.toContain('Build');
    });

    it('shows webhook API details when webhook is enabled', async () => {
      mockGetServer.mockResolvedValue({
        configuration: {
          port: 3000,
          feature: { containeractions: true, delete: false },
          webhook: { enabled: true },
          trustproxy: false,
        },
      });

      const w = factory();
      await vi.waitFor(() => {
        expect(w.text()).not.toContain('Loading');
      });

      const text = w.text();
      expect(text).toContain('Webhook API');
      expect(text).toContain('POST /api/v1/webhook/watch');
      expect(text).toContain('POST /api/v1/webhook/watch/:name');
      expect(text).toContain('POST /api/v1/webhook/update/:name');
      expect(text).toContain('curl -X POST');
      expect(text).toContain('/api/v1/webhook/watch');
      expect(text).toContain('Authorization: Bearer YOUR_TOKEN');
    });

    it('keeps webhook API endpoints and curl example visible when webhook is disabled', async () => {
      mockGetServer.mockResolvedValue({
        configuration: {
          port: 3000,
          feature: { containeractions: true, delete: false },
          webhook: { enabled: false },
          trustproxy: false,
        },
      });

      const w = factory();
      await vi.waitFor(() => {
        expect(w.text()).not.toContain('Loading');
      });

      const text = w.text();
      expect(text).toContain('Webhook API is disabled');
      expect(text).toContain('POST /api/v1/webhook/watch');
      expect(text).toContain('POST /api/v1/webhook/watch/:name');
      expect(text).toContain('POST /api/v1/webhook/update/:name');
      expect(text).toContain('curl -X POST');
      expect(text).toContain('/api/v1/webhook/watch');
      expect(text).toContain('Authorization: Bearer YOUR_TOKEN');
    });

    it.each(['dd.sqlite', 'production.sqlite'])(
      'displays active SQLite store file %s',
      async (dbFile) => {
        mockGetStore.mockResolvedValue({
          configuration: { path: '/var/drydock', file: 'dd.json', dbFile },
        });

        const w = factory();
        await vi.waitFor(() => {
          expect(w.text()).not.toContain('Loading');
        });

        expect(w.text()).toContain('/var/drydock');
        expect(w.text()).toContain(dbFile);
        expect(w.text()).not.toContain('dd.json');
      },
    );

    it('displays legacy store fields when no SQLite file is reported', async () => {
      mockGetServer.mockResolvedValue({
        configuration: {
          port: 3000,
          feature: { containeractions: true, delete: false },
          webhook: { enabled: true },
          trustproxy: false,
        },
      });
      mockGetStore.mockResolvedValue({
        configuration: { path: '/var/drydock', file: 'prod.json' },
      });

      const w = factory();
      await vi.waitFor(() => {
        expect(w.text()).not.toContain('Loading');
      });

      const text = w.text();
      expect(text).toContain('Store');
      expect(text).toContain('/var/drydock');
      expect(text).toContain('prod.json');
    });

    it('reports a failed server request instead of showing default settings as live', async () => {
      mockGetServer.mockRejectedValue(new Error('Failed to load server data (HTTP 500)'));
      mockGetAppInfos.mockRejectedValue(new Error('fail'));

      const w = factory();
      await vi.waitFor(() => {
        expect(w.text()).not.toContain('Loading');
      });

      const text = w.text();
      expect(text).toContain('Failed to load server data (HTTP 500)');
      expect(text).toContain('unknown');
      expect(text).not.toContain('3000');
      expect(text).not.toContain('Metrics Auth');
      expect(text).not.toContain('Webhook API');
    });

    it('does not render a legacy compatibility inputs card in general settings', async () => {
      mockGetServer.mockResolvedValue({
        configuration: {
          port: 3000,
          feature: { containeractions: true, delete: false },
          webhook: { enabled: true },
          trustproxy: false,
        },
        compatibility: {
          legacyInputs: {
            total: 4,
            env: { total: 1, keys: ['WUD_SERVER_PORT'] },
            label: { total: 3, keys: ['wud.watch', 'wud.tag.include'] },
          },
        },
      });

      const w = factory();
      await vi.waitFor(() => {
        expect(w.text()).not.toContain('Loading');
      });

      const text = w.text();
      expect(text).not.toContain('Legacy compatibility inputs detected');
      expect(text).not.toContain('node dist/index.js config migrate --dry-run');
      expect(w.find('[data-testid="legacy-input-banner"]').exists()).toBe(false);
    });
  });

  describe('tab switching', () => {
    it('shows general tab by default', async () => {
      mockGetServer.mockResolvedValue({ configuration: {} });

      const w = factory();
      await vi.waitFor(() => expect(mockGetServer).toHaveBeenCalled());
      await nextTick();

      expect(w.text()).toContain('Application');
      expect(w.text()).toContain('Network');
    });

    it('switches to appearance tab on click', async () => {
      mockGetServer.mockResolvedValue({ configuration: {} });

      const w = factory();
      await vi.waitFor(() => expect(mockGetServer).toHaveBeenCalled());
      await nextTick();

      const tabs = w.findAll('button');
      const appearanceTab = tabs.find((t) => t.text().includes('Appearance'));
      expect(appearanceTab).toBeDefined();
      await appearanceTab?.trigger('click');
      await nextTick();

      expect(w.text()).toContain('Color theme');
      expect(w.text()).toContain('Font family');
      expect(w.text()).toContain('Icon library');
    });

    it('switches and persists the UI language from appearance settings', async () => {
      mockGetServer.mockResolvedValue({ configuration: {} });

      const w = factory();
      await vi.waitFor(() => expect(mockGetServer).toHaveBeenCalled());
      await nextTick();

      const appearanceTab = w
        .findAll('button')
        .find((button) => button.text().includes('Appearance'));
      await appearanceTab?.trigger('click');
      await nextTick();

      expect(w.text()).toContain('Language');
      expect(w.text()).toContain('English');
      expect(w.text()).toContain('简体中文');
      expect(w.text()).toContain('Italiano');
      expect(w.text()).toContain('Español');
      expect(w.text()).toContain('Deutsch');
      expect(w.text()).toContain('Français');
      expect(w.text()).toContain('Português (Brasil)');
      expect(w.text()).toContain('Nederlands');
      expect(w.text()).toContain('Polski');
      expect(w.text()).toContain('Türkçe');

      const turkishButton = w.findAll('button').find((button) => button.text().includes('Türkçe'));
      expect(turkishButton).toBeDefined();
      await turkishButton?.trigger('click');
      await nextTick();

      expect(preferences.locale.language).toBe('tr');
      expect(i18n.global.locale.value).toBe('tr');

      flushPreferences();
      const raw = JSON.parse(localStorage.getItem('dd-preferences') ?? '{}');
      expect(raw.locale.language).toBe('tr');
    });
  });

  describe('internetless mode toggle', () => {
    it('calls updateSettings when toggled', async () => {
      mockGetServer.mockResolvedValue({ configuration: {} });
      mockUpdateSettings.mockResolvedValue({ internetlessMode: true });

      const w = factory();
      await vi.waitFor(() => expect(mockLoadUpdateMode).toHaveBeenCalled());
      await nextTick();
      await nextTick();

      // Find the toggle button (the one inside the Network section)
      const toggleBtn = w.find('[data-test="internetless-mode-toggle"]');
      expect(toggleBtn).toBeDefined();
      await toggleBtn.trigger('click');

      await vi.waitFor(() => {
        expect(mockUpdateSettings).toHaveBeenCalledWith({ internetlessMode: true });
        expect(mockSetInternetlessMode).toHaveBeenCalledWith(true);
      });
    });

    it('disables Iconify API when internetless mode is enabled', async () => {
      mockGetServer.mockResolvedValue({ configuration: {} });
      mockUpdateSettings.mockResolvedValue({ internetlessMode: true });

      const w = factory();
      await vi.waitFor(() => expect(mockLoadUpdateMode).toHaveBeenCalled());
      await nextTick();
      await nextTick();

      const toggleBtn = w.find('[data-test="internetless-mode-toggle"]');
      await toggleBtn.trigger('click');

      await vi.waitFor(() => {
        expect(mockDisableIconifyApi).toHaveBeenCalled();
      });
    });
  });

  describe('profile fallback labels', () => {
    it.each([
      ['ar', 'مستخدم غير معروف'],
      ['de', 'Unbekannter Benutzer'],
      ['it', 'Utente sconosciuto'],
      ['ja', '不明なユーザー'],
      ['ko', '알 수 없는 사용자'],
      ['nl', 'Onbekende gebruiker'],
      ['pl', 'Nieznany użytkownik'],
      ['pt-BR', 'Usuário desconhecido'],
      ['ru', 'Неизвестный пользователь'],
      ['tr', 'Bilinmeyen kullanıcı'],
      ['uk', 'Невідомий користувач'],
      ['vi', 'Người dùng không xác định'],
      ['zh-TW', '未知使用者'],
    ] as const)(
      'updates the missing identity caption in %s without reloading the profile',
      async (locale, expected) => {
        mockRouteQuery.value = { tab: 'profile' };
        mockGetUser.mockResolvedValue({ username: '' });
        mockGetServer.mockResolvedValue({ configuration: {} });
        const wrapper = factory();
        try {
          await vi.waitFor(() => expect(mockGetUser).toHaveBeenCalledOnce());
          await nextTick();
          const heading = () => wrapper.get('.dd-text-heading-section.truncate').text();
          expect(heading()).toBe('Unknown User');
          setI18nLocale(locale);
          await nextTick();
          expect(heading()).toBe(expected);
          expect(mockGetUser).toHaveBeenCalledOnce();
          expect(mockUpdateSettings).not.toHaveBeenCalled();
          expect(mockPushInitialSync).not.toHaveBeenCalled();
        } finally {
          wrapper.unmount();
          setI18nLocale('en');
        }
      },
    );

    it('preserves a real username that matches the English fallback', async () => {
      mockRouteQuery.value = { tab: 'profile' };
      mockGetUser.mockResolvedValue({ username: 'Unknown User' });
      mockGetServer.mockResolvedValue({ configuration: {} });
      const wrapper = factory();
      try {
        await vi.waitFor(() => expect(mockGetUser).toHaveBeenCalledOnce());
        await nextTick();
        setI18nLocale('ar');
        await nextTick();
        expect(wrapper.get('.dd-text-heading-section.truncate').text()).toBe('Unknown User');
        expect(mockGetUser).toHaveBeenCalledOnce();
      } finally {
        wrapper.unmount();
        setI18nLocale('en');
      }
    });
  });

  describe('cross-device sync toggle', () => {
    async function mountAppearance(username = 'admin') {
      mockRouteQuery.value = { tab: 'appearance' };
      mockGetUser.mockClear();
      mockGetUser.mockResolvedValue({ username });
      mockGetServer.mockResolvedValue({ configuration: {} });
      mockPushInitialSync.mockResolvedValue(undefined);
      const wrapper = factory();
      await vi.waitFor(() => expect(mockGetUser).toHaveBeenCalled());
      await nextTick();
      return wrapper;
    }

    it('is hidden for anonymous users and visible for authenticated users', async () => {
      expect((await mountAppearance('anonymous')).find('[data-test="sync-toggle"]').exists()).toBe(
        false,
      );
      expect((await mountAppearance('alice')).find('[data-test="sync-toggle"]').exists()).toBe(
        true,
      );
    });

    it('stays hidden while the profile is loading and appears after authentication resolves', async () => {
      mockRouteQuery.value = { tab: 'appearance' };
      mockGetServer.mockResolvedValue({ configuration: {} });
      let resolveProfile!: (user: { username: string }) => void;
      mockGetUser.mockReturnValue(
        new Promise((resolve) => {
          resolveProfile = resolve;
        }),
      );

      const wrapper = factory();
      await nextTick();
      expect(wrapper.find('[data-test="sync-toggle"]').exists()).toBe(false);

      resolveProfile({ username: 'alice' });
      await vi.waitFor(() => expect(wrapper.find('[data-test="sync-toggle"]').exists()).toBe(true));
    });

    it('pushes both enabled and disabled blobs explicitly', async () => {
      const wrapper = await mountAppearance('alice');
      preferences.sync.enabled = false;
      mockPushInitialSync.mockClear();
      const pushedStates: boolean[] = [];
      mockPushInitialSync.mockImplementation(async () => {
        pushedStates.push(preferences.sync.enabled);
      });
      const toggle = wrapper.find('[data-test="sync-toggle"]');
      await toggle.trigger('click');
      await vi.waitFor(() => expect(mockPushInitialSync).toHaveBeenCalledWith('alice'));
      expect(preferences.sync.enabled).toBe(true);
      await toggle.trigger('click');
      await vi.waitFor(() => expect(mockPushInitialSync).toHaveBeenCalledTimes(2));
      expect(preferences.sync.enabled).toBe(false);
      expect(pushedStates).toEqual([true, false]);
    });

    it.each([
      { initial: false, expected: false, label: 'ON' },
      { initial: true, expected: true, label: 'OFF' },
    ])(
      'restores the prior state and shows an error after a failed $label push',
      async ({ initial, expected }) => {
        let reject!: (error: Error) => void;
        const wrapper = await mountAppearance('alice');
        preferences.sync.enabled = initial;
        mockPushInitialSync.mockReturnValue(
          new Promise((_resolve, rejectPromise) => {
            reject = rejectPromise;
          }),
        );
        const toggle = wrapper.find('[data-test="sync-toggle"]');
        await toggle.trigger('click');
        await nextTick();
        expect(wrapper.find('[data-test="sync-toggle"]').attributes('disabled')).toBeDefined();
        reject(new Error('sync failed'));
        await vi.waitFor(() => expect(wrapper.text()).toContain('sync failed'));
        expect(preferences.sync.enabled).toBe(expected);
      },
    );

    it('hides the toggle when the profile load fails', async () => {
      mockRouteQuery.value = { tab: 'appearance' };
      mockGetServer.mockResolvedValue({ configuration: {} });
      mockGetUser.mockClear();
      mockGetUser.mockRejectedValue(new Error('profile failed'));
      const wrapper = factory();
      await vi.waitFor(() => expect(mockGetUser).toHaveBeenCalledOnce());
      await nextTick();
      await nextTick();
      expect(wrapper.find('[data-test="sync-toggle"]').exists()).toBe(false);
    });

    it('hides the toggle when the loaded profile has an empty username', async () => {
      const wrapper = await mountAppearance('');
      expect(wrapper.find('[data-test="sync-toggle"]').exists()).toBe(false);
    });
  });

  describe('cache clear', () => {
    it('renders the real cache service HTTP error for a null response', async () => {
      const actual =
        await vi.importActual<typeof import('@/services/settings')>('@/services/settings');
      mockGetServer.mockResolvedValue({ configuration: {} });
      mockClearIconCache.mockImplementationOnce(actual.clearIconCache);
      const originalFetch = globalThis.fetch;
      const fetchSpy = vi.fn().mockResolvedValue(new Response('null', { status: 503 }));
      globalThis.fetch = fetchSpy;
      const wrapper = factory();
      try {
        await vi.waitFor(() => expect(mockLoadUpdateMode).toHaveBeenCalled());
        await nextTick();
        const clearButton = wrapper
          .findAll('button')
          .find((button) => button.text().includes('Clear cache'))!;
        expect(fetchSpy).not.toHaveBeenCalled();
        await clearButton.trigger('click');
        await vi.waitFor(() => expect(wrapper.text()).toContain('HTTP 503'));
        expect(wrapper.text()).not.toContain('Cannot read properties');
        expect(clearButton.attributes('disabled')).toBeUndefined();
        expect(fetchSpy).toHaveBeenCalledExactlyOnceWith('/api/v1/icons/cache', {
          method: 'DELETE',
          credentials: 'include',
        });
      } finally {
        wrapper.unmount();
        globalThis.fetch = originalFetch;
        mockClearIconCache.mockReset();
      }
    });

    it('calls clearIconCache and shows result', async () => {
      mockGetServer.mockResolvedValue({ configuration: {} });
      mockClearIconCache.mockResolvedValue({ cleared: 42 });

      const w = factory();
      await vi.waitFor(() => expect(mockLoadUpdateMode).toHaveBeenCalled());
      await nextTick();
      await nextTick();

      const allButtons = w.findAll('button');
      const clearBtn = allButtons.find((b) => b.text().includes('Clear cache'));
      expect(clearBtn).toBeDefined();
      await clearBtn?.trigger('click');

      await vi.waitFor(() => {
        expect(mockClearIconCache).toHaveBeenCalledOnce();
      });
      await nextTick();

      expect(w.text()).toContain('42 cleared');
    });
  });

  describe('debug dump download', () => {
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    let createObjectUrlSpy: ReturnType<typeof vi.fn>;
    let revokeObjectUrlSpy: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      createObjectUrlSpy = vi.fn(() => 'blob:debug-dump');
      revokeObjectUrlSpy = vi.fn();
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: createObjectUrlSpy,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: revokeObjectUrlSpy,
      });
    });

    afterEach(() => {
      setI18nLocale('en');
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: originalCreateObjectURL,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: originalRevokeObjectURL,
      });
    });

    it('downloads a debug dump from settings', async () => {
      mockGetServer.mockResolvedValue({ configuration: {} });

      const w = factory();
      await vi.waitFor(() => expect(mockLoadUpdateMode).toHaveBeenCalled());
      await nextTick();

      const downloadButton = w.find('[data-test="download-debug-dump"]');
      expect(downloadButton.exists()).toBe(true);
      await downloadButton.trigger('click');

      await vi.waitFor(() => {
        expect(mockDownloadDebugDump).toHaveBeenCalledOnce();
      });
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:debug-dump');
    });

    it('translates unsupported downloads and clears the error on a successful retry', async () => {
      preferences.locale.language = 'fr';
      setI18nLocale('fr');
      mockGetServer.mockResolvedValue({ configuration: {} });
      Object.defineProperty(URL, 'createObjectURL', { value: undefined });

      const w = factory();
      await vi.waitFor(() => expect(mockLoadUpdateMode).toHaveBeenCalled());
      await nextTick();

      const downloadButton = w.get('[data-test="download-debug-dump"]');
      await downloadButton.trigger('click');

      await vi.waitFor(() => {
        expect(w.text()).toContain('Impossible de télécharger le dump debug');
      });
      expect(w.text()).not.toContain('Browser does not support file downloads');
      expect(downloadButton.classes()).not.toContain('pointer-events-none');
      expect(mockDownloadDebugDump).toHaveBeenCalledOnce();
      expect(revokeObjectUrlSpy).not.toHaveBeenCalled();

      Object.defineProperty(URL, 'createObjectURL', { value: createObjectUrlSpy });
      await downloadButton.trigger('click');

      await vi.waitFor(() => expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:debug-dump'));
      expect(mockDownloadDebugDump).toHaveBeenCalledTimes(2);
      expect(w.text()).not.toContain('Impossible de télécharger le dump debug');
      expect(downloadButton.classes()).not.toContain('pointer-events-none');
      expect(document.body.querySelector('a[download="drydock-debug-dump.json"]')).toBeNull();
    });

    it('preserves API download errors in a non-English locale', async () => {
      preferences.locale.language = 'fr';
      setI18nLocale('fr');
      mockGetServer.mockResolvedValue({ configuration: {} });
      mockDownloadDebugDump.mockRejectedValue(new Error('debug dump unavailable'));

      const w = factory();
      await vi.waitFor(() => expect(mockLoadUpdateMode).toHaveBeenCalled());
      await nextTick();

      const downloadButton = w.find('[data-test="download-debug-dump"]');
      await downloadButton.trigger('click');

      await vi.waitFor(() => {
        expect(w.text()).toContain('debug dump unavailable');
      });
      expect(downloadButton.classes()).not.toContain('pointer-events-none');
      expect(createObjectUrlSpy).not.toHaveBeenCalled();
      expect(revokeObjectUrlSpy).not.toHaveBeenCalled();
    });
  });

  describe('appearance tab', () => {
    async function mountAppearanceTab() {
      mockGetServer.mockResolvedValue({ configuration: {} });
      mockRouteQuery.value = { tab: 'appearance' };

      const w = factory();
      await vi.waitFor(() => expect(mockGetServer).toHaveBeenCalled());
      await nextTick();
      return w;
    }

    it('does not emit invalid prop warnings when opening appearance tab', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        await mountAppearanceTab();

        const invalidPropWarnings = warnSpy.mock.calls.filter(([firstArg]) =>
          String(firstArg).includes('Invalid prop'),
        );
        expect(invalidPropWarnings).toHaveLength(0);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('renders theme family selection buttons', async () => {
      const w = await mountAppearanceTab();
      expect(w.text()).toContain('One Dark');
      expect(w.text()).toContain('GitHub');
    });

    it('keeps pointer coordinates when selecting a theme family', async () => {
      const wrapper = await mountAppearanceTab();
      const button = wrapper
        .findAll('button')
        .find((candidate) => candidate.text().includes('GitHub'));
      if (!button) throw new Error('Missing theme family button');
      const event = new MouseEvent('click', { bubbles: true, clientX: 40, clientY: 80 });
      button.element.dispatchEvent(event);
      expect(mockTransitionTheme).toHaveBeenLastCalledWith(expect.any(Function), event);
    });

    it('uses the centered transition fallback for theme clicks without pointer coordinates', async () => {
      const wrapper = await mountAppearanceTab();
      const button = wrapper
        .findAll('button')
        .find((candidate) => candidate.text().includes('GitHub'));
      if (!button) throw new Error('Missing theme family button');
      button.element.dispatchEvent(new Event('click', { bubbles: true }));
      expect(mockTransitionTheme).toHaveBeenLastCalledWith(expect.any(Function), undefined);
    });

    it('renders font options', async () => {
      const w = await mountAppearanceTab();
      expect(w.text()).toContain('IBM Plex Mono');
      expect(w.text()).toContain('JetBrains Mono');
    });

    it('renders appearance choices with smaller choice typography and no default font badge', async () => {
      const w = await mountAppearanceTab();

      const oneDarkButton = w.findAll('button').find((btn) => btn.text().includes('One Dark'));
      const ibmPlexButton = w.findAll('button').find((btn) => btn.text().includes('IBM Plex Mono'));

      expect(oneDarkButton?.find('.dd-text-choice-title').text()).toBe('One Dark');
      expect(oneDarkButton?.find('.dd-text-choice-description').text()).toBe('Clean and balanced');
      expect(ibmPlexButton?.find('.dd-text-choice-title').text()).toBe('IBM Plex Mono');
      expect(ibmPlexButton?.find('.dd-text-choice-description').text()).toContain(
        'The quick brown fox',
      );
      expect(ibmPlexButton?.text()).not.toMatch(/\bdefault\b/i);
    });

    it('renders localized theme descriptions from i18n keys', async () => {
      preferences.locale.language = 'zh-CN';
      setI18nLocale('zh-CN');

      const w = await mountAppearanceTab();

      expect(w.text()).not.toContain('Clean and balanced');
      expect(w.text()).not.toContain('Bold purple vibes');
      expect(w.text()).toContain('清爽均衡');
      expect(w.text()).toContain('清爽熟悉');
    });

    it('renders localized border radius labels from i18n keys', async () => {
      preferences.locale.language = 'zh-CN';
      setI18nLocale('zh-CN');

      const w = await mountAppearanceTab();

      expect(w.text()).not.toContain('Sharp');
      expect(w.text()).not.toContain('Round');
      expect(w.text()).toContain('无');
      expect(w.text()).toContain('锐利');
      expect(w.text()).toContain('现代');
      expect(w.text()).toContain('柔和');
      expect(w.text()).toContain('圆润');
    });

    it('updates root font classes when each font is selected', async () => {
      const w = await mountAppearanceTab();

      for (const font of mockFontOptions) {
        const fontButton = w.findAll('button').find((btn) => btn.text().includes(font.label));
        expect(fontButton).toBeDefined();

        await fontButton?.trigger('click');
        await nextTick();

        await vi.waitFor(() => {
          expect(mockSetFont).toHaveBeenCalledWith(font.id);
          expect(mockActiveFont.value).toBe(font.id);
        });

        expect(document.documentElement.classList.contains(`dd-font-${font.id}`)).toBe(true);
        expect(localStorage.getItem('drydock-font-family-v1')).toBe(font.id);
      }
    });

    it('renders icon library options', async () => {
      const w = await mountAppearanceTab();
      expect(w.text()).toContain('Phosphor Duotone');
      expect(w.text()).toContain('Lucide');
    });

    it('shows icon size slider', async () => {
      const w = await mountAppearanceTab();
      const slider = w.find('input[type="range"]');
      expect(slider.exists()).toBe(true);
    });
  });

  describe('profile tab', () => {
    async function mountProfileTab() {
      mockGetServer.mockResolvedValue({ configuration: {} });

      const w = factory();
      await vi.waitFor(() => expect(mockGetServer).toHaveBeenCalled());
      await nextTick();

      const tabs = w.findAll('button');
      const profileTab = tabs.find((t) => t.text().includes('Profile'));
      await profileTab?.trigger('click');
      await nextTick();
      return w;
    }

    it('renders profile tab button', async () => {
      mockGetServer.mockResolvedValue({ configuration: {} });

      const w = factory();
      await vi.waitFor(() => expect(mockGetServer).toHaveBeenCalled());
      await nextTick();

      const tabs = w.findAll('button');
      const profileTab = tabs.find((t) => t.text().includes('Profile'));
      expect(profileTab).toBeDefined();
    });

    function profileRows(wrapper: Awaited<ReturnType<typeof mountProfileTab>>) {
      return Object.fromEntries(
        wrapper
          .findAll('[data-test="profile-row"]')
          .map((row) => [row.element.children[0].textContent, row.element.children[1].textContent]),
      );
    }

    it('shows the username and role after loading', async () => {
      mockGetUser.mockResolvedValue({ username: 'admin', role: 'operator' });
      const w = await mountProfileTab();
      await vi.waitFor(() => expect(mockGetUser).toHaveBeenCalled());
      await nextTick();

      expect(profileRows(w)).toEqual({ Username: 'admin', Role: 'Operator' });
      expect(w.get('.badge').text()).toBe('Operator');
    });

    it('has no rows or captions for fields the server never sends', async () => {
      mockGetUser.mockResolvedValue({
        username: 'admin',
        displayName: 'Legacy Display Name',
        email: 'legacy@example.com',
        provider: 'legacy-provider',
        lastLogin: '2026-01-01',
        sessions: 7,
      });

      const w = await mountProfileTab();
      await vi.waitFor(() => expect(mockGetUser).toHaveBeenCalled());
      await nextTick();

      expect(profileRows(w)).toEqual({ Username: 'admin', Role: '—' });
      expect(w.text()).not.toContain('Legacy Display Name');
      expect(w.text()).not.toContain('legacy@example.com');
      expect(w.text()).not.toContain('legacy-provider');
      for (const label of ['Email', 'Provider', 'Last Login', 'Active Sessions']) {
        expect(w.text()).not.toContain(label);
      }
    });

    it('shows profile error state when user fetch fails', async () => {
      mockGetUser.mockRejectedValueOnce(new Error('profile boom'));
      const w = await mountProfileTab();
      await vi.waitFor(() => expect(mockGetUser).toHaveBeenCalled());
      await nextTick();

      expect(w.text()).toContain('profile boom');
    });

    it('selects profile tab from query param', async () => {
      mockRouteQuery.value = { tab: 'profile' };
      mockGetServer.mockResolvedValue({ configuration: {} });

      const w = factory();
      await vi.waitFor(() => expect(mockGetUser).toHaveBeenCalled());
      await nextTick();
      await nextTick();

      const text = w.text();
      expect(text).toContain('Username');
      expect(text).toContain('Role');
    });
  });

  describe('api keys tab', () => {
    beforeEach(() => {
      mockListApiKeys.mockResolvedValue({ data: [], total: 0, hasMore: false });
      mockGetServer.mockResolvedValue({ configuration: {} });
    });

    afterEach(() => {
      setCurrentAuthority(undefined);
    });

    it('offers the tab alongside the others', async () => {
      const w = factory();
      await vi.waitFor(() => expect(mockGetUser).toHaveBeenCalled());
      await nextTick();

      expect(w.findAll('button').some((b) => b.text().includes('API keys'))).toBe(true);
    });

    it.each([
      { role: 'admin', scopes: ['read', 'admin', 'api-keys:manage'], visible: true },
      { role: 'operator', scopes: ['read', 'containers:update'], visible: true },
      { role: 'viewer', scopes: ['read'], visible: false },
    ])('sets API keys tab visibility for $role', async ({ role, scopes, visible }) => {
      setCurrentAuthority({ role, scopes });
      const w = factory();
      await vi.waitFor(() => expect(mockGetUser).toHaveBeenCalled());
      await nextTick();

      const labels = w.findAll('button').map((button) => button.text());
      expect(labels).toContain('Profile');
      expect(labels.includes('API keys')).toBe(visible);
    });

    it('selects the api keys tab from the query param and loads the keys', async () => {
      mockRouteQuery.value = { tab: 'apiKeys' };

      const w = factory();
      await vi.waitFor(() => expect(mockListApiKeys).toHaveBeenCalled());
      await nextTick();
      await nextTick();

      expect(w.text()).toContain('No API keys yet');
    });
  });

  describe('group policies tab', () => {
    beforeEach(() => {
      mockListGroupPolicies.mockReset().mockResolvedValue([]);
    });

    it('offers the tab alongside the others', async () => {
      const w = factory();
      await vi.waitFor(() => expect(mockGetUser).toHaveBeenCalled());
      await nextTick();

      expect(w.findAll('button').some((b) => b.text().includes('Group policies'))).toBe(true);
    });

    it('selects the group policies tab from the query param and loads the policies', async () => {
      mockRouteQuery.value = { tab: 'groupPolicies' };

      const w = factory();
      await vi.waitFor(() => expect(mockListGroupPolicies).toHaveBeenCalled());
      await vi.waitFor(() => expect(w.text()).toContain('No groups or policies yet'));
    });
  });
  describe('users tab', () => {
    beforeEach(() => {
      mockListUsers.mockReset().mockResolvedValue([]);
    });

    afterEach(() => {
      setCurrentAuthority(undefined);
    });

    it('is offered to an admin', async () => {
      setCurrentAuthority({ role: 'admin', scopes: ['read', 'admin'] });
      const w = factory();
      await vi.waitFor(() => expect(mockGetUser).toHaveBeenCalled());
      await nextTick();

      expect(w.findAll('button').some((b) => b.text() === 'Users')).toBe(true);
    });

    it.each([
      ['operator', ['read', 'containers:update']],
      ['viewer', ['read']],
    ])('is absent for a %s', async (role, scopes) => {
      setCurrentAuthority({ role, scopes });
      const w = factory();
      await vi.waitFor(() => expect(mockGetUser).toHaveBeenCalled());
      await nextTick();

      expect(w.findAll('button').some((b) => b.text() === 'Users')).toBe(false);
    });

    it('removes admin forms when authority changes while viewing Users', async () => {
      setCurrentAuthority({ role: 'admin', scopes: ['read', 'admin'] });
      mockRouteQuery.value = { tab: 'users' };
      const w = factory();
      await vi.waitFor(() => expect(w.text()).toContain('No users yet'));
      setCurrentAuthority({ role: 'viewer', scopes: ['read'] });
      await nextTick();
      expect(w.text()).not.toContain('No users yet');
      expect(w.findAll('button').map((b) => b.text())).not.toContain('Group policies');
      expect(w.findAll('button').map((b) => b.text())).not.toContain('API keys');
    });

    it('renders the users tab from the query param and loads the users', async () => {
      setCurrentAuthority({ role: 'admin', scopes: ['read', 'admin'] });
      mockRouteQuery.value = { tab: 'users' };

      const w = factory();
      await vi.waitFor(() => expect(mockListUsers).toHaveBeenCalled());
      await vi.waitFor(() => expect(w.text()).toContain('No users yet'));
    });
  });
});
