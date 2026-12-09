import * as event from '../event/index.js';
import { createContainerFixture } from '../test/helpers.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as container from './container.js';
import type { Database } from './db/driver.js';

vi.mock('../event');

let db: Database;

beforeEach(() => {
  vi.resetAllMocks();
  container._resetContainerStoreStateForTests();
  db = createMigratedMemoryDatabase();
  container.createCollections(db);
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
});

function seedContainer(rawContainer: unknown): void {
  const row = container.buildImportedContainerRow(rawContainer);
  if (!row) {
    throw new Error(`test fixture failed container validation: ${JSON.stringify(rawContainer)}`);
  }
  container.insertImportedContainerRow(db, row);
}

function withUpdate(overrides: Record<string, unknown> = {}) {
  const base = createContainerFixture();
  return {
    ...base,
    image: { ...base.image, tag: { ...base.image.tag, value: '1.0.0' } },
    result: { tag: '2.0.0' },
    ...overrides,
  };
}

function changed(existing: Record<string, unknown>, incoming: Record<string, unknown>) {
  return container.hasContainerChanged(existing as never, incoming as never);
}

describe('hasContainerChanged comparison keys', () => {
  const base = {
    id: 'a',
    name: 'n',
    displayName: 'n',
    status: 'running',
    updateAvailable: false,
    image: { tag: { value: '1' } },
    result: { tag: '1' },
  };

  test('identical records are unchanged, and partial records do not throw', () => {
    expect(changed(base, { ...base })).toBe(false);
    expect(changed({}, {})).toBe(false);
    expect(changed({ image: {} }, { image: {} })).toBe(false);
    expect(changed({ image: { tag: {} } }, { image: { tag: {} } })).toBe(false);
  });

  test('a display name change is a change', () => {
    expect(changed(base, { ...base, displayName: 'other' })).toBe(true);
  });

  test('the image tag is compared by value, not by object identity', () => {
    expect(changed(base, { ...base, image: { tag: { value: '1' } } })).toBe(false);
    expect(changed(base, { ...base, image: { tag: { value: '2' } } })).toBe(true);
    expect(changed({}, { image: { tag: { value: '2' } } })).toBe(true);
  });

  test('a change of label-owned sources alone is a change', () => {
    const withSources = (sources: unknown) => ({ ...base, labelOwned: { sources } });

    expect(
      changed(withSources({ displayName: 'label' }), withSources({ displayName: 'label' })),
    ).toBe(false);
    expect(
      changed(withSources({ displayName: 'label' }), withSources({ displayName: 'override' })),
    ).toBe(true);
    expect(changed(base, withSources({ displayName: 'override' }))).toBe(true);
  });

  describe.each([
    ['updatePolicy', 'updatePolicy'],
    ['updatePolicyOverrides', 'updatePolicyOverrides'],
  ])('%s layer', (_title, field) => {
    const withPolicy = (policy: unknown) => ({ ...base, [field]: policy });

    test.each([
      ['maturityMode', { maturityMode: 'all' }, { maturityMode: 'mature' }],
      ['maturityMinAgeDays', { maturityMinAgeDays: 3 }, { maturityMinAgeDays: 4 }],
      ['skipTags', { skipTags: ['a'] }, { skipTags: ['b'] }],
      ['skipDigests', { skipDigests: ['sha256:a'] }, { skipDigests: ['sha256:b'] }],
      [
        'snoozeUntil',
        { snoozeUntil: '2026-01-01T00:00:00.000Z' },
        { snoozeUntil: '2026-02-01T00:00:00.000Z' },
      ],
    ])('a %s change is a change', (_name, before, after) => {
      expect(changed(withPolicy(before), withPolicy(after))).toBe(true);
      expect(changed(withPolicy(before), withPolicy(before))).toBe(false);
    });

    test('skip lists compare regardless of order and leave the stored arrays alone', () => {
      const before = { skipTags: ['b', 'a'], skipDigests: ['sha256:b', 'sha256:a'] };
      const after = { skipTags: ['a', 'b'], skipDigests: ['sha256:a', 'sha256:b'] };

      expect(changed(withPolicy(before), withPolicy(after))).toBe(false);
      expect(before.skipTags).toEqual(['b', 'a']);
      expect(before.skipDigests).toEqual(['sha256:b', 'sha256:a']);
    });
  });

  test('the presence of an overrides layer is a change even when it is empty', () => {
    expect(changed(base, { ...base, updatePolicyOverrides: {} })).toBe(true);
  });

  test('the presence of a declarative layer is a change even when it is empty', () => {
    expect(changed(base, { ...base, updatePolicyDeclarative: { env: {}, label: {} } })).toBe(true);
  });

  describe.each(['env', 'label'])('declarative %s layer', (layer) => {
    const withDeclarative = (policy: unknown) => ({
      ...base,
      updatePolicyDeclarative: { env: {}, label: {}, [layer]: policy },
    });

    test.each([
      ['maturityMode', { maturityMode: 'all' }, { maturityMode: 'mature' }],
      ['maturityMinAgeDays', { maturityMinAgeDays: 3 }, { maturityMinAgeDays: 4 }],
      ['skipTags', { skipTags: ['a'] }, { skipTags: ['b'] }],
      ['skipDigests', { skipDigests: ['sha256:a'] }, { skipDigests: ['sha256:b'] }],
    ])('a %s change is a change', (_name, before, after) => {
      expect(changed(withDeclarative(before), withDeclarative(after))).toBe(true);
      expect(changed(withDeclarative(before), withDeclarative(before))).toBe(false);
    });

    test('skip lists compare regardless of order and leave the stored arrays alone', () => {
      const before = { skipTags: ['b', 'a'], skipDigests: ['sha256:b', 'sha256:a'] };
      const after = { skipTags: ['a', 'b'], skipDigests: ['sha256:a', 'sha256:b'] };

      expect(changed(withDeclarative(before), withDeclarative(after))).toBe(false);
      expect(before.skipTags).toEqual(['b', 'a']);
      expect(before.skipDigests).toEqual(['sha256:b', 'sha256:a']);
    });
  });

  test('a change of policy sources alone is a change', () => {
    expect(
      changed(
        { ...base, updatePolicySources: { maturityMode: 'label' } },
        { ...base, updatePolicySources: { maturityMode: 'env' } },
      ),
    ).toBe(true);
    expect(changed(base, { ...base, updatePolicySources: { maturityMode: 'env' } })).toBe(true);
  });
});

