import { enableAutoUnmount, mount } from '@vue/test-utils';
import GpuHistoryChart from '@/components/containers/GpuHistoryChart.vue';

enableAutoUnmount(afterEach);

const points = [
  { at: '17:00', value: -10 },
  { at: '17:01', value: 25 },
  { at: '17:02', value: null },
  { at: '17:03', value: 105 },
  { at: '17:04', value: 50 },
];

function mountChart(overrides: Partial<InstanceType<typeof GpuHistoryChart>['$props']> = {}) {
  return mount(GpuHistoryChart, {
    props: {
      label: 'Utilization',
      points,
      maximum: 100,
      limit: 75,
      formatValue: (value) => `${value}%`,
      formatTime: (at) => at,
      gapLabel: 'Not reported',
      ...overrides,
    },
  });
}

describe('GpuHistoryChart', () => {
  it('breaks the line at missing samples and clamps the geometry to the scale', async () => {
    const wrapper = mountChart();
    expect(wrapper.text()).toContain('100%');
    expect(wrapper.findAll('svg path').map((path) => path.attributes('d'))).toEqual([
      'M0 48 H280',
      'M0 12 H280',
      'M0.0 48.0 L70.0 36.0  M210.0 0.0 L280.0 24.0',
    ]);
    await wrapper.setProps({ limit: null });
    expect(wrapper.find('path[stroke-dasharray]').exists()).toBe(false);
    await wrapper.setProps({ points: [] });
    expect(wrapper.find('svg').exists()).toBe(false);
    expect(wrapper.find('input').exists()).toBe(false);
  });

  it('reads the sample under a mouse or touch position and clears on pointer leave', async () => {
    const wrapper = mountChart();
    const chart = wrapper.get('svg');
    const bounds = vi.spyOn(chart.element, 'getBoundingClientRect');
    bounds.mockReturnValue(new DOMRect(20, 0, 0, 48));
    await chart.trigger('pointermove', { clientX: 30 });
    expect(wrapper.find('output').exists()).toBe(false);
    bounds.mockReturnValue(new DOMRect(20, 0, 280, 48));
    await chart.trigger('pointermove', { clientX: 90 });
    expect(wrapper.get('output').text()).toBe('17:01 · 25%');
    expect(wrapper.get('svg line').attributes('x1')).toBe('70');

    await chart.trigger('pointerdown', { pointerType: 'touch', clientX: 160 });
    expect(wrapper.get('output').text()).toBe('17:02 · Not reported');
    expect(wrapper.get('input').attributes('aria-valuetext')).toBe('17:02 · Not reported');
    await chart.trigger('pointermove', { clientX: 330 });
    expect(wrapper.get('output').text()).toBe('17:04 · 50%');
    await chart.trigger('pointerleave');
    expect(wrapper.find('output').exists()).toBe(false);
    expect(wrapper.find('svg line').exists()).toBe(false);
  });

  it('starts at the latest sample on keyboard focus and follows the range input', async () => {
    const wrapper = mountChart();
    const range = wrapper.get('input[type="range"]');
    expect(range.attributes('aria-label')).toBe('Utilization');
    await range.trigger('focus');
    expect(range.attributes('aria-valuetext')).toBe('17:04 · 50%');
    await range.setValue('3');
    expect(range.attributes('aria-valuetext')).toBe('17:03 · 105%');
    expect(wrapper.get('output').text()).toBe('17:03 · 105%');
    await range.trigger('blur');
    expect(range.attributes('aria-valuetext')).toBeUndefined();
    expect(wrapper.find('output').exists()).toBe(false);
  });
});
