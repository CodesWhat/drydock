import { allRows, buildSections, followedRow, rowContaining } from '@/utils/build-rows';
import { makeStep } from '../helpers/builds';

const step = (
  id: string,
  name: string,
  state: 'done' | 'running' | 'pending' | 'failed' | 'cached',
) => makeStep({ id, name, state });

describe('build rows', () => {
  const sections = buildSections(
    [
      step('i', '[internal] a', 'done'),
      step('1', '[build 1/1] RUN a', 'done'),
      step('2', '[stage-1 1/1] RUN b', 'running'),
      step('s', 'exporting to image', 'pending'),
    ],
    true,
    'final',
  );

  it('names stages and merges setup and save', () => {
    expect(sections.map((section) => section.title)).toEqual([null, 'build', 'final', null]);
    expect(allRows(sections).map((row) => row.key)).toEqual(['setup', '1', '2', 'save']);
  });

  it('follows the failure, then the running step, then the last one reached', () => {
    expect(followedRow(sections)?.key).toBe('2');
    expect(
      followedRow(buildSections([step('a', 'x', 'running'), step('b', 'y', 'failed')], false, 'f'))
        ?.key,
    ).toBe('b');
    expect(
      followedRow(buildSections([step('a', 'x', 'done'), step('b', 'y', 'pending')], false, 'f'))
        ?.key,
    ).toBe('a');
    expect(followedRow(buildSections([step('a', 'x', 'pending')], false, 'f'))?.key).toBe('a');
    expect(followedRow([])).toBeUndefined();
  });

  it('finds the row holding a step', () => {
    expect(rowContaining(sections, 'i')?.key).toBe('setup');
    expect(rowContaining(sections, null)).toBeUndefined();
  });
});
