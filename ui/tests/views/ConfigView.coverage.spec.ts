import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent } from 'vue';

const mocks = vi.hoisted(() => ({
  getServer: vi.fn(),
  getStore: vi.fn(),
  getAppInfos: vi.fn(),
  getUser: vi.fn(),
  updateSettings: vi.fn(),
  clearIconCache: vi.fn(),
  downloadDebugDump: vi.fn(),
  pushInitialSync: vi.fn(),
  disableIconifyApi: vi.fn(),
  setIconLibrary: vi.fn(),
  setIconScale: vi.fn(),
  setFont: vi.fn(),
  setThemeFamily: vi.fn(),
  transitionTheme: vi.fn((change: () => void) => change()),
  setInternetlessMode: vi.fn(),
  loadUpdateMode: vi.fn(),
  setUpdateMode: vi.fn(),
  replace: vi.fn(),
  routeQuery: { value: {} as Record<string, string | string[]> },
}));

vi.mock('@/services/app', () => ({ getAppInfos: mocks.getAppInfos }));
vi.mock('@/services/server', () => ({ getServer: mocks.getServer }));
vi.mock('@/services/store', () => ({ getStore: mocks.getStore }));
vi.mock('@/services/auth', () => ({ getUser: mocks.getUser }));
vi.mock('@/services/settings', () => ({
  updateSettings: mocks.updateSettings,
  clearIconCache: mocks.clearIconCache,
}));
vi.mock('@/services/debug', () => ({ downloadDebugDump: mocks.downloadDebugDump }));
vi.mock('@/preferences/sync', () => ({ pushInitialSync: mocks.pushInitialSync }));
vi.mock('@/boot/icons', () => ({ disableIconifyApi: mocks.disableIconifyApi }));

vi.mock('vue-router', async () => {
  const { reactive } = await import('vue');
  const routeState = reactive({ query: {} as Record<string, string | string[]> });
  return {
    useRoute: () => {
      for (const key of Object.keys(routeState.query)) delete routeState.query[key];
      Object.assign(routeState.query, mocks.routeQuery.value);
      return routeState;
    },
    useRouter: () => ({ replace: mocks.replace }),
  };
});

vi.mock('@/theme/useTheme', () => ({
  useTheme: () => ({
    themeFamily: { value: 'one-dark', __v_isRef: true },
    themeVariant: { value: 'dark', __v_isRef: true },
    isDark: { value: true, __v_isRef: true },
    setThemeFamily: mocks.setThemeFamily,
    transitionTheme: mocks.transitionTheme,
  }),
}));

vi.mock('@/composables/useFont', () => ({
  useFont: () => ({
    activeFont: { value: 'ibm-plex-mono', __v_isRef: true },
    setFont: mocks.setFont,
    fontLoading: { value: false, __v_isRef: true },
    isFontLoaded: () => true,
  }),
  fontOptions: [],
}));

vi.mock('@/composables/useIcons', () => ({
  useIcons: () => ({
    iconLibrary: { value: 'ph-duotone', __v_isRef: true },
    setIconLibrary: mocks.setIconLibrary,
    iconScale: { value: 1, __v_isRef: true },
    setIconScale: mocks.setIconScale,
  }),
}));

vi.mock('@/composables/useUpdateMode', async () => {
  const { ref: vueRef } = await import('vue');
  return {
    useUpdateMode: () => ({
      updateMode: vueRef('manual'),
      internetlessMode: vueRef(false),
      loaded: vueRef(true),
      saving: vueRef(false),
      error: vueRef(null),
      setUpdateMode: mocks.setUpdateMode,
      loadUpdateMode: mocks.loadUpdateMode,
      setInternetlessMode: mocks.setInternetlessMode,
    }),
  };
});

import { setI18nLocale } from '@/boot/i18n';
import { flushPreferences, preferences, resetPreferences } from '@/preferences/store';
import ConfigView from '@/views/ConfigView.vue';

function tabStub(name: string, emits: string[] = [], props: string[] = []) {
  return defineComponent({
    name,
    props,
    emits,
    template: `<div data-test="${name}" />`,
  });
}

const GeneralTab = tabStub(
  'ConfigGeneralTab',
  ['toggle-internetless-mode', 'update-mode', 'clear-icon-cache', 'download-debug-dump'],
  ['serverFields', 'storeFields', 'webhookEnabled', 'debugDumpError'],
);
const AppearanceTab = tabStub(
  'ConfigAppearanceTab',
  [],
  [
    'onSelectThemeFamily',
    'onSelectLocale',
    'onSelectFont',
    'onSelectIconLibrary',
    'onChangeIconScale',
    'onChangeFontSize',
    'onSelectRadius',
    'onToggleSync',
    'showSyncToggle',
    'syncError',
  ],
);
const ProfileTab = tabStub('ConfigProfileTab', ['refresh'], ['profileData']);

