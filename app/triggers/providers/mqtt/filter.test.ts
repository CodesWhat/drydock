import {
  filterContainer,
  filterContainerInclude,
  HASS_ATTRIBUTE_PRESET_VALUES,
  HASS_ATTRIBUTE_PRESETS,
} from './filter.js';

describe('filterContainer', () => {
  const container = {
    name: 'test',
    watcher: 'local',
    details: { ports: ['80/tcp'], volumes: ['/data'], env: [{ key: 'FOO', value: 'bar' }] },
    labels: { 'com.docker.compose.project': 'app' },
    security: {
      scan: {
        scanner: 'trivy',
        status: 'passed',
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
        vulnerabilities: [{ id: 'CVE-2024-0001', severity: 'HIGH' }],
      },
      sbom: {
        format: 'spdx',
        documents: [{ spdxVersion: 'SPDX-2.3', packages: ['large-payload'] }],
      },
      updateScan: {
        scanner: 'trivy',
        status: 'passed',
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
        vulnerabilities: [{ id: 'CVE-2024-0002', severity: 'LOW' }],
      },
      updateSbom: {
        format: 'cyclonedx',
        documents: [{ bomFormat: 'CycloneDX' }],
      },
    },
    image: { name: 'nginx', tag: { value: '1.25', semver: true } },
  };

  test('returns container unchanged (same reference) when excludePaths is empty', () => {
    const result = filterContainer(container, []);
    expect(result).toBe(container);
  });

  test('returns primitive input unchanged when exclusions are requested', () => {
    const result = filterContainer('container-as-string', ['security.sbom.documents']);
    expect(result).toBe('container-as-string');
  });

  test('strips single top-level field', () => {
    const result = filterContainer(container, ['details']);
    expect(result).not.toHaveProperty('details');
    expect(result).toHaveProperty('name', 'test');
  });

  test('strips nested field preserving siblings', () => {
    const result = filterContainer(container, ['security.sbom.documents']);
    expect(result.security.sbom).not.toHaveProperty('documents');
    expect(result.security.sbom).toHaveProperty('format', 'spdx');
    expect(result.security.scan.vulnerabilities).toHaveLength(1);
  });

  test('strips multiple paths simultaneously', () => {
    const result = filterContainer(container, [
      'security.sbom.documents',
      'security.scan.vulnerabilities',
      'details',
      'labels',
    ]);
    expect(result).not.toHaveProperty('details');
    expect(result).not.toHaveProperty('labels');
    expect(result.security.sbom).not.toHaveProperty('documents');
    expect(result.security.scan).not.toHaveProperty('vulnerabilities');
    expect(result.security.scan).toHaveProperty('status', 'passed');
  });

  test('handles non-existent paths gracefully', () => {
    const result = filterContainer(container, ['nonexistent.deep.path']);
    expect(result).toEqual(JSON.parse(JSON.stringify(container)));
  });

  test('handles undefined intermediate segments', () => {
    const shallow = { name: 'test', image: { name: 'nginx' } };
    const result = filterContainer(shallow, ['security.sbom.documents']);
    expect(result).toEqual({ name: 'test', image: { name: 'nginx' } });
  });

  test('skips delete when the final parent segment resolves to a primitive', () => {
    const shallow = { security: 'not-an-object' };
    const result = filterContainer(shallow, ['security.sbom']);
    expect(result).toEqual({ security: 'not-an-object' });
  });

  test('ignores proxy keys that do not provide property descriptors', () => {
    const source = {
      security: {
        sbom: {
          format: 'spdx',
          documents: [{ id: 'doc-1' }],
        },
      },
    };
    const proxy = new Proxy(source, {
      ownKeys(target) {
        return [...Reflect.ownKeys(target), 'ghost'];
      },
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'ghost') {
          return undefined;
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });

    const result = filterContainer(proxy, ['security.sbom.documents']);

    expect(result.security.sbom).toEqual({ format: 'spdx' });
  });

  test('returns early when a cloned ancestor path resolves to a non-object value', () => {
    let reads = 0;
    const containerWithFlakyGetter = Object.create(null, {
      security: {
        get: () => {
          reads += 1;
          if (reads === 1) {
            return { sbom: { format: 'spdx', documents: [{ id: 'doc-1' }] } };
          }
          return 'not-an-object';
        },
        enumerable: true,
        configurable: true,
      },
    }) as { security: unknown };

    const result = filterContainer(containerWithFlakyGetter, ['security.sbom.documents']);

    expect(result.security).toBe('not-an-object');
  });

  test('does not mutate the original container', () => {
    const original = JSON.parse(JSON.stringify(container));
    filterContainer(container, ['security.sbom.documents', 'details']);
    expect(container).toEqual(original);
  });

  test('resolves computed getters in output', () => {
    const withGetter = Object.create(null, {
      name: { value: 'test', enumerable: true },
      computed: { get: () => 'resolved-value', enumerable: true },
    });
    const result = filterContainer(withGetter, ['nonexistent']);
    expect(result).toHaveProperty('computed', 'resolved-value');
  });

  test('does not evaluate unrelated getters when filtering specific paths', () => {
    const withExpensiveGetter = Object.create(null, {
      security: {
        value: { sbom: { format: 'spdx', documents: [{ id: 'doc' }] } },
        enumerable: true,
      },
      expensive: {
        get: () => {
          throw new Error('unrelated getter should not be evaluated');
        },
        enumerable: true,
      },
    });

    let result:
      | {
          security: { sbom: { format: string; documents?: { id: string }[] } };
          expensive?: unknown;
        }
      | undefined;
    expect(() => {
      result = filterContainer(withExpensiveGetter, ['security.sbom.documents']);
    }).not.toThrow();
    expect(result?.security.sbom).not.toHaveProperty('documents');
    expect(result?.security.sbom).toHaveProperty('format', 'spdx');
    expect(Object.getOwnPropertyDescriptor(result, 'expensive')).toMatchObject({
      get: expect.any(Function),
    });
  });
});

