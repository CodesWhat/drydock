import { withRetry } from './http-retry.js';

function axiosError(status: number, headers: Record<string, string> = {}) {
  const err = new Error(`status ${status}`) as Error & {
    response: { status: number; headers: Record<string, string> };
  };
  err.response = { status, headers };
  return err;
}

function networkError(code?: string) {
  const err = new Error('network failed') as Error & { code?: string };
  if (code !== undefined) {
    err.code = code;
  }
  return err;
}

const OK = { status: 200, headers: {}, data: 'ok' };

function createLogger() {
  const messages: string[] = [];
  return { messages, debug: (message: string) => void messages.push(message) };
}

async function settle<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
  const settled = promise.then(
    (value) => ({ status: 'fulfilled', value }) as PromiseFulfilledResult<T>,
    (reason) => ({ status: 'rejected', reason }) as PromiseRejectedResult,
  );
  await vi.runAllTimersAsync();
  return settled;
}

describe('withRetry mutants', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('response-less errors', () => {
    test('an error without a code is thrown at once and never retried', async () => {
      const failure = new Error('plain failure');
      const request = vi.fn().mockRejectedValue(failure);
      const result = await settle(withRetry(request));
      expect(result.status).toBe('rejected');
      expect((result as PromiseRejectedResult).reason).toBe(failure);
      expect(request).toHaveBeenCalledTimes(1);
    });

    test('an error with a code outside the retryable list is thrown at once', async () => {
      const request = vi.fn().mockRejectedValue(networkError('EACCES'));
      await settle(withRetry(request));
      expect(request).toHaveBeenCalledTimes(1);
    });

    test('an error whose response is null is a network error, not an HTTP error', async () => {
      const failure = Object.assign(new Error('odd'), { response: null, code: 'ECONNRESET' });
      const request = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(OK);
      const result = await settle(withRetry(request));
      expect(result).toEqual({ status: 'fulfilled', value: OK });
      expect(request).toHaveBeenCalledTimes(2);
    });

    test('an error whose response is a string is not an HTTP error', async () => {
      const failure = Object.assign(new Error('odd'), { response: 'nope', code: 'ETIMEDOUT' });
      const request = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(OK);
      const result = await settle(withRetry(request));
      expect(result).toEqual({ status: 'fulfilled', value: OK });
    });

    test('every default retryable network code is retried', async () => {
      for (const code of ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN']) {
        const request = vi.fn().mockRejectedValueOnce(networkError(code)).mockResolvedValueOnce(OK);
        const result = await settle(withRetry(request));
        expect(result).toEqual({ status: 'fulfilled', value: OK });
        expect(request).toHaveBeenCalledTimes(2);
      }
    });

    test('a non-string code is not retryable', async () => {
      const failure = Object.assign(new Error('odd'), { code: 42 });
      const request = vi.fn().mockRejectedValue(failure);
      await settle(withRetry(request));
      expect(request).toHaveBeenCalledTimes(1);
    });

    test('network retries back off 1s then 2s and stop after two retries', async () => {
      const logger = createLogger();
      const request = vi.fn().mockRejectedValue(networkError('ETIMEDOUT'));
      const result = await settle(withRetry(request, { logger }));
      expect(result.status).toBe('rejected');
      expect(request).toHaveBeenCalledTimes(3);
      expect(logger.messages).toEqual([
        'Retrying request after 1000ms (attempt 1/2, reason: ETIMEDOUT)',
        'Retrying request after 2000ms (attempt 2/2, reason: ETIMEDOUT)',
      ]);
    });

    test('network backoff is capped by backoffMaxMs', async () => {
      const logger = createLogger();
      const request = vi.fn().mockRejectedValue(networkError('ECONNRESET'));
      await settle(withRetry(request, { logger, backoffBaseMs: 1000, backoffMaxMs: 1500 }));
      expect(logger.messages).toEqual([
        'Retrying request after 1000ms (attempt 1/2, reason: ECONNRESET)',
        'Retrying request after 1500ms (attempt 2/2, reason: ECONNRESET)',
      ]);
    });

    test('network backoff uses the configured base', async () => {
      const logger = createLogger();
      const request = vi.fn().mockRejectedValue(networkError('ECONNRESET'));
      await settle(withRetry(request, { logger, backoffBaseMs: 10 }));
      expect(logger.messages).toEqual([
        'Retrying request after 10ms (attempt 1/2, reason: ECONNRESET)',
        'Retrying request after 20ms (attempt 2/2, reason: ECONNRESET)',
      ]);
    });

    test('retryDelayMs overrides the network backoff but is still capped', async () => {
      const logger = createLogger();
      const request = vi.fn().mockRejectedValue(networkError('EAI_AGAIN'));
      await settle(withRetry(request, { logger, retryDelayMs: () => 90_000, backoffMaxMs: 5000 }));
      expect(logger.messages[0]).toBe(
        'Retrying request after 5000ms (attempt 1/2, reason: EAI_AGAIN)',
      );

      const second = createLogger();
      await settle(
        withRetry(vi.fn().mockRejectedValue(networkError('EAI_AGAIN')), {
          logger: second,
          retryDelayMs: () => 7,
        }),
      );
      expect(second.messages[0]).toBe(
        'Retrying request after 7ms (attempt 1/2, reason: EAI_AGAIN)',
      );
    });

    test('retryDelayMs returning undefined falls back to the backoff', async () => {
      const logger = createLogger();
      await settle(
        withRetry(vi.fn().mockRejectedValue(networkError('ETIMEDOUT')), {
          logger,
          retryDelayMs: () => undefined,
        }),
      );
      expect(logger.messages[0]).toBe(
        'Retrying request after 1000ms (attempt 1/2, reason: ETIMEDOUT)',
      );
    });

    test('network retries are bounded by maxRetries as well', async () => {
      const request = vi.fn().mockRejectedValue(networkError('ETIMEDOUT'));
      await settle(withRetry(request, { maxRetries: 1, maxNetworkRetries: 5 }));
      expect(request).toHaveBeenCalledTimes(2);
    });

    test('maxNetworkRetries bounds network retries below maxRetries', async () => {
      const request = vi.fn().mockRejectedValue(networkError('ETIMEDOUT'));
      await settle(withRetry(request, { maxRetries: 9, maxNetworkRetries: 1 }));
      expect(request).toHaveBeenCalledTimes(2);
    });

    test('a custom retryable code list replaces the default one', async () => {
      const request = vi.fn().mockRejectedValue(networkError('ETIMEDOUT'));
      await settle(withRetry(request, { retryableNetworkErrorCodes: ['EPIPE'] }));
      expect(request).toHaveBeenCalledTimes(1);

      const epipe = vi.fn().mockRejectedValueOnce(networkError('EPIPE')).mockResolvedValueOnce(OK);
      const result = await settle(withRetry(epipe, { retryableNetworkErrorCodes: ['EPIPE'] }));
      expect(result).toEqual({ status: 'fulfilled', value: OK });
    });

    test('the log line names the request label', async () => {
      const logger = createLogger();
      await settle(
        withRetry(vi.fn().mockRejectedValue(networkError('ETIMEDOUT')), {
          logger,
          requestLabel: 'ghcr.io GET /v2/x',
        }),
      );
      expect(logger.messages[0]).toBe(
        'Retrying ghcr.io GET /v2/x after 1000ms (attempt 1/2, reason: ETIMEDOUT)',
      );
    });
  });

  describe('HTTP status retries', () => {
    test('the log line without a label says "request"', async () => {
      const logger = createLogger();
      const request = vi.fn().mockRejectedValueOnce(axiosError(429)).mockResolvedValueOnce(OK);
      await settle(withRetry(request, { logger }));
      expect(logger.messages).toEqual([
        'Retrying request after 1000ms (attempt 1/3, reason: HTTP 429)',
      ]);
    });

    test('the log line with a label names it', async () => {
      const logger = createLogger();
      const request = vi.fn().mockRejectedValueOnce(axiosError(503)).mockResolvedValueOnce(OK);
      await settle(withRetry(request, { logger, requestLabel: 'hub GET /v2/tags' }));
      expect(logger.messages).toEqual([
        'Retrying hub GET /v2/tags after 1000ms (attempt 1/3, reason: HTTP 503)',
      ]);
    });

    test('backoff doubles per attempt and is capped', async () => {
      const logger = createLogger();
      const request = vi.fn().mockRejectedValue(axiosError(429));
      const result = await settle(
        withRetry(request, { logger, backoffBaseMs: 100, backoffMaxMs: 250, maxRetries: 3 }),
      );
      expect(result.status).toBe('rejected');
      expect(request).toHaveBeenCalledTimes(4);
      expect(logger.messages.map((m) => /after (\d+)ms/.exec(m)?.[1])).toEqual([
        '100',
        '200',
        '250',
      ]);
    });

    test('Retry-After seconds win over backoff, a date is measured from now', async () => {
      const logger = createLogger();
      const request = vi
        .fn()
        .mockRejectedValueOnce(axiosError(429, { 'retry-after': '7' }))
        .mockRejectedValueOnce(axiosError(429, { 'retry-after': 'Thu, 01 Jan 2026 00:00:09 GMT' }))
        .mockResolvedValueOnce(OK);
      await settle(withRetry(request, { logger, backoffMaxMs: 60_000 }));
      const delays = logger.messages.map((m) => /after (\d+)ms/.exec(m)?.[1]);
      expect(delays[0]).toBe('7000');
      expect(Number(delays[1])).toBeGreaterThan(0);
      expect(Number(delays[1])).toBeLessThanOrEqual(9000);
    });

    test('a Retry-After date in the past retries at once', async () => {
      const logger = createLogger();
      const request = vi
        .fn()
        .mockRejectedValueOnce(axiosError(429, { 'retry-after': 'Wed, 01 Jan 2025 00:00:00 GMT' }))
        .mockResolvedValueOnce(OK);
      await settle(withRetry(request, { logger }));
      expect(logger.messages[0]).toContain('after 0ms');
    });

    test('a decimal or junk Retry-After falls back to the backoff', async () => {
      for (const value of ['1.5', 'soon', '']) {
        const logger = createLogger();
        const request = vi
          .fn()
          .mockRejectedValueOnce(axiosError(429, { 'retry-after': value }))
          .mockResolvedValueOnce(OK);
        await settle(withRetry(request, { logger, backoffBaseMs: 40 }));
        expect(logger.messages[0]).toContain('after 40ms');
      }
    });

    test('Retry-After is capped by backoffMaxMs', async () => {
      const logger = createLogger();
      const request = vi
        .fn()
        .mockRejectedValueOnce(axiosError(429, { 'retry-after': '3600' }))
        .mockResolvedValueOnce(OK);
      await settle(withRetry(request, { logger, backoffMaxMs: 2000 }));
      expect(logger.messages[0]).toContain('after 2000ms');
    });

    test('retryDelayMs beats Retry-After', async () => {
      const logger = createLogger();
      const request = vi
        .fn()
        .mockRejectedValueOnce(axiosError(429, { 'retry-after': '30' }))
        .mockResolvedValueOnce(OK);
      await settle(withRetry(request, { logger, retryDelayMs: () => 5 }));
      expect(logger.messages[0]).toContain('after 5ms');
    });

    test('a status outside the retryable list is thrown at once', async () => {
      const failure = axiosError(500);
      const request = vi.fn().mockRejectedValue(failure);
      const result = await settle(withRetry(request));
      expect((result as PromiseRejectedResult).reason).toBe(failure);
      expect(request).toHaveBeenCalledTimes(1);
    });

    test('the retryable status list is replaceable', async () => {
      const request = vi.fn().mockRejectedValueOnce(axiosError(502)).mockResolvedValueOnce(OK);
      const result = await settle(withRetry(request, { retryableStatuses: [502] }));
      expect(result).toEqual({ status: 'fulfilled', value: OK });

      const notRetried = vi.fn().mockRejectedValue(axiosError(429));
      await settle(withRetry(notRetried, { retryableStatuses: [502] }));
      expect(notRetried).toHaveBeenCalledTimes(1);
    });

    test('retryPredicate can make an otherwise unlisted status retryable', async () => {
      const predicate = vi.fn().mockReturnValue(true);
      const request = vi.fn().mockRejectedValueOnce(axiosError(500)).mockResolvedValueOnce(OK);
      const result = await settle(withRetry(request, { retryPredicate: predicate }));
      expect(result).toEqual({ status: 'fulfilled', value: OK });
      expect(predicate).toHaveBeenCalledTimes(1);
    });

    test('a false retryPredicate does not retry', async () => {
      const request = vi.fn().mockRejectedValue(axiosError(500));
      await settle(withRetry(request, { retryPredicate: () => false }));
      expect(request).toHaveBeenCalledTimes(1);
    });

    test('maxRetries bounds the attempts and the last error is thrown', async () => {
      const last = axiosError(429);
      const request = vi.fn().mockRejectedValueOnce(axiosError(429)).mockRejectedValueOnce(last);
      const result = await settle(withRetry(request, { maxRetries: 1 }));
      expect(request).toHaveBeenCalledTimes(2);
      expect((result as PromiseRejectedResult).reason).toBe(last);
    });

    test('maxRetries of zero never retries', async () => {
      const request = vi.fn().mockRejectedValue(axiosError(429));
      await settle(withRetry(request, { maxRetries: 0 }));
      expect(request).toHaveBeenCalledTimes(1);
    });

    test('the delay is really waited before the next attempt', async () => {
      const request = vi.fn().mockRejectedValueOnce(axiosError(429)).mockResolvedValueOnce(OK);
      const promise = withRetry(request, { backoffBaseMs: 500 });
      await vi.advanceTimersByTimeAsync(499);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(2);
      await expect(promise).resolves.toEqual(OK);
    });
  });
});
