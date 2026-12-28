import { onImageBuildShutdown, shutdownImageBuilds } from './shutdown.js';

describe('build shutdown', () => {
  test('runs each registered task until it is removed', async () => {
    const task = vi.fn(async () => undefined);
    const remove = onImageBuildShutdown(task);

    await shutdownImageBuilds();
    remove();
    await shutdownImageBuilds();

    expect(task).toHaveBeenCalledTimes(1);
  });
});
