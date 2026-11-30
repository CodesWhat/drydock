function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Structural equality for JSON-shaped values. Unlike comparing stringified
 * values it ignores object key order, which a merge can change without any
 * value differing.
 */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameValue(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    // A key holding undefined is the same as a missing one, as it is once the
    // document has been through JSON.
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((key) => sameValue(a[key], b[key]));
  }
  return false;
}

/**
 * Three-way merge by field. Objects are merged key by key all the way down, so
 * two devices that changed different fields of the same section both keep
 * their edit. A value edited only here keeps the local value, a value edited
 * only on the server keeps the server value, and a value both sides changed to
 * different things takes the server value. Arrays and other non-object values
 * are one unit, never merged element by element. A key one side added or
 * removed counts as an edit of that key.
 *
 * `base` is the server document this device last saw (the common ancestor).
 */
function mergeValue(base: unknown, local: unknown, server: unknown): unknown {
  if (sameValue(local, base) || sameValue(local, server)) {
    return server;
  }
  if (sameValue(server, base)) {
    return local;
  }
  if (
    isPlainObject(local) &&
    isPlainObject(server) &&
    (base === undefined || isPlainObject(base))
  ) {
    const baseRecord = base ?? {};
    const merged: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(server), ...Object.keys(local)])) {
      const value = mergeValue(baseRecord[key], local[key], server[key]);
      if (value !== undefined) {
        merged[key] = value;
      }
    }
    return merged;
  }
  return server;
}

/**
 * Field-level three-way merge of a preferences document after a stale write.
 * Without a base (an edit made before hydration finished, or after it failed)
 * nothing can be attributed to either side, and the pending local edit is the
 * one thing known to be wanted, so the local document wins.
 */
export function mergePreferences<T extends object>(base: T | undefined, local: T, server: T): T {
  if (!base) {
    return local;
  }
  return enforceExclusiveGrouping(mergeValue(base, local, server), server) as T;
}

/**
 * The container list is grouped by stack or by dependency, never both: the
 * view's setters clear one when the other turns on. Merging each flag on its
 * own can leave both on when two devices each turned on a different one, so
 * after a merge only one survives. The server's choice wins, as it does for any
 * other field both sides changed.
 */
function enforceExclusiveGrouping(merged: unknown, server: object): unknown {
  if (!isPlainObject(merged) || !isPlainObject(merged.containers)) {
    return merged;
  }
  const { containers } = merged;
  if (containers.groupByStack !== true || containers.groupByDependency !== true) {
    return merged;
  }
  const serverContainers = (server as { containers?: unknown }).containers;
  const serverKeepsStack =
    isPlainObject(serverContainers) && serverContainers.groupByStack === true;
  return {
    ...merged,
    containers: {
      ...containers,
      groupByStack: serverKeepsStack,
      groupByDependency: !serverKeepsStack,
    },
  };
}
