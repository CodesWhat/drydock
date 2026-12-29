import { EventEmitter } from 'node:events';
import { BuildJournal } from '../image-builds/journal.js';
import { Redactor } from '../image-builds/text.js';
import type { BuildRecord } from '../image-builds/types.js';
import { MAX_PENDING_BYTES, RECHECK_INTERVAL_MS, streamBuildLog } from './builds-stream.js';
import { closeStreamsForRevokedSessions } from './session-streams.js';

const mocks = vi.hoisted(() => ({
  build: undefined as any,
  events: [] as any[],
  pushes: [] as any[],
  session: vi.fn(),
  validate: vi.fn(),
  role: 'admin',
}));

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));
vi.mock('../store/image-build.js', () => ({
  getBuild: () => mocks.build,
  listEvents: (_id: string, after: number) => mocks.events.filter((event) => event.seq > after),
  listPushes: () => mocks.pushes,
  appendEvents: vi.fn(),
  markTrimmed: vi.fn(),
  eventToLogLine: (event: { seq: number; text: string }) => ({
    seq: event.seq,
    text: event.text,
  }),
}));
vi.mock('../store/session.js', () => ({ getSession: mocks.session }));
vi.mock('./session-principal.js', () => ({
  SESSION_USER_KEY: 'passport',
  validateSessionUser: mocks.validate,
}));
vi.mock('./principal-role.js', () => ({ resolveHumanRole: () => mocks.role }));

class Response extends EventEmitter {
  written: string[] = [];

  statusCode = 0;

  body: unknown;

  ended = false;

  destroyed = false;

  /** While false, every write reports a full buffer. */
  draining = true;

  writeHead = vi.fn((status: number) => {
    this.statusCode = status;
  });

  flushHeaders = vi.fn();

  write = vi.fn((chunk: string) => {
    this.written.push(chunk);
    return this.draining;
  });

  end = vi.fn(() => {
    this.ended = true;
    this.emit('close');
  });

  destroy = vi.fn(() => {
    this.destroyed = true;
    this.emit('close');
  });

  status = vi.fn((status: number) => {
    this.statusCode = status;
    return this;
  });

  json = vi.fn((body: unknown) => {
    this.body = body;
  });

  get names(): string[] {
    return this.written.map((chunk) => /event: (\S+)/.exec(chunk)?.[1] as string);
  }

  get ids(): number[] {
    return this.written.flatMap((chunk) => {
      const id = /^id: (\d+)/.exec(chunk);
      return id ? [Number(id[1])] : [];
    });
  }
}

let journal: BuildJournal | undefined;
const open: Response[] = [];

function watch(
  { sessionId = 's1', headers = {}, query = {} }: Record<string, any> = {},
  res = new Response(),
) {
  open.push(res);
  streamBuildLog(
    { sessionID: sessionId, headers, query } as never,
    res as never,
    { journal: () => journal } as never,
    'b1',
  );
  return res;
}

function record(overrides: Partial<BuildRecord> = {}) {
  return { id: 'b1', status: 'running', steps: [], lastSeq: 0, trimmedSeq: 0, ...overrides };
}

const stored = (seq: number) => ({
  seq,
  kind: 'log',
  step: null,
  stream: 'stdout',
  text: `line ${seq}`,
  data: null,
});

beforeEach(() => {
  vi.useFakeTimers();
  mocks.build = record();
  mocks.events = [];
  mocks.pushes = [];
  mocks.role = 'admin';
  mocks.session.mockReset().mockImplementation(() => ({
    expiresAt: Date.now() + 3_600_000,
    data: JSON.stringify({ passport: { user: 'u' } }),
  }));
  mocks.validate.mockReset().mockReturnValue({ status: 'valid', user: { username: 'ann' } });
  journal = new BuildJournal({ id: 'b1', steps: [], lastSeq: 0 }, new Redactor());
});

afterEach(() => {
  for (const res of open.splice(0)) {
    res.destroy();
  }
  journal?.close();
  vi.useRealTimers();
});

