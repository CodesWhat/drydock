import { PreferencesRevisionConflictError } from '@/services/preferences';

describe('preferences service mutant guards', () => {
  it('names the revision conflict error', () => {
    const error = new PreferencesRevisionConflictError();

    expect(error.name).toBe('PreferencesRevisionConflictError');
    expect(error.message).toBe('PREFERENCES_REVISION_STALE');
  });
});
