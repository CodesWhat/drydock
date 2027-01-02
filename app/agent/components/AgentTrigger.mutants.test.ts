import AgentTrigger from './AgentTrigger.js';

vi.mock('../../triggers/providers/docker/Docker.js', () => ({
  default: vi.fn(),
}));

vi.mock('../../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));

vi.mock('../../event/index.js', () => ({
  registerContainerReport: vi.fn(() => vi.fn()),
  registerContainerReports: vi.fn(() => vi.fn()),
  registerMaturityGateCleared: vi.fn(() => vi.fn()),
  registerContainerUpdateApplied: vi.fn(() => vi.fn()),
  registerContainerUpdateFailed: vi.fn(() => vi.fn()),
  registerSecurityAlert: vi.fn(() => vi.fn()),
  registerContainerStateAlert: vi.fn(() => vi.fn()),
  registerAuthAbuse: vi.fn(() => vi.fn()),
  registerContainerResourceThreshold: vi.fn(() => vi.fn()),
  registerGpuThreshold: vi.fn(() => vi.fn()),
  registerAgentVersionMismatch: vi.fn(() => vi.fn()),
  registerSecurityScanCycleComplete: vi.fn(() => vi.fn()),
  registerAgentConnected: vi.fn(() => vi.fn()),
  registerAgentDisconnected: vi.fn(() => vi.fn()),
  registerContainerHealthTransition: vi.fn(() => vi.fn()),
  registerContainerRemoved: vi.fn(() => vi.fn()),
  registerApprovalPendingNotification: vi.fn(() => vi.fn()),
}));

vi.mock('../../prometheus/trigger.js', () => ({
  getTriggerCounter: () => ({ inc: vi.fn() }),
}));

vi.mock('../manager.js', () => ({
  getAgent: vi.fn(),
}));

const CAPABILITIES = [
  'getWatcher',
  'pullImage',
  'getCurrentContainer',
  'inspectContainer',
  'stopAndRemoveContainer',
  'recreateContainer',
  'reconcileInProgressContainerUpdateOperation',
] as const;

describe('AgentTrigger mutants', () => {
  test.each(CAPABILITIES)('%s names itself when the agent has no controller transport', (name) => {
    const trigger = new AgentTrigger() as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    (trigger as unknown as { name: string }).name = 'update';
    (trigger as unknown as { type: string }).type = 'docker';
    (trigger as unknown as { agent: string }).agent = 'edge-1';

    expect(() => trigger[name]({})).toThrow(
      `AgentTrigger edge-1.docker.update cannot provide local Docker capability ${name}; the agent does not advertise controller Docker transport`,
    );
  });
});
