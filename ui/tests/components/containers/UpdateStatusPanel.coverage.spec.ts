import { mount } from '@vue/test-utils';
import UpdateStatusPanel from '@/components/containers/UpdateStatusPanel.vue';

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return { ...actual, useRouter: () => ({ push: vi.fn() }) };
});

const global = {
  stubs: { AppIcon: { template: '<span class="app-icon-stub" />', props: ['name'] } },
};

describe('UpdateStatusPanel coverage', () => {
  it('spins the status icon while an update operation is in progress', () => {
    const wrapper = mount(UpdateStatusPanel, {
      props: {
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: {
            eligible: true,
            blockers: [],
            evaluatedAt: '2026-07-12T00:00:00.000Z',
          },
        },
        mode: 'manual',
        hasActiveOperationBadge: true,
      },
      global,
    });

    expect(wrapper.get('[data-test="update-status-panel"]').attributes('data-state')).toBe(
      'in-progress',
    );
    expect(wrapper.get('.app-icon-stub').classes()).toContain('dd-spin');
  });

  it('renders a snooze condition whose lift time cannot be parsed', () => {
    const wrapper = mount(UpdateStatusPanel, {
      props: {
        container: {
          id: 'container-1',
          name: 'nginx',
          newTag: '1.2.3',
          updateEligibility: {
            eligible: false,
            blockers: [
              {
                reason: 'snoozed',
                severity: 'soft',
                message: 'Snoozed.',
                actionable: true,
                liftableAt: 'not-a-date',
              },
            ],
            evaluatedAt: '2026-07-12T00:00:00.000Z',
          },
        },
        mode: 'manual',
      },
      global,
    });

    expect(wrapper.find('[data-reason="snoozed"]').exists()).toBe(true);
  });
});
