import { flushPromises, mount } from '@vue/test-utils';
import { setI18nLocale } from '@/boot/i18n';
import NotificationPolicyEditor from '@/components/NotificationPolicyEditor.vue';
import { notificationModes, notificationThresholds } from '@/services/notification-editor';
import { notificationOutcome, notificationSnapshot } from '../helpers/notification-editor';

describe('NotificationPolicyEditor option labels', () => {
  const wrappers: ReturnType<typeof mount>[] = [];

  afterEach(() => {
    for (const wrapper of wrappers.splice(0)) wrapper.unmount();
    vi.unstubAllGlobals();
    setI18nLocale('en');
  });

  async function setup() {
    const snapshot = notificationSnapshot();
    const outcome = notificationOutcome();
    const requests: Array<{ options?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_path: string, options?: RequestInit) => {
        requests.push({ options });
        return Response.json(options?.method === 'PATCH' ? outcome : snapshot, {
          status: options?.method === 'PATCH' ? outcome.status : 200,
        });
      }),
    );
    const { id, type, name, agent } = snapshot.triggers[0];
    const wrapper = mount(NotificationPolicyEditor, {
      props: { trigger: { id, type, name, agent } },
    });
    wrappers.push(wrapper);
    await wrapper.get('[data-testid="edit-notification-policy"]').trigger('click');
    await flushPromises();
    return { wrapper, requests };
  }

  const options = (wrapper: Awaited<ReturnType<typeof setup>>['wrapper'], field: string) =>
    wrapper.get(`select[data-field="${field}"]`).findAll('option');

  it('shows translated threshold labels while the values stay the raw enum', async () => {
    const { wrapper } = await setup();
    const rows = options(wrapper, 'threshold');

    expect(rows.map((option) => option.element.value)).toEqual([...notificationThresholds]);
    expect(rows[0].text()).toBe('All updates');
    expect(rows[4].text()).toBe('Major only');
    expect(rows[11].text()).toBe('Minor only, no digest');
    for (const option of rows) expect(option.text()).not.toBe(option.element.value);
  });

  it.each(['mode', 'securitymode'])(
    'shows translated delivery mode labels for %s while the values stay the raw enum',
    async (field) => {
      const { wrapper } = await setup();
      const rows = options(wrapper, field);

      expect(rows.map((option) => option.element.value)).toEqual([...notificationModes]);
      expect(rows.map((option) => option.text())).toEqual([
        'Simple (one per update)',
        'Batch (one list)',
        'Digest (scheduled)',
        'Batch and digest',
      ]);
    },
  );

  it('uses the threshold label for "digest" on the threshold field and the mode label on mode', async () => {
    const { wrapper } = await setup();

    expect(options(wrapper, 'threshold')[6].element.value).toBe('digest');
    expect(options(wrapper, 'threshold')[6].text()).toBe('Digest changes only');
    expect(options(wrapper, 'mode')[2].element.value).toBe('digest');
    expect(options(wrapper, 'mode')[2].text()).toBe('Digest (scheduled)');
  });

  it('retranslates labels on a locale change and still submits the enum value', async () => {
    const { wrapper, requests } = await setup();
    setI18nLocale('de');
    await flushPromises();

    expect(options(wrapper, 'threshold')[0].text()).toBe('Alle Updates');
    expect(options(wrapper, 'mode')[3].text()).toBe('Sammelversand und Zusammenfassung');

    const mode = wrapper.get<HTMLSelectElement>('select[data-field="mode"]');
    await mode.setValue('batch+digest');
    await wrapper.get('form').trigger('submit');
    await flushPromises();

    const patch = requests.find((request) => request.options?.method === 'PATCH');
    expect(JSON.parse(String(patch?.options?.body)).changes).toContainEqual(
      expect.objectContaining({ value: 'batch+digest' }),
    );
  });
});