describe('build log stream', () => {
  test('replays what is kept, then follows, and ends with the outcome', () => {
    mocks.events = [stored(1), stored(2)];
    journal = new BuildJournal({ id: 'b1', steps: [], lastSeq: 2 }, new Redactor());
    journal.system('pending');

    const res = watch();
    journal.setStep({
      id: 's',
      name: 'S',
      state: 'running',
      startedAt: null,
      finishedAt: null,
      error: null,
      lines: null,
      warnings: [],
    });
    journal.status({ kind: 'build', id: 'b1', status: 'cancelling' });
    journal.status({ kind: 'build', id: 'b1', status: 'cancelled' });

    expect(res.statusCode).toBe(200);
    expect(res.writeHead.mock.calls[0]).toEqual([
      200,
      expect.objectContaining({ 'Content-Type': 'text/event-stream' }),
    ]);
    expect(res.names).toEqual(['log', 'log', 'log', 'step', 'status', 'status', 'end']);
    expect(res.ids).toEqual([1, 2, 3, 4, 5, 6]);
    expect(res.written.at(-1)).toBe(
      'event: end\ndata: {"kind":"build","id":"b1","status":"cancelled"}\n\n',
    );
    expect(res.ended).toBe(true);
  });

  test.each([
    ['Last-Event-ID', { headers: { 'last-event-id': '1' }, query: { cursor: '0' } }],
    ['the cursor parameter', { query: { cursor: '1' } }],
  ])('resumes after %s', (_name, request) => {
    mocks.events = [stored(1), stored(2)];
    mocks.build = record({ lastSeq: 2 });
    journal = undefined;

    expect(watch(request).ids).toEqual([2]);
  });

  test.each(['9', 'x'])('resets on a cursor it never issued: %s', (cursor) => {
    mocks.events = [stored(3)];
    mocks.build = record({ lastSeq: 3, trimmedSeq: 2, status: 'succeeded' });
    journal = undefined;

    const res = watch({ query: { cursor } });

    expect(res.names).toEqual(['reset', 'log', 'end']);
    expect(res.written[0]).toContain('{"oldestSeq":3,"cursor":3}');
  });

  test('resets on a cursor older than what was trimmed', () => {
    mocks.events = [stored(5)];
    mocks.build = record({ lastSeq: 5, trimmedSeq: 4 });
    journal = undefined;

    expect(watch({ query: { cursor: '1' } }).names[0]).toBe('reset');
    expect(watch({ query: { cursor: '' } }).names[0]).toBe('log');
  });

  test('names the latest push when nothing is running', () => {
    mocks.build = record({ status: 'succeeded' });
    mocks.pushes = [{ id: 'p1', status: 'failed' }];
    journal = undefined;

    expect(watch().written.at(-1)).toContain('{"kind":"push","id":"p1","status":"failed"}');
  });

  test('closes when the journal closes without an outcome', () => {
    const res = watch();

    journal?.close();

    expect(res.ended).toBe(true);
  });

  test('beats and keeps going while the session stays an admin', () => {
    const res = watch();

    vi.advanceTimersByTime(RECHECK_INTERVAL_MS);

    expect(res.names).toEqual(['dd:heartbeat']);
    expect(res.destroyed).toBe(false);
  });

  test.each([
    ['the role is lost', () => (mocks.role = 'viewer')],
    ['the session is gone', () => mocks.session.mockReturnValue(undefined)],
    ['the session expires', () => mocks.session.mockReturnValue({ expiresAt: 0, data: '{}' })],
    ['the account is disabled', () => mocks.validate.mockReturnValue({ status: 'stale' })],
    [
      'the session cannot be read',
      () =>
        mocks.session.mockImplementation(() => {
          throw new Error('locked');
        }),
    ],
  ])('drops the stream when %s', (_name, change) => {
    const res = watch();

    change();
    vi.advanceTimersByTime(RECHECK_INTERVAL_MS);

    expect(res.destroyed).toBe(true);
    journal?.system('later');
    expect(res.written).toEqual([]);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
  });

  test('drops queued output as soon as the session is revoked', () => {
    const res = new Response();
    res.draining = false;
    watch({}, res);
    journal?.system('first');
    journal?.system('queued');

    closeStreamsForRevokedSessions(['s1']);
    res.draining = true;
    res.emit('drain');

    expect(res.destroyed).toBe(true);
    expect(res.written).toHaveLength(1);
  });

  test('checks the session before replaying anything', () => {
    mocks.role = 'viewer';
    mocks.events = [stored(1)];

    const res = watch();

    expect(res.statusCode).toBe(403);
    expect(res.written).toEqual([]);
  });

  test('answers 404 for an unknown build', () => {
    mocks.build = undefined;

    expect(watch().statusCode).toBe(404);
  });

  test('limits viewers per session and overall, and frees them on close', () => {
    const first = [0, 1, 2, 3].map(() => watch());
    expect(watch().statusCode).toBe(429);
    for (let session = 2; session <= 5; session += 1) {
      for (let viewer = 0; viewer < 4; viewer += 1) {
        expect(watch({ sessionId: `s${session}` }).statusCode).toBe(200);
      }
    }
    expect(watch({ sessionId: 'other' }).statusCode).toBe(429);

    first[0].emit('close');
    first[0].emit('error', new Error('reset'));

    expect(watch().statusCode).toBe(200);
  });

  test('keeps the whole replay for a slow viewer and waits for drain', () => {
    mocks.events = [stored(1), stored(2), stored(3)];
    journal = undefined;
    mocks.build = record({ status: 'succeeded', lastSeq: 3 });
    const res = new Response();
    res.draining = false;

    watch({}, res);
    expect(res.written).toHaveLength(1);
    res.draining = true;
    res.emit('drain');

    expect(res.names).toEqual(['log', 'log', 'log', 'end']);
    expect(res.ended).toBe(true);
  });

  test('tells a viewer that falls too far behind, and closes', () => {
    const res = new Response();
    res.draining = false;
    watch({}, res);
    const line = 'x'.repeat(8000);

    for (let index = 0; index <= MAX_PENDING_BYTES / 8000 + 1; index += 1) {
      journal?.system(line);
    }
    journal?.system('after the gap');
    res.draining = true;
    res.emit('drain');

    expect(res.names).toEqual(['log', 'gap']);
    expect(res.ended).toBe(true);
  });
});
