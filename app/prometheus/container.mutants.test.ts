vi.mock('../store/container');
vi.mock('../log');

import {
  clearAllListenersForTests,
  emitContainerAdded,
  emitContainerRemoved,
} from '../event/index.js';
import log from '../log/index.js';
import * as containerModel from '../model/container.js';
import * as store from '../store/container.js';
import * as container from './container.js';

beforeEach(() => {
  vi.clearAllMocks();
  clearAllListenersForTests();
  container._resetPrometheusContainerStateForTests();
  vi.mocked(store.getContainersRaw).mockReturnValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('upsert without an initialized gauge', () => {
  test('returns before touching the container, so nothing is logged as a failure', () => {
    const spyFlatten = vi.spyOn(containerModel, 'flatten');
    const spyWarn = vi.spyOn(log, 'warn');

    container._upsertContainerMetricForTests({ id: 'no-gauge-upsert' });

    expect(spyFlatten).not.toHaveBeenCalled();
    expect(spyWarn).not.toHaveBeenCalled();
  });
});

describe('upsert container id tracking', () => {
  test('only string ids are tracked, so a numeric id is never removed on re-upsert', () => {
    const gauge = container.init();
    const spyRemove = vi.spyOn(gauge, 'remove');

    container._upsertContainerMetricForTests({ id: 42, name: 'numeric' });
    container._upsertContainerMetricForTests({ id: 42, name: 'numeric' });

    expect(spyRemove).not.toHaveBeenCalled();
  });

  test('a container without an id is never tracked, so a re-upsert removes nothing', () => {
    const gauge = container.init();
    const spySet = vi.spyOn(gauge, 'set');
    const spyRemove = vi.spyOn(gauge, 'remove');

    container._upsertContainerMetricForTests({ name: 'anonymous' });
    container._upsertContainerMetricForTests({ name: 'anonymous' });

    expect(spySet).toHaveBeenCalledTimes(2);
    expect(spySet).toHaveBeenCalledWith({ name: 'anonymous' }, 1);
    expect(spyRemove).not.toHaveBeenCalled();
  });

  test('a tracked string id has its previous labels removed when it is upserted again', () => {
    const gauge = container.init();
    const spyRemove = vi.spyOn(gauge, 'remove');

    container._upsertContainerMetricForTests({ id: 'tracked', name: 'first' });
    container._upsertContainerMetricForTests({ id: 'tracked', name: 'second' });

    expect(spyRemove).toHaveBeenCalledTimes(1);
    expect(spyRemove).toHaveBeenCalledWith({ id: 'tracked', name: 'first' });
  });
});

describe('upsert failures', () => {
  test('flags the gauge for a rebuild so the next collect reloads from the store', async () => {
    const gauge = container.init();
    await gauge.collect();
    expect(store.getContainersRaw).toHaveBeenCalledTimes(1);
    vi.spyOn(containerModel, 'flatten').mockImplementationOnce(() => {
      throw new Error('flatten failed');
    });

    container._upsertContainerMetricForTests({ id: 'failing' });
    await gauge.collect();

    expect(store.getContainersRaw).toHaveBeenCalledTimes(2);
  });

  test('reports the failure even when there is no container object to name', () => {
    container.init();
    vi.spyOn(containerModel, 'flatten').mockImplementation(() => {
      throw new Error('flatten failed');
    });
    const spyWarn = vi.spyOn(log, 'warn');

    expect(() => container._upsertContainerMetricForTests(undefined)).not.toThrow();

    expect(spyWarn).toHaveBeenCalledWith(
      'undefined - Error when adding container to the metrics (flatten failed)',
    );
  });
});

describe('remove', () => {
  test('a missing container marks the gauge for rebuild instead of throwing', async () => {
    const gauge = container.init();
    await gauge.collect();
    expect(store.getContainersRaw).toHaveBeenCalledTimes(1);

    expect(() => container._removeContainerMetricForTests(undefined)).not.toThrow();
    await gauge.collect();

    expect(store.getContainersRaw).toHaveBeenCalledTimes(2);
  });

  test('removed events are ignored while a rebuild is pending, even for a tracked container', async () => {
    const gauge = container.init();
    await gauge.collect();
    emitContainerAdded({ id: 'tracked-before-rebuild', name: 'a' });
    // An unknown id marks the gauge for rebuild.
    emitContainerRemoved({ id: 'unknown' });
    const spyRemove = vi.spyOn(gauge, 'remove');

    emitContainerRemoved({ id: 'tracked-before-rebuild' });

    expect(spyRemove).not.toHaveBeenCalled();
  });
});

describe('test helpers act on an initialized gauge', () => {
  test('_upsertContainerMetricForTests sets the container labels', () => {
    const gauge = container.init();
    const spySet = vi.spyOn(gauge, 'set');

    container._upsertContainerMetricForTests({ id: 'helper-upsert', name: 'n' });

    expect(spySet).toHaveBeenCalledWith({ id: 'helper-upsert', name: 'n' }, 1);
  });

  test('_removeContainerMetricForTests removes the tracked labels', () => {
    const gauge = container.init();
    container._upsertContainerMetricForTests({ id: 'helper-remove', name: 'n' });
    const spyRemove = vi.spyOn(gauge, 'remove');

    container._removeContainerMetricForTests({ id: 'helper-remove' });

    expect(spyRemove).toHaveBeenCalledWith({ id: 'helper-remove', name: 'n' });
  });

  test('_rebuildContainerGaugeFromStoreForTests reloads the gauge from the store', () => {
    vi.mocked(store.getContainersRaw).mockReturnValue([{ id: 'from-store', name: 's' } as never]);
    const gauge = container.init();
    const spySet = vi.spyOn(gauge, 'set');

    container._rebuildContainerGaugeFromStoreForTests();

    expect(store.getContainersRaw).toHaveBeenCalledTimes(1);
    expect(spySet).toHaveBeenCalledWith({ id: 'from-store', name: 's' }, 1);
  });
});
