import * as store from '../store/image-build.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import { parseDockerfile } from './dockerfile.js';
import { createBuildOutput } from './events.js';
import { BuildJournal } from './journal.js';
import { encodeBytesField, encodeVarintField } from './protobuf.js';
import { Redactor } from './text.js';

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

let db: ReturnType<typeof createMigratedMemoryDatabase>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
  db = createMigratedMemoryDatabase();
  store.createCollections(db);
});

afterEach(() => {
  store.clearCollectionForTesting();
  db.close();
  vi.useRealTimers();
});

const DIGEST = `sha256:${'a'.repeat(64)}`;
const COMMIT = 'b'.repeat(40);

function setup(builder: 'buildkit' | 'classic', dockerfile = '', secrets: string[] = []) {
  const journal = new BuildJournal({ id: 'b1', steps: [], lastSeq: 0 }, new Redactor(secrets));
  const output = createBuildOutput(builder, journal, parseDockerfile(dockerfile));
  return {
    journal,
    output,
    lines: () => journal.pendingLogLines().map((line) => [line.step, line.stream, line.text]),
  };
}

const time = (seconds: number, nanos = 0) =>
  Buffer.concat([encodeVarintField(1, seconds), encodeVarintField(2, nanos)]);

function vertex(
  id: string,
  { name = '', cached = false, started = 0, completed = 0, error = '' } = {},
) {
  return encodeBytesField(
    1,
    Buffer.concat([
      encodeBytesField(1, id),
      encodeBytesField(3, name),
      encodeVarintField(4, cached ? 1 : 0),
      ...(started ? [encodeBytesField(5, time(started, 500_000_000))] : []),
      ...(completed ? [encodeBytesField(6, time(completed))] : []),
      encodeBytesField(7, error),
    ]),
  );
}

function logEntry(id: string, message: string, stream = 1) {
  return encodeBytesField(
    3,
    Buffer.concat([
      encodeBytesField(1, id),
      encodeVarintField(3, stream),
      encodeBytesField(4, message),
    ]),
  );
}

function range(start?: number, end?: number) {
  const position = (line: number) => encodeVarintField(1, line);
  return Buffer.concat([
    ...(start === undefined ? [] : [encodeBytesField(1, position(start))]),
    ...(end === undefined ? [] : [encodeBytesField(2, position(end))]),
  ]);
}

function warning(id: string, message: string, ranges: Buffer[] = [], url = '') {
  return encodeBytesField(
    4,
    Buffer.concat([
      encodeBytesField(1, id),
      encodeBytesField(3, message),
      encodeBytesField(4, 'why'),
      encodeBytesField(5, url),
      ...ranges.map((entry) => encodeBytesField(7, entry)),
    ]),
  );
}

const trace = (...fields: Buffer[]) => ({
  id: 'moby.buildkit.trace',
  aux: Buffer.concat(fields).toString('base64'),
});