describe('filterContainerInclude', () => {
  const flattenedContainer = {
    name: 'test',
    watcher: 'local',
    image_name: 'nginx',
    result_tag: '1.26',
    security_scan_status: 'passed',
    security_scan_vulnerabilities_0_id: 'CVE-2024-0001',
  };

  test('returns container unchanged (same reference) when includePaths is empty', () => {
    const result = filterContainerInclude(flattenedContainer, []);
    expect(result).toBe(flattenedContainer);
  });

  test('returns primitive input unchanged when includePaths are requested', () => {
    const result = filterContainerInclude('container-as-string', ['name']);
    expect(result).toBe('container-as-string');
  });

  test('keeps only included top-level keys', () => {
    const result = filterContainerInclude(flattenedContainer, ['name', 'image_name', 'result_tag']);
    expect(result).toEqual({
      name: 'test',
      image_name: 'nginx',
      result_tag: '1.26',
    });
  });

  test('ignores include keys that do not exist', () => {
    const result = filterContainerInclude(flattenedContainer, ['name', 'does_not_exist']);
    expect(result).toEqual({
      name: 'test',
    });
  });

  test('does not mutate the original container', () => {
    const original = JSON.parse(JSON.stringify(flattenedContainer));
    filterContainerInclude(flattenedContainer, ['name']);
    expect(flattenedContainer).toEqual(original);
  });

  test('preserves symbol keys while filtering string keys', () => {
    const secret = Symbol('secret');
    const flattenedWithSymbol = {
      ...flattenedContainer,
      [secret]: 'value',
    };

    const result = filterContainerInclude(flattenedWithSymbol, ['name']);
    expect(result).toEqual({
      name: 'test',
      [secret]: 'value',
    });
  });
});

describe('HASS_ATTRIBUTE_PRESETS', () => {
  test('full preset has empty exclude list', () => {
    expect(HASS_ATTRIBUTE_PRESETS.full).toEqual([]);
  });

  test('short preset contains expected paths', () => {
    expect(HASS_ATTRIBUTE_PRESETS.short).toContain('security.sbom.documents');
    expect(HASS_ATTRIBUTE_PRESETS.short).toContain('security.updateSbom.documents');
    expect(HASS_ATTRIBUTE_PRESETS.short).toContain('security.scan.vulnerabilities');
    expect(HASS_ATTRIBUTE_PRESETS.short).toContain('security.updateScan.vulnerabilities');
    expect(HASS_ATTRIBUTE_PRESETS.short).toContain('details');
    expect(HASS_ATTRIBUTE_PRESETS.short).toContain('labels');
  });

  test('preset values list matches preset keys', () => {
    expect(HASS_ATTRIBUTE_PRESET_VALUES).toEqual(
      expect.arrayContaining(Object.keys(HASS_ATTRIBUTE_PRESETS)),
    );
    expect(Object.keys(HASS_ATTRIBUTE_PRESETS)).toEqual(
      expect.arrayContaining(HASS_ATTRIBUTE_PRESET_VALUES),
    );
  });
});

