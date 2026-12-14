import { announceRollbackOutcome } from './rollback-events.js';

const { mockEmitRolledBack, mockEmitRollbackFailed, mockWarn } = vi.hoisted(() => ({
  mockEmitRolledBack: vi.fn(),
  mockEmitRollbackFailed: vi.fn(),
  mockWarn: vi.fn(),
}));

vi.mock('../../../event/index.js', () => ({
  emitContainerRolledBack: mockEmitRolledBack,
  emitContainerRollbackFailed: mockEmitRollbackFailed,
}));

vi.mock('../../../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: mockWarn, debug: vi.fn(), error: vi.fn() }),
  },
}));

const details = {
  container: { id: 'c1', name: 'web', watcher: 'local', agent: 'edge-1' },
  trigger: 'health-window' as const,
  restoredVersion: '1.0.0',
  attemptedVersion: '1.1.0',
  reason: 'container became unhealthy',
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
  mockEmitRolledBack.mockReset().mockResolvedValue(undefined);
  mockEmitRollbackFailed.mockReset().mockResolvedValue(undefined);
  mockWarn.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('announceRollbackOutcome', () => {
  test('emits ContainerRolledBack with the restored version as fromVersion', () => {
    announceRollbackOutcome('rolled-back', details);

    expect(mockEmitRolledBack).toHaveBeenCalledTimes(1);
    expect(mockEmitRolledBack).toHaveBeenCalledWith({
      containerId: 'c1',
      containerName: 'web',
      watcher: 'local',
      agent: 'edge-1',
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
      trigger: 'health-window',
      reason: 'container became unhealthy',
      timestamp: '2026-01-02T03:04:05.000Z',
    });
    expect(mockEmitRollbackFailed).not.toHaveBeenCalled();
  });

  test('emits ContainerRollbackFailed for a failed rollback', () => {
    announceRollbackOutcome('failed', {
      ...details,
      trigger: 'health-gate',
      reason: 'restore failed',
    });

    expect(mockEmitRollbackFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        containerId: 'c1',
        trigger: 'health-gate',
        reason: 'restore failed',
      }),
    );
    expect(mockEmitRolledBack).not.toHaveBeenCalled();
  });

  test('leaves the id empty and drops a non-string agent', () => {
    announceRollbackOutcome('rolled-back', {
      ...details,
      container: { name: 'web', watcher: 'local', agent: 7 },
    });

    expect(mockEmitRolledBack).toHaveBeenCalledWith(
      expect.objectContaining({ containerId: '', agent: undefined }),
    );
  });

  test('keeps an empty-string agent out of the payload', () => {
    announceRollbackOutcome('rolled-back', {
      ...details,
      container: { id: 'c1', name: 'web', watcher: 'local', agent: '' },
    });

    expect(mockEmitRolledBack).toHaveBeenCalledWith(expect.objectContaining({ agent: undefined }));
  });

  test('logs and moves on when the emit rejects', async () => {
    mockEmitRolledBack.mockRejectedValue(new Error('handler blew up'));

    expect(() => announceRollbackOutcome('rolled-back', details)).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);

    expect(mockWarn).toHaveBeenCalledWith(
      expect.stringContaining('Cannot announce rollback outcome for web: handler blew up'),
    );
  });

  test('logs and moves on when the emit throws synchronously', () => {
    mockEmitRollbackFailed.mockImplementation(() => {
      throw new Error('sync boom');
    });

    expect(() => announceRollbackOutcome('failed', details)).not.toThrow();

    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('sync boom'));
  });
});
