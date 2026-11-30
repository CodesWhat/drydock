import { isGateOffLabel, parseGateMode, SECURITY_GATE_LABEL } from './security-gate-label.js';

describe('security-gate-label', () => {
  test('parseGateMode accepts on and off ignoring case and spaces', () => {
    expect(parseGateMode('on')).toBe('on');
    expect(parseGateMode(' OFF ')).toBe('off');
  });

  test.each([['maybe'], [''], [undefined], [null], [1]])('parseGateMode ignores %s', (value) => {
    expect(parseGateMode(value)).toBeUndefined();
  });

  test('isGateOffLabel matches only the gate label asking for off', () => {
    expect(isGateOffLabel(SECURITY_GATE_LABEL, 'off')).toBe(true);
    expect(isGateOffLabel(SECURITY_GATE_LABEL, ' Off')).toBe(true);
    expect(isGateOffLabel(SECURITY_GATE_LABEL, 'on')).toBe(false);
    expect(isGateOffLabel('dd.watch', 'off')).toBe(false);
  });
});
