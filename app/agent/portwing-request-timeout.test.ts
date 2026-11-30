import {
  AGENT_REQUEST_CANCELLED_CODE,
  AgentRequestCancelledError,
  AgentRequestTimeoutError,
  isAgentRequestTimeoutError,
} from './AgentRequestTimeoutError.js';
import {
  clampTimeoutHintMs,
  containerStopArgs,
  containerStopArgsBestEffort,
  controllerTimeoutForHint,
  longRequestTimeoutHintMs,
} from './portwing-request-timeout.js';

describe('portwing request timeout hints', () => {
  test('clamps to 1 s .. 15 min', () => {
    expect(clampTimeoutHintMs(0)).toBe(1000);
    expect(clampTimeoutHintMs(999)).toBe(1000);
    expect(clampTimeoutHintMs(1500.9)).toBe(1500);
    expect(clampTimeoutHintMs(900_001)).toBe(900_000);
  });

  test('controller timer is hint + 5 s, or 30 s without a hint', () => {
    expect(controllerTimeoutForHint(undefined)).toBe(30_000);
    expect(controllerTimeoutForHint(60_000)).toBe(65_000);
    expect(controllerTimeoutForHint(10_000_000)).toBe(905_000);
  });

  test.each([
    ['POST', '/containers/abc/stop?t=60', 75_000],
    ['POST', '/v1.43/containers/abc/restart?t=30&x=1', 45_000],
    ['POST', '/containers/abc/stop?t=11', 26_000],
    ['POST', '/containers/abc/stop?t=-1', 900_000],
    ['POST', '/containers/abc/stop?t=99999', 900_000],
    ['POST', '/containers/abc/stop?t=10', undefined],
    ['POST', '/containers/abc/stop?t=0', undefined],
    ['POST', '/containers/abc/stop', undefined],
    ['POST', '/containers/abc/stop?t=soon', undefined],
    ['post', '/containers/abc/wait?condition=next-exit', 900_000],
    ['POST', '/images/load', 900_000],
    ['POST', '/images/prune?filters=x', 900_000],
    ['POST', '/containers/prune/', 900_000],
    ['PUT', '/containers/abc/archive?path=/tmp', 900_000],
    ['PUT', '/containers/abc/other', undefined],
    ['GET', '/containers/abc/archive', undefined],
    ['POST', '/containers/abc/start', undefined],
  ])('%s %s -> %s', (method, target, expected) => {
    expect(longRequestTimeoutHintMs(method, target)).toBe(expected);
  });
});

describe('AgentRequestTimeoutError', () => {
  test('says the operation may still have completed', () => {
    const bare = new AgentRequestTimeoutError();
    expect(bare.code).toBe('request_timeout');
    expect(bare.name).toBe('AgentRequestTimeoutError');
    expect(bare.message).toContain('may still have completed');
    const withDetail = new AgentRequestTimeoutError('docker request exceeded 1m');
    expect(withDetail.message).toMatch(/^docker request exceeded 1m\. .*may still have completed/);
  });
});

describe('AgentRequestCancelledError', () => {
  test('carries the stable cancelled code', () => {
    const cancelled = new AgentRequestCancelledError();
    expect(cancelled.code).toBe(AGENT_REQUEST_CANCELLED_CODE);
    expect(cancelled.name).toBe('AgentRequestCancelledError');
    expect(cancelled.message).toBe('request cancelled');
    expect(new AgentRequestCancelledError('stopped').message).toBe('stopped');
  });
});

describe('isAgentRequestTimeoutError', () => {
  test.each([
    [new AgentRequestTimeoutError(), true],
    [Object.assign(new Error('x'), { code: 'request_timeout' }), true],
    [Object.assign(new Error('x'), { json: { reason: 'request_timeout' } }), true],
    [Object.assign(new Error('x'), { json: { reason: 'request-timeout' } }), true],
    [Object.assign(new Error('x'), { json: { reason: 'timeout' } }), false],
    [Object.assign(new Error('x'), { json: null }), false],
    [Object.assign(new Error('x'), { json: 'request_timeout' }), false],
    [new Error('request_timeout'), false],
    ['request_timeout', false],
    [null, false],
    [undefined, false],
  ])('isAgentRequestTimeoutError(%o) is %s', (error, expected) => {
    expect(isAgentRequestTimeoutError(error)).toBe(expected);
  });
});

describe('containerStopArgs', () => {
  test.each([
    [{ Config: { StopTimeout: 60 } }, [{ t: 60 }]],
    [{ Config: { StopTimeout: 0 } }, [{ t: 0 }]],
    [{ Config: { StopTimeout: -1 } }, [{ t: -1 }]],
    [{ Config: { StopTimeout: null } }, []],
    [{ Config: { StopTimeout: 1.5 } }, []],
    [{ Config: { StopTimeout: '60' } }, []],
    [{ Config: {} }, []],
    [{}, []],
    [null, []],
    [undefined, []],
  ])('%j maps to %j', (inspection, expected) => {
    expect(containerStopArgs(inspection)).toEqual(expected);
  });

  test('a stop timeout above the default turns into a hint through the stop target', () => {
    const [{ t }] = containerStopArgs({ Config: { StopTimeout: 60 } }) as [{ t: number }];
    expect(longRequestTimeoutHintMs('POST', `/containers/abc/stop?t=${t}`)).toBe(75_000);
  });
});

describe('containerStopArgsBestEffort', () => {
  test('reads the stop timeout from an inspect', async () => {
    const inspect = vi.fn().mockResolvedValue({ Config: { StopTimeout: 45 } });
    await expect(containerStopArgsBestEffort({ inspect })).resolves.toEqual([{ t: 45 }]);
  });

  test('falls back to no argument when the inspect fails', async () => {
    const inspect = vi.fn().mockRejectedValue(new Error('inspect failed'));
    await expect(containerStopArgsBestEffort({ inspect })).resolves.toEqual([]);
  });
});
