import { getGpuLimits } from './limits.js';

describe('getGpuLimits', () => {
  test('starts NVIDIA at 95% memory and 84 C, with no usage limit', () => {
    expect(getGpuLimits({ forSeconds: 300 }, 'NVIDIA')).toEqual({
      utilization: null,
      memory: 95,
      temperature: 84,
    });
  });

  test('sets no AMD temperature limit by default', () => {
    expect(getGpuLimits({ forSeconds: 300 }, 'AMD')).toEqual({
      utilization: null,
      memory: 95,
      temperature: null,
    });
  });

  test('takes configured values, and 0 as off', () => {
    expect(
      getGpuLimits({ utilization: 90, memory: 0, temperature: 100, forSeconds: 300 }, 'AMD'),
    ).toEqual({ utilization: 90, memory: null, temperature: 100 });
    expect(getGpuLimits({ temperature: 0, forSeconds: 300 }, 'NVIDIA').temperature).toBeNull();
  });
});
