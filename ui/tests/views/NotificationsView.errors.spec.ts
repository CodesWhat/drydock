import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { i18n } from '@/boot/i18n';
import NotificationsView from '@/views/NotificationsView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';

const originalLocale = i18n.global.locale.value;
let wrapper: ReturnType<typeof mount<typeof NotificationsView>>;

async function mountView() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/?q=security');
  wrapper = mount(NotificationsView, {
    global: { plugins: [router], stubs: { ...dataViewStubs, AppIcon: true } },
  });
  await flushPromises();
  return router;
}

beforeEach(() => vi.stubGlobal('fetch', vi.fn()));
afterEach(() => {
  wrapper?.unmount();
  i18n.global.locale.value = originalLocale;
  vi.unstubAllGlobals();
});

describe.each(['fr', 'ar'] as const)('Notifications loading errors in %s', (locale) => {
  beforeEach(() => {
    i18n.global.locale.value = locale;
  });

  it.each([
    ['/api/v1/notifications', 'notificationsView.loadError'],
    ['/api/v1/actions', 'triggersView.loadError'],
    ['/api/v1/notification-triggers', 'triggersView.loadError'],
  ])('shows the real service error for %s with status and no mutations', async (url, key) => {
    vi.mocked(fetch).mockImplementation(async (input) =>
      input === url ? new Response(null, { status: 503 }) : Response.json({ data: [] }),
    );
    await mountView();

    expect(wrapper.text()).toContain(`${i18n.global.t(key)} (HTTP 503)`);
    expect(wrapper.text()).not.toContain('Failed to get');
    expect(wrapper.text()).not.toContain(i18n.global.t('notificationsView.loadingRules'));
    expect((wrapper.get('input[type="text"]').element as HTMLInputElement).value).toBe('security');
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledWith('/api/v1/notifications', { credentials: 'include' });
    expect(fetch).toHaveBeenCalledWith('/api/v1/actions', { credentials: 'include' });
    expect(fetch).toHaveBeenCalledWith('/api/v1/notification-triggers', {
      credentials: 'include',
    });
  });

  it('keeps the HTTP reason next to the translated load message', async () => {
    vi.mocked(fetch).mockImplementation(async (input) =>
      input === '/api/v1/notifications'
        ? new Response('<html>Bad gateway</html>', {
            status: 502,
            statusText: 'Upstream unavailable',
          })
        : Response.json({ data: [] }),
    );
    await mountView();

    expect(wrapper.text()).toContain(
      `${i18n.global.t('notificationsView.loadError')} (HTTP 502): Upstream unavailable`,
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('retries a rule load explicitly and restores results under the active filter', async () => {
    const retryRules = Promise.withResolvers<Response>();
    const loadRules = vi
      .fn()
      .mockRejectedValueOnce(new Error('Connection unavailable'))
      .mockReturnValueOnce(retryRules.promise);
    const requests = [
      '/api/v1/notifications',
      '/api/v1/actions',
      '/api/v1/notification-triggers',
    ].map((path) => [path, { credentials: 'include' }]);
    vi.mocked(fetch).mockImplementation(async (input) =>
      input === '/api/v1/notifications' ? loadRules() : Response.json({ data: [] }),
    );
    const router = await mountView();

    const alert = wrapper.get('[role="alert"]');
    expect(alert.text()).toContain('Connection unavailable');
    const retry = alert.get('button');
    expect(retry.text()).toBe(i18n.global.t('common.retry'));
    expect(vi.mocked(fetch).mock.calls).toEqual(requests);

    await retry.trigger('click');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.text()).toContain(i18n.global.t('notificationsView.loadingRules'));
    expect(wrapper.find('.data-table').exists()).toBe(false);

    const securityRule = {
      id: 'security',
      name: 'Security alert',
      description: '',
      enabled: true,
      triggers: [],
    };
    retryRules.resolve(
      Response.json({
        data: [securityRule, { ...securityRule, id: 'updates', name: 'Image updates' }],
      }),
    );
    await flushPromises();

    expect(wrapper.text()).not.toContain(i18n.global.t('notificationsView.loadingRules'));
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(router.currentRoute.value.query.q).toBe('security');
    expect(wrapper.get<HTMLInputElement>('input[type="text"]').element.value).toBe('security');
    expect(wrapper.getComponent(dataViewStubs.DataTable).props('rows')).toEqual([
      expect.objectContaining(securityRule),
    ]);
    expect(vi.mocked(fetch).mock.calls).toEqual([...requests, ...requests]);
  });
});
