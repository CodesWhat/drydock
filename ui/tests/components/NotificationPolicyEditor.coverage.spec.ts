import { flushPromises, mount } from '@vue/test-utils';
import NotificationPolicyEditor from '@/components/NotificationPolicyEditor.vue';
import { notificationOutcome, notificationSnapshot } from '../helpers/notification-editor';

describe('NotificationPolicyEditor coverage', () => {
  const wrappers: ReturnType<typeof mount>[] = [];

  afterEach(() => {
    for (const wrapper of wrappers.splice(0)) wrapper.unmount();
    vi.unstubAllGlobals();
  });

  async function setup(snapshot = notificationSnapshot()) {
    const outcome = notificationOutcome();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_path: string, options?: RequestInit) =>
        Response.json(options?.method === 'PATCH' ? outcome : snapshot, {
          status: options?.method === 'PATCH' ? outcome.status : 200,
        }),
      ),
    );
    const { id, type, name, agent } = snapshot.triggers[0];
    const wrapper = mount(NotificationPolicyEditor, {
      props: { trigger: { id, type, name, agent } },
    });
    wrappers.push(wrapper);
    await wrapper.get('[data-testid="edit-notification-policy"]').trigger('click');
    await flushPromises();
    return wrapper;
  }

  it('falls back to the generic read-only reason for an unknown reason code', async () => {
    const snapshot = notificationSnapshot();
    Object.assign(snapshot.triggers[0].fields.threshold, { readOnlyReason: 'something-new' });

    const wrapper = await setup(snapshot);

    expect(wrapper.text()).toContain('This field is not available for editing.');
  });

  it('ignores a change event whose target is not a form control', async () => {
    const wrapper = await setup();
    const select = wrapper.get('select[data-field="mode"]');
    const before = (select.element as HTMLSelectElement).value;

    const option = select.get('option');
    option.element.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();

    expect((select.element as HTMLSelectElement).value).toBe(before);
  });
});
