import * as store from '../../../store/container.js';
import { createContainerFixture } from '../../../test/helpers.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import { pruneOldContainers } from '../../../watchers/providers/docker/container-init.js';
import Hass from './Hass.js';

test.each([
  { replaced: false, restart: false },
  { replaced: true, restart: false, change: 'watcher' },
  { replaced: true, restart: false, change: 'project' },
  { replaced: true, restart: false, change: 'service' },
  { replaced: true, restart: false },
  { replaced: false, restart: true },
])(
  'Docker removal with same-name replacement=$replaced after restart=$restart change=$change',
  async ({ replaced, restart, change }) => {
    const db = createMigratedMemoryDatabase();
    store.createCollections(db);
    const labels = { 'com.docker.compose.project': 'alpha', 'com.docker.compose.service': 'web' };
    const insert = () =>
      store.insertContainer(
        createContainerFixture({
          watcher: 'nas',
          name: 'shortlived',
          labels: change ? labels : {},
        }),
      );
    const restored = restart ? insert() : undefined;
    const publish = vi.fn();
    const hass = new Hass({
      client: {
        publish,
        subscribeAsync: vi.fn(),
        unsubscribeAsync: vi.fn(),
        on: vi.fn(),
        removeListener: vi.fn(),
      },
      configuration: {
        topic: 'dd/container',
        hass: { discovery: true, prefix: 'homeassistant', commands: true, buttons: true },
      },
      log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
      isContainerAllowed: () => true,
    });
    try {
      await hass.initCommandSubscription();
      if (restart) await hass.resyncDiscovery();
      const old = restored ?? insert();
      await new Promise((resolve) => setImmediate(resolve));
      const topics = publish.mock.calls
        .filter(
          ([topic, body]) => topic.includes(change ? 'nas_alpha_web' : 'nas_shortlived') && body,
        )
        .map(([topic]) => topic);
      expect(topics.some((topic) => topic.startsWith('homeassistant/update/'))).toBe(true);
      expect(topics.some((topic) => topic.startsWith('homeassistant/button/'))).toBe(true);
      publish.mockClear();
      const inspect = vi.fn().mockRejectedValue({ statusCode: 404 });
      const next = {
        ...old,
        id: 'new',
        watcher: change === 'watcher' ? 'nas2' : 'nas',
        labels: change
          ? {
              ...labels,
              'com.docker.compose.project': change === 'project' ? 'beta' : 'alpha',
              'com.docker.compose.service': change === 'service' ? 'db' : 'web',
            }
          : {},
      };
      await pruneOldContainers(
        replaced ? [next] : [],
        change === 'watcher' ? [] : [old],
        {
          getContainer: () => ({ inspect }),
        },
        { sameSourceContainersFromStore: [old] },
      );
      if (replaced) store.insertContainer(next);
      await new Promise((resolve) => setImmediate(resolve));
      for (const topic of topics) {
        const cleared = publish.mock.calls.some(
          ([key, body, options]) => key === topic && body === '' && options.retain === true,
        );
        expect(cleared, topic).toBe(!replaced || Boolean(change));
      }
    } finally {
      await hass.deregister();
      db.close();
    }
  },
);