const stubs = {
  DataViewLayout: defineComponent({ template: '<div><slot /></div>' }),
  AppTabBar: defineComponent({
    props: ['tabs', 'modelValue'],
    emits: ['update:modelValue'],
    template: '<div data-test="tab-bar" />',
  }),
  ConfigGeneralTab: GeneralTab,
  ConfigAppearanceTab: AppearanceTab,
  ConfigProfileTab: ProfileTab,
  ConfigApiKeysTab: tabStub('ConfigApiKeysTab'),
  ConfigGroupPoliciesTab: tabStub('ConfigGroupPoliciesTab'),
  ConfigUsersTab: tabStub('ConfigUsersTab'),
};

async function mountView(query: Record<string, string | string[]> = {}) {
  mocks.routeQuery.value = query;
  const wrapper = mount(ConfigView, { global: { stubs } });
  await flushPromises();
  return wrapper;
}

function appearanceProps(wrapper: Awaited<ReturnType<typeof mountView>>) {
  return wrapper.getComponent(AppearanceTab).props() as unknown as Record<string, any>;
}

describe('ConfigView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreferences();
    setI18nLocale('en');
    mocks.routeQuery.value = {};
    mocks.getServer.mockResolvedValue({ configuration: { port: 3000 } });
    mocks.getAppInfos.mockResolvedValue({ version: '1.9.0' });
    mocks.getStore.mockResolvedValue({ configuration: { path: '/store', file: 'dd.json' } });
    mocks.getUser.mockResolvedValue({ username: 'admin' });
    mocks.loadUpdateMode.mockResolvedValue(undefined);
    mocks.updateSettings.mockResolvedValue({ internetlessMode: false });
    mocks.pushInitialSync.mockResolvedValue(undefined);
    mocks.transitionTheme.mockImplementation((change: () => void) => change());
  });

  afterEach(async () => {
    await flushPreferences();
    resetPreferences();
  });

  describe('tabs', () => {
    it.each([
      ['appearance', 'ConfigAppearanceTab'],
      ['profile', 'ConfigProfileTab'],
      ['apiKeys', 'ConfigApiKeysTab'],
      ['groupPolicies', 'ConfigGroupPoliciesTab'],
      ['general', 'ConfigGeneralTab'],
    ])('opens the %s tab from the query', async (tab, name) => {
      const wrapper = await mountView({ tab });
      expect(wrapper.find(`[data-test="${name}"]`).exists()).toBe(true);
      wrapper.unmount();
    });

    it('uses the first value of an array query and falls back to general for an unknown tab', async () => {
      const first = await mountView({ tab: ['profile', 'general'] });
      expect(first.find('[data-test="ConfigProfileTab"]').exists()).toBe(true);
      first.unmount();

      const unknown = await mountView({ tab: 'nope' });
      expect(unknown.find('[data-test="ConfigGeneralTab"]').exists()).toBe(true);
      unknown.unmount();
    });

    it('replaces the route query when a tab is picked', async () => {
      const wrapper = await mountView();
      wrapper.getComponent(stubs.AppTabBar).vm.$emit('update:modelValue', 'profile');
      expect(mocks.replace).toHaveBeenCalledWith({ query: { tab: 'profile' } });
      wrapper.unmount();
    });
  });

  describe('appearance handlers', () => {
    it('forwards radius, font size, icon, font, locale and theme choices', async () => {
      const wrapper = await mountView({ tab: 'appearance' });
      const props = appearanceProps(wrapper);

      props.onSelectRadius('round');
      expect(preferences.appearance.radius).toBe('round');
      props.onChangeFontSize(1.1);
      expect(preferences.appearance.fontSize).toBe(1.1);
      props.onSelectIconLibrary('lucide');
      expect(mocks.setIconLibrary).toHaveBeenCalledWith('lucide');
      props.onSelectFont('commit-mono');
      expect(mocks.setFont).toHaveBeenCalledWith('commit-mono');
      props.onSelectLocale('fr');
      expect(preferences.locale.language).toBe('fr');
      props.onSelectThemeFamily('github', new Event('click'));
      expect(mocks.transitionTheme).toHaveBeenLastCalledWith(expect.any(Function), undefined);
      const click = new MouseEvent('click');
      props.onSelectThemeFamily('github', click);
      expect(mocks.transitionTheme).toHaveBeenLastCalledWith(expect.any(Function), click);
      expect(mocks.setThemeFamily).toHaveBeenCalledWith('github');
      wrapper.unmount();
    });

    it('toggles preference sync and rolls the flag back when the push fails', async () => {
      const wrapper = await mountView({ tab: 'appearance' });
      expect(appearanceProps(wrapper).showSyncToggle).toBe(true);
      const before = preferences.sync.enabled;
      await appearanceProps(wrapper).onToggleSync();
      expect(mocks.pushInitialSync).toHaveBeenCalledWith('admin');
      expect(preferences.sync.enabled).toBe(!before);

      mocks.pushInitialSync.mockRejectedValue(new Error('sync down'));
      await appearanceProps(wrapper).onToggleSync();
      await flushPromises();
      expect(preferences.sync.enabled).toBe(!before);
      expect(appearanceProps(wrapper).syncError).toBe('sync down');
      wrapper.unmount();
    });
  });

  describe('general data', () => {
    async function storeFieldsFor(storeResult: unknown) {
      mocks.getStore.mockResolvedValue(storeResult);
      const wrapper = await mountView();
      const fields = wrapper.getComponent(GeneralTab).props() as any;
      wrapper.unmount();
      return fields.storeFields as Array<{ label: string; value: string }>;
    }

    it('shows the database file name, the file name or unknown for the store', async () => {
      expect(
        (await storeFieldsFor({ configuration: { path: '/s', dbFile: 'a.sqlite' } }))[1].value,
      ).toBe('a.sqlite');
      expect(
        (await storeFieldsFor({ configuration: { path: '/s', file: 'b.json' } }))[1].value,
      ).toBe('b.json');
      const empty = await storeFieldsFor({ configuration: {} });
      expect(empty.map((field) => field.value)).toEqual(['unknown', 'unknown']);
      const missing = await storeFieldsFor(null);
      expect(missing.map((field) => field.value)).toEqual(['unknown', 'unknown']);
    });

    it('survives failed server, app and store reads', async () => {
      mocks.getServer.mockRejectedValue(new Error('x'));
      mocks.getAppInfos.mockRejectedValue(new Error('x'));
      mocks.getStore.mockRejectedValue(new Error('x'));
      const wrapper = await mountView();
      const props = wrapper.getComponent(GeneralTab).props() as any;
      expect(props.serverFields[0].value).toBe('unknown');
      expect(props.webhookEnabled).toBe(false);
      wrapper.unmount();
    });

    it('shows an error row when the update mode cannot be loaded', async () => {
      mocks.loadUpdateMode.mockRejectedValue(new Error('settings down'));
      const wrapper = await mountView();
      const props = wrapper.getComponent(GeneralTab).props() as any;
      expect(props.serverFields).toHaveLength(1);
      expect(props.webhookEnabled).toBe(false);
      wrapper.unmount();
    });

    it('keeps an empty profile when the user lookup returns nothing or has no username', async () => {
      mocks.getUser.mockResolvedValue(null);
      const none = await mountView({ tab: 'profile' });
      expect((none.getComponent(ProfileTab).props() as any).profileData.username).toBe('');
      none.unmount();

      mocks.getUser.mockResolvedValue({});
      const nameless = await mountView({ tab: 'profile' });
      expect((nameless.getComponent(ProfileTab).props() as any).profileData.username).toBe('');
      nameless.unmount();
    });
  });

  describe('general actions', () => {
    it('only disables the iconify API when internetless mode turns on', async () => {
      const wrapper = await mountView();
      const general = wrapper.getComponent(GeneralTab);

      mocks.updateSettings.mockResolvedValue({ internetlessMode: false });
      general.vm.$emit('toggle-internetless-mode');
      await flushPromises();
      expect(mocks.setInternetlessMode).toHaveBeenCalledWith(false);
      expect(mocks.disableIconifyApi).not.toHaveBeenCalled();

      mocks.updateSettings.mockResolvedValue({ internetlessMode: true });
      general.vm.$emit('toggle-internetless-mode');
      await flushPromises();
      expect(mocks.disableIconifyApi).toHaveBeenCalledTimes(1);
      wrapper.unmount();
    });

    it('keeps going when the internetless mode update fails', async () => {
      mocks.updateSettings.mockRejectedValue(new Error('settings rejected'));
      const wrapper = await mountView();
      wrapper.getComponent(GeneralTab).vm.$emit('toggle-internetless-mode');
      await flushPromises();
      expect(mocks.setInternetlessMode).not.toHaveBeenCalled();
      expect(mocks.disableIconifyApi).not.toHaveBeenCalled();
      wrapper.unmount();
    });

    it('ignores a second debug dump request while one is running', async () => {
      let rejectDump: ((reason: Error) => void) | undefined;
      mocks.downloadDebugDump.mockReturnValue(
        new Promise((_resolve, reject) => {
          rejectDump = reject;
        }),
      );
      const wrapper = await mountView();
      const general = wrapper.getComponent(GeneralTab);
      general.vm.$emit('download-debug-dump');
      general.vm.$emit('download-debug-dump');
      await flushPromises();
      expect(mocks.downloadDebugDump).toHaveBeenCalledTimes(1);
      rejectDump?.(new Error('dump failed'));
      await flushPromises();
      expect((general.props() as any).debugDumpError).toBe('dump failed');
      wrapper.unmount();
    });
  });
});
