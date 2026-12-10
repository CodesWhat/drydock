import {
  CAPABILITY_CANCEL,
  CAPABILITY_REQUEST_TIMEOUT,
  clampTimeoutHintMs,
  containerStopArgs,
  containerStopArgsBestEffort,
  controllerTimeoutForHint,
  longRequestTimeoutHintMs,
  TIMEOUT_HINT_HEADER,
} from './portwing-request-timeout.js';

// Pins behavior of the Portwing request-timeout helpers that mutation testing showed was
// unasserted. Equivalent mutants (no observable effect) are listed in the commit report.

const MAX = 900_000;

describe('Portwing timeout contract names', () => {
  test('capabilities and header match the agent side of the contract', () => {
    expect(CAPABILITY_REQUEST_TIMEOUT).toBe('dd:request-timeout');
    expect(CAPABILITY_CANCEL).toBe('dd:cancel');
    expect(TIMEOUT_HINT_HEADER).toBe('X-Portwing-Timeout-Ms');
  });
});

describe('longRequestTimeoutHintMs path matching', () => {
  test('archive upload gets the maximum hint for a PUT, case-insensitively', () => {
    expect(longRequestTimeoutHintMs('PUT', '/containers/abc123/archive?path=/tmp')).toBe(MAX);
    expect(longRequestTimeoutHintMs('put', '/v1.43/containers/abc123/archive')).toBe(MAX);
  });

  test('a PUT to anything but an archive path keeps the default', () => {
    expect(longRequestTimeoutHintMs('PUT', '/containers/abc123/archive/extra')).toBeUndefined();
    expect(longRequestTimeoutHintMs('PUT', '/containers//archive')).toBeUndefined();
    expect(longRequestTimeoutHintMs('PUT', '/containers/abc123/wait')).toBeUndefined();
  });

  test('archive path needs a multi-character container reference', () => {
    expect(longRequestTimeoutHintMs('PUT', '/containers/a/archive')).toBe(MAX);
    expect(longRequestTimeoutHintMs('PUT', '/containers/abcdef/archive')).toBe(MAX);
    expect(longRequestTimeoutHintMs('PUT', '/containers/abc/def/archive')).toBeUndefined();
  });

  test('every trailing slash is stripped, not just one', () => {
    expect(longRequestTimeoutHintMs('POST', '/containers/abc123/wait///')).toBe(MAX);
    expect(longRequestTimeoutHintMs('PUT', '/containers/abc123/archive//')).toBe(MAX);
    expect(longRequestTimeoutHintMs('POST', '/images/load//')).toBe(MAX);
  });

  test('only PUT and POST can be long requests', () => {
    expect(longRequestTimeoutHintMs('GET', '/containers/abc123/wait')).toBeUndefined();
    expect(longRequestTimeoutHintMs('DELETE', '/containers/abc123/archive')).toBeUndefined();
    expect(longRequestTimeoutHintMs('GET', '/images/load')).toBeUndefined();
  });

  test('a POST to the archive path is not an upload', () => {
    expect(longRequestTimeoutHintMs('POST', '/containers/abc123/archive')).toBeUndefined();
  });

  test('wait, image load and prune get the maximum hint on a POST', () => {
    expect(longRequestTimeoutHintMs('POST', '/containers/abc123/wait')).toBe(MAX);
    expect(longRequestTimeoutHintMs('post', '/v1.43/containers/abc123/wait?condition=x')).toBe(MAX);
    expect(longRequestTimeoutHintMs('POST', '/images/load')).toBe(MAX);
    expect(longRequestTimeoutHintMs('POST', '/images/load?quiet=1')).toBe(MAX);
    expect(longRequestTimeoutHintMs('POST', '/images/prune')).toBe(MAX);
    expect(longRequestTimeoutHintMs('POST', '/containers/prune')).toBe(MAX);
    expect(longRequestTimeoutHintMs('POST', '/prune')).toBe(MAX);
  });

  test('wait, load and prune are matched at the end of the path only', () => {
    expect(longRequestTimeoutHintMs('POST', '/containers/abc123/wait/extra')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers//wait')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers/a/b/wait')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/images/loader')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/images/load/extra')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/images/pruned')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/prunes')).toBeUndefined();
  });

  test('a query string never leaks into the path match', () => {
    expect(longRequestTimeoutHintMs('POST', '/containers/abc123/start?x=/images/load')).toBe(
      undefined,
    );
  });

  test('unrelated POSTs keep the default', () => {
    expect(longRequestTimeoutHintMs('POST', '/containers/abc123/start')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers/create')).toBeUndefined();
  });
});

describe('longRequestTimeoutHintMs stop and restart', () => {
  test('stop and restart match at the end of the path with a multi-character reference', () => {
    expect(longRequestTimeoutHintMs('POST', '/containers/abcdef/stop?t=60')).toBe(75_000);
    expect(longRequestTimeoutHintMs('POST', '/containers/abcdef/restart?t=60')).toBe(75_000);
    expect(longRequestTimeoutHintMs('POST', '/containers/abcdef/stop/?t=60')).toBe(75_000);
    expect(longRequestTimeoutHintMs('POST', '/containers/abcdef/stop/extra?t=60')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers/abcdef/stopped?t=60')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers//stop?t=60')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers/a/b/stop?t=60')).toBeUndefined();
  });

  test('t is read from among other query parameters', () => {
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?signal=SIGTERM&t=30')).toBe(
      45_000,
    );
  });

  test('without t the default stays', () => {
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?signal=SIGTERM')).toBeUndefined();
  });

  test('t must be a whole decimal number, anchored on both ends', () => {
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=abc')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=60x')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=x60')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=0x20')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=1e3')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=6.5')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=-')).toBeUndefined();
  });

  test('a negative t means wait forever, so the maximum hint', () => {
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=-1')).toBe(MAX);
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/restart?t=-30')).toBe(MAX);
  });

  test('t of zero keeps the default', () => {
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=0')).toBeUndefined();
  });

  test('the hint is t seconds plus a 15 s grace, only when it beats the default', () => {
    // 10 s + 15 s grace = 25 s is exactly the default minus margin: not worth a hint.
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=10')).toBeUndefined();
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=11')).toBe(26_000);
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=30')).toBe(45_000);
  });

  test('a very large t is clamped to the maximum', () => {
    expect(longRequestTimeoutHintMs('POST', '/containers/abc/stop?t=99999')).toBe(MAX);
  });
});

