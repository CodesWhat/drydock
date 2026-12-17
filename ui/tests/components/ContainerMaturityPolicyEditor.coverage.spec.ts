import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import ContainerMaturityPolicyEditor from '@/components/containers/ContainerMaturityPolicyEditor.vue';

const { getContext } = vi.hoisted(() => ({ getContext: vi.fn() }));
vi.mock('@/components/containers/containersViewTemplateContext', () => ({
  useContainersViewTemplateContext: getContext,
}));

function mountEditor() {
  const context = {
    selectedHasMaturityPolicy: ref(true),
    selectedMaturityMode: ref('mature'),
    selectedMaturitySkipReleases: ref(2),
    selectedMaturityReleaseFallbackDays: ref(10),
    maturityModeInput: ref('mature'),
    maturityMinAgeDaysInput: ref(5),
    maturitySkipReleasesInput: ref(2),
    maturityReleaseFallbackDaysInput: ref(10),
    policyInProgress: ref<string | null>(null),
    setMaturityPolicySelected: vi.fn(),
    clearMaturityPolicySelected: vi.fn(),
    selectedPolicyGroupName: ref<string | undefined>('payments'),
    selectedPolicyGroupFields: ref(new Set<string>(['maturityMode'])),
    selectedPolicyOverrideFields: ref(new Set<string>(['maturityMode'])),
    selectedPolicyOverriddenFields: ref(new Set<string>(['maturityMode'])),
    revertPolicySelected: vi.fn(),
  };
  getContext.mockReturnValue(context);
  return { context, wrapper: mount(ContainerMaturityPolicyEditor) };
}

describe('ContainerMaturityPolicyEditor coverage', () => {
  it('shows the maturity mode source badges and reverts the mode override', async () => {
    const { context, wrapper } = mountEditor();

    expect(wrapper.find('[data-test="policy-group-maturityMode"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="policy-overridden-maturityMode"]').exists()).toBe(true);
    await wrapper.get('[data-test="policy-revert-maturityMode"]').trigger('click');

    expect(context.revertPolicySelected).toHaveBeenCalledWith('maturityMode');
    wrapper.unmount();
  });

  it('summarizes the release count policy and the age fallback', () => {
    const { wrapper } = mountEditor();

    expect(wrapper.text()).toContain('2');
    expect(wrapper.text()).toContain('10');
    expect(wrapper.findAll('p.text-3xs span')).toHaveLength(1);
    wrapper.unmount();
  });
});
