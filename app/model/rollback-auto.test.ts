import { ddEnvVars } from '../configuration/index.js';
import { resolveEffectiveRollbackAuto } from './rollback-auto.js';

afterEach(() => {
  delete ddEnvVars.DD_ROLLBACK_AUTO;
});

describe('resolveEffectiveRollbackAuto', () => {
  test.each([
    ['true', 'true', true],
    ['true', 'false', true],
    ['false', 'true', false],
    ['false', 'false', false],
    ['TRUE', undefined, true],
  ])('label %s wins over global default %s', (label, globalDefault, expected) => {
    if (globalDefault !== undefined) {
      ddEnvVars.DD_ROLLBACK_AUTO = globalDefault;
    }
    expect(resolveEffectiveRollbackAuto({ labels: { 'dd.rollback.auto': label } })).toBe(expected);
  });

  test.each([
    ['true', true],
    ['false', false],
    [undefined, false],
  ])('inherits global default %s when there is no label', (globalDefault, expected) => {
    if (globalDefault !== undefined) {
      ddEnvVars.DD_ROLLBACK_AUTO = globalDefault;
    }
    expect(resolveEffectiveRollbackAuto({ labels: {} })).toBe(expected);
    expect(resolveEffectiveRollbackAuto({})).toBe(expected);
  });
});
