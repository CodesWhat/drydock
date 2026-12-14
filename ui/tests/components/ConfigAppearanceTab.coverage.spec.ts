import { mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { i18n } from '@/boot/i18n';
import ConfigAppearanceTab from '@/components/config/ConfigAppearanceTab.vue';

const toggleStub = defineComponent({
  props: ['modelValue', 'disabled'],
  emits: ['update:model-value'],
  template: '<button type="button" @click="$emit(\'update:model-value\', !modelValue)" />',
});

function handlers() {
  return {
    onSelectThemeFamily: vi.fn(),
    onSelectLocale: vi.fn(),
    onSelectFont: vi.fn(),
    onSelectIconLibrary: vi.fn(),
    onChangeIconScale: vi.fn(),
    onChangeFontSize: vi.fn(),
    onSelectRadius: vi.fn(),
    onToggleSync: vi.fn(),
  };
}

function mountTab(overrides: Record<string, unknown> = {}) {
  const fns = handlers();
  const wrapper = mount(ConfigAppearanceTab, {
    global: { plugins: [i18n], components: { ToggleSwitch: toggleStub } },
    props: {
      themeFamilies: [
        {
          id: 'drydock',
          label: 'Drydock',
          description: 'Default',
          swatchLight: '#fff',
          swatchDark: '#000',
          accent: '#0f0',
        },
        {
          id: 'other',
          label: 'Other',
          description: 'Alt',
          swatchLight: '#eee',
          swatchDark: '#111',
          accent: '#f00',
        },
      ],
      themeFamily: 'drydock',
      localeOptions: [
        { id: 'en', label: 'English' },
        { id: 'fr', label: 'Francais' },
      ],
      activeLocale: 'en',
      fontOptions: [
        { id: 'a', label: 'Font A', family: 'A' },
        { id: 'b', label: 'Font B', family: 'B' },
      ],
      activeFont: 'a',
      isFontLoaded: (id: string) => id === 'a',
      libraryLabels: { ph: 'Phosphor', fa: 'Font Awesome' },
      iconLibrary: 'ph',
      iconMap: { dashboard: { ph: 'ph:gauge', fa: 'fa:gauge' } },
      radiusPresets: [
        { id: 'sharp', label: 'Sharp', sm: 0, md: 0, lg: 0 },
        { id: 'round', label: 'Round', sm: 4, md: 8, lg: 12 },
      ],
      activeRadius: 'sharp',
      showSyncToggle: true,
      ...fns,
      ...overrides,
    } as any,
  });
  return { wrapper, fns };
}

describe('ConfigAppearanceTab coverage', () => {
  it('forwards every selection to its handler', async () => {
    const { wrapper, fns } = mountTab();
    const buttons = wrapper.findAll('button');
    const byText = (text: string) => buttons.find((b) => b.text().startsWith(text));

    await byText('Francais')?.trigger('click');
    expect(fns.onSelectLocale).toHaveBeenCalledWith('fr');
    await byText('Other')?.trigger('click');
    expect(fns.onSelectThemeFamily).toHaveBeenCalledWith('other', expect.any(Event));
    await byText('Font B')?.trigger('click');
    expect(fns.onSelectFont).toHaveBeenCalledWith('b');
    await byText('Font Awesome')?.trigger('click');
    expect(fns.onSelectIconLibrary).toHaveBeenCalledWith('fa');
    await byText('Round')?.trigger('click');
    expect(fns.onSelectRadius).toHaveBeenCalledWith('round');
    wrapper.unmount();
  });

  it('forwards slider changes as numbers', async () => {
    const { wrapper, fns } = mountTab();
    const [fontSize, iconSize] = wrapper.findAll('input[type="range"]');
    await fontSize.setValue('1.2');
    await iconSize.setValue('1.4');
    expect(fns.onChangeFontSize).toHaveBeenCalledWith(1.2);
    expect(fns.onChangeIconScale).toHaveBeenCalledWith(1.4);
    wrapper.unmount();
  });

  it('toggles sync and shows the sync error', async () => {
    const { wrapper, fns } = mountTab({ syncError: 'sync failed', syncEnabled: true });
    expect(wrapper.text()).toContain('sync failed');
    await wrapper.get('button').trigger('click');
    expect(fns.onToggleSync).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('hides the sync section and error by default, and dims fonts while loading', () => {
    const { wrapper } = mountTab({ showSyncToggle: false, fontLoading: true, isDark: true });
    expect(wrapper.text()).not.toContain('sync failed');
    expect(wrapper.find('[data-test="sync-toggle"]').exists()).toBe(false);
    expect(wrapper.findAll('.pointer-events-none').length).toBeGreaterThan(0);
    wrapper.unmount();
  });

  it('shows the sync section without an error', () => {
    const { wrapper } = mountTab({ showSyncToggle: true });
    expect(wrapper.find('[data-test="sync-toggle"]').exists()).toBe(true);
    expect(wrapper.find('[style*="danger-muted"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