describe('BuildKit output', () => {
  test('follows a step from pending to done with its output and lines', () => {
    const { journal, output, lines } = setup('buildkit', 'FROM alpine\nRUN echo hunter2!', [
      'hunter2!',
    ]);
    const name = '[2/2] RUN echo hunter2!';

    output.handle(trace(vertex('v1', { name })));
    expect(journal.getStep('v1')).toMatchObject({
      state: 'pending',
      name: '[2/2] RUN echo [redacted]',
      lines: { start: 2, end: 2 },
    });
    output.handle(trace(vertex('v1', { name, started: 10 })));
    expect(journal.getStep('v1')).toMatchObject({
      state: 'running',
      startedAt: '1970-01-01T00:00:10.500Z',
      finishedAt: null,
    });
    output.handle(trace(logEntry('v1', 'hunt'), logEntry('v1', 'oops\n', 2)));
    output.handle(trace(vertex('v1', { completed: 12 }), logEntry('v1', 'er2!')));

    expect(journal.getStep('v1')).toMatchObject({
      state: 'done',
      name: '[2/2] RUN echo [redacted]',
      finishedAt: '1970-01-01T00:00:12.000Z',
    });
    expect(lines()).toEqual([
      ['v1', 'stderr', 'oops'],
      ['v1', 'stdout', '[redacted]'],
    ]);
    output.handle(trace(vertex('v1')));
    expect(journal.getStep('v1')?.finishedAt).toBe('1970-01-01T00:00:12.000Z');
    expect(output.errorLines).toBeNull();
  });

  test('records a failed step, its Dockerfile lines and a cached one', () => {
    const { journal, output } = setup('buildkit', 'FROM alpine\nRUN false');

    output.handle(trace(vertex('c', { name: 'x', cached: true, started: 1, completed: 1 })));
    output.handle(trace(vertex('v1', { name: '[2/2] RUN false', started: 1 })));
    output.handle(trace(vertex('v1', { completed: 2, error: 'exit code: 1' })));
    output.handle(trace(vertex('v1', { started: 3 })));

    expect(journal.getStep('c')?.state).toBe('cached');
    expect(journal.getStep('v1')).toMatchObject({ state: 'failed', error: 'exit code: 1' });
    expect(output.errorLines).toEqual({ start: 2, end: 2 });
  });

  test('collects warnings once with their line numbers', () => {
    const { journal, output, lines } = setup('buildkit');
    output.handle(trace(vertex('v1', { name: 'copy /context /' })));

    const first = warning('v1', 'casing', [range(7, 8), range(3)], 'https://docs.test');
    output.handle(trace(first, first, warning('v1', 'other', [range(undefined, 4)])));
    output.handle(trace(warning('unknown', 'stray')));

    expect(journal.getStep('v1')?.warnings).toEqual([
      {
        message: 'casing',
        detail: ['why'],
        url: 'https://docs.test',
        lines: { start: 3, end: 8 },
      },
      { message: 'other', detail: ['why'], url: null, lines: null },
    ]);
    expect(lines()).toEqual([[null, 'system', 'Warning: stray']]);

    output.handle(trace(...Array.from({ length: 60 }, (_, at) => warning('v1', `w${at}`))));
    expect(journal.getStep('v1')?.warnings).toHaveLength(50);
  });

  test('reads resolved base images and their digests from FROM steps', () => {
    const { output } = setup('buildkit');

    output.handle(
      trace(
        vertex('a', { name: '[base 1/2] FROM docker.io/library/alpine:3' }),
        vertex('b', { name: `FROM docker.io/library/nginx:1@${DIGEST}` }),
        vertex('c', { name: `[stage-1 1/1] FROM docker.io/library/alpine:3@${DIGEST}` }),
        vertex('d', { name: 'FROM docker.io/library/nginx:1' }),
        vertex('e', { name: '[2/2] RUN echo FROM x' }),
      ),
    );

    expect(output.bases).toEqual([
      { reference: 'docker.io/library/alpine:3', digest: DIGEST },
      { reference: 'docker.io/library/nginx:1', digest: DIGEST },
    ]);
  });

  test('reads the Git commit from the source step', () => {
    const { output } = setup('buildkit');
    output.handle(
      trace(vertex('g', { name: '[internal] load git source https://g.test/a.git#v1' })),
    );

    output.handle(trace(logEntry('g', 'fetching\n')));
    expect(output.gitCommit).toBeNull();
    output.handle(
      trace(logEntry('g', `${'c'.repeat(40)}\trefs/tags/v1\n`), logEntry('g', `${COMMIT}\n`)),
    );
    expect(output.gitCommit).toBe(COMMIT);
    output.handle(trace(logEntry('g', 'x'.repeat(9000)), logEntry('g', `${'d'.repeat(40)}\n`)));
    expect(output.gitCommit).toBe(COMMIT);
  });

  test('takes the image ID and ignores anything else', () => {
    const { output, lines } = setup('buildkit');

    output.handle(null);
    output.handle({ stream: 'x' });
    output.handle({ id: 'moby.buildkit.trace', aux: 5 });
    output.handle({ id: 'moby.image.id' });
    expect(output.imageId).toBeUndefined();
    output.handle({ id: 'moby.image.id', aux: { ID: DIGEST } });
    output.handle(trace(encodeBytesField(3, encodeBytesField(1, 'nope'))));

    expect(output.imageId).toBe(DIGEST);
    expect(lines()).toEqual([]);
  });

  test('settles running steps at the end', () => {
    const { journal, output } = setup('buildkit');
    output.handle(trace(vertex('a', { name: 'a', started: 1 }), vertex('p', { name: 'p' })));

    output.finish(true);

    expect(journal.getStep('a')).toMatchObject({
      state: 'failed',
      finishedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(journal.getStep('p')?.state).toBe('pending');

    const ok = setup('buildkit');
    ok.output.handle(trace(vertex('b', { name: 'b', started: 1 })));
    ok.output.finish(false);
    expect(ok.journal.getStep('b')?.state).toBe('done');
  });
});

describe('classic output', () => {
  test('splits steps, marks cached ones and keeps the last image ID', () => {
    const { journal, output, lines } = setup('classic', 'FROM alpine\nRUN true\nRUN false');

    output.handle({ status: 'Pulling from library/alpine', id: 'latest' });
    output.handle({ status: 'Downloading', progressDetail: { current: 1 }, id: 'x' });
    output.handle({ status: 'Digest: x', progressDetail: {} });
    output.handle({ stream: 'Step 1/3 : FROM alpine' });
    output.handle({ aux: { ID: 'sha256:first' } });
    output.handle({ stream: 'Step 2/3 : RUN true\n' });
    output.handle({ stream: ' ---> Using cache\n' });
    output.handle({ status: 'note' });
    output.handle({ stream: 'Step 3/3 : RUN false\n' });
    output.handle({ stream: 'partial' });
    output.handle({ aux: { ID: 'sha256:last' } });
    output.handle(null);
    output.finish(true);

    expect(journal.getSteps().map((step) => [step.id, step.name, step.state])).toEqual([
      ['step-1', '[1/3] FROM alpine', 'done'],
      ['step-2', '[2/3] RUN true', 'cached'],
      ['step-3', '[3/3] RUN false', 'failed'],
    ]);
    expect(output.errorLines).toEqual({ start: 3, end: 3 });
    expect(output.imageId).toBe('sha256:last');
    expect(lines()).toEqual([
      [null, 'system', 'latest: Pulling from library/alpine'],
      [null, 'system', 'Digest: x'],
      ['step-2', 'stdout', ' ---> Using cache'],
      ['step-2', 'system', 'note'],
      ['step-3', 'stdout', 'partial'],
    ]);
  });

  test('finishes a successful last step, cached or not, and a build with no steps', () => {
    const fresh = setup('classic');
    fresh.output.handle({ stream: 'Step 1/1 : FROM alpine' });
    fresh.output.finish(false);
    expect(fresh.journal.getStep('step-1')?.state).toBe('done');

    const cached = setup('classic');
    cached.output.handle({ stream: 'Step 1/1 : RUN x' });
    cached.output.handle({ stream: ' ---> Using cache\n' });
    cached.output.finish(false);
    expect(cached.journal.getStep('step-1')?.state).toBe('cached');

    const empty = setup('classic');
    empty.output.handle({ stream: 'unterminated' });
    empty.output.finish(false);
    expect(empty.lines()).toEqual([[null, 'stdout', 'unterminated']]);
  });
});
