/**
 * Mutation-killing tests for `container-update-operation.ts`: every terminal status accepts
 * exactly its own phases and resolves to its own default.
 */
import {
  getDefaultTerminalContainerUpdateOperationPhase,
  isTerminalContainerUpdateOperationPhase,
  isTerminalContainerUpdateOperationPhaseForStatus,
  resolveTerminalContainerUpdateOperationPhase,
} from './container-update-operation.js';

const PHASES_BY_STATUS = {
  succeeded: ['dryrun', 'staged', 'succeeded', 'recovered-cleanup-temp', 'recovered-active'],
  'rolled-back': ['rolled-back', 'recovered-rollback'],
  failed: [
    'pull-failed',
    'failed',
    'recovery-failed',
    'recovery-missing-containers',
    'rollback-failed',
  ],
  expired: ['expired'],
  'skipped-dependency': ['skipped-dependency'],
} as const;

type TerminalStatus = keyof typeof PHASES_BY_STATUS;

const STATUSES = Object.keys(PHASES_BY_STATUS) as TerminalStatus[];

describe('terminal phase membership per status', () => {
  test.each(
    STATUSES.flatMap((status) =>
      STATUSES.flatMap((phaseOwner) =>
        PHASES_BY_STATUS[phaseOwner].map(
          (phase) => [status, phase, status === phaseOwner] as const,
        ),
      ),
    ),
  )('status %s with phase %s is %s', (status, phase, expected) => {
    expect(isTerminalContainerUpdateOperationPhaseForStatus(status, phase)).toBe(expected);
  });

  test.each(
    STATUSES.flatMap((status) => PHASES_BY_STATUS[status].map((phase) => [status, phase] as const)),
  )('%s phase %s is a terminal phase', (_status, phase) => {
    expect(isTerminalContainerUpdateOperationPhase(phase)).toBe(true);
  });

  test.each(['queued', 'pulling', 'new-started', 'bogus', '', 1, null, undefined])(
    'a non-terminal value (%s) is not a terminal phase',
    (value) => {
      expect(isTerminalContainerUpdateOperationPhase(value)).toBe(false);
    },
  );

  test.each(STATUSES)('%s resolves to its own default phase', (status) => {
    expect(getDefaultTerminalContainerUpdateOperationPhase(status)).toBe(status);
    expect(resolveTerminalContainerUpdateOperationPhase(status, 'bogus' as never)).toBe(status);
  });

  test.each(
    STATUSES.flatMap((status) => PHASES_BY_STATUS[status].map((phase) => [status, phase] as const)),
  )('%s keeps its own phase %s when resolving', (status, phase) => {
    expect(resolveTerminalContainerUpdateOperationPhase(status, phase)).toBe(phase);
  });
});
