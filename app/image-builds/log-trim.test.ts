import { LOG_CAPS, markerText, planTrim, type TrimRow } from './log-trim.js';
import type { StepState } from './types.js';

const caps = { lines: 100, bytes: 1_000_000, head: 5, tail: 5 };

function lines(step: string | null, from: number, count: number, bytes = 10): TrimRow[] {
  return Array.from({ length: count }, (_, at) => ({ seq: from + at, step, bytes, omitted: 0 }));
}

function apply(rows: TrimRow[], states: [string, StepState][], limits = caps) {
  const plan = planTrim(rows, new Map(states), limits);
  const removed = new Set(plan?.remove);
  const markers = new Map(plan?.markers.map((marker) => [marker.seq, marker.omitted]));
  return rows
    .filter((row) => !removed.has(row.seq))
    .map((row) => (markers.has(row.seq) ? { ...row, omitted: markers.get(row.seq) ?? 0 } : row));
}

describe('log trimming', () => {
  test('leaves a log that fits', () => {
    expect(planTrim(lines('a', 1, 100), new Map(), caps)).toBeUndefined();
    expect(planTrim([], new Map())).toBeUndefined();
    expect(LOG_CAPS).toEqual({ lines: 20_000, bytes: 2 * 1024 * 1024, head: 200, tail: 200 });
    expect(markerText(3)).toBe('3 lines left out');
  });

  test('drops the middle of a step and keeps its first and last lines', () => {
    const kept = apply(lines('a', 1, 150), [['a', 'done']]);

    expect(kept.slice(0, 5).map((row) => row.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(kept[5]).toMatchObject({ seq: 6, omitted: 60 });
    expect(kept.at(-1)?.seq).toBe(150);
    expect(kept).toHaveLength(91);
  });

  test('takes from finished steps before running ones and spares the failed step', () => {
    const rows = [...lines('done', 1, 50), ...lines('run', 100, 50), ...lines('bad', 200, 50)];

    const kept = apply(rows, [
      ['done', 'done'],
      ['run', 'running'],
      ['bad', 'failed'],
    ]);

    expect(kept.filter((row) => row.step === 'bad' && row.omitted === 0)).toHaveLength(50);
    expect(kept.filter((row) => row.step === 'run' && row.omitted === 0)).toHaveLength(30);
    expect(kept.filter((row) => row.step === 'done' && row.omitted === 0)).toHaveLength(10);
  });

  test('squeezes edges, then the failed middle, then anything', () => {
    const rows = [...lines('ok', 1, 10), ...lines('bad', 100, 60)];

    const kept = apply(
      rows,
      [
        ['ok', 'cached'],
        ['bad', 'failed'],
      ],
      { ...caps, lines: 10 },
    );

    expect(kept.filter((row) => row.omitted === 0).length).toBeLessThanOrEqual(9);
    expect(kept.at(-1)?.seq).toBe(159);
  });

  test('squeezes the edges of finished steps before the failed step', () => {
    const rows = [...lines('ok', 1, 300), ...lines('bad', 400, 30)];
    const limits = { lines: 200, bytes: 1_000_000, head: 200, tail: 200 };

    const kept = apply(
      rows,
      [
        ['ok', 'done'],
        ['bad', 'failed'],
      ],
      limits,
    );

    expect(kept.filter((row) => row.step === 'bad')).toHaveLength(30);
    expect(kept.filter((row) => row.step === 'ok' && row.omitted === 0)).toHaveLength(150);
  });

  test('trims by bytes and handles lines with no step', () => {
    const kept = apply(lines(null, 1, 40, 100), [], { ...caps, bytes: 2000 });

    expect(kept.reduce((total, row) => total + row.bytes, 0)).toBeLessThanOrEqual(2000);
    expect(kept.some((row) => row.omitted > 0)).toBe(true);
  });

  test('folds a new gap into the marker next to it and leaves lone markers', () => {
    const first = apply(lines('a', 1, 150), [['a', 'done']]);
    const again = apply([...first, ...lines('a', 151, 40)], [['a', 'done']]);
    const markers = again.filter((row) => row.omitted > 0);

    expect(markers).toHaveLength(1);
    expect(markers[0].omitted).toBeGreaterThan(60);
    expect(again.filter((row) => row.omitted === 0).length + markers[0].omitted).toBe(190);

    const untouched = planTrim(
      [{ seq: 1, step: 'm', bytes: 5, omitted: 9 }, ...lines('a', 10, 150)],
      new Map(),
      caps,
    );
    expect(untouched?.markers.map((marker) => marker.step)).toEqual(['a']);
  });
});
