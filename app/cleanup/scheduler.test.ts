const { mockSchedule, mockPolicies, mockResolve, mockRun, mockBusy, mockExecute } = vi.hoisted(
  () => ({
    mockSchedule: vi.fn(),
    mockPolicies: vi.fn(),
    mockResolve: vi.fn(),
    mockRun: vi.fn(),
    mockBusy: vi.fn(),
    mockExecute: vi.fn(),
  }),
);

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));
vi.mock('node-cron', () => ({ default: { schedule: mockSchedule } }));
vi.mock('./config.js', () => ({ getCleanupPolicies: mockPolicies }));
vi.mock('./engine.js', () => ({ executeCleanup: mockExecute }));
vi.mock('./run.js', () => ({
  reserveEstimate: () => (mockBusy() ? undefined : vi.fn()),
  resolvePolicyHosts: mockResolve,
  runCleanupOnHost: mockRun,
}));

import { makeApi, makeHost, makePolicy } from './cleanup.test.helpers.js';
import { getCleanupPolicyList, init, shutdown } from './scheduler.js';

const host = makeHost(makeApi().api);
const resolved = { id: host.id, host };

function jobFor(expression: string): () => void {
  const call = mockSchedule.mock.calls.find((entry) => entry[0] === expression);
  return call?.[1] as () => void;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('cleanup scheduler', () => {
  const stop = vi.fn();

  beforeEach(() => {
    shutdown();
    stop.mockReset();
    mockSchedule.mockReset().mockReturnValue({ stop });
    mockPolicies.mockReset();
    mockResolve.mockReset().mockReturnValue([resolved, { id: 'edge.docker.x' }]);
    mockRun.mockReset().mockResolvedValue(undefined);
    mockBusy.mockReset().mockReturnValue(false);
    mockExecute.mockReset();
  });

  afterAll(() => shutdown());

  test('schedules nothing when no policy is configured', () => {
    mockPolicies.mockReturnValue([]);
    init();
    expect(mockSchedule).not.toHaveBeenCalled();
    expect(getCleanupPolicyList()).toEqual([]);
  });

  test('a cron policy runs on every resolved host on schedule', async () => {
    const policy = makePolicy({ cron: '0 3 * * *' });
    mockPolicies.mockReturnValue([policy]);
    init();
    expect(mockSchedule).toHaveBeenCalledTimes(1);
    jobFor('0 3 * * *')();
    await flush();
    expect(mockRun).toHaveBeenCalledTimes(2);
    expect(mockRun).toHaveBeenCalledWith(resolved, policy, 'schedule');
    expect(getCleanupPolicyList()).toEqual([policy]);
  });

  test('a threshold-only policy schedules the check cron and runs only above the threshold', async () => {
    const policy = makePolicy({ cron: '', thresholdBytes: 100, checkCron: '*/10 * * * *' });
    mockPolicies.mockReturnValue([policy]);
    init();
    expect(mockSchedule).toHaveBeenCalledTimes(1);

    mockExecute.mockResolvedValue({ totalReclaimedBytes: 99 });
    jobFor('*/10 * * * *')();
    await flush();
    expect(mockRun).not.toHaveBeenCalled();

    mockExecute.mockResolvedValue({ totalReclaimedBytes: 100 });
    jobFor('*/10 * * * *')();
    await flush();
    expect(mockExecute).toHaveBeenCalledWith(host, policy, {
      dryRun: true,
      signal: expect.any(AbortSignal),
    });
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(mockRun).toHaveBeenCalledWith(resolved, policy, 'threshold');
  });

  test('the threshold check leaves busy hosts alone', async () => {
    mockPolicies.mockReturnValue([makePolicy({ cron: '', thresholdBytes: 1 })]);
    mockBusy.mockReturnValue(true);
    init();
    jobFor('*/15 * * * *')();
    await flush();
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockRun).not.toHaveBeenCalled();
  });

  test('a stalled host cannot accumulate requests or block healthy hosts', async () => {
    const slow = Promise.withResolvers<{ totalReclaimedBytes: number }>();
    const other = makeHost(makeApi().api, { id: 'docker.other', name: 'other' });
    mockResolve.mockReturnValue([resolved, { id: other.id, host: other }]);
    mockExecute.mockResolvedValue({ totalReclaimedBytes: 100 }).mockReturnValueOnce(slow.promise);
    mockPolicies.mockReturnValue([makePolicy({ cron: '', thresholdBytes: 100 })]);
    init();
    const tick = jobFor('*/15 * * * *');
    tick();
    await flush();
    tick();
    await flush();
    expect(mockExecute.mock.calls.map(([h]) => h.id)).toEqual([host.id, other.id, other.id]);
    expect(mockRun).toHaveBeenCalledTimes(2);
    slow.resolve({ totalReclaimedBytes: 0 });
    await flush();
  });

  test('serializes distinct policies for one host and drops duplicate ticks', async () => {
    const slow = Promise.withResolvers<{ totalReclaimedBytes: number }>();
    mockExecute.mockResolvedValue({ totalReclaimedBytes: 1 }).mockReturnValueOnce(slow.promise);
    const policies = ['one', 'two'].map((name) =>
      makePolicy({ name, cron: '', thresholdBytes: 100 }),
    );
    mockPolicies.mockReturnValue(policies);
    init();
    for (const [, job] of mockSchedule.mock.calls) {
      job();
      job();
    }
    await flush();
    expect(mockExecute).toHaveBeenCalledTimes(1);
    slow.resolve({ totalReclaimedBytes: 0 });
    await flush();
    expect(mockExecute.mock.calls.map(([, p]) => p.name)).toEqual(['one', 'two']);
    expect(mockRun).not.toHaveBeenCalled();
  });

  test('cancels pending estimates at shutdown without promoting a late result', async () => {
    const slow = Promise.withResolvers<{ totalReclaimedBytes: number }>();
    mockExecute.mockReturnValueOnce(slow.promise);
    mockPolicies.mockReturnValue([makePolicy({ cron: '', thresholdBytes: 1 })]);
    init();
    jobFor('*/15 * * * *')();
    await flush();
    shutdown();
    slow.resolve({ totalReclaimedBytes: 50 });
    await flush();
    expect(mockExecute.mock.calls[0][2].signal.aborted).toBe(true);
    expect(mockRun).not.toHaveBeenCalled();
  });

  test('a timed out inventory releases the host for a later tick', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    mockExecute
      .mockImplementationOnce(
        (_host, _policy, { signal }) =>
          new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      )
      .mockResolvedValue({ totalReclaimedBytes: 1 });
    try {
      mockPolicies.mockReturnValue([makePolicy({ cron: '', thresholdBytes: 1 })]);
      init();
      const tick = jobFor('*/15 * * * *');
      tick();
      expect(timeout).toHaveBeenCalledWith(60_000);
      deadline.abort();
      await flush();
      expect(mockRun).not.toHaveBeenCalled();
      tick();
      await flush();
      expect(mockExecute).toHaveBeenCalledTimes(2);
      expect(mockRun).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
    }
  });

  test('a policy with both schedules both jobs', () => {
    mockPolicies.mockReturnValue([makePolicy({ thresholdBytes: 5 })]);
    init();
    expect(mockSchedule).toHaveBeenCalledTimes(2);
  });

  test('a failing job is logged, not thrown', async () => {
    mockPolicies.mockReturnValue([makePolicy({ cron: '0 3 * * *' })]);
    mockRun.mockRejectedValue(new Error('boom'));
    init();
    jobFor('0 3 * * *')();
    await flush();
    expect(mockRun).toHaveBeenCalled();
  });

  test('shutdown stops every task', () => {
    mockPolicies.mockReturnValue([makePolicy({ thresholdBytes: 5 })]);
    init();
    shutdown();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(getCleanupPolicyList()).toEqual([]);
  });
});