describe('timeout hint helpers', () => {
  test('clampTimeoutHintMs bounds and truncates', () => {
    expect(clampTimeoutHintMs(10)).toBe(1_000);
    expect(clampTimeoutHintMs(1_000)).toBe(1_000);
    expect(clampTimeoutHintMs(1_500.9)).toBe(1_500);
    expect(clampTimeoutHintMs(900_000)).toBe(900_000);
    expect(clampTimeoutHintMs(5_000_000)).toBe(900_000);
  });

  test('controllerTimeoutForHint adds a 5 s margin, or defaults to 30 s without a hint', () => {
    expect(controllerTimeoutForHint(undefined)).toBe(30_000);
    expect(controllerTimeoutForHint(10_000)).toBe(15_000);
    expect(controllerTimeoutForHint(0)).toBe(6_000);
    expect(controllerTimeoutForHint(5_000_000)).toBe(905_000);
  });

  test('containerStopArgs forwards only an integer StopTimeout', () => {
    expect(containerStopArgs({ Config: { StopTimeout: 45 } })).toEqual([{ t: 45 }]);
    expect(containerStopArgs({ Config: { StopTimeout: 0 } })).toEqual([{ t: 0 }]);
    expect(containerStopArgs({ Config: { StopTimeout: -1 } })).toEqual([{ t: -1 }]);
    expect(containerStopArgs({ Config: { StopTimeout: 1.5 } })).toEqual([]);
    expect(containerStopArgs({ Config: { StopTimeout: '45' } })).toEqual([]);
    expect(containerStopArgs({ Config: {} })).toEqual([]);
    expect(containerStopArgs({})).toEqual([]);
    expect(containerStopArgs(null)).toEqual([]);
    expect(containerStopArgs(undefined)).toEqual([]);
  });

  test('containerStopArgsBestEffort inspects, and sends nothing when inspect fails', async () => {
    const inspect = vi.fn().mockResolvedValue({ Config: { StopTimeout: 20 } });
    await expect(containerStopArgsBestEffort({ inspect })).resolves.toEqual([{ t: 20 }]);
    expect(inspect).toHaveBeenCalledTimes(1);
    await expect(
      containerStopArgsBestEffort({ inspect: vi.fn().mockRejectedValue(new Error('gone')) }),
    ).resolves.toEqual([]);
  });
});
