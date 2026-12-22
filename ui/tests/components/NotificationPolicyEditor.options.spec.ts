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

    setI18nLocale('de');
    await flushPromises();
    expect(options(wrapper, 'threshold')[0].text()).toBe('Alle Updates');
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

  it.each([
    {
      submitLocale: 'de',
      selections: {
        threshold: { de: 'Nur Digest-Änderungen', en: 'Digest changes only', value: 'digest' },
        mode: { de: 'Zusammenfassung (nach Zeitplan)', en: 'Digest (scheduled)', value: 'digest' },
        securitymode: {
          de: 'Sammelversand und Zusammenfassung',
          en: 'Batch and digest',
          value: 'batch+digest',
        },
      },
    },
    {
      submitLocale: 'en',
      selections: {
        threshold: {
          de: 'Nur Minor, ohne Digest',
          en: 'Minor only, no digest',
          value: 'minor-only-no-digest',
        },
        mode: {
          de: 'Sammelversand und Zusammenfassung',
          en: 'Batch and digest',
          value: 'batch+digest',
        },
        securitymode: { de: 'Sammelversand (eine Liste)', en: 'Batch (one list)', value: 'batch' },
      },
    },
  ] as const)(
    'preserves pending values when switching to $submitLocale before saving',
    async ({ submitLocale, selections }) => {
      const { wrapper, requests } = await setup();
      const editLocale = submitLocale === 'de' ? 'en' : 'de';
      setI18nLocale(editLocale);
      await flushPromises();

      for (const [field, choice] of Object.entries(selections)) {
        const option = options(wrapper, field).find(
          (candidate) => candidate.text() === choice[editLocale],
        );
        expect(option?.element.value).toBe(choice.value);
        await wrapper.get(`select[data-field="${field}"]`).setValue(choice.value);
      }

      setI18nLocale(submitLocale);
      await flushPromises();
      for (const [field, choice] of Object.entries(selections)) {
        const select = wrapper.get<HTMLSelectElement>(`select[data-field="${field}"]`);
        expect(select.element.value).toBe(choice.value);
        expect(select.element.selectedOptions[0]?.textContent).toBe(choice[submitLocale]);
      }

      await wrapper.get('form').trigger('submit');
      await flushPromises();

      const patches = requests.filter((request) => request.options?.method === 'PATCH');
      expect(patches).toHaveLength(1);
      expect(JSON.parse(String(patches[0].options?.body))).toEqual({
        revision: 'initial',
        changes: Object.entries(selections).map(([field, { value }]) => ({
          path: ['Notification', 'Discord', 'Policy', field],
          operation: 'set',
          value,
        })),
      });
    },
  );
});
