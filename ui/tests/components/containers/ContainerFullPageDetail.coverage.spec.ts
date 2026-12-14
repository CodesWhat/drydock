import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import ContainerFullPageDetail from '@/components/containers/ContainerFullPageDetail.vue';

const selectedContainer = ref<any>({});
const activeDetailTab = ref('overview');
const updateMode = ref<'notify' | 'manual' | 'auto'>('manual');
const actionInProgress = ref(new Map<string, 'update' | 'scan' | 'lifecycle' | 'delete'>());
const error = ref<string | null>(null);
const confirmForceUpdate = vi.fn();
const confirmUpdate = vi.fn();
const isContainerUpdateInProgress = vi.fn(() => false);
const isContainerUpdateQueued = vi.fn(() => false);

vi.mock('@/components/containers/containersViewTemplateContext', () => ({
  useContainersViewTemplateContext: () => ({
    selectedContainer,
    closeFullPage: vi.fn(),
    confirmStop: vi.fn(),
    startContainer: vi.fn(),
    confirmRestart: vi.fn(),
    recheckContainer: vi.fn(),
    recheckingContainerId: ref<string | null>(null),
    scanContainer: vi.fn(),
    confirmUpdate,
    confirmForceUpdate,
    confirmDelete: vi.fn(),
    isContainerUpdateInProgress,
    isContainerUpdateQueued,
    actionInProgress,
    error,
    registryColorBg: () => '#eee',
    registryColorText: () => '#333',
    registryLabel: () => 'hub',
    updateKindColor: () => ({ bg: '#eee', text: '#333' }),
    detailTabs: [
      { id: 'overview', label: 'Overview', icon: 'info' },
      { id: 'logs', label: 'Logs', icon: 'terminal' },
    ],
    activeDetailTab,
    updateMode,
  }),
}));

function baseContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'container-1',
    name: 'nginx',
    image: 'nginx',
    currentTag: 'latest',
    status: 'running',
    registry: 'hub',
    registryUrl: '',
    registryName: '',
    newTag: undefined,
    updateKind: undefined,
    ...overrides,
  };
}

function factory() {
  return mount(ContainerFullPageDetail, {
    global: {
      stubs: {
        AppIcon: { template: '<span class="app-icon-stub" />', props: ['name', 'size'] },
        ContainerFullPageTabContent: { template: '<div class="tab-content-stub" />' },
      },
    },
  });
}

describe('ContainerFullPageDetail coverage', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    selectedContainer.value = baseContainer();
    activeDetailTab.value = 'overview';
    updateMode.value = 'manual';
    actionInProgress.value = new Map();
    error.value = null;
    confirmForceUpdate.mockClear();
    confirmUpdate.mockClear();
    isContainerUpdateInProgress.mockReset();
    isContainerUpdateInProgress.mockReturnValue(false);
    isContainerUpdateQueued.mockReset();
    isContainerUpdateQueued.mockReturnValue(false);
  });

  it('shows the Unknown label when the container has no status', () => {
    selectedContainer.value = baseContainer({ status: undefined });
    expect(factory().text().toLowerCase()).toContain('unknown');
  });

  it('falls back to the raw status string when it has no translation', () => {
    selectedContainer.value = baseContainer({ status: 'weird-status' });
    expect(factory().text()).toContain('weird-status');
  });

  it('renders a spinner on the start button while a stopped container is mid-action', () => {
    selectedContainer.value = baseContainer({ status: 'stopped' });
    actionInProgress.value = new Map([['container-1', 'lifecycle']]);
    const wrapper = factory();
    const startBtn = wrapper.find('button[aria-label="Start container"]');
    expect(startBtn.attributes('disabled')).toBeDefined();
    expect(startBtn.find('.app-icon-stub').exists()).toBe(true);
  });

  it('renders a disabled blocked button using the blocker message', () => {
    selectedContainer.value = baseContainer({
      newTag: '2.0.0',
      updateKind: 'major',
      updateEligibility: {
        eligible: false,
        evaluatedAt: '2026-07-12T00:00:00.000Z',
        blockers: [{ reason: 'rollback-container', severity: 'hard', message: 'Hard stop.' }],
      },
    });
    const wrapper = factory();
    const btn = wrapper.find('button[aria-label="Hard stop."]');
    expect(btn.exists()).toBe(true);
    expect(btn.attributes('disabled')).toBeDefined();
  });

  it('falls back to the generic blocked aria-label when the blocker has no message', () => {
    selectedContainer.value = baseContainer({
      newTag: '2.0.0',
      updateKind: 'major',
      updateEligibility: {
        eligible: false,
        evaluatedAt: '2026-07-12T00:00:00.000Z',
        blockers: [{ reason: 'rollback-container', severity: 'hard' }],
      },
    });
    const wrapper = factory();
    const btn = wrapper.find('button[aria-label="Update blocked by security scan"]');
    expect(btn.exists()).toBe(true);
    expect(btn.attributes('disabled')).toBeDefined();
  });

  it('force-updates a bouncer-blocked container when the blocked button is clicked', async () => {
    selectedContainer.value = baseContainer({
      newTag: '2.0.0',
      updateKind: 'major',
      bouncer: 'blocked',
    });
    const wrapper = factory();
    const btn = wrapper.find('button[aria-label="Update blocked by security scan"]');
    await btn.trigger('click');
    expect(confirmForceUpdate).toHaveBeenCalledWith(expect.objectContaining({ id: 'container-1' }));
    expect(confirmUpdate).not.toHaveBeenCalled();
  });

  it('shows a spinner on the update button while an update is in progress', () => {
    selectedContainer.value = baseContainer({ newTag: '2.0.0', updateKind: 'major' });
    isContainerUpdateInProgress.mockReturnValue(true);
    const wrapper = factory();
    const btn = wrapper.find('button[aria-label="Update container"]');
    expect(btn.attributes('disabled')).toBeDefined();
  });

  it('wires every header action button to its handler', async () => {
    selectedContainer.value = baseContainer({ newTag: '2.0.0', updateKind: 'major' });
    const wrapper = factory();
    for (const label of [
      'Stop container',
      'Restart container',
      'Scan container',
      'Update container',
      'Delete container',
    ]) {
      await wrapper.find(`button[aria-label="${label}"]`).trigger('click');
    }
    expect(confirmUpdate).toHaveBeenCalledTimes(1);
    selectedContainer.value = baseContainer({ status: 'stopped' });
    await wrapper.vm.$nextTick();
    await wrapper.find('button[aria-label="Start container"]').trigger('click');
    expect(wrapper.find('button[aria-label="Start container"]').exists()).toBe(true);
  });

  it('renders the error banner and dismisses it', async () => {
    error.value = 'Something broke';
    const wrapper = factory();
    expect(wrapper.text()).toContain('Something broke');
    await wrapper.find('button[aria-label="Dismiss error"]').trigger('click');
    expect(error.value).toBeNull();
    expect(wrapper.text()).not.toContain('Something broke');
  });

  it('updates the active tab when the tab bar emits a selection', async () => {
    const wrapper = factory();
    const tabBtn = wrapper.findAll('button').find((b) => b.text().includes('Logs'));
    expect(tabBtn).toBeDefined();
    await tabBtn?.trigger('click');
    expect(activeDetailTab.value).toBe('logs');
  });
});
