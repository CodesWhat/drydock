import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import debounce from './debounce.js';

describe('debounce', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('trailing (default)', () => {
    test('runs once after the delay with the latest arguments', () => {
      const fn = vi.fn();
      const debounced = debounce(fn, 100);

      debounced('a');
      debounced('b');
      debounced('c');
      expect(fn).not.toHaveBeenCalled();

      vi.advanceTimersByTime(100);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn).toHaveBeenCalledWith('c');
    });

    test('restarts the timer on every call', () => {
      const fn = vi.fn();
      const debounced = debounce(fn, 100);

      debounced();
      vi.advanceTimersByTime(80);
      debounced();
      vi.advanceTimersByTime(80);
      expect(fn).not.toHaveBeenCalled();

      vi.advanceTimersByTime(20);
      expect(fn).toHaveBeenCalledTimes(1);
    });

    test('re-arms after firing', () => {
      const fn = vi.fn();
      const debounced = debounce(fn, 50);

      debounced(1);
      vi.advanceTimersByTime(50);
      debounced(2);
      vi.advanceTimersByTime(50);

      expect(fn).toHaveBeenCalledTimes(2);
      expect(fn).toHaveBeenNthCalledWith(1, 1);
      expect(fn).toHaveBeenNthCalledWith(2, 2);
    });

    test('keeps the call-site this binding', () => {
      const seen: unknown[] = [];
      const target = {
        run: debounce(function (this: unknown) {
          seen.push(this);
        }, 10),
      };

      target.run();
      vi.advanceTimersByTime(10);

      expect(seen).toEqual([target]);
    });
  });

  describe('atStart (leading)', () => {
    test('runs immediately and ignores calls until the delay passes', () => {
      const fn = vi.fn();
      const debounced = debounce(fn, 100, true);

      debounced('first');
      debounced('second');
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn).toHaveBeenCalledWith('first');

      vi.advanceTimersByTime(100);
      debounced('third');
      expect(fn).toHaveBeenCalledTimes(2);
      expect(fn).toHaveBeenLastCalledWith('third');
    });
  });

  describe('guarantee', () => {
    test('does not restart the timer on later calls and runs with the latest arguments', () => {
      const fn = vi.fn();
      const debounced = debounce(fn, 100, false, true);

      debounced('first');
      vi.advanceTimersByTime(60);
      debounced('second');
      vi.advanceTimersByTime(40);

      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn).toHaveBeenCalledWith('second');
    });

    test('accepts a new call once the guaranteed run has fired', () => {
      const fn = vi.fn();
      const debounced = debounce(fn, 100, false, true);

      debounced('a');
      vi.advanceTimersByTime(100);
      debounced('b');
      vi.advanceTimersByTime(100);

      expect(fn).toHaveBeenCalledTimes(2);
      expect(fn).toHaveBeenLastCalledWith('b');
    });
  });
});
