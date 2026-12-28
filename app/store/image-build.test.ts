import type { BuildPush, BuildRecord, BuildStep, JournalEvent } from '../image-builds/types.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import * as store from './image-build.js';

let db: Database;

beforeEach(() => {
  db = createMigratedMemoryDatabase();
  store.createCollections(db);
});

afterEach(() => {
  store.clearCollectionForTesting();
  db.close();
});

function build(id: string, overrides: Partial<BuildRecord> = {}): BuildRecord {
  return {
    id,
    hostId: 'docker.local',
    hostName: 'local',
    builder: 'buildkit',
    sourceType: 'dockerfile',
    dockerfile: 'FROM alpine',
    files: [{ path: 'a', content: 'b' }],
    gitUrl: null,
    gitRef: null,
    gitSubdirectory: null,
    dockerfilePath: null,
    gitCommit: null,
    tag: 'me/app:1',
    target: null,
    noCache: true,
    pull: false,
    argNames: ['A'],
    argValues: null,
    rememberArgs: false,
    secretNames: [],
    gitAuth: false,
    parentId: null,
    replaceImageId: null,
    status: 'succeeded',
    error: null,
    errorLines: null,
    imageId: null,
    imageSize: null,
    tagState: null,
    tagCurrentImageId: null,
    steps: [],
    bases: [],
    actor: 'alice',
    startedAt: '2026-12-01T00:00:00.000Z',
    finishedAt: null,
    lastSeq: 0,
    trimmedSeq: 0,
    logBytes: 0,
    logLines: 0,
    logTruncated: false,
    ...overrides,
  };
}

function push(id: string, overrides: Partial<BuildPush> = {}): BuildPush {
  return {
    id,
    buildId: 'b1',
    registryId: 'hub.private',
    destination: 'docker.io/me/app:1',
    status: 'running',
    digest: null,
    error: null,
    actor: 'alice',
    startedAt: '2026-12-01T00:00:00.000Z',
    finishedAt: null,
    ...overrides,
  };
}

function line(seq: number, step: string | null = 's1', text = `line ${seq}`): JournalEvent {
  return { seq, at: 't', kind: 'log', step, stream: 'stdout', text, data: null };
}

const step = (id: string, state: BuildStep['state']): BuildStep => ({
  id,
  name: id,
  state,
  startedAt: null,
  finishedAt: null,
  error: null,
  lines: null,
  warnings: [],
});

