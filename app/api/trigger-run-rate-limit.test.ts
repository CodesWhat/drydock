const { mockGetServerConfiguration } = vi.hoisted(() => ({
  mockGetServerConfiguration: vi.fn(),
}));

vi.mock('../configuration/index.js', () => ({
  getServerConfiguration: mockGetServerConfiguration,
}));

import {
  getTriggerRunRateLimitOptions,
  TRIGGER_RUN_RATE_LIMIT_MAX,
  TRIGGER_RUN_RATE_LIMIT_WINDOW_MS,
} from './trigger-run-rate-limit.js';

describe('getTriggerRunRateLimitOptions', () => {
  beforeEach(() => {
    mockGetServerConfiguration.mockReset();
  });

  test('caps trigger runs per minute and keys by IP when identity keying is off', () => {
    mockGetServerConfiguration.mockReturnValue({});

    const options = getTriggerRunRateLimitOptions();

    expect(options).toEqual({
      windowMs: TRIGGER_RUN_RATE_LIMIT_WINDOW_MS,
      max: TRIGGER_RUN_RATE_LIMIT_MAX,
      standardHeaders: true,
      legacyHeaders: false,
      validate: { xForwardedForHeader: false },
      handler: expect.any(Function),
      message: 'Trigger run rate limit exceeded. Max 60 per minute.',
    });
    expect(TRIGGER_RUN_RATE_LIMIT_WINDOW_MS).toBe(60_000);
    expect(TRIGGER_RUN_RATE_LIMIT_MAX).toBe(60);
  });

  test('keys by the authenticated identity when identity keying is on', () => {
    mockGetServerConfiguration.mockReturnValue({ ratelimit: { identitykeying: true } });

    const options = getTriggerRunRateLimitOptions();

    expect(options.keyGenerator).toEqual(expect.any(Function));
  });
});
