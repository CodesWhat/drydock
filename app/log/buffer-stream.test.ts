import { Writable } from 'node:stream';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { exitAfterLog } from '../util/exit-after-log.js';

const { mockGetLogLevel, mockGetLogFormat, mockGetLogBufferEnabled, mockGetLogTimestampsEnabled } =
  vi.hoisted(() => ({
    mockGetLogLevel: vi.fn(() => 'info'),
    mockGetLogFormat: vi.fn(() => 'json'),
    mockGetLogBufferEnabled: vi.fn(() => true),
    mockGetLogTimestampsEnabled: vi.fn(() => true),
  }));

vi.mock('../configuration', () => ({
  getLogLevel: mockGetLogLevel,
  getLogFormat: mockGetLogFormat,
  getLogTimestampsEnabled: mockGetLogTimestampsEnabled,
  getLogBufferEnabled: mockGetLogBufferEnabled,
}));

/**
 * Tests for the bufferStream Writable defined in log/index.ts.
 * We import the logger module to trigger creation of the Writable,
 * then exercise it by logging through pino, which writes to the stream.
 */
describe('Logger bufferStream integration', () => {
  async function createLoggerAndBuffer() {
    vi.resetModules();
    var [{ default: logger }, { getEntries }] = await Promise.all([
      import('./index.js'),
      import('./buffer.js'),
    ]);
    return { logger, getEntries };
  }

  async function findBufferedEntry(
    getEntries: (options: { tail: number }) => Array<Record<string, unknown>>,
    predicate: (entry: Record<string, unknown>) => boolean,
  ) {
    let found: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      found = getEntries({ tail: 1000 }).find(predicate);
      expect(found).toBeDefined();
    });
    return found;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetLogLevel.mockReturnValue('info');
    mockGetLogFormat.mockReturnValue('json');
    mockGetLogBufferEnabled.mockReturnValue(true);
    mockGetLogTimestampsEnabled.mockReturnValue(true);
  });

  test('should buffer log entries when logger writes', async () => {
    var { logger, getEntries } = await createLoggerAndBuffer();

    // Fill some entries so we can look for a unique message
    var marker = `test-marker-${Date.now()}`;
    logger.info({ component: 'test-comp' }, marker);

    var found = await findBufferedEntry(getEntries, (e) => e.msg === marker);
    expect(found.component).toBe('test-comp');
    expect(found.level).toBe('info');
  });

  test('should default component to logger name when component is not set', async () => {
    var { logger, getEntries } = await createLoggerAndBuffer();
    var marker = `no-comp-${Date.now()}`;
    logger.warn(marker);

    var found = await findBufferedEntry(getEntries, (e) => e.msg === marker);
    // Should fall back to the logger name 'drydock'
    expect(found.component).toBe('drydock');
  });

  test('should map pino numeric levels to labels', async () => {
    var { logger, getEntries } = await createLoggerAndBuffer();
    var marker = `level-test-${Date.now()}`;
    logger.error(marker);

    var found = await findBufferedEntry(getEntries, (e) => e.msg === marker);
    expect(found.level).toBe('error');
  });

  test('should handle entries with empty msg', async () => {
    var { logger, getEntries } = await createLoggerAndBuffer();
    // Logging with only metadata, no message string
    logger.info({ component: 'empty-msg' }, '');

    var found = await findBufferedEntry(getEntries, (e) => e.component === 'empty-msg');
    expect(found.msg).toBe('');
  });

  test('should not buffer log entries when log buffer is disabled', async () => {
    mockGetLogBufferEnabled.mockReturnValue(false);
    var { logger, getEntries } = await createLoggerAndBuffer();
    var marker = `disabled-marker-${Date.now()}`;
    logger.info({ component: 'disabled-comp' }, marker);

    var entries = getEntries({ tail: 1000 });
    expect(entries.find((e) => e.msg === marker)).toBeUndefined();
  });

  test('keeps the buffered timestamp when JSON console output omits it', async () => {
    mockGetLogTimestampsEnabled.mockReturnValue(false);
    const { logger, getEntries } = await createLoggerAndBuffer();
    const marker = 'console-output-without-timestamp';
    const startedAt = Date.now();
    const originalWrite = process.stdout.write;
    let line: string | undefined;
    const spy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: string | Uint8Array, callback?: (err?: Error) => void) => {
        const text = chunk.toString();
        if (text.includes(marker)) {
          line = text;
          if (typeof callback === 'function') callback();
          return true;
        }
        return originalWrite.call(process.stdout, chunk, callback);
      });

    try {
      logger.info(marker);
    } finally {
      spy.mockRestore();
    }
    expect(JSON.parse(line!)).toMatchObject({ msg: marker });
    expect(JSON.parse(line!)).not.toHaveProperty('time');
    const entry = await findBufferedEntry(getEntries, (item) => item.msg === marker);
    expect(entry.timestamp).toBeGreaterThanOrEqual(startedAt);
  });

  test('drains every timestamp-free JSON startup diagnostic before exiting', async () => {
    mockGetLogTimestampsEnabled.mockReturnValue(false);
    const { logger } = await createLoggerAndBuffer();
    const marker = 'timestamp-free startup diagnostic';
    const expected = [`${marker} 1`, `${marker} 2`, `${marker} 3`];
    const completed: string[] = [];
    const delayedStdout = new Writable({
      write(chunk, _encoding, callback) {
        setImmediate(() => {
          completed.push(chunk.toString());
          callback();
        });
      },
    });
    const originalWrite = process.stdout.write;
    const stdout = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: string | Uint8Array, callback?: (err?: Error) => void) => {
        const text = chunk.toString();
        if (text === '' || text.includes(marker)) return delayedStdout.write(chunk, callback);
        return originalWrite.call(process.stdout, chunk, callback);
      });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      expect(completed.slice(0, -1).map((line) => JSON.parse(line).msg)).toEqual(expected);
      expect(completed.at(-1)).toBe('');
      return undefined as never;
    });
    try {
      for (const message of expected) logger.fatal(message);
      await exitAfterLog(1);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    } finally {
      exit.mockRestore();
      stdout.mockRestore();
    }
  });
});
