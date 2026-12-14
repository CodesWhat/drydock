/**
 * Mutation-testing pins for the auto-heal policy resolver: the invalid-label warning dedup key
 * has to tell containers apart, and an unnamed container is not the same as a container with an
 * empty name.
 */
import { setWarnLogger } from '../log/warn.js';
import { BUILT_IN_AUTOHEAL_DEFAULTS, resolveAutohealPolicy } from './policy.js';

const warn = vi.fn();
let counter = 0;
// The warning dedup set is process-wide, so every test uses its own label value.
const nextValue = () => `bad-value-${++counter}`;

beforeEach(() => {
  warn.mockReset();
  setWarnLogger({ warn });
});

describe('invalid label warning dedup key', () => {
  test('two containers with the same bad value each get their own warning', () => {
    const labels = { 'dd.autoheal.delay': nextValue() };
    resolveAutohealPolicy(labels, BUILT_IN_AUTOHEAL_DEFAULTS, { containerName: 'web' });
    resolveAutohealPolicy(labels, BUILT_IN_AUTOHEAL_DEFAULTS, { containerName: 'db' });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toContain('Container web:');
    expect(warn.mock.calls[1][0]).toContain('Container db:');
  });

  test('an unnamed container and one named with an empty string share a key', () => {
    const labels = { 'dd.autoheal.cooldown': nextValue() };
    resolveAutohealPolicy(labels, BUILT_IN_AUTOHEAL_DEFAULTS);
    resolveAutohealPolicy(labels, BUILT_IN_AUTOHEAL_DEFAULTS, { containerName: '' });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
