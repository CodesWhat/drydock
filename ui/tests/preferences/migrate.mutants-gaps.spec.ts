import { migrate, migrateFromLegacyKeys } from '@/preferences/migrate';
import { CURRENT_SCHEMA_VERSION, DEFAULTS } from '@/preferences/schema';

describe('legacy key cleanup after migrating', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('removes the legacy keys on a timer once the write is verified and no idle callback exists', () => {
    vi.stubGlobal('requestIdleCallback', undefined);
    localStorage.setItem('drydock-theme-family-v1', 'github');
    localStorage.setItem('dd-sidebar-v1', 'true');

    migrateFromLegacyKeys();

    expect(localStorage.getItem('drydock-theme-family-v1')).toBe('github');
    vi.runAllTimers();
    expect(localStorage.getItem('drydock-theme-family-v1')).toBeNull();
    expect(localStorage.getItem('dd-sidebar-v1')).toBeNull();
    expect(localStorage.getItem('dd-preferences')).not.toBeNull();
  });

  it('removes the legacy keys through requestIdleCallback when it exists', () => {
    const idle = vi.fn((callback: () => void) => {
      callback();
      return 1;
    });
    vi.stubGlobal('requestIdleCallback', idle);
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    localStorage.setItem('drydock-theme-family-v1', 'github');

    migrateFromLegacyKeys();

    expect(idle).toHaveBeenCalledTimes(1);
    expect(timeout).not.toHaveBeenCalled();
    expect(localStorage.getItem('drydock-theme-family-v1')).toBeNull();
  });

  it('keeps the legacy keys when the written preferences do not read back', () => {
    vi.stubGlobal('requestIdleCallback', undefined);
    localStorage.setItem('drydock-theme-family-v1', 'github');
    const original = localStorage.getItem.bind(localStorage);
    vi.spyOn(localStorage, 'getItem').mockImplementation((key: string) =>
      key === 'dd-preferences' ? 'something else' : original(key),
    );

    migrateFromLegacyKeys();
    vi.runAllTimers();

    expect(localStorage.getItem('drydock-theme-family-v1')).toBe('github');
  });
});

describe('legacy values that only pass the first check', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('requestIdleCallback', undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it.each([
    ['only a key', { key: 'status' }],
    ['a key and no direction', { key: 'k' }],
    ['a numeric key', { key: 5, asc: true }],
    ['a non-boolean direction', { key: 'status', asc: 'yes' }],
    ['a null value', null],
  ])('ignores a legacy sort with %s', (_label, sort) => {
    localStorage.setItem('dd-containers-sort-v1', JSON.stringify(sort));

    expect(migrateFromLegacyKeys().containers.sort).toEqual(DEFAULTS.containers.sort);
  });

  it('keeps a stored sidebar setting', () => {
    localStorage.setItem('dd-sidebar-v1', 'true');

    expect(migrateFromLegacyKeys().layout.sidebarCollapsed).toBe(true);
  });

  it('adds softwareVersion once when migrating schema 6 columns', () => {
    const result = migrate({
      schemaVersion: 6,
      containers: { columns: ['name', 'version', 'softwareVersion'] },
    });

    expect(result.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(result.containers.columns.filter((key) => key === 'softwareVersion')).toHaveLength(1);
  });
});
