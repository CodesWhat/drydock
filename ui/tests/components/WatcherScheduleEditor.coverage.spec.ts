import { flushPromises } from '@vue/test-utils';
import WatcherScheduleEditor from '@/components/WatcherScheduleEditor.vue';
import { getWatcherEditor } from '@/services/config-editor';
import { mountWithPlugins } from '../helpers/mount';

vi.mock('@/services/config-editor', async (original) => ({
  ...(await original<typeof import('@/services/config-editor')>()),
  getWatcherEditor: vi.fn(),
  saveWatcherEdits: vi.fn(),
}));

function field(name: string, extra: Record<string, unknown> = {}) {
  return {
    path: ['watcher', 'local', name],
    present: false,
    source: 'default',
    effectiveValue: 'x',
    ...extra,
  };
}

describe('WatcherScheduleEditor coverage', () => {
  it('renders empty inputs and a generic read-only reason when the snapshot has no revision', async () => {
    vi.mocked(getWatcherEditor).mockResolvedValue({
      available: true,
      revision: '',
      watchers: [
        {
          id: 'docker.local',
          name: 'local',
          fields: {
            cron: field('cron', { readOnlyReason: 'mystery-reason' }),
            maintenancewindow: field('maintenancewindow'),
            maintenancewindowtz: field('maintenancewindowtz'),
            maintenancewindowscope: field('maintenancewindowscope'),
          },
        },
      ],
    } as never);
    const wrapper = mountWithPlugins(WatcherScheduleEditor, {
      props: { watcher: { id: 'docker.local', name: 'local' } },
    });

    await wrapper.get('[data-testid="edit-schedule"]').trigger('click');
    await flushPromises();

    expect((wrapper.get('[data-field="cron"]').element as HTMLInputElement).value).toBe('');
    expect(
      (wrapper.get('[data-field="maintenancewindowscope"]').element as HTMLSelectElement).value,
    ).toBe('');
    expect(wrapper.text()).toContain('This field is not available for editing.');
    wrapper.unmount();
  });
});
