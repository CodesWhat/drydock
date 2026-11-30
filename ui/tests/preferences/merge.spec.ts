import { mergePreferences, sameValue } from '@/preferences/merge';

describe('sameValue', () => {
  it('compares primitives', () => {
    expect(sameValue(1, 1)).toBe(true);
    expect(sameValue(1, 2)).toBe(false);
    expect(sameValue(null, undefined)).toBe(false);
    expect(sameValue(null, {})).toBe(false);
  });

  it('ignores object key order', () => {
    expect(sameValue({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true);
  });

  it('detects differing keys, values and sizes', () => {
    expect(sameValue({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameValue({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(sameValue({ a: 1 }, { b: 1 })).toBe(false);
  });

  it('treats an undefined value like a missing key', () => {
    expect(sameValue({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(sameValue({ a: undefined }, { b: undefined })).toBe(true);
  });

  it('compares arrays in order', () => {
    expect(sameValue(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(sameValue(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(sameValue(['a'], ['a', 'b'])).toBe(false);
    expect(sameValue([], {})).toBe(false);
  });
});

describe('mergePreferences', () => {
  const base = {
    appearance: { radius: 'normal', fontSize: 1 },
    layout: { sidebarCollapsed: false },
    columns: ['a', 'b'],
    groups: { one: 'x', two: 'y' } as Record<string, string>,
  };

  function copy() {
    return structuredClone(base);
  }

  it('returns the local document when there is no base', () => {
    const local = copy();
    local.layout.sidebarCollapsed = true;
    const server = copy();
    server.appearance.fontSize = 2;
    expect(mergePreferences(undefined, local, server)).toBe(local);
  });

  it('keeps both edits to different fields of one section', () => {
    const local = copy();
    local.appearance.radius = 'sharp';
    const server = copy();
    server.appearance.fontSize = 1.3;
    expect(mergePreferences(base, local, server)).toEqual({
      ...base,
      appearance: { radius: 'sharp', fontSize: 1.3 },
    });
  });

  it('keeps edits to different sections', () => {
    const local = copy();
    local.layout.sidebarCollapsed = true;
    const server = copy();
    server.appearance.fontSize = 1.3;
    expect(mergePreferences(base, local, server)).toEqual({
      ...base,
      layout: { sidebarCollapsed: true },
      appearance: { radius: 'normal', fontSize: 1.3 },
    });
  });

  it('takes the server value for a field both sides changed', () => {
    const local = copy();
    local.appearance.fontSize = 1.1;
    local.appearance.radius = 'sharp';
    const server = copy();
    server.appearance.fontSize = 1.3;
    expect(mergePreferences(base, local, server).appearance).toEqual({
      radius: 'sharp',
      fontSize: 1.3,
    });
  });

  it('returns the server document when only the server changed', () => {
    const server = copy();
    server.appearance.fontSize = 1.3;
    expect(mergePreferences(base, copy(), server)).toEqual(server);
  });

  it('returns the local document when only this device changed', () => {
    const local = copy();
    local.appearance.fontSize = 1.3;
    expect(mergePreferences(base, local, copy())).toEqual(local);
  });

  it('treats an array as one unit', () => {
    const local = copy();
    local.columns = ['a', 'b', 'c'];
    const server = copy();
    server.columns = ['b', 'a'];
    expect(mergePreferences(base, local, server).columns).toEqual(['b', 'a']);

    const onlyLocal = copy();
    onlyLocal.columns = ['a'];
    expect(mergePreferences(base, onlyLocal, copy()).columns).toEqual(['a']);
  });

  it('merges record keys added and removed on different sides', () => {
    const local = copy();
    local.groups.three = 'z';
    delete local.groups.one;
    const server = copy();
    server.groups.two = 'changed';
    server.groups.four = 'w';
    expect(mergePreferences(base, local, server).groups).toEqual({
      two: 'changed',
      three: 'z',
      four: 'w',
    });
  });

  it('merges a key both sides added', () => {
    const local = { a: { x: 1 } } as Record<string, Record<string, number>>;
    const server = { a: { y: 2 } } as Record<string, Record<string, number>>;
    const merged = mergePreferences({} as Record<string, Record<string, number>>, local, server);
    expect(merged).toEqual({ a: { x: 1, y: 2 } });
  });

  it('takes the server value when the shapes differ', () => {
    const merged = mergePreferences(
      { field: { a: 1 } } as Record<string, unknown>,
      { field: { a: 2 } },
      { field: 'text' },
    );
    expect(merged).toEqual({ field: 'text' });

    const scalarBase = mergePreferences(
      { field: 1 } as Record<string, unknown>,
      { field: { a: 2 } },
      { field: { b: 3 } },
    );
    expect(scalarBase).toEqual({ field: { b: 3 } });
  });

  it('drops a key the server removed when this device left it alone', () => {
    const server = copy();
    delete (server as Record<string, unknown>).columns;
    const merged = mergePreferences(base, copy(), server);
    expect('columns' in merged).toBe(false);
  });
  describe('mutually exclusive grouping flags', () => {
    const grouping = (groupByStack: boolean, groupByDependency: boolean) => ({
      containers: { groupByStack, groupByDependency, other: 1 },
    });

    it('keeps the server choice when each side turned on a different one', () => {
      const merged = mergePreferences(
        grouping(false, false),
        grouping(true, false),
        grouping(false, true),
      );
      expect(merged.containers).toEqual({
        groupByStack: false,
        groupByDependency: true,
        other: 1,
      });
    });

    it('keeps the server choice when the server turned on stack', () => {
      const merged = mergePreferences(
        grouping(false, false),
        grouping(false, true),
        grouping(true, false),
      );
      expect(merged.containers.groupByStack).toBe(true);
      expect(merged.containers.groupByDependency).toBe(false);
    });

    it('turns dependency off when the server holds both flags on', () => {
      const merged = mergePreferences(
        grouping(false, false),
        grouping(false, true),
        grouping(true, true),
      );
      expect(merged.containers.groupByStack).toBe(true);
      expect(merged.containers.groupByDependency).toBe(false);
    });

    it('keeps dependency when the server has no containers section', () => {
      const merged = mergePreferences<Record<string, unknown>>({}, grouping(true, true), {});
      expect(merged.containers).toEqual({
        groupByStack: false,
        groupByDependency: true,
        other: 1,
      });
    });

    it('leaves a valid merge and unrelated documents alone', () => {
      const local = grouping(true, false);
      expect(mergePreferences(grouping(false, false), local, grouping(false, false))).toEqual(
        local,
      );
      expect(
        mergePreferences({ containers: 'x' }, { containers: 'y' }, { containers: 'x' }),
      ).toEqual({
        containers: 'y',
      });
    });
  });
});
