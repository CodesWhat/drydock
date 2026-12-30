import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { i18n } from '@/boot/i18n';
import DataFilterBar from '@/components/DataFilterBar.vue';
import { ROUTES } from '@/router/routes';
import NotificationOutboxView from '@/views/NotificationOutboxView.vue';
import NotificationsView from '@/views/NotificationsView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';

it('opens failed deliveries and retries a failed load with the selected outbox status', async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: ROUTES.NOTIFICATIONS, component: NotificationsView },
      { path: ROUTES.NOTIFICATION_OUTBOX, component: NotificationOutboxView },
    ],
  });
  await router.push({ path: ROUTES.NOTIFICATIONS, query: { q: 'security' } });
  const outboxUrl = '/api/v1/notifications/outbox';
  const outboxRequest = (status: string) => `${outboxUrl}?status=${status}`;
  let failPendingLoad = true;
  const fetchMock = vi.fn(async (url: string, _options?: RequestInit) => {
    if (url === outboxRequest('pending') && failPendingLoad) {
      failPendingLoad = false;
      return Response.json({ error: 'Outbox unavailable' }, { status: 503 });
    }
    if (url.startsWith(`${outboxUrl}?`)) {
      return Response.json({ data: [], counts: { pending: 2, delivered: 1, deadLetter: 0 } });
    }
    return Response.json({ data: [] });
  });
  vi.stubGlobal('fetch', fetchMock);
  const wrapper = mount(RouterView, {
    global: {
      plugins: [router],
      stubs: { ...dataViewStubs, RouterLink: false, DataFilterBar, AppIcon: true },
    },
  });

  const statusLabel = (status: string) => i18n.global.t(`notificationOutboxView.tabs.${status}`);
  const expectSelectedStatus = (status: string) => {
    expect(router.currentRoute.value.query).toEqual({ status });
    const selectedTabs = wrapper.findAll('button[aria-pressed="true"]');
    expect(selectedTabs).toHaveLength(1);
    expect(selectedTabs[0].text()).toContain(statusLabel(status));
  };
  const selectStatus = async (status: string) => {
    const tab = wrapper
      .findAll('button[aria-pressed]')
      .find((button) => button.text().startsWith(statusLabel(status)));
    expect(tab).toBeDefined();
    await tab!.trigger('click');
    await flushPromises();
  };
  const outboxCalls = () => fetchMock.mock.calls.filter(([url]) => url.startsWith(outboxUrl));

  try {
    await flushPromises();
    const link = wrapper.get(`a[href="${ROUTES.NOTIFICATION_OUTBOX}?status=dead-letter"]`);
    expect(link.text()).toBe(i18n.global.t('appShell.layout.nav.failedDeliveries'));
    await link.trigger('click');
    await flushPromises();

    expectSelectedStatus('dead-letter');
    const deadLetterCall = [outboxRequest('dead-letter'), { credentials: 'include' }];
    const pendingCall = [outboxRequest('pending'), { credentials: 'include' }];
    expect(outboxCalls()).toEqual([deadLetterCall]);

    await selectStatus('pending');
    expectSelectedStatus('pending');
    expect(outboxCalls()).toEqual([deadLetterCall, pendingCall]);
    const alert = wrapper.get('[role="alert"]');
    expect(alert.text()).toContain('Outbox unavailable');

    await alert.get('[data-test="queue-retry"]').trigger('click');
    await flushPromises();
    expectSelectedStatus('pending');
    expect(outboxCalls()).toEqual([deadLetterCall, pendingCall, pendingCall]);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.get('.empty-state').text()).toBe(
      i18n.global.t('notificationOutboxView.empty.pending'),
    );

    await selectStatus('delivered');
    expectSelectedStatus('delivered');
    expect(outboxCalls()).toEqual([
      deadLetterCall,
      pendingCall,
      pendingCall,
      [outboxRequest('delivered'), { credentials: 'include' }],
    ]);
  } finally {
    wrapper.unmount();
    vi.unstubAllGlobals();
  }
});
