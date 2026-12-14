import { getNamedVolume } from '@/utils/volume-binding';

describe('getNamedVolume', () => {
  it.each([
    ['data:/var/lib/data', 'data'],
    ['data:/var/lib/data:ro', 'data'],
    ['my_vol.1-a:/app:rw', 'my_vol.1-a'],
  ])('returns the volume name of %s', (binding, name) => {
    expect(getNamedVolume(binding)).toBe(name);
  });

  it.each([
    ['/host/path:/container/path'],
    ['./relative:/app'],
    ['-bad:/app'],
    ['data'],
    ['data:relative'],
    ['data:/app:bogus'],
    [''],
  ])('returns undefined for %s', (binding) => {
    expect(getNamedVolume(binding)).toBeUndefined();
  });
});
