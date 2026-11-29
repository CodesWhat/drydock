import {
  AGENT_REQUEST_CANCELLED_CODE,
  AGENT_REQUEST_TIMEOUT_CODE,
  AGENT_REQUEST_TIMEOUT_MESSAGE,
  AgentRequestCancelledError,
  AgentRequestTimeoutError,
  clampRequestTimeoutHintMs,
  containerStopArgs,
  containerStopArgsBestEffort,
  dockerRequestTimeoutHintMs,
  isAgentRequestTimeoutError,
  requestTimerMs,
} from './request-timeout.js';

describe('request-timeout helpers', () => {
  test.each([
    [0, 1000],
    [-5, 1000],
    [999, 1000],
    [1000, 1000],
    [60_000, 60_000],
    [900_000, 900_000],
    [900_001, 900_000],
    [Number.MAX_SAFE_INTEGER, 900_000],
  ])('clamps a %d ms hint to %d ms', (hint, expected) => {
    expect(clampRequestTimeoutHintMs(hint)).toBe(expected);
  });

  test('controller timer is the hint plus 5 s, or 30 s without a hint', () => {
    expect(requestTimerMs(undefined)).toBe(30_000);
    expect(requestTimerMs(60_000)).toBe(65_000);
    expect(requestTimerMs(900_000)).toBe(905_000);
  });

  test('typed errors carry the stable codes', () => {
    const timeout = new AgentRequestTimeoutError();
    expect(timeout.code).toBe(AGENT_REQUEST_TIMEOUT_CODE);
    expect(timeout.name).toBe('AgentRequestTimeoutError');
    expect(timeout.message).toBe(AGENT_REQUEST_TIMEOUT_MESSAGE);
    expect(new AgentRequestTimeoutError('docker request exceeded 1m0s').message).toBe(
      'docker request exceeded 1m0s',
    );
    const cancelled = new AgentRequestCancelledError();
    expect(cancelled.code).toBe(AGENT_REQUEST_CANCELLED_CODE);
    expect(cancelled.name).toBe('AgentRequestCancelledError');
    expect(cancelled.message).toBe('request cancelled');
    expect(new AgentRequestCancelledError('stopped').message).toBe('stopped');
  });

  test.each([
    [new AgentRequestTimeoutError(), true],
    [Object.assign(new Error('x'), { code: 'request_timeout' }), true],
    [Object.assign(new Error('x'), { json: { reason: 'request_timeout' } }), true],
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

describe('dockerRequestTimeoutHintMs', () => {
  test.each([
    ['POST', '/containers/abc/stop?t=60', 75_000],
    ['POST', '/v1.44/containers/abc/stop?t=60', 75_000],
    ['post', '/containers/abc/restart?t=45', 60_000],
    ['POST', '/containers/abc/stop?t=16', 31_000],
    ['POST', '/containers/abc/stop?t=100000', 900_000],
    ['POST', '/containers/abc/stop?t=-1', 900_000],
    ['POST', '/containers/abc/stop?t=-30', 900_000],
  ])('%s %s hints %d ms', (method, target, expected) => {
    expect(dockerRequestTimeoutHintMs(method, target)).toBe(expected);
  });

  test.each([
    ['POST', '/containers/abc/stop'],
    ['POST', '/containers/abc/stop?t=0'],
    ['POST', '/containers/abc/stop?t=10'],
    ['POST', '/containers/abc/stop?t=15'],
    ['POST', '/containers/abc/restart?t=abc'],
    ['POST', '/containers/abc/restart?t='],
    ['POST', '/containers/abc/stop?signal=SIGKILL'],
    ['GET', '/containers/abc/json'],
    ['GET', '/containers/abc/archive'],
    ['POST', '/containers/abc/start'],
    ['POST', '/containers/create?name=x'],
    ['POST', '/images/create?fromImage=nginx'],
    ['DELETE', '/containers/abc?force=true'],
    ['GET', '/containers/abc/wait'],
  ])('%s %s needs no hint', (method, target) => {
    expect(dockerRequestTimeoutHintMs(method, target)).toBeUndefined();
  });

  test.each([
    ['POST', '/containers/abc/wait?condition=removed'],
    ['POST', '/v1.44/containers/abc/wait'],
    ['POST', '/images/load'],
    ['PUT', '/containers/abc/archive?path=/tmp'],
    ['POST', '/containers/prune'],
    ['POST', '/images/prune?filters=%7B%7D'],
    ['POST', '/volumes/prune'],
    ['POST', '/networks/prune'],
    ['POST', '/build/prune'],
  ])('%s %s gets the 15 minute ceiling', (method, target) => {
    expect(dockerRequestTimeoutHintMs(method, target)).toBe(900_000);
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
    expect(dockerRequestTimeoutHintMs('POST', `/containers/abc/stop?t=${t}`)).toBe(75_000);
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
