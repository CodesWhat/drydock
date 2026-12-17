import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import ThemeToggle from '@/components/ThemeToggle.vue';

const mockThemeVariant = ref<'light' | 'system' | 'dark'>('light');
const mockIsDark = ref(false);
const mockWindowNarrow = ref(false);

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({ windowNarrow: mockWindowNarrow }),
}));

vi.mock('@/theme/useTheme', () => ({
  useTheme: () => ({
    themeVariant: mockThemeVariant,
    isDark: mockIsDark,
    setThemeVariant: vi.fn(),
    transitionTheme: (cb: () => void) => cb(),
  }),
}));

const iconStub = { template: '<span />', props: ['name', 'size'] };

function factory() {
  return mount(ThemeToggle, { global: { stubs: { AppIcon: iconStub } } });
}

describe('ThemeToggle coverage', () => {
  beforeEach(() => {
    mockWindowNarrow.value = true;
    mockThemeVariant.value = 'light';
    mockIsDark.value = false;
  });

  it('uses the caution color for a light variant on a light theme', () => {
    const wrapper = factory();
    expect(wrapper.get('button').classes()).toContain('dd-text-caution');
    wrapper.unmount();
  });

  it('uses the info color for the dark variant even when the resolved theme is not dark', () => {
    mockThemeVariant.value = 'dark';
    const wrapper = factory();
    expect(wrapper.get('button').classes()).toContain('dd-text-info');
    wrapper.unmount();
  });

  it('uses the info color whenever the resolved theme is dark', () => {
    mockThemeVariant.value = 'system';
    mockIsDark.value = true;
    const wrapper = factory();
    expect(wrapper.get('button').classes()).toContain('dd-text-info');
    wrapper.unmount();
  });

  it('colors the active desktop cell by the resolved theme', () => {
    mockWindowNarrow.value = false;
    const wrapper = factory();
    const [light, system] = wrapper.findAll('button');
    expect(light.classes()).toContain('dd-text-caution');
    expect(system.classes()).toContain('dd-text-muted');
    wrapper.unmount();
  });
});
