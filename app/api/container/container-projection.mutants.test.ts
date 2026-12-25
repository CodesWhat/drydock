import { afterEach, describe, expect, test } from 'vitest';
import { setKevCatalog } from '../../security/kev-catalog.js';
import {
  createProjectionView,
  projectScanWithKev,
  stripContainerDetailOnlySecurityFields,
} from './container-projection.js';

describe('createProjectionView property descriptors', () => {
  test('keeps a read-only property read-only when its value is unchanged', () => {
    const target = Object.defineProperty({}, 'pinned', {
      value: 'same',
      writable: false,
      configurable: true,
      enumerable: true,
    });
    const view = createProjectionView(target, [['pinned', 'same']]);

    expect(Object.getOwnPropertyDescriptor(view, 'pinned')?.writable).toBe(false);
  });

  test('describes a frozen property that holds NaN', () => {
    const view = createProjectionView(Object.freeze({ score: Number.NaN }), [
      ['score', Number.NaN],
    ]);

    expect(Object.getOwnPropertyDescriptor(view, 'score')).toEqual({
      value: Number.NaN,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  });
});

describe('KEV flags on a projected scan', () => {
  afterEach(() => {
    setKevCatalog(undefined);
  });

  test('returns the scan itself when no catalog is loaded', () => {
    const scan = { vulnerabilities: [{ id: 'CVE-2026-0001' }] };

    expect(projectScanWithKev(scan)).toBe(scan);
  });

  test('counts zero for a scan that has no findings list', () => {
    setKevCatalog(['CVE-2026-0001']);

    expect(projectScanWithKev({} as { vulnerabilities?: [] })).toEqual({ kevCount: 0 });
  });

  test('counts zero and empties the list when stripping a scan that has no findings list', () => {
    setKevCatalog(['CVE-2026-0001']);

    const projected = stripContainerDetailOnlySecurityFields({
      security: { scan: { status: 'error' } } as never,
    });

    expect(projected.security?.scan).toEqual({
      status: 'error',
      kevCount: 0,
      vulnerabilities: [],
    });
  });
});
