import { buildSparklinePoints } from '@/utils/stats-sparkline';

describe('buildSparklinePoints mutants', () => {
  it('scales values relative to the minimum, not to zero', () => {
    expect(buildSparklinePoints([10, 20, 30], 100, 50)).toBe('0,50 50,25 100,0');
  });

  it('offsets the baseline when every value is above zero', () => {
    expect(buildSparklinePoints([100, 110, 105], 20, 10)).toBe('0,10 10,0 20,5');
  });

  it('returns an empty string for no values', () => {
    expect(buildSparklinePoints([], 100, 50)).toBe('');
  });
});
