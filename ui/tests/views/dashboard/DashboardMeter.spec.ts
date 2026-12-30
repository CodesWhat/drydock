import { mount } from '@vue/test-utils';
import DashboardMeter from '@/views/dashboard/components/DashboardMeter.vue';

describe('DashboardMeter', () => {
  it('describes a labeled meter and shows a distinct limit and warning', () => {
    const wrapper = mount(DashboardMeter, {
      props: { percent: 87.6, limit: 80, state: 'warning', label: 'Memory use' },
    });

    expect(wrapper.attributes('role')).toBe('meter');
    expect(wrapper.attributes('aria-label')).toBe('Memory use');
    expect(wrapper.attributes('aria-valuenow')).toBe('88');
    expect(wrapper.attributes('data-state')).toBe('warning');
    expect(wrapper.get('[data-test="meter-limit"]').attributes('style')).toContain('80%');
  });

  it.each([
    [120, '100%', '100'],
    [-10, '0%', '0'],
    [Number.NaN, '0%', '0'],
  ])('clamps invalid and out-of-range readings (%s)', (percent, width, value) => {
    const wrapper = mount(DashboardMeter, { props: { percent, label: 'CPU use' } });

    expect(wrapper.get('[data-test="meter-fill"]').attributes('style')).toContain(
      `width: ${width}`,
    );
    expect(wrapper.attributes('aria-valuenow')).toBe(value);
  });

  it('hides a decorative meter from assistive technology', () => {
    const wrapper = mount(DashboardMeter, { props: { percent: 20, state: 'over' } });

    expect(wrapper.attributes('role')).toBeUndefined();
    expect(wrapper.attributes('aria-hidden')).toBe('true');
    expect(wrapper.find('[data-test="meter-limit"]').exists()).toBe(false);
  });
});
