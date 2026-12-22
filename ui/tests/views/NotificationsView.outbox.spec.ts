import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { i18n } from '@/boot/i18n';
import DataFilterBar from '@/components/DataFilterBar.vue';
import { ROUTES } from '@/router/routes';
import NotificationOutboxView from '@/views/NotificationOutboxView.vue';
import NotificationsView from '@/views/NotificationsView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';

it('opens failed deliveries in the dead-letter outbox without carrying over the rule search', async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: ROUTES.NOTIFICATIONS, component: NotificationsView },
      { path: ROUTES.NOTIFICATION_OUTBOX, component: NotificationOutboxView },
    ],
  });
  await router.push({ path: ROUTES.NOTIFICATIONS, query: { q: 'security' } });
  const outboxUrl = '/api/v1/notifications/outbox?status=dead-letter';
  const fetchMock = vi.fn(async (url: string) =>
    Response.json(
      url === outboxUrl
        ? { data: [], counts: { pending: 2, delivered: 1, deadLetter: 0 } }
        : { data: [] },
    ),
  );
  vi.stubGlobal('fetch', fetchMock);
  const wrapper = mount(RouterView, {
    global: {
      plugins: [router],
      stubs: { ...dataViewStubs, RouterLink: false, DataFilterBar, AppIcon: true },
    },
  });

  try {
    await flushPromises();
    const link = wrapper.get(`a[href="${ROUTES.NOTIFICATION_OUTBOX}?status=dead-letter"]`);
    expect(link.text()).toBe(i18n.global.t('appShell.layout.nav.failedDeliveries'));
    await link.trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.query).toEqual({ status: 'dead-letter' });
    expect(wrapper.get('button[aria-pressed="true"]').text()).toContain(
      i18n.global.t('notificationOutboxView.tabs.dead-letter'),
    );
    expect(fetchMock).toHaveBeenCalledWith(outboxUrl, { credentials: 'include' });
  } finally {
    wrapper.unmount();
    vi.unstubAllGlobals();
  }
});
