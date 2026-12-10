import { describe, expect, test, vi } from 'vitest';
import { waitForExecStream } from './exec-stream.js';

type Listener = (error?: unknown) => void;

function makeSpyStream() {
  const registered = new Map<string, Listener>();
  const once = vi.fn((event: string, callback: Listener) => {
    registered.set(event, callback);
  });
  const removeListener = vi.fn();
  return { stream: { once, removeListener }, registered, once, removeListener };
}

describe('waitForExecStream mutants', () => {
  test('resolves when the stream itself is undefined', async () => {
    await expect(waitForExecStream(undefined as never)).resolves.toBeUndefined();
  });

  test('resolves when the stream is null', async () => {
    await expect(waitForExecStream(null as never)).resolves.toBeUndefined();
  });

  test('registers one listener each for end, close and error', async () => {
    const { stream, once, registered } = makeSpyStream();
    const pending = waitForExecStream(stream);
    expect(once.mock.calls.map(([event]) => event)).toStrictEqual(['end', 'close', 'error']);
    expect(registered.get('end')).toBe(registered.get('close'));
    registered.get('end')?.();
    await pending;
  });

  test('on completion removes the end, close and error listeners it registered', async () => {
    const { stream, registered, removeListener } = makeSpyStream();
    const pending = waitForExecStream(stream);
    const onDone = registered.get('close');
    const onError = registered.get('error');
    onDone?.();
    await expect(pending).resolves.toBeUndefined();
    expect(removeListener.mock.calls).toStrictEqual([
      ['end', onDone],
      ['close', onDone],
      ['error', onError],
    ]);
  });

  test('on error removes the end and close listeners and rejects with the error', async () => {
    const { stream, registered, removeListener } = makeSpyStream();
    const pending = waitForExecStream(stream);
    const onDone = registered.get('end');
    const failure = new Error('exec stream failed');
    registered.get('error')?.(failure);
    await expect(pending).rejects.toBe(failure);
    expect(removeListener.mock.calls).toStrictEqual([
      ['end', onDone],
      ['close', onDone],
    ]);
  });
});
