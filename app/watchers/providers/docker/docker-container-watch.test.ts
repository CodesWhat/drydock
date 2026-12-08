import type { Container } from '../../../model/container.js';

const { watchContainerMock } = vi.hoisted(() => ({ watchContainerMock: vi.fn() }));

vi.mock('./container-processing.js', () => ({ watchContainer: watchContainerMock }));
vi.mock('../../../store/container.js', () => ({
  isRenamedPredecessorOfReplacement: vi.fn(),
  getContainer: vi.fn(),
}));

import { watchDockerContainer } from './docker-container-watch.js';

describe('watchDockerContainer', () => {
  test('hands the scan the watcher registry probe a lag target is checked with', async () => {
    watchContainerMock.mockResolvedValue({ changed: false });
    const container = { id: 'c1', image: { digest: {} } } as unknown as Container;
    const watcher = {
      log: {},
      scanGeneration: 1,
      ensureLogger: vi.fn(),
      findNewVersion: vi.fn(),
      mapContainerToContainerReport: vi.fn(),
      probeChannelManifest: vi.fn().mockResolvedValue(false),
    };

    await watchDockerContainer(watcher as never, container, {});

    const dependencies = watchContainerMock.mock.calls[0][1];
    await expect(dependencies.probeChannelManifest(container, 'sha256:old')).resolves.toBe(false);
    expect(watcher.probeChannelManifest).toHaveBeenCalledWith(container, 'sha256:old');
  });
});
