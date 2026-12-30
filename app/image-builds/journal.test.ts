import * as store from '../store/image-build.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import { BuildJournal } from './journal.js';
import { Redactor } from './text.js';
import type { BuildRecord, BuildStep, JournalEvent } from './types.js';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn, debug: vi.fn(), error: vi.fn() }) },
}));

let db: ReturnType<typeof createMigratedMemoryDatabase>;

beforeEach(() => {
  vi.useFakeTimers();
  db = createMigratedMemoryDatabase();
  store.createCollections(db);
});

afterEach(() => {
  store.clearCollectionForTesting();
  db.close();
  vi.useRealTimers();
});

const step = (id: string, state: BuildStep['state'] = 'running'): BuildStep => ({
  id,
  name: id,
  state,
  startedAt: null,
  finishedAt: null,
  error: null,
  lines: null,
  warnings: [],
});

function journal(values: string[] = []) {
  const record = {
    id: 'b1',
    hostId: 'h',
    hostName: 'h',
    builder: 'buildkit',
    sourceType: 'dockerfile',
    tag: 'a:1',
    files: [],
    argNames: [],
    secretNames: [],
    steps: [],
    bases: [],
    status: 'running',
    actor: 'a',
    startedAt: 't',
    lastSeq: 0,
    trimmedSeq: 0,
    logBytes: 0,
    logLines: 0,
    noCache: false,
    pull: false,
    rememberArgs: false,
    gitAuth: false,
    logTruncated: false,
  } as unknown as BuildRecord;
  store.insertBuild(record);
  return new BuildJournal(record, new Redactor(values));
}

describe('image build journal', () => {
  test('numbers lines, steps and status from one counter and writes them in one batch', () => {
    const live = journal(['hunter2!']);
    const seen: JournalEvent[] = [];
    const unsubscribe = live.subscribe((event) => seen.push(event));
    const append = vi.spyOn(store, 'appendEvents');

    live.setStep(step('s1'));
    live.setStep(step('s1'));
    live.write('s1', 'stdout', 'pw hunt');
    live.write('s1', 'stdout', 'er2!\n');
    live.status({ kind: 'build', status: 'running' });
    live.system('note hunter2!');

    expect(seen.map((event) => [event.seq, event.kind, event.text])).toEqual([
      [1, 'step', null],
      [2, 'log', 'pw [redacted]'],
      [3, 'status', null],
      [4, 'log', 'note [redacted]'],
    ]);
    expect(live.cursor).toBe(4);
    expect(live.pendingAfter(2).map((event) => event.seq)).toEqual([3, 4]);
    expect(live.pendingLogLines().map((line) => line.seq)).toEqual([2, 4]);
    expect(append).not.toHaveBeenCalled();

    vi.advanceTimersByTime(499);
    expect(append).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(append).toHaveBeenCalledTimes(1);
    expect(live.pendingAfter(0)).toEqual([]);
    expect(store.listEvents('b1', 0)).toHaveLength(4);
    expect(store.getBuild('b1')).toMatchObject({ lastSeq: 4, steps: [step('s1')] });

    live.flush();
    expect(append).toHaveBeenCalledTimes(1);
    unsubscribe();
    live.system('more');
    expect(seen).toHaveLength(4);
    append.mockRestore();
  });

  test('flushes unfinished lines when a step ends and at close, then ignores writes', () => {
    const live = journal();
    live.setStep(step('s1'));
    live.write('s1', 'stdout', 'one');
    live.write('s1', 'stderr', 'two');
    live.write('unknown', 'stdout', 'no step');
    live.endStep('s1');
    expect(live.pendingLogLines().map((line) => [line.step, line.text])).toEqual([
      ['s1', 'one'],
      ['s1', 'two'],
    ]);

    live.write('s1', 'stdout', 'three');
    live.close();
    live.system('after');

    expect(store.listLogLines('b1').map((line) => [line.step, line.text])).toEqual([
      ['s1', 'one'],
      ['s1', 'two'],
      [null, 'no step'],
      ['s1', 'three'],
    ]);
  });

  test('lists at most 500 steps and keeps updating the ones it has', () => {
    const live = journal();
    for (let at = 0; at < 501; at += 1) {
      live.setStep(step(`s${at}`));
    }
    live.setStep(step('s0', 'done'));

    expect(live.getSteps()).toHaveLength(500);
    expect(live.getStep('s500')).toBeUndefined();
    expect(live.getStep('s0')?.state).toBe('done');
  });

  test('continues from a stored build', () => {
    const live = new BuildJournal({ id: 'b1', steps: [step('old')], lastSeq: 9 }, new Redactor());

    live.system('next');

    expect(live.getSteps()).toEqual([step('old')]);
    expect(live.cursor).toBe(10);
    expect(live.buildId).toBe('b1');
  });

  test('cleans and bounds text stored outside the log', () => {
    expect(journal(['hunter2!']).clean(`hunter2! ${'x'.repeat(9000)}`)).toHaveLength(8192);
  });

  test('bounds the unwritten batch before it reaches the database', () => {
    const live = journal();
    live.setStep(step('s1'));
    for (let at = 0; at < 20_500; at += 1) {
      live.write('s1', 'stdout', `${at}\n`);
    }

    const lines = live.pendingLogLines();
    expect(lines.length).toBeLessThanOrEqual(20_000);
    expect(lines.some((line) => line.omitted !== undefined)).toBe(true);
    expect(live.trimmedSeq).toBeGreaterThan(200);

    for (let at = 0; at < 3000; at += 1) {
      live.write('s1', 'stdout', `${'y'.repeat(1024)}\n`);
    }
    expect(
      live.pendingLogLines().reduce((total, line) => total + line.text.length, 0),
    ).toBeLessThanOrEqual(2 * 1024 * 1024);

    live.flush();
    expect(store.getBuild('b1')).toMatchObject({ logTruncated: true });
    expect(store.getBuild('b1')?.trimmedSeq).toBeGreaterThanOrEqual(live.trimmedSeq);
  });

  test('warns and carries on when a write fails', () => {
    const live = journal();
    live.system('one');
    db.exec('DROP TABLE image_build_log');

    expect(() => live.flush()).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not write the log'));
  });

  test('tells subscribers when it closes, unless they left', () => {
    const live = journal();
    const stayed = vi.fn();
    const left = vi.fn();
    live.subscribe(vi.fn(), stayed);
    live.subscribe(vi.fn(), left)();
    live.subscribe(vi.fn());

    live.close();
    live.close();

    expect(stayed).toHaveBeenCalledTimes(1);
    expect(left).not.toHaveBeenCalled();
  });

  test('redacts a value learned during the run', () => {
    const live = journal();
    live.addRedaction('learned-later');

    live.system('saw learned-later');

    expect(live.pendingLogLines()[0].text).toBe('saw [redacted]');
  });
});
