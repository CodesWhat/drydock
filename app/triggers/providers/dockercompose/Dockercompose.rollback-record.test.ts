import { beforeEach, describe, expect, test, vi } from 'vitest';

const { mockClearUpdateRollback } = vi.hoisted(() => ({ mockClearUpdateRollback: vi.fn() }));

vi.mock('../docker/rollback-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../docker/rollback-state.js')>()),
  clearUpdateRollback: mockClearUpdateRollback,
}));

import Dockercompose from './Dockercompose.js';

/** A good Compose update clears the "last update rolled back" record, like the Docker action. */

const container = {
  id: 'c1',
  name: 'web',
  watcher: 'local',
  labels: { 'dd.update.rollback-gate': 'off' },
};
const composeCtx = {
  composeFile: '/opt/drydock/test/stack.yml',
  service: 'web',
  serviceDefinition: {},
};

function setup({ dryrun = false } = {}) {
  const trigger = new Dockercompose();
  trigger.configuration = { dryrun } as never;
  const refresh = vi.spyOn(trigger, 'updateContainerWithCompose').mockResolvedValue(undefined);
  const postStart = vi.spyOn(trigger, 'runServicePostStartHooks').mockResolvedValue(undefined);
  const update = () => trigger.performContainerUpdate({}, container, {}, composeCtx);
  return { update, refresh, postStart };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Compose rollback record', () => {
  test('is cleared after a successful update, whatever the rollback gate label says', async () => {
    const { update } = setup();

    await expect(update()).resolves.toBe(true);

    expect(mockClearUpdateRollback).toHaveBeenCalledWith(container);
  });

  test.each(['refresh', 'postStart'] as const)('is kept when the %s step fails', async (step) => {
    const spies = setup();
    spies[step].mockRejectedValue(new Error('rolled back'));

    await expect(spies.update()).rejects.toThrow('rolled back');

    expect(mockClearUpdateRollback).not.toHaveBeenCalled();
  });

  test('is kept in dry-run mode', async () => {
    const { update } = setup({ dryrun: true });

    await expect(update()).resolves.toBe(false);

    expect(mockClearUpdateRollback).not.toHaveBeenCalled();
  });
});
