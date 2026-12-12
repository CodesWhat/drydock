export type HassAttributePreset = 'full' | 'short';

export const HASS_ATTRIBUTE_PRESET_VALUES: HassAttributePreset[] = ['full', 'short'];

export const HASS_ATTRIBUTE_PRESETS: Record<HassAttributePreset, string[]> = {
  full: [],
  short: [
    'security.sbom.documents',
    'security.updateSbom.documents',
    'security.scan.vulnerabilities',
    'security.updateScan.vulnerabilities',
    'details',
    'labels',
  ],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object';
}

/**
 * Clone one object level while preserving prototype.
 * Data properties are copied by reference; nested values are not traversed.
 */
function cloneObjectShallow<T extends object>(value: T): T {
  const clone = Object.create(Object.getPrototypeOf(value));
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) {
      continue;
    }
    if ('value' in descriptor) {
      Object.defineProperty(clone, key, {
        value: descriptor.value,
        enumerable: descriptor.enumerable,
        writable: true,
        configurable: true,
      });
      continue;
    }
    Object.defineProperty(clone, key, {
      get: descriptor.get,
      set: descriptor.set,
      enumerable: descriptor.enumerable,
      configurable: true,
    });
  }
  return clone as T;
}

/**
 * Delete an own property from an object by dot-path (e.g. "security.sbom.documents").
 * Only own properties are followed or deleted, so a segment such as `constructor`
 * or `__proto__` removes a data key of that name and never reaches the prototype chain.
 */
function deleteBySegments(obj: Record<string, unknown>, segments: string[]): void {
  let current: unknown = obj;
  for (let i = 0; i < segments.length - 1; i++) {
    if (!isRecord(current) || !Object.hasOwn(current, segments[i])) {
      return;
    }
    current = current[segments[i]];
  }
  const leaf = segments[segments.length - 1];
  if (isRecord(current) && Object.hasOwn(current, leaf)) {
    delete current[leaf];
  }
}

/**
 * Clone only the ancestor branches needed to safely delete a specific path.
 * Unrelated nested fields keep original references (no full deep clone).
 */
function clonePathAncestors(
  sourceRoot: Record<string, unknown>,
  cloneRoot: Record<string, unknown>,
  segments: string[],
): void {
  let sourceCurrent: unknown = sourceRoot;
  let cloneCurrent: unknown = cloneRoot;

  for (let i = 0; i < segments.length - 1; i++) {
    if (!isRecord(sourceCurrent) || !isRecord(cloneCurrent)) {
      return;
    }

    const key = segments[i];
    if (!Object.hasOwn(sourceCurrent, key) || !Object.hasOwn(cloneCurrent, key)) {
      return;
    }
    const sourceChild = sourceCurrent[key];
    if (!isRecord(sourceChild)) {
      return;
    }

    // defineProperty, not assignment: assigning to an own `__proto__` key would
    // hit the Object.prototype setter and swap the clone's prototype instead.
    if (cloneCurrent[key] === sourceChild) {
      Object.defineProperty(cloneCurrent, key, { value: cloneObjectShallow(sourceChild) });
    }

    sourceCurrent = sourceChild;
    cloneCurrent = cloneCurrent[key];
  }
}

/**
 * Filter a container object by removing properties at the given dot-paths.
 * Returns the original container when excludePaths is empty (zero overhead).
 * Clones only path ancestors that are needed for deletions.
 */
export function filterContainer<T>(container: T, excludePaths: string[]): T {
  if (excludePaths.length === 0) {
    return container;
  }
  if (!isRecord(container)) {
    return container;
  }

  const sourceRoot = container as Record<string, unknown>;
  const clone = cloneObjectShallow(sourceRoot);

  for (const path of excludePaths) {
    const segments = path.split('.');
    clonePathAncestors(sourceRoot, clone, segments);
    deleteBySegments(clone, segments);
  }

  return clone as T;
}

/**
 * Filter a flat container object by keeping only the given top-level keys.
 * Returns the original container when includePaths is empty (zero overhead).
 */
export function filterContainerInclude<T>(container: T, includePaths: string[]): T {
  if (includePaths.length === 0) {
    return container;
  }
  if (!isRecord(container)) {
    return container;
  }

  const sourceRoot = container as Record<string, unknown>;
  const clone = cloneObjectShallow(sourceRoot);
  const includeSet = new Set(includePaths);

  for (const key of Reflect.ownKeys(sourceRoot)) {
    if (typeof key !== 'string') {
      continue;
    }
    if (!includeSet.has(key)) {
      delete clone[key];
    }
  }

  return clone as T;
}
