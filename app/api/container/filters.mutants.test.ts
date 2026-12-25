import { describe, expect, test } from 'vitest';
import {
  mapContainerListStatusFilter,
  removeContainerListControlParams,
  validateContainerListQuery,
} from './filters.js';

describe('api/container/filters query values', () => {
  test.each([
    ['a padded value', ' running '],
    ['a repeated parameter', [' running ', 'stopped']],
    ['a repeated parameter that starts with a non-string', [5, 'running']],
  ])('reads the first string, trimmed, from %s', (_case, value) => {
    expect(mapContainerListStatusFilter(value)).toEqual({ runtimeStatus: 'running' });
  });

  test('ignores a repeated parameter that holds no string', () => {
    expect(mapContainerListStatusFilter([5])).toBeUndefined();
  });

  test('takes the first watcher of a repeated parameter, trimmed', () => {
    expect(validateContainerListQuery({ watcher: [' edge ', 'other'] }).watcher).toBe('edge');
  });

  test.each(['', '   '])('rejects the watcher filter %j with its own message', (watcher) => {
    expect(() => validateContainerListQuery({ watcher })).toThrow('Invalid watcher filter value');
  });

  test('reports only the first of several invalid parameters', () => {
    expect(() => validateContainerListQuery({ sort: 'bogus', order: 'sideways' })).toThrow(
      /^Invalid sort value$/,
    );
  });

  test('keeps the raw watcher parameter out of the store query', () => {
    expect(removeContainerListControlParams({ watcher: ' edge ', name: 'web' })).toEqual({
      name: 'web',
    });
  });
});
