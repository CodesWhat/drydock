import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createStderrFallbackLogger } from './fallback-logger.js';

function capture() {
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  return {
    spy,
    records: () =>
      spy.mock.calls.map((call) => JSON.parse(`${call[0]}`) as Record<string, unknown>),
  };
}

describe('docker fallback logger mutant coverage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-04T05:06:07.000Z'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test('stamps ts, level and logger name on every record', () => {
    const out = capture();
    createStderrFallbackLogger().warn('hi');
    expect(out.records()).toStrictEqual([
      {
        ts: '2026-03-04T05:06:07.000Z',
        level: 'warn',
        logger: 'drydock-watcher-fallback',
        msg: 'hi',
      },
    ]);
  });

  test.each(['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const)(
    '%s writes a record at its own level',
    (level) => {
      const out = capture();
      (createStderrFallbackLogger() as any)[level]('m');
      expect(out.records().map((record) => record.level)).toStrictEqual([level]);
    },
  );

  test('a string-first call with a second argument records it as context', () => {
    const out = capture();
    createStderrFallbackLogger().info('msg', { a: 1 });
    expect(out.records()[0]).toMatchObject({ msg: 'msg', context: { a: 1 } });
  });

  test('a string-only call has no context and no args keys', () => {
    const out = capture();
    createStderrFallbackLogger().info('msg');
    const record = out.records()[0];
    expect(Object.keys(record)).not.toContain('context');
    expect(Object.keys(record)).not.toContain('args');
  });

  test('a string-first call keeps trailing arguments in args', () => {
    const out = capture();
    createStderrFallbackLogger().info('msg', { a: 1 }, 'tail', 5n);
    expect(out.records()[0]).toMatchObject({
      msg: 'msg',
      context: { a: 1 },
      args: ['tail', '5'],
    });
  });

  test('an object-first call with a string second argument uses the string as the message', () => {
    const out = capture();
    createStderrFallbackLogger().info({ a: 1 }, 'the message');
    const record = out.records()[0];
    expect(record).toMatchObject({ msg: 'the message', context: { a: 1 } });
    expect(Object.keys(record)).not.toContain('args');
  });

  test('an object-only call gets the fallback message, the object as context and no args', () => {
    const out = capture();
    createStderrFallbackLogger().info({ a: 1 });
    const record = out.records()[0];
    expect(record).toMatchObject({ msg: 'watcher logger fallback event', context: { a: 1 } });
    expect(Object.keys(record)).not.toContain('args');
  });

  test('an object-first call with a non-string second argument keeps that argument in args', () => {
    const out = capture();
    createStderrFallbackLogger().info({ a: 1 }, { b: 2 }, 'tail');
    expect(out.records()[0]).toMatchObject({
      msg: 'watcher logger fallback event',
      context: { a: 1 },
      args: [{ b: 2 }, 'tail'],
    });
  });

  test('a call with an undefined first argument keeps the message argument', () => {
    const out = capture();
    createStderrFallbackLogger().info(undefined, 'x');
    const record = out.records()[0];
    expect(record.msg).toBe('x');
    expect(record).not.toHaveProperty('context');
  });

  test('a call with an undefined first and non-string second argument keeps the second as an arg', () => {
    const out = capture();
    createStderrFallbackLogger().info(undefined, { a: 1 });
    const record = out.records()[0];
    expect(record.msg).toBe('watcher logger fallback event');
    expect(record.args).toStrictEqual([{ a: 1 }]);
  });

  test('a call with no arguments gets the fallback message and nothing else', () => {
    const out = capture();
    createStderrFallbackLogger().info();
    const record = out.records()[0];
    expect(record.msg).toBe('watcher logger fallback event');
    expect(Object.keys(record).sort()).toStrictEqual(['level', 'logger', 'msg', 'ts']);
  });

  test('child merges its bindings over the parent bindings', () => {
    const out = capture();
    const child = createStderrFallbackLogger({ a: 1, b: 1 }).child({ b: 2, c: 3 });
    child.info('m');
    expect(out.records()[0]).toMatchObject({ a: 1, b: 2, c: 3 });
  });

  test('child with no bindings keeps the parent bindings', () => {
    const out = capture();
    createStderrFallbackLogger({ a: 1 }).child().info('m');
    expect(out.records()[0]).toMatchObject({ a: 1 });
  });

  test('child ignores bindings that are not an object', () => {
    const out = capture();
    createStderrFallbackLogger({ a: 1 })
      .child('xyz' as unknown as Record<string, unknown>)
      .info('m');
    const record = out.records()[0];
    expect(Object.keys(record).sort()).toStrictEqual(['a', 'level', 'logger', 'msg', 'ts']);
  });

  test('child ignores null bindings', () => {
    const out = capture();
    createStderrFallbackLogger({ a: 1 })
      .child(null as unknown as Record<string, unknown>)
      .info('m');
    expect(out.records()[0]).toMatchObject({ a: 1, msg: 'm' });
  });

  test('falls back to a plain line when the record cannot be serialised', () => {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const bad = {
      toJSON: () => {
        throw new Error('nope');
      },
    };
    createStderrFallbackLogger().error('broken', bad);
    expect(spy).toHaveBeenCalledWith('error: broken\n');
  });

  test('never throws when stderr itself fails', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => {
      throw new Error('closed');
    });
    expect(() => createStderrFallbackLogger().error('x')).not.toThrow();
  });
});