describe('filterContainer path traversal', () => {
  test('returns null and undefined roots unchanged', () => {
    expect(filterContainer(null, ['a'])).toBeNull();
    expect(filterContainer(undefined, ['a'])).toBeUndefined();
    expect(filterContainerInclude(null, ['a'])).toBeNull();
  });

  test('a null intermediate or leaf parent is left alone', () => {
    expect(filterContainer({ a: null }, ['a.b.c'])).toEqual({ a: null });
    expect(filterContainer({ a: null }, ['a.b'])).toEqual({ a: null });
    expect(filterContainer({ a: { b: null } }, ['a.b.c.d'])).toEqual({ a: { b: null } });
  });

  test('a missing parent is left alone', () => {
    expect(filterContainer({ keep: 1 }, ['x.y'])).toEqual({ keep: 1 });
    expect(filterContainer({ keep: 1 }, ['x.y.z.w'])).toEqual({ keep: 1 });
  });

  test('a primitive parent is never deleted from, even for non-configurable keys', () => {
    expect(filterContainer({ a: 'abc' }, ['a.length'])).toEqual({ a: 'abc' });
    expect(filterContainer({ a: 'abc' }, ['a.0'])).toEqual({ a: 'abc' });
  });

  test('a path never walks from a primitive into its prototype', () => {
    const marker = '__filterTestMarker';
    Object.defineProperty(Number.prototype, marker, {
      value: 1,
      configurable: true,
      writable: true,
    });
    try {
      filterContainer({ a: 5 }, [`a.__proto__.${marker}`]);
      expect(Object.getOwnPropertyDescriptor(Number.prototype, marker)).toBeDefined();
    } finally {
      delete (Number.prototype as unknown as Record<string, unknown>)[marker];
    }
  });

  test('deep paths clone every ancestor and leave the source and unrelated branches alone', () => {
    const untouched = { keep: true };
    const source = {
      a: { b: { c: { d: 1, e: 2 }, sibling: untouched }, other: untouched },
      z: untouched,
    };

    const result = filterContainer(source, ['a.b.c.d']);

    expect(result).toEqual({
      a: { b: { c: { e: 2 }, sibling: { keep: true } }, other: { keep: true } },
      z: { keep: true },
    });
    expect(source.a.b.c).toEqual({ d: 1, e: 2 });
    expect(result.a).not.toBe(source.a);
    expect(result.a.b).not.toBe(source.a.b);
    expect(result.a.b.c).not.toBe(source.a.b.c);
    expect(result.a.b.sibling).toBe(untouched);
    expect(result.a.other).toBe(untouched);
    expect(result.z).toBe(untouched);
  });

  test('a later path under an already removed parent is skipped', () => {
    const source = { a: { b: { c: { d: 1, e: 2 } } }, keep: 1 };

    const result = filterContainer(source, ['a.b', 'a.b.c.d']);

    expect(result).toEqual({ a: {}, keep: 1 });
    expect(source.a.b.c).toEqual({ d: 1, e: 2 });
  });

  test('accessor properties can be excluded from the clone', () => {
    const withGetter = Object.create(null, {
      name: { value: 'test', enumerable: true },
      computed: { get: () => 'resolved', enumerable: true },
    });

    const result = filterContainer(withGetter, ['computed']);
    expect(Object.keys(result)).toEqual(['name']);

    const included = filterContainerInclude(withGetter, ['name']);
    expect(Object.keys(included)).toEqual(['name']);
  });
});

