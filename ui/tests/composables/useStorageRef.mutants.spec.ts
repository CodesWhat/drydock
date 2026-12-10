import { useStorageRef } from '@/composables/useStorageRef';

describe('useStorageRef mutants', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('keeps an object default when nothing is stored', () => {
    const state = useStorageRef<Record<string, number>>('mut-obj', { a: 1 });

    expect(state.value).toEqual({ a: 1 });
  });

  it('keeps the default when nothing is stored even if the validator accepts null', () => {
    const state = useStorageRef<string | null>(
      'mut-validated',
      'fallback',
      (v): v is string | null => v === null || typeof v === 'string',
    );

    expect(state.value).toBe('fallback');
  });
});