describe('image build store', () => {
  test('refuses to work before it is initialized', () => {
    store.clearCollectionForTesting();

    expect(() => store.getBuild('b1')).toThrow('image builds collection not initialized');
  });

  test('round trips a build and lists newest first with a total', () => {
    const first = build('b1', { imageSize: 12, errorLines: { start: 1, end: 2 } });
    store.insertBuild(first);
    store.insertBuild(build('b2', { startedAt: '2026-12-02T00:00:00.000Z' }));

    expect(store.getBuild('b1')).toEqual(first);
    expect(store.getBuild('nope')).toBeUndefined();
    expect(store.listBuilds(1, 1)).toEqual({ builds: [first], total: 2 });
    expect(store.listAllBuilds().map((entry) => entry.id)).toEqual(['b2', 'b1']);
  });

  test('changes status only from the statuses named', () => {
    store.insertBuild(build('b1', { status: 'running' }));

    expect(store.transitionBuild('b1', ['running'], { status: 'cancelling' })?.status).toBe(
      'cancelling',
    );
    expect(store.transitionBuild('b1', ['running'], { status: 'succeeded' })).toBeUndefined();
    expect(store.updateBuild('b1', { gitCommit: 'abc' })?.gitCommit).toBe('abc');
    expect(store.updateBuild('nope', { gitCommit: 'abc' })).toBeUndefined();
  });

  test('holds pushes and guards their status', () => {
    store.insertPush(push('p1'));

    expect(store.listPushes('b1')).toEqual([push('p1')]);
    expect(
      store.transitionPush('p1', ['running'], { status: 'succeeded', digest: 'sha256:x' }),
    ).toMatchObject({ status: 'succeeded', digest: 'sha256:x' });
    expect(store.transitionPush('p1', ['running'], { status: 'failed' })).toBeUndefined();
  });

  test('deletes a finished build with its log and pushes, never a busy one', () => {
    store.insertBuild(build('b1'));
    store.insertBuild(build('b2', { status: 'running' }));
    store.insertPush(push('p1'));
    store.appendEvents('b1', [line(1)], [], 1);

    expect(store.deleteBuild('b1')).toBe(false);
    expect(store.deleteBuild('b2')).toBe(false);
    store.transitionPush('p1', ['running'], { status: 'failed' });
    expect(store.deleteBuild('b1')).toBe(true);
    expect(store.listEvents('b1', 0)).toEqual([]);
    expect(store.listPushes('b1')).toEqual([]);
    expect(store.deleteBuild('b1')).toBe(false);
  });

  test('appends events with the steps and counters in one write', () => {
    store.insertBuild(build('b1'));
    const marker: JournalEvent = { ...line(3, null, '2 lines left out'), data: '{"omitted":2}' };
    const status: JournalEvent = { ...line(4), kind: 'status', stream: null, text: null };

    store.appendEvents('b1', [line(1, 's1', 'é'), marker, status], [step('s1', 'done')], 4);

    expect(store.getBuild('b1')).toMatchObject({
      lastSeq: 4,
      logLines: 2,
      logBytes: 18,
      steps: [step('s1', 'done')],
      logTruncated: false,
    });
    expect(store.listEvents('b1', 1)).toEqual([marker, status]);
    expect(store.listLogLines('b1')).toEqual([
      { seq: 1, at: 't', step: 's1', stream: 'stdout', text: 'é' },
      { seq: 3, at: 't', step: null, stream: 'stdout', text: '2 lines left out', omitted: 2 },
    ]);
  });

  test('trims the log to its caps and records how far it lost rows', () => {
    store.insertBuild(build('b1'));
    const caps = { lines: 10, bytes: 10_000, head: 2, tail: 2 };

    store.appendEvents(
      'b1',
      Array.from({ length: 30 }, (_, at) => line(at + 1)),
      [step('s1', 'done')],
      30,
      caps,
    );

    const lines = store.listLogLines('b1');
    const marker = lines.find((entry) => entry.omitted !== undefined);
    expect(marker).toMatchObject({ stream: 'system', text: `${marker?.omitted} lines left out` });
    expect(lines.length).toBeLessThanOrEqual(10);
    expect(store.getBuild('b1')).toMatchObject({ logTruncated: true, logLines: lines.length });
    expect(store.getBuild('b1')?.trimmedSeq).toBeGreaterThan(2);

    store.appendEvents('b1', [line(31)], [step('s1', 'done')], 31, caps);
    store.appendEvents('b1', [line(32), line(33), line(34)], [], 34, caps);
    expect(store.listLogLines('b1').filter((entry) => entry.omitted !== undefined)).toHaveLength(1);
  });

  test('drops the oldest finished logs to stay within the total budget', () => {
    for (const [id, day, status] of [
      ['old', '01', 'succeeded'],
      ['busy', '02', 'running'],
      ['new', '03', 'failed'],
    ] as const) {
      store.insertBuild(build(id, { status, startedAt: `2026-12-${day}` }));
      store.appendEvents(id, [line(1, null, 'x'.repeat(100)), line(2, null, 'y')], [], 2);
    }

    store.enforceLogBudget(1000);
    expect(store.listLogLines('old')).toHaveLength(2);

    store.enforceLogBudget(230);

    expect(store.listLogLines('old')).toEqual([
      expect.objectContaining({ seq: 2, omitted: 2, text: '2 lines left out' }),
    ]);
    expect(store.getBuild('old')).toMatchObject({ logTruncated: true, trimmedSeq: 2, logLines: 1 });
    expect(store.listLogLines('busy')).toHaveLength(2);
    expect(store.listLogLines('new')).toHaveLength(2);

    store.enforceLogBudget(1);
    expect(store.listLogLines('new')).toHaveLength(1);
    expect(store.listLogLines('old')).toHaveLength(1);
  });

  test('uses the standard budget and caps by default', () => {
    store.insertBuild(build('b1'));
    store.appendEvents('b1', [line(1)], [], 1);

    store.enforceLogBudget();

    expect(store.listLogLines('b1')).toHaveLength(1);
  });

  test('prunes past the cap but keeps running builds and the last success of each tag', () => {
    const add = (id: string, day: number, overrides: Partial<BuildRecord> = {}) =>
      store.insertBuild(build(id, { startedAt: `2026-12-0${day}`, ...overrides }));
    add('newest', 9, { status: 'failed' });
    add('success', 8);
    add('older-success', 7);
    add('other-tag', 6, { tag: 'me/other:1' });
    add('other-host', 5, { hostId: 'docker.nas' });
    add('running', 4, { status: 'running' });
    add('same-name', 3, { tag: 'docker.io/me/app:1' });
    add('failed', 2, { status: 'failed' });

    expect(store.pruneHistory(1)).toBe(3);
    expect(store.listAllBuilds().map((entry) => entry.id)).toEqual([
      'newest',
      'success',
      'other-tag',
      'other-host',
      'running',
    ]);
  });

  test('marks unfinished builds and pushes interrupted at startup', () => {
    store.insertBuild(build('b1', { status: 'running' }));
    store.insertBuild(build('b2', { status: 'cancelling' }));
    store.insertBuild(build('b3'));
    store.insertPush(push('p1'));

    expect(store.recoverInterrupted('2026-12-03')).toEqual({ builds: 2, pushes: 1 });
    expect(store.getBuild('b1')).toMatchObject({
      status: 'interrupted',
      finishedAt: '2026-12-03',
      error: 'Drydock stopped before the build finished',
    });
    expect(store.getBuild('b3')?.status).toBe('succeeded');
    expect(store.listPushes('b1')[0]).toMatchObject({
      status: 'interrupted',
      error: expect.stringContaining('may or may not have the image'),
    });
  });
});
