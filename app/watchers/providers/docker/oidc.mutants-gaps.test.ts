import { describe, expect, test, vi } from 'vitest';

import { handleTokenErrorResponse } from './oidc.js';

describe('handleTokenErrorResponse debug logging', () => {
  test('logs that it is waiting while the user has not authorized yet', () => {
    const log = { debug: vi.fn() };

    const result = handleTokenErrorResponse(
      { response: { data: { error: 'authorization_pending' } } },
      1000,
      { watcherName: 'w', log },
    );

    expect(result).toEqual({ continuePolling: true, newIntervalMs: 1000 });
    expect(log.debug).toHaveBeenCalledWith(
      'OIDC device authorization for w: waiting for user authorization...',
    );
  });

  test('logs the widened interval when the server asks to slow down', () => {
    const log = { debug: vi.fn() };

    const result = handleTokenErrorResponse({ response: { data: { error: 'slow_down' } } }, 1000, {
      watcherName: 'w',
      log,
    });

    expect(result).toEqual({ continuePolling: true, newIntervalMs: 6000 });
    expect(log.debug).toHaveBeenCalledWith(
      'OIDC device authorization for w: slowing down, new interval=6000ms',
    );
  });

  test('an error payload without a code is reported with its description', () => {
    const log = { debug: vi.fn() };

    expect(() =>
      handleTokenErrorResponse({ response: { data: { error_description: 'bad' } } }, 1000, {
        watcherName: 'w',
        log,
      }),
    ).toThrow('OIDC device authorization for w failed: bad');
    expect(log.debug).not.toHaveBeenCalled();
  });
});
