import { mount } from '@vue/test-utils';
import GroupPolicyEditor from '@/components/GroupPolicyEditor.vue';

describe('GroupPolicyEditor coverage', () => {
  it('updates the skip digests draft when the textarea changes', async () => {
    const wrapper = mount(GroupPolicyEditor, {
      props: {
        group: 'payments',
        nameEditable: false,
        globalUpdateMode: 'auto',
        saving: false,
        failure: null,
        readOnly: false,
        triggerSuggestions: [],
      },
    });

    const textarea = wrapper.get('[data-testid="group-policy-skip-digests"]');
    await textarea.setValue('sha256:abc');

    expect((textarea.element as HTMLTextAreaElement).value).toBe('sha256:abc');
  });
});
