import * as store from '../../../store/container.js';
import { createContainerFixture } from '../../../test/helpers.js';
import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import { pruneOldContainers } from '../../../watchers/providers/docker/container-init.js';
import Hass from './Hass.js';

test.each([
  { replaced: false, restart: false },
  { replaced: true, restart: false },
  { replaced: false, restart: true },
])(
  'Docker removal with same-name replacement=$replaced after restart=$restart',
  async ({ replaced, restart }) => {
    const db = createMigratedMemoryDatabase();
    store.createCollections(db);
    const insert = () =>
      store.insertContainer(createContainerFixture({ watcher: 'nas', name: 'shortlived' }));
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
        .filter(([topic, body]) => topic.includes('nas_shortlived') && body)
        .map(([topic]) => topic);
      expect(topics).toContain('homeassistant/update/dd_container_nas_shortlived/config');
      expect(topics.some((topic) => topic.startsWith('homeassistant/button/'))).toBe(true);
      publish.mockClear();
      const inspect = vi.fn().mockRejectedValue({ statusCode: 404 });
      await pruneOldContainers(replaced ? [{ ...old, id: 'new' }] : [], [old], {
        getContainer: () => ({ inspect }),
      });
      await new Promise((resolve) => setImmediate(resolve));
      for (const topic of topics) {
        const cleared = publish.mock.calls.some(
          ([key, body, options]) => key === topic && body === '' && options.retain === true,
        );
        expect(cleared, topic).toBe(!replaced);
      }
    } finally {
      await hass.deregister();
      db.close();
    }
  },
);