describe('unhealthy transition on restart detection', () => {
  const details = (startedAt?: string) => ({
    ports: [],
    volumes: [],
    env: [],
    ...(startedAt === undefined ? {} : { startedAt }),
  });

  test('does not emit when only the stored side has a startedAt', () => {
    seedContainer(
      createContainerFixture({ health: 'unhealthy', details: details('2026-01-01T00:00:00.000Z') }),
    );
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');

    container.updateContainer(createContainerFixture({ health: 'unhealthy', details: details() }));

    expect(emitted).not.toHaveBeenCalled();
  });

  test('does not emit when only the incoming side has a startedAt', () => {
    seedContainer(createContainerFixture({ health: 'unhealthy' }));
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');

    container.updateContainer(
      createContainerFixture({ health: 'unhealthy', details: details('2026-01-01T00:00:00.000Z') }),
    );

    expect(emitted).not.toHaveBeenCalled();
  });

  test('emits a fresh transition when the container restarted into unhealthy again', () => {
    seedContainer(
      createContainerFixture({ health: 'unhealthy', details: details('2026-01-01T00:00:00.000Z') }),
    );
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');

    container.updateContainer(
      createContainerFixture({ health: 'unhealthy', details: details('2026-01-02T00:00:00.000Z') }),
    );

    expect(emitted).toHaveBeenCalledTimes(1);
    expect(emitted.mock.calls[0][0]).toMatchObject({ previousHealth: 'unhealthy' });
  });

  test('does not emit while the same unhealthy episode keeps being observed, with or without details', () => {
    seedContainer(createContainerFixture({ health: 'unhealthy' }));
    const emitted = vi.spyOn(event, 'emitContainerHealthTransition');

    expect(() =>
      container.updateContainer(createContainerFixture({ health: 'unhealthy' })),
    ).not.toThrow();

    expect(emitted).not.toHaveBeenCalled();
  });
});

describe('update lifecycle timestamps on write', () => {
  test('a write that carries no timestamp keeps the stored one while the same update is pending', () => {
    const detected = '2026-01-01T00:00:00.000Z';
    seedContainer(withUpdate({ updateDetectedAt: detected }));

    const updated = container.updateContainer(withUpdate());

    expect(updated.updateDetectedAt).toBe(detected);
    expect(container.getContainerRaw(updated.id)?.updateDetectedAt).toBe(detected);
  });

  test('stamps now when the stored record had an update but never recorded when it was found', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00.000Z'));
    seedContainer(withUpdate());
    expect(container.getContainerRaw('container-123456789')?.updateDetectedAt).toBeUndefined();

    const updated = container.updateContainer(withUpdate());

    expect(updated.updateDetectedAt).toBe('2026-03-01T12:00:00.000Z');
  });

  test('stamps now when the update appears on a record that had none, ignoring a stale stored timestamp', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00.000Z'));
    const base = createContainerFixture();
    seedContainer({ ...base, updateDetectedAt: '2025-01-01T00:00:00.000Z' });

    const updated = container.updateContainer(withUpdate());

    expect(updated.updateDetectedAt).toBe('2026-03-01T12:00:00.000Z');
  });
});

describe('maturity gate pending marker on write', () => {
  const mature = { maturityMode: 'mature', maturityMinAgeDays: 7 };

  test('keeps the stored marker when the write carries none', () => {
    const marked = '2026-01-01T00:00:00.000Z';
    seedContainer(
      withUpdate({
        updateDetectedAt: marked,
        maturityGatePendingSince: marked,
        updatePolicy: mature,
      }),
    );

    const updated = container.updateContainer(withUpdate({ updatePolicy: mature }));

    expect(updated.maturityGatePendingSince).toBe(marked);
  });

  test('stamps now when the stored record had no marker and the update is gated', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00.000Z'));
    seedContainer(
      withUpdate({ updateDetectedAt: '2026-03-01T11:00:00.000Z', updatePolicy: mature }),
    );

    const updated = container.updateContainer(
      withUpdate({ updateDetectedAt: '2026-03-01T11:00:00.000Z', updatePolicy: mature }),
    );

    expect(updated.maturityGatePendingSince).toBe('2026-03-01T12:00:00.000Z');
  });

  test('does not stamp a marker when the update is not gated', () => {
    seedContainer(withUpdate());

    const updated = container.updateContainer(withUpdate());

    expect(updated.maturityGatePendingSince).toBeUndefined();
  });
});
