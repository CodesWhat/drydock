import { getActiveUpgradeStop, isWithinUpgradeStop, parseUpgradeStops } from './upgrade-stops.js';

const running = (...segments: string[]) => ({ segments, flavor: '' });

describe('parseUpgradeStops entry validation', () => {
  test.each(['x27', 'abc27', '27x', '27.', '.27'])('reports %s as invalid', (entry) => {
    expect(parseUpgradeStops(entry)).toEqual({ stops: [], invalid: [entry] });
  });

  test('strips an upper or lower case v prefix', () => {
    expect(parseUpgradeStops('V27,v28').stops).toEqual([['27'], ['28']]);
  });

  test('keeps a stop with a trailing zero segment distinct from the shorter stop', () => {
    expect(parseUpgradeStops('1.0,1').stops).toEqual([['1'], ['1', '0']]);
  });
});

describe('parseUpgradeStops de-duplication', () => {
  test('collapses adjacent duplicates after sorting', () => {
    expect(parseUpgradeStops('28,27,28,27').stops).toEqual([['27'], ['28']]);
  });

  test('keeps a single stop and a list without duplicates intact', () => {
    expect(parseUpgradeStops('27').stops).toEqual([['27']]);
    expect(parseUpgradeStops('27,28,29').stops).toEqual([['27'], ['28'], ['29']]);
  });

  test('treats leading zeros as the same stop', () => {
    expect(parseUpgradeStops('007,7').stops).toEqual([['007']]);
  });
});

describe('getActiveUpgradeStop segment comparison', () => {
  test('treats leading zeros as equal to the plain number', () => {
    expect(getActiveUpgradeStop([['7']], running('007'))).toBeUndefined();
    expect(getActiveUpgradeStop([['007']], running('7'))).toBeUndefined();
    expect(getActiveUpgradeStop([['0']], running('000'))).toBeUndefined();
    expect(getActiveUpgradeStop([['1']], running('000'))).toEqual(['1']);
  });

  test('orders a zero segment below a non-zero one', () => {
    expect(getActiveUpgradeStop([['1']], running('0'))).toEqual(['1']);
    expect(getActiveUpgradeStop([['0']], running('1'))).toBeUndefined();
  });

  test('counts a missing running segment as zero', () => {
    expect(getActiveUpgradeStop([['13', '0', '1']], running('13'))).toEqual(['13', '0', '1']);
    expect(getActiveUpgradeStop([['13', '0', '0']], running('13'))).toBeUndefined();
  });
});

describe('isWithinUpgradeStop', () => {
  test('accepts a candidate at the stop depth and rejects one beyond it', () => {
    expect(isWithinUpgradeStop(['27'], '27.9.9')).toBe(true);
    expect(isWithinUpgradeStop(['27'], '28.0.0')).toBe(false);
    expect(isWithinUpgradeStop(['13', '8', '8'], '13.8.9')).toBe(false);
    expect(isWithinUpgradeStop(['13', '8', '8'], '13.8.8')).toBe(true);
  });
});
