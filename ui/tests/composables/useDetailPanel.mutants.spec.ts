import { mount } from '@vue/test-utils';
import { defineComponent, nextTick } from 'vue';
import { isDetailPanelState, useDetailPanel } from '@/composables/useDetailPanel';
import type { Container } from '@/types/container';

function withDetailPanel() {
  let api!: ReturnType<typeof useDetailPanel>;
  mount(
    defineComponent({
      setup() {
        api = useDetailPanel();
        return () => null;
      },
    }),
  );
  return api;
}

function makeContainer(name = 'nginx'): Container {
  return {
    id: 'c1',
    identityKey: 'c1',
    name,
    image: 'nginx:latest',
    icon: '',
    currentTag: 'latest',
    newTag: null,
    isDigestPinned: false,
    status: 'running',
    registry: 'dockerhub',
    updateKind: null,
    bouncer: 'safe',
    server: 'local',
    details: { ports: [], volumes: [], env: [], labels: [] },
  };
}

const validState = { name: 'nginx', tab: 'logs', panel: true, full: false, size: 'md' };

describe('useDetailPanel mutant kills', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('exposes the detail tabs with their ids, labels and icons', () => {
    const { detailTabs } = withDetailPanel();
    expect(detailTabs.value).toEqual([
      { id: 'overview', label: 'Overview', icon: 'info' },
      { id: 'stats', label: 'Stats', icon: 'uptime' },
      { id: 'logs', label: 'Logs', icon: 'logs' },
      { id: 'environment', label: 'Environment', icon: 'config' },
      { id: 'labels', label: 'Labels', icon: 'containers' },
      { id: 'actions', label: 'Actions', icon: 'triggers' },
    ]);
  });

  it('persists the tab when it changes while a container is selected', async () => {
    const panel = withDetailPanel();
    panel.selectContainer(makeContainer());
    panel.activeDetailTab.value = 'logs';
    await nextTick();
    expect(JSON.parse(sessionStorage.getItem('dd-panel') as string)).toMatchObject({
      name: 'nginx',
      tab: 'logs',
    });
  });

  it('persists the size when it changes while a container is selected', async () => {
    const panel = withDetailPanel();
    panel.selectContainer(makeContainer());
    panel.panelSize.value = 'lg';
    await nextTick();
    expect(JSON.parse(sessionStorage.getItem('dd-panel') as string)).toMatchObject({
      size: 'lg',
    });
  });

  it('removes stored state when the tab changes with no container selected', async () => {
    const panel = withDetailPanel();
    sessionStorage.setItem('dd-panel', JSON.stringify(validState));
    panel.activeDetailTab.value = 'stats';
    await nextTick();
    expect(sessionStorage.getItem('dd-panel')).toBeNull();
  });

  it('removes stored state when the size changes with no container selected', async () => {
    const panel = withDetailPanel();
    sessionStorage.setItem('dd-panel', JSON.stringify(validState));
    panel.panelSize.value = 'md';
    await nextTick();
    expect(sessionStorage.getItem('dd-panel')).toBeNull();
  });

  describe('isDetailPanelState', () => {
    it('accepts a complete state', () => {
      expect(isDetailPanelState(validState)).toBe(true);
    });

    it.each([
      ['size as a number', { ...validState, size: 5 }],
      ['unknown size', { ...validState, size: 'xl' }],
      ['missing size', { name: 'n', tab: 't', panel: true, full: false }],
      ['non-boolean full', { ...validState, full: 'no' }],
    ])('rejects %s', (_label, value) => {
      expect(isDetailPanelState(value)).toBe(false);
    });
  });
});
