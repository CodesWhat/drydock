import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { i18n } from '@/boot/i18n';
import AppIconButton from '@/components/AppIconButton.vue';
import AppTabBar from '@/components/AppTabBar.vue';
import ContainerSideDetail from '@/components/containers/ContainerSideDetail.vue';
import DetailPanel from '@/components/DetailPanel.vue';
import StatusDot from '@/components/StatusDot.vue';

function baseContainer(): any {
  return {
    id: 'container-1',
    name: 'nginx',
    image: 'nginx',
    currentTag: 'latest',
    status: 'running',
    server: 'local',
    newTag: undefined,
  };
}

const selectedContainer = ref<any>(baseContainer());
const detailPanelOpen = ref(true);
const isMobile = ref(false);
const panelSize = ref<'sm' | 'md' | 'lg'>('sm');
const activeDetailTab = ref('overview');
const updateMode = ref<'notify' | 'manual' | 'auto'>('manual');
const actionInProgress = ref(new Map<string, 'update' | 'scan' | 'lifecycle' | 'delete'>());
const recheckingContainerId = ref<string | null>(null);

const closePanel = vi.fn();
const openFullPage = vi.fn();
const confirmStop = vi.fn();
const startContainer = vi.fn();
const confirmRestart = vi.fn();
const scanContainer = vi.fn();
const recheckContainer = vi.fn();
const confirmUpdate = vi.fn();
const confirmForceUpdate = vi.fn();
const confirmDelete = vi.fn();
const isContainerUpdateInProgress = vi.fn(() => false);
const isContainerUpdateQueued = vi.fn(() => false);

vi.mock('@/components/containers/containersViewTemplateContext', () => ({
  useContainersViewTemplateContext: () => ({
    selectedContainer,
    detailPanelOpen,
    isMobile,
    panelSize,
    closePanel,
    openFullPage,
    detailTabs: [{ id: 'overview', label: 'Overview', icon: 'info' }],
    activeDetailTab,
    updateMode,
    actionInProgress,
    confirmStop,
    startContainer,
    confirmRestart,
    recheckContainer,
    recheckingContainerId,
    scanContainer,
    confirmUpdate,
    confirmForceUpdate,
    confirmDelete,
    isContainerUpdateInProgress,
    isContainerUpdateQueued,
  }),
}));

function mountDetail() {
  return mount(ContainerSideDetail, {
    global: {
      plugins: [i18n],
      components: { DetailPanel },
      stubs: {
        AppIcon: { template: '<span class="app-icon-stub" />', props: ['name', 'size'] },
        ContainerSideTabContent: { template: '<div />' },
      },
      directives: { tooltip: {} },
    },
  });
}

function button(wrapper: ReturnType<typeof mountDetail>, label: string) {
  const found = wrapper.find(`button[aria-label="${label}"]`);
  expect(found.exists()).toBe(true);
  return found;
}

