import { flushPromises, mount } from '@vue/test-utils';
import ConfigGroupPoliciesTab from '@/components/config/ConfigGroupPoliciesTab.vue';
import { getContainerGroups } from '@/services/container';
import { listGroupPolicies } from '@/services/group-policy';
import { getAllTriggers } from '@/services/trigger';

vi.mock('@/services/group-policy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/group-policy')>()),
  listGroupPolicies: vi.fn(),
  createGroupPolicy: vi.fn(),
  replaceGroupPolicy: vi.fn(),
  deleteGroupPolicy: vi.fn(),
}));
vi.mock('@/services/container', () => ({ getContainerGroups: vi.fn() }));
vi.mock('@/services/trigger', () => ({ getAllTriggers: vi.fn() }));
vi.mock('@/composables/useUpdateMode', async () => {
  const { ref } = await import('vue');
  return { useUpdateMode: () => ({ updateMode: ref('auto'), loadUpdateMode: vi.fn() }) };
});
vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ replace: vi.fn() }),
}));

describe('ConfigGroupPoliciesTab coverage', () => {
  it('summarizes a policy that sets exclusions but no update mode', async () => {
    vi.mocked(listGroupPolicies).mockResolvedValue([
      {
        id: 'p1',
        group: 'payments',
        revision: 1,
        updatePolicy: {},
        actions: { exclude: ['docker.local'] },
        createdAt: '',
        createdBy: 'user:scott',
        updatedAt: '',
        updatedBy: 'user:scott',
        members: { count: 1, agents: [null] },
      },
    ]);
    vi.mocked(getContainerGroups).mockResolvedValue([]);
    vi.mocked(getAllTriggers).mockResolvedValue([]);

    const wrapper = mount(ConfigGroupPoliciesTab);
    await flushPromises();

    expect(wrapper.text()).toContain('payments');
    expect(wrapper.text()).not.toContain('Updates:');
    wrapper.unmount();
  });
});
