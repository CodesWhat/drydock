import { resolveMaturityClock } from '@/utils/maturity-policy';

const NOW = Date.parse('2026-06-15T12:00:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();

describe('maturity-policy mutation guards', () => {
  describe('resolveMaturityClock trusted publishedAt boundaries', () => {
    it('trusts a publishedAt that equals the current time', () => {
      expect(
        resolveMaturityClock({ result: { publishedAt: NOW_ISO, publishedAtTrusted: true } }, NOW),
      ).toEqual({ startMs: NOW, source: 'publishedAt' });
    });

    it('ignores a trusted publishedAt that is in the future', () => {
      expect(
        resolveMaturityClock(
          {
            updateDetectedAt: '2026-06-01T00:00:00.000Z',
            result: { publishedAt: new Date(NOW + 1).toISOString(), publishedAtTrusted: true },
          },
          NOW,
        ),
      ).toEqual({ startMs: Date.parse('2026-06-01T00:00:00.000Z'), source: 'detectedAt' });
    });

    it('prefers publishedAt when it is the same instant as the detection time', () => {
      expect(
        resolveMaturityClock(
          {
            updateDetectedAt: '2026-06-10T00:00:00.000Z',
            result: { publishedAt: '2026-06-10T00:00:00.000Z', publishedAtTrusted: true },
          },
          NOW,
        ),
      ).toEqual({ startMs: Date.parse('2026-06-10T00:00:00.000Z'), source: 'publishedAt' });
    });

    it('uses an earlier detection time over a later trusted publishedAt', () => {
      expect(
        resolveMaturityClock(
          {
            updateDetectedAt: '2026-06-09T00:00:00.000Z',
            result: { publishedAt: '2026-06-10T00:00:00.000Z', publishedAtTrusted: true },
          },
          NOW,
        ),
      ).toEqual({ startMs: Date.parse('2026-06-09T00:00:00.000Z'), source: 'detectedAt' });
    });
  });
});
