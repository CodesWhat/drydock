import { enableAutoUnmount, mount } from '@vue/test-utils';
import DashboardStatCards from '@/views/dashboard/components/DashboardStatCards.vue';
import type {
  DashboardStatCard,
  DashboardWidgetId,
  WidgetOrderItem,
} from '@/views/dashboard/dashboardTypes';

vi.mock('vue-draggable-plus', () => ({ useDraggable: vi.fn() }));

enableAutoUnmount(afterEach);

function card(id: string, overrides: Partial<DashboardStatCard> = {}): DashboardStatCard {
  return {
    id: id as DashboardWidgetId,
    label: id,
    value: '1',
    icon: 'docker',
    color: 'blue',
    colorMuted: 'gray',
    ...overrides,
  };
}

function mountCards(options: {
  editMode: boolean;
  ids: string[];
  stats: DashboardStatCard[];
  visible?: (id: string) => boolean;
}) {
  return mount(DashboardStatCards, {
    props: {
      editMode: options.editMode,
      isWidgetVisible: (options.visible ?? (() => true)) as (id: DashboardWidgetId) => boolean,
      statOrder: options.ids.map((id) => ({ id })) as WidgetOrderItem[],
      stats: options.stats,
    },
    global: { stubs: { AppIcon: true } },
  });
}

describe('DashboardStatCards coverage', () => {
  it('uses the four-column grid with clickable cards and a detail line outside edit mode', async () => {
    const wrapper = mountCards({
      editMode: false,
      ids: ['stat-a', 'stat-b', 'stat-c'],
      stats: [
        card('stat-a', { route: '/containers', detail: 'detail text' }),
        card('stat-b'),
        card('stat-c'),
      ],
    });
    expect(wrapper.classes()).toContain('lg:grid-cols-4');
    const cards = wrapper.findAll('.stat-card');
    expect(cards[0].element.tagName).toBe('BUTTON');
    expect(cards[0].text()).toContain('detail text');
    expect(cards[1].element.tagName).toBe('DIV');
    expect(cards[1].text()).not.toContain('detail text');
    await cards[0].trigger('click');
    await cards[1].trigger('click');
    expect(wrapper.emitted('navigate')).toEqual([['/containers']]);
  });

  it('falls back to the two-column grid and blank labels when a stat is missing', () => {
    const wrapper = mountCards({
      editMode: false,
      ids: ['stat-a', 'stat-missing'],
      stats: [card('stat-a')],
    });
    expect(wrapper.classes()).not.toContain('lg:grid-cols-4');
    const missing = wrapper.findAll('.stat-card')[1];
    expect(missing.attributes('aria-label')).toBe(': ');
    expect(missing.attributes('type')).toBeUndefined();
  });

  it('dims hidden cards and blocks navigation in edit mode', async () => {
    const wrapper = mountCards({
      editMode: true,
      ids: ['stat-a', 'stat-b'],
      stats: [card('stat-a', { route: '/containers' }), card('stat-b')],
      visible: (id) => id === 'stat-a',
    });
    const cards = wrapper.findAll('.stat-card');
    expect(cards[0].element.tagName).toBe('DIV');
    expect(cards[0].classes()).not.toContain('opacity-30');
    expect(cards[1].classes()).toContain('opacity-30');
    await cards[0].trigger('click');
    expect(wrapper.emitted('navigate')).toBeUndefined();
  });
});
