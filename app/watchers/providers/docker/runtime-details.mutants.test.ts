import { describe, expect, test } from 'vitest';

import {
  areRuntimeDetailsEqual,
  formatContainerEnv,
  getRuntimeDetailsFromContainerSummary,
  getRuntimeDetailsFromInspect,
  mergeRuntimeDetails,
  normalizeRuntimeDetails,
} from './runtime-details.js';

function details(overrides: Record<string, unknown> = {}) {
  return { ports: [] as string[], volumes: [] as string[], env: [] as any[], ...overrides };
}

describe('runtime details mutation pins', () => {
  describe('normalizeRuntimeDetails', () => {
    test('trims every port and volume entry and trims env keys', () => {
      const normalized = normalizeRuntimeDetails({
        ports: ['  8080->80/tcp  '],
        volumes: ['\t/data:/app\n'],
        env: [{ key: '  KEY  ', value: ' keep padding ' }],
      });

      expect(normalized.ports).toEqual(['8080->80/tcp']);
      expect(normalized.volumes).toEqual(['/data:/app']);
      expect(normalized.env).toEqual([{ key: 'KEY', value: ' keep padding ' }]);
    });

    test('dedupes entries that only differ by padding', () => {
      const normalized = normalizeRuntimeDetails({
        ports: ['80/tcp', ' 80/tcp '],
        volumes: [],
        env: [],
      });

      expect(normalized.ports).toEqual(['80/tcp']);
    });

    test('has no startedAt property at all when none is provided', () => {
      const normalized = normalizeRuntimeDetails({ ports: [], volumes: [], env: [] });

      expect(Object.keys(normalized)).toEqual(['ports', 'volumes', 'env']);
    });

    test('ignores list fields that are not arrays', () => {
      const normalized = normalizeRuntimeDetails({
        ports: '80/tcp',
        volumes: { a: 1 },
        env: 'A=1',
      });

      expect(normalized).toStrictEqual({ ports: [], volumes: [], env: [] });
    });

    test('returns empty details for null and primitives', () => {
      expect(normalizeRuntimeDetails(null)).toStrictEqual({ ports: [], volumes: [], env: [] });
      expect(normalizeRuntimeDetails('text')).toStrictEqual({ ports: [], volumes: [], env: [] });
    });
  });

  describe('areRuntimeDetailsEqual', () => {
    test('differs when only the volume count differs and the longer list is on the right', () => {
      expect(areRuntimeDetailsEqual(details(), details({ volumes: ['/a:/b'] }))).toBe(false);
      expect(areRuntimeDetailsEqual(details({ volumes: ['/a:/b'] }), details())).toBe(false);
    });

    test('differs when only the env count differs and the longer list is on the right', () => {
      expect(areRuntimeDetailsEqual(details(), details({ env: [{ key: 'A', value: '1' }] }))).toBe(
        false,
      );
      expect(areRuntimeDetailsEqual(details({ env: [{ key: 'A', value: '1' }] }), details())).toBe(
        false,
      );
    });

    test('differs when same-length port lists hold different entries', () => {
      expect(
        areRuntimeDetailsEqual(details({ ports: ['80/tcp'] }), details({ ports: ['81/tcp'] })),
      ).toBe(false);
    });

    test('differs when only a later port entry changes', () => {
      expect(
        areRuntimeDetailsEqual(
          details({ ports: ['80/tcp', '81/tcp'] }),
          details({ ports: ['80/tcp', '82/tcp'] }),
        ),
      ).toBe(false);
    });

    test('differs when same-length volume lists hold different entries', () => {
      expect(
        areRuntimeDetailsEqual(details({ volumes: ['/a:/x'] }), details({ volumes: ['/b:/x'] })),
      ).toBe(false);
    });

    test('differs when only the env key changes and the value stays the same', () => {
      expect(
        areRuntimeDetailsEqual(
          details({ env: [{ key: 'ONE', value: 'same' }] }),
          details({ env: [{ key: 'TWO', value: 'same' }] }),
        ),
      ).toBe(false);
    });

    test('differs when only the env value changes and the key stays the same', () => {
      expect(
        areRuntimeDetailsEqual(
          details({ env: [{ key: 'MODE', value: 'a' }] }),
          details({ env: [{ key: 'MODE', value: 'b' }] }),
        ),
      ).toBe(false);
    });

    test('treats undefined details on both sides as equal and one-sided as different', () => {
      expect(areRuntimeDetailsEqual(undefined, undefined)).toBe(true);
      expect(areRuntimeDetailsEqual(undefined, details({ ports: ['80/tcp'] }))).toBe(false);
    });
  });

  describe('getRuntimeDetailsFromInspect', () => {
    test('returns empty details for null and undefined inspect payloads', () => {
      expect(getRuntimeDetailsFromInspect(null)).toStrictEqual({
        ports: [],
        volumes: [],
        env: [],
      });
      expect(getRuntimeDetailsFromInspect(undefined)).toStrictEqual({
        ports: [],
        volumes: [],
        env: [],
      });
    });

    test('has no startedAt property when the container never started', () => {
      const extracted = getRuntimeDetailsFromInspect({
        State: { StartedAt: '0001-01-01T00:00:00Z' },
      });

      expect(Object.keys(extracted)).toEqual(['ports', 'volumes', 'env']);
    });

    test('includes startedAt as a property when the container started', () => {
      const extracted = getRuntimeDetailsFromInspect({
        State: { StartedAt: '2026-01-02T03:04:05Z' },
      });

      expect(Object.keys(extracted)).toEqual(['ports', 'volumes', 'env', 'startedAt']);
    });

    test('ignores non-object port maps instead of enumerating them', () => {
      expect(getRuntimeDetailsFromInspect({ NetworkSettings: { Ports: 'abc' } }).ports).toEqual([]);
      expect(getRuntimeDetailsFromInspect({ NetworkSettings: { Ports: 42 } }).ports).toEqual([]);
      expect(getRuntimeDetailsFromInspect({ NetworkSettings: { Ports: null } }).ports).toEqual([]);
    });

    test('drops a host ip that is not a string and a missing host ip', () => {
      const extracted = getRuntimeDetailsFromInspect({
        NetworkSettings: {
          Ports: {
            '80/tcp': [{ HostIp: 7, HostPort: '8080' }],
            '81/tcp': [{ HostPort: '8081' }],
            '82/tcp': [{ HostIp: null, HostPort: 8082 }],
          },
        },
      });

      expect(extracted.ports).toEqual(['8080->80/tcp', '8081->81/tcp', '8082->82/tcp']);
    });

    test('falls back to the bare container port when a binding has no host port', () => {
      const extracted = getRuntimeDetailsFromInspect({
        NetworkSettings: { Ports: { '80/tcp': [{ HostIp: '10.0.0.1' }] } },
      });

      expect(extracted.ports).toEqual(['80/tcp']);
    });

    test('drops a mount with neither a source nor a destination even when read-only', () => {
      const extracted = getRuntimeDetailsFromInspect({
        Mounts: [
          { Source: '', Destination: '', RW: false },
          { Name: ' ', Source: ' ', Destination: ' ', RW: false },
          { Source: '/data', Destination: '/app', RW: false },
        ],
      });

      expect(extracted.volumes).toEqual(['/data:/app:ro']);
    });

    test('keeps read-write and unspecified mounts without the ro suffix', () => {
      const extracted = getRuntimeDetailsFromInspect({
        Mounts: [
          { Source: '/a', Destination: '/x', RW: true },
          { Source: '/b', Destination: '/y' },
        ],
      });

      expect(extracted.volumes).toEqual(['/a:/x', '/b:/y']);
    });

    test('keeps the raw env values so the store layer decides what to redact', () => {
      const extracted = getRuntimeDetailsFromInspect({
        Config: { Env: ['MODE=prod', 'EMPTY='] },
      });

      expect(extracted.env).toEqual([
        { key: 'MODE', value: 'prod' },
        { key: 'EMPTY', value: '' },
      ]);
    });
  });

  describe('formatContainerEnv', () => {
    test('skips an entry that starts with the separator', () => {
      expect(formatContainerEnv(['=orphan', 'KEY=value'])).toEqual([
        { key: 'KEY', value: 'value' },
      ]);
    });

    test('splits on the first separator only and trims the key but not the value', () => {
      expect(formatContainerEnv([' KEY =a=b ', ' BARE '])).toEqual([
        { key: 'KEY', value: 'a=b ' },
        { key: 'BARE', value: '' },
      ]);
    });

    test('skips a bare entry that is only a separator', () => {
      expect(formatContainerEnv(['=', ' = '])).toEqual([]);
    });

    test('skips blank keys', () => {
      expect(formatContainerEnv(['  =x', '   '])).toEqual([]);
    });
  });

  describe('getRuntimeDetailsFromContainerSummary', () => {
    test('returns empty details for null input', () => {
      expect(getRuntimeDetailsFromContainerSummary(null)).toStrictEqual({
        ports: [],
        volumes: [],
        env: [],
      });
    });
  });

  describe('mergeRuntimeDetails', () => {
    const fallback = {
      ports: ['9000/tcp'],
      volumes: ['/fallback:/data'],
      env: [{ key: 'FALLBACK', value: '1' }],
    };

    test('falls back per field when the preferred list is empty', () => {
      expect(mergeRuntimeDetails(details({ volumes: ['/own:/data'] }), fallback)).toStrictEqual({
        ports: ['9000/tcp'],
        volumes: ['/own:/data'],
        env: [{ key: 'FALLBACK', value: '1' }],
      });
      expect(mergeRuntimeDetails(details({ ports: ['80/tcp'] }), fallback)).toStrictEqual({
        ports: ['80/tcp'],
        volumes: ['/fallback:/data'],
        env: [{ key: 'FALLBACK', value: '1' }],
      });
      expect(
        mergeRuntimeDetails(details({ env: [{ key: 'OWN', value: '2' }] }), fallback),
      ).toStrictEqual({
        ports: ['9000/tcp'],
        volumes: ['/fallback:/data'],
        env: [{ key: 'OWN', value: '2' }],
      });
    });

    test('keeps an empty preferred list when the fallback is empty too', () => {
      expect(mergeRuntimeDetails(details(), details())).toStrictEqual({
        ports: [],
        volumes: [],
        env: [],
      });
    });

    test('has no startedAt property when neither side has one', () => {
      const merged = mergeRuntimeDetails(details(), details());

      expect(Object.keys(merged)).toEqual(['ports', 'volumes', 'env']);
    });

    test('has a startedAt property when only the fallback has one', () => {
      const merged = mergeRuntimeDetails(details(), details({ startedAt: '2026-01-02T03:04:05Z' }));

      expect(Object.keys(merged)).toEqual(['ports', 'volumes', 'env', 'startedAt']);
    });
  });
});
