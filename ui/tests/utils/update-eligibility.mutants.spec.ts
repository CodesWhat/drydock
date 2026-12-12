import {
  findBackendMaturityBlocked,
  findBackendReleaseMaturityBlocker,
  findMaturityLiftableAt,
  formatReleaseMaturityMessage,
} from '@/utils/update-eligibility';

const callableWith = (props: Record<string, unknown>) => Object.assign(() => undefined, props);

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${JSON.stringify(values)}` : key;

const blockerWith = (details: Record<string, unknown>) =>
  ({
    reason: 'maturity-releases-not-reached',
    message: 'raw message',
    details,
  }) as any;

describe('update-eligibility mutation guards', () => {
  describe('formatReleaseMaturityMessage', () => {
    it('ignores channel-only fields when the source is not channel', () => {
      expect(formatReleaseMaturityMessage(blockerWith({ coldStart: true }), t)).toBe('raw message');
      expect(
        formatReleaseMaturityMessage(
          blockerWith({ source: 'family', successors: 1, requiredReleases: 3 }),
          t,
        ),
      ).toBe('raw message');
      expect(
        formatReleaseMaturityMessage(blockerWith({ coldStart: true, evidenceAvailable: false }), t),
      ).toBe('containerComponents.updateStatus.releaseMaturityUnavailable');
    });

    it('requires explicit evidenceAvailable true for the family count message', () => {
      expect(
        formatReleaseMaturityMessage(
          blockerWith({ family: 'nginx', earlierReleases: 1, requiredReleases: 3 }),
          t,
        ),
      ).toBe('raw message');
    });
  });

  describe('findBackendReleaseMaturityBlocker', () => {
    it.each([undefined, null, 0, '', 'text', callableWith({ blockers: [] })])(
      'returns undefined for a non-object eligibility (%p)',
      (eligibility) => {
        expect(findBackendReleaseMaturityBlocker({ updateEligibility: eligibility })).toBe(
          undefined,
        );
      },
    );

    it('skips null, primitive and callable candidates', () => {
      const match = {
        reason: 'maturity-releases-not-reached',
        message: 'wait for releases',
      };
      expect(
        findBackendReleaseMaturityBlocker({
          updateEligibility: {
            blockers: [
              null,
              'text',
              callableWith({ reason: 'maturity-releases-not-reached', message: 'callable' }),
              match,
            ],
          },
        }),
      ).toBe(match);
    });

    it('ignores blockers with a different reason', () => {
      expect(
        findBackendReleaseMaturityBlocker({
          updateEligibility: { blockers: [{ reason: 'snoozed', message: 'later' }] },
        }),
      ).toBeUndefined();
    });
  });

  describe('findBackendMaturityBlocked', () => {
    it.each([undefined, null, 0, '', 'text', callableWith({ blockers: [] })])(
      'returns undefined for a non-object eligibility (%p)',
      (eligibility) => {
        expect(findBackendMaturityBlocked({ updateEligibility: eligibility })).toBeUndefined();
      },
    );

    it('does not count callable blockers', () => {
      expect(
        findBackendMaturityBlocked({
          updateEligibility: {
            blockers: [null, callableWith({ reason: 'maturity-not-reached' })],
          },
        }),
      ).toBe(false);
    });
  });

  describe('findMaturityLiftableAt', () => {
    it.each([undefined, null, 0, '', 'text', callableWith({ blockers: [] })])(
      'returns undefined for a non-object eligibility (%p)',
      (eligibility) => {
        expect(findMaturityLiftableAt({ updateEligibility: eligibility })).toBeUndefined();
      },
    );

    it('skips null and callable blockers', () => {
      expect(
        findMaturityLiftableAt({
          updateEligibility: {
            blockers: [
              null,
              callableWith({
                reason: 'maturity-not-reached',
                liftableAt: '2026-01-01T00:00:00.000Z',
              }),
            ],
          },
        }),
      ).toBeUndefined();
    });

    it('keeps the first value when two blockers lift at the same instant', () => {
      expect(
        findMaturityLiftableAt({
          updateEligibility: {
            blockers: [
              { reason: 'maturity-not-reached', liftableAt: '2026-01-01T00:00:00Z' },
              { reason: 'maturity-releases-not-reached', liftableAt: '2026-01-01T00:00:00.000Z' },
            ],
          },
        }),
      ).toBe('2026-01-01T00:00:00Z');
    });
  });
});
