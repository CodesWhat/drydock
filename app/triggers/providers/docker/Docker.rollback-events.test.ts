import {
  createTriggerContainer,
  docker,
  registerCommonDockerBeforeEach,
} from './Docker.test.helpers.js';

const { mockAnnounceRollbackOutcome } = vi.hoisted(() => ({
  mockAnnounceRollbackOutcome: vi.fn(),
}));
vi.mock('./rollback-events.js', () => ({
  announceRollbackOutcome: mockAnnounceRollbackOutcome,
}));

registerCommonDockerBeforeEach();

beforeEach(() => {
  mockAnnounceRollbackOutcome.mockReset();
});

describe('recordRollbackTelemetry notifications', () => {
  const container = createTriggerContainer({ agent: 'edge-1' });

  test('announces a successful health-gate rollback with the restored version first', () => {
    docker.recordRollbackTelemetry({
      container,
      outcome: 'success',
      reason: 'health_gate_failed',
      details: 'Rollback completed after health_gate_failed during container update',
      fromVersion: '1.1.0',
      toVersion: '1.0.0',
      notify: {
        trigger: 'health-gate',
        reason: 'Health gate failed: container container-name reported unhealthy',
      },
    } as never);

    expect(mockAnnounceRollbackOutcome).toHaveBeenCalledTimes(1);
    expect(mockAnnounceRollbackOutcome).toHaveBeenCalledWith('rolled-back', {
      container,
      trigger: 'health-gate',
      restoredVersion: '1.0.0',
      attemptedVersion: '1.1.0',
      reason: 'Health gate failed: container container-name reported unhealthy',
    });
  });

  test('announces a failed health-gate rollback', () => {
    docker.recordRollbackTelemetry({
      container,
      outcome: 'error',
      reason: 'health_gate_failed_rollback_failed',
      details: 'Rollback failed after health_gate_failed: boom',
      fromVersion: '1.1.0',
      toVersion: '1.0.0',
      notify: {
        trigger: 'health-gate',
        reason: 'boom; the previous container could not be restored',
      },
    } as never);

    expect(mockAnnounceRollbackOutcome).toHaveBeenCalledWith(
      'failed',
      expect.objectContaining({
        trigger: 'health-gate',
        restoredVersion: '1.0.0',
        attemptedVersion: '1.1.0',
        reason: 'boom; the previous container could not be restored',
      }),
    );
  });

  test('falls back to empty versions when the telemetry carries none', () => {
    docker.recordRollbackTelemetry({
      container,
      outcome: 'success',
      reason: 'health_gate_failed',
      details: 'd',
      notify: { trigger: 'health-gate', reason: 'r' },
    } as never);

    expect(mockAnnounceRollbackOutcome).toHaveBeenCalledWith(
      'rolled-back',
      expect.objectContaining({ restoredVersion: '', attemptedVersion: '' }),
    );
  });

  test('announces nothing for a rollback no health check caused', () => {
    docker.recordRollbackTelemetry({
      container,
      outcome: 'success',
      reason: 'start_new_failed',
      details: 'd',
      fromVersion: '1.1.0',
      toVersion: '1.0.0',
    } as never);

    expect(mockAnnounceRollbackOutcome).not.toHaveBeenCalled();
  });

  test('announces nothing for an informational outcome', () => {
    docker.recordRollbackTelemetry({
      container,
      outcome: 'info',
      reason: 'startup_reconcile_active_only',
      details: 'd',
      notify: { trigger: 'health-gate', reason: 'r' },
    } as never);

    expect(mockAnnounceRollbackOutcome).not.toHaveBeenCalled();
  });
});