describe('ContainerSideDetail coverage', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    detailPanelOpen.value = true;
    isMobile.value = false;
    panelSize.value = 'sm';
    activeDetailTab.value = 'overview';
    updateMode.value = 'manual';
    selectedContainer.value = baseContainer();
    actionInProgress.value = new Map();
    recheckingContainerId.value = null;
    for (const fn of [
      closePanel,
      openFullPage,
      confirmStop,
      startContainer,
      confirmRestart,
      scanContainer,
      recheckContainer,
      confirmUpdate,
      confirmForceUpdate,
      confirmDelete,
    ]) {
      fn.mockReset();
    }
    isContainerUpdateInProgress.mockReset();
    isContainerUpdateInProgress.mockReturnValue(false);
    isContainerUpdateQueued.mockReset();
    isContainerUpdateQueued.mockReturnValue(false);
  });

  it('renders nothing when no container is selected', () => {
    selectedContainer.value = null;
    const wrapper = mountDetail();
    expect(wrapper.find('[data-test="container-side-detail"]').exists()).toBe(false);
  });

  it('wires stop, restart, scan, recheck and delete actions for a running container', async () => {
    const wrapper = mountDetail();

    await button(wrapper, 'Stop').trigger('click');
    await button(wrapper, 'Restart').trigger('click');
    await button(wrapper, 'Scan').trigger('click');
    await button(wrapper, 'Recheck for updates').trigger('click');
    await button(wrapper, 'Delete').trigger('click');

    expect(confirmStop).toHaveBeenCalledWith(selectedContainer.value);
    expect(confirmRestart).toHaveBeenCalledWith(selectedContainer.value);
    expect(scanContainer).toHaveBeenCalledWith(selectedContainer.value);
    expect(recheckContainer).toHaveBeenCalledWith(selectedContainer.value);
    expect(confirmDelete).toHaveBeenCalledWith(selectedContainer.value);
    expect(wrapper.find('button[aria-label="Start"]').exists()).toBe(false);
  });

  it('shows Start for a stopped container with a danger badge and stopped dot', async () => {
    selectedContainer.value = { ...baseContainer(), status: 'exited' };
    const wrapper = mountDetail();

    await button(wrapper, 'Start').trigger('click');
    expect(startContainer).toHaveBeenCalledWith(selectedContainer.value);
    expect(wrapper.find('button[aria-label="Stop"]').exists()).toBe(false);
    expect(wrapper.findComponent(StatusDot).props('status')).toBe('stopped');
    expect(wrapper.text()).toContain('exited');
  });

  it('falls back to the raw status text for statuses without a translation', () => {
    selectedContainer.value = { ...baseContainer(), status: 'mystery-state' };
    const wrapper = mountDetail();
    expect(wrapper.text()).toContain('mystery-state');
  });

  it('shows the unknown label when the container has no status', () => {
    selectedContainer.value = { ...baseContainer(), status: undefined };
    const wrapper = mountDetail();
    expect(wrapper.text()).toContain(i18n.global.t('common.unknown'));
    expect(wrapper.find('button[aria-label="Start"]').exists()).toBe(true);
  });

  it('shows a disabled lock for a hard-blocked update using the blocker message', () => {
    selectedContainer.value = {
      ...baseContainer(),
      newTag: '2.0.0',
      updateEligibility: {
        eligible: false,
        evaluatedAt: '2026-07-12T00:00:00.000Z',
        blockers: [
          {
            reason: 'security-scan-blocked',
            severity: 'hard',
            message: 'Hard stop.',
            actionable: false,
          },
        ],
      },
    };
    const wrapper = mountDetail();

    const lock = button(wrapper, 'Hard stop.');
    expect(lock.attributes('disabled')).toBeDefined();
    expect(wrapper.find('button[aria-label="Update"]').exists()).toBe(false);
  });

  it('falls back to the generic update tooltip when a hard blocker has no message', () => {
    selectedContainer.value = {
      ...baseContainer(),
      newTag: '2.0.0',
      updateEligibility: {
        eligible: false,
        evaluatedAt: '2026-07-12T00:00:00.000Z',
        blockers: [{ reason: 'security-scan-blocked', severity: 'hard', actionable: false }],
      },
    };
    const wrapper = mountDetail();

    const lock = button(wrapper, 'Update');
    expect(lock.attributes('disabled')).toBeDefined();
  });

  it('offers force update when the bouncer blocked a candidate', async () => {
    selectedContainer.value = { ...baseContainer(), newTag: '2.0.0', bouncer: 'blocked' };
    const wrapper = mountDetail();

    await button(wrapper, 'Blocked — Force Update').trigger('click');
    expect(confirmForceUpdate).toHaveBeenCalledWith(selectedContainer.value);
    expect(wrapper.find('button[aria-label="Update"]').exists()).toBe(false);
  });

  it('offers a plain update for an unblocked candidate and omits it without one', async () => {
    selectedContainer.value = { ...baseContainer(), newTag: '2.0.0' };
    const wrapper = mountDetail();

    await button(wrapper, 'Update').trigger('click');
    expect(confirmUpdate).toHaveBeenCalledWith(selectedContainer.value);

    selectedContainer.value = { ...baseContainer(), newTag: undefined };
    await nextTick();
    expect(wrapper.find('button[aria-label="Update"]').exists()).toBe(false);
  });

  it('shows the queued state with a clock icon and warning dot, disabling actions', () => {
    isContainerUpdateQueued.mockReturnValue(true);
    const wrapper = mountDetail();

    expect(wrapper.text()).toContain('Queued');
    expect(wrapper.findComponent(StatusDot).props('status')).toBe('warning');
    expect(wrapper.findComponent(StatusDot).props('pulse')).toBe(false);
    expect(button(wrapper, 'Stop').attributes('disabled')).toBeDefined();
    expect(wrapper.findAll('.app-icon-stub').length).toBeGreaterThan(0);
  });

  it('treats a tracked action as in progress and pulses the status dot', () => {
    actionInProgress.value = new Map([['container-1', 'scan']]);
    const wrapper = mountDetail();

    expect(wrapper.findComponent(StatusDot).props('pulse')).toBe(true);
    expect(wrapper.findComponent(StatusDot).props('status')).toBe('warning');
    expect(button(wrapper, 'Delete').attributes('disabled')).toBeDefined();
  });

  it('marks the recheck button as loading only for the matching container', () => {
    recheckingContainerId.value = 'other-container';
    const wrapper = mountDetail();
    const recheck = wrapper
      .findAllComponents(AppIconButton)
      .find((candidate) => candidate.attributes('aria-label') === 'Recheck for updates');
    expect(recheck?.props('loading')).toBe(false);
    expect(recheck?.attributes('disabled')).toBeUndefined();
  });

  it('forwards panel events and switches tab bar sizing with the panel size', async () => {
    const wrapper = mountDetail();
    const panel = wrapper.findComponent(DetailPanel);

    panel.vm.$emit('update:open', false);
    await nextTick();
    expect(detailPanelOpen.value).toBe(false);
    expect(closePanel).toHaveBeenCalledTimes(1);

    panel.vm.$emit('update:open', true);
    await nextTick();
    expect(detailPanelOpen.value).toBe(true);
    expect(closePanel).toHaveBeenCalledTimes(1);

    panel.vm.$emit('full-page');
    expect(openFullPage).toHaveBeenCalledTimes(1);

    expect(wrapper.findComponent(AppTabBar).props('size')).toBe('compact');
    expect(wrapper.findComponent(AppTabBar).props('iconOnly')).toBe(true);
    wrapper.findComponent(AppTabBar).vm.$emit('update:modelValue', 'logs');
    panel.vm.$emit('update:size', 'lg');
    await nextTick();
    expect(activeDetailTab.value).toBe('logs');
    expect(panelSize.value).toBe('lg');
    expect(wrapper.findComponent(AppTabBar).props('size')).toBe('default');
    expect(wrapper.findComponent(AppTabBar).props('iconOnly')).toBe(false);
  });
});
