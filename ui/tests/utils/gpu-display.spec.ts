import { formatGpuMemory, gpuHostLabel, gpuMemoryPercent } from '@/utils/gpu-display';

describe('GPU display', () => {
  it('distinguishes local, agent and agent watcher labels', () => {
    expect(gpuHostLabel({ watcher: 'local', agent: null })).toBe('local');
    expect(gpuHostLabel({ watcher: 'local', agent: 'nas' })).toBe('nas');
    expect(gpuHostLabel({ watcher: 'media', agent: 'nas' })).toBe('nas/media');
  });

  it('preserves missing readings and genuine zero usage', () => {
    expect(gpuMemoryPercent(null, 16)).toBeNull();
    expect(gpuMemoryPercent(2, null)).toBeNull();
    expect(gpuMemoryPercent(2, 0)).toBeNull();
    expect(gpuMemoryPercent(0, 16)).toBe(0);
    expect(gpuMemoryPercent(3, 16)).toBe(18.75);
    expect(formatGpuMemory(3.125 * 1024 ** 3, 'en')).toBe('3.1 GiB');
  });
});