describe('filterContainer prototype-unsafe paths', () => {
  test.each([
    '__proto__.toString',
    'a.__proto__.toString',
    'constructor.prototype.toString',
    'a.prototype.x',
  ])('the path %s changes nothing', (path) => {
    const originalToString = Object.prototype.toString;
    const source = { a: { x: 1 }, keep: 2 };

    const result = filterContainer(source, [path]);

    expect(Object.prototype.toString).toBe(originalToString);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(result.toString).toBe(originalToString);
    expect(result).toEqual({ a: { x: 1 }, keep: 2 });
    expect(Object.getPrototypeOf(result.a)).toBe(Object.prototype);
  });

  test('safe paths in the same list are still applied', () => {
    const result = filterContainer({ a: { x: 1, y: 2 }, keep: 2 }, ['__proto__.toString', 'a.x']);
    expect(result).toEqual({ a: { y: 2 }, keep: 2 });
  });

  test('an own __proto__ key is excluded without touching the clone prototype', () => {
    const source = JSON.parse('{"__proto__": {"toString": "own", "y": 1}, "keep": 1}');
    const result = filterContainer(source, ['__proto__.toString']);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toEqual({ y: 1 });
    // The source is never mutated.
    expect(Object.getOwnPropertyDescriptor(source, '__proto__')?.value).toEqual({
      toString: 'own',
      y: 1,
    });
  });

  test('an own top-level __proto__ key can be excluded', () => {
    const source = JSON.parse('{"__proto__": {"a": 1}, "keep": 1}');
    const result = filterContainer(source, ['__proto__']);
    expect(Object.hasOwn(result, '__proto__')).toBe(false);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(result).toEqual({ keep: 1 });
  });

  test.each(['constructor', 'prototype', '__proto__'])(
    'an own label named %s is excluded',
    (name) => {
      const labels = JSON.parse(`{"${name}": "x", "keep": "y"}`);
      const result = filterContainer({ labels, id: 1 }, [`labels.${name}`]);
      expect(Object.hasOwn(result.labels, name)).toBe(false);
      expect(result.labels.keep).toBe('y');
      expect(Object.getPrototypeOf(result.labels)).toBe(Object.prototype);
      // The source labels are untouched.
      expect(Object.hasOwn(labels, name)).toBe(true);
    },
  );

  test('an own nested constructor object is traversed and cleaned', () => {
    const source = { constructor: { prototype: { x: 1, y: 2 } }, keep: 1 };
    const result = filterContainer(source, ['constructor.prototype.x']);
    expect(result.constructor).toEqual({ prototype: { y: 2 } });
    expect(source.constructor).toEqual({ prototype: { x: 1, y: 2 } });
  });

  test('a path through an inherited property is a no-op', () => {
    const inherited = Object.create({ shared: { x: 1 } });
    inherited.own = 1;
    const result = filterContainer({ child: inherited }, ['child.shared.x']);
    expect((Object.getPrototypeOf(result.child) as any).shared).toEqual({ x: 1 });
    expect(result.child.own).toBe(1);
  });

  test('an inherited leaf property is not deleted from the prototype', () => {
    const proto = { shared: 1 };
    const inherited = Object.create(proto);
    const result = filterContainer({ child: inherited }, ['child.shared']);
    expect(proto.shared).toBe(1);
    expect(result.child.shared).toBe(1);
  });

  test.each([
    '__proto__.polluted',
    'constructor.prototype.polluted',
    'a.constructor.prototype.polluted',
    'a.__proto__.polluted',
    'constructor.polluted',
  ])('excluding %s never reads or mutates Object.prototype', (path) => {
    const before = Object.getOwnPropertyNames(Object.prototype).sort();
    Object.defineProperty(Object.prototype, 'polluted', {
      value: 1,
      configurable: true,
      writable: true,
    });
    try {
      const result = filterContainer({ a: { x: 1 }, keep: 2 }, [path]);
      expect((Object.prototype as any).polluted).toBe(1);
      expect(result).toEqual({ a: { x: 1 }, keep: 2 });
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    } finally {
      delete (Object.prototype as any).polluted;
    }
    expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(before);
    expect(typeof Object.prototype.constructor).toBe('function');
  });

  test('include filtering only ever looks at own top-level keys', () => {
    const originalToString = Object.prototype.toString;
    const result = filterContainerInclude({ a: 1, b: 2 }, ['__proto__', 'constructor', 'a']);
    expect(result).toEqual({ a: 1 });
    expect(Object.prototype.toString).toBe(originalToString);
  });
});
