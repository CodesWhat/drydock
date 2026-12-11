import { actionIcon, auditDateBound, imageAge, timeAgo } from '@/utils/audit-helpers';

const NOW = new Date('2026-06-15T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function ago(ms: number): string {
  return new Date(NOW.getTime() - ms).toISOString();
}

describe('audit-helpers mutation guards', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('auditDateBound calendar validation', () => {
    it('rejects a year that Date remaps even though month and day survive', () => {
      // new Date(50, 0, 1) is 1950, so only the year check can notice.
      expect(auditDateBound('0050-01-01', 'from')).toBeUndefined();
      expect(auditDateBound('0050-01-01', 'to')).toBeUndefined();
    });

    it('rejects a day that rolls into the next month', () => {
      expect(auditDateBound('2026-04-31', 'from')).toBeUndefined();
      expect(auditDateBound('2026-02-29', 'to')).toBeUndefined();
    });

    it.each(['x2026-11-29', ' 2026-11-29', '12026-11-29', '2026-11-29x', '2026-11-29 '])(
      'rejects %j with text around the date',
      (value) => {
        expect(auditDateBound(value, 'from')).toBeUndefined();
      },
    );

    it('rejects a day of zero', () => {
      expect(auditDateBound('2026-03-00', 'from')).toBeUndefined();
    });

    it('accepts the last valid day of a leap February', () => {
      expect(auditDateBound('2028-02-29', 'from')).toBe(
        new Date(2028, 1, 29, 0, 0, 0, 0).toISOString(),
      );
    });

    it('accepts the first and last days of the year', () => {
      expect(auditDateBound('2026-01-01', 'from')).toBe(new Date(2026, 0, 1).toISOString());
      expect(auditDateBound('2026-12-31', 'to')).toBe(
        new Date(2026, 11, 31, 23, 59, 59, 999).toISOString(),
      );
    });
  });

  describe('timeAgo boundaries', () => {
    const enDtf = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' });
    const enRtf = new Intl.RelativeTimeFormat('en', { numeric: 'always', style: 'short' });

    it('switches to a calendar date at exactly seven days', () => {
      const sevenDays = ago(7 * DAY);
      expect(timeAgo(sevenDays)).toBe(enDtf.format(new Date(sevenDays)));
    });

    it('still reads days just under seven days', () => {
      expect(timeAgo(ago(7 * DAY - 1))).toBe(enRtf.format(-6, 'day'));
    });

    it('reads hours at exactly 23 hours 59 minutes', () => {
      expect(timeAgo(ago(24 * HOUR - MIN))).toBe(enRtf.format(-23, 'hour'));
    });

    it('reads just now at 59 seconds and a minute at 60 seconds', () => {
      expect(timeAgo(ago(59_999))).toBe('just now');
      expect(timeAgo(ago(60_000))).toBe(enRtf.format(-1, 'minute'));
    });
  });

  describe('imageAge boundaries', () => {
    it('reports a minute for a timestamp exactly now', () => {
      expect(imageAge(NOW.toISOString())).toBe('1m');
    });

    it('reports now only for timestamps in the future', () => {
      expect(imageAge(new Date(NOW.getTime() + 1).toISOString())).toBe('now');
    });

    it('rolls minutes into hours at exactly 60 minutes', () => {
      expect(imageAge(ago(59 * MIN))).toBe('59m');
      expect(imageAge(ago(60 * MIN))).toBe('1h');
    });

    it('rolls hours into days at exactly 24 hours', () => {
      expect(imageAge(ago(23 * HOUR))).toBe('23h');
      expect(imageAge(ago(24 * HOUR))).toBe('1d');
    });

    it('rolls days into weeks at exactly 14 days', () => {
      expect(imageAge(ago(13 * DAY))).toBe('13d');
      expect(imageAge(ago(14 * DAY))).toBe('2w');
    });

    it('rolls weeks into months at exactly 60 days', () => {
      expect(imageAge(ago(59 * DAY))).toBe('8w');
      expect(imageAge(ago(60 * DAY))).toBe('1 month');
    });

    it('rolls months into years once twelve whole months have passed', () => {
      expect(imageAge(ago(365 * DAY))).toBe('11 months');
      expect(imageAge(ago(366 * DAY))).toBe('1y');
    });

    it('uses the translated now label for future timestamps', () => {
      const t = vi.fn((key: string) => `<${key}>`);
      expect(imageAge(new Date(NOW.getTime() + MIN).toISOString(), t as never)).toBe(
        '<common.imageAge.now>',
      );
    });

    it('returns an em dash for empty and unparseable input', () => {
      expect(imageAge('')).toBe('—');
      expect(imageAge(undefined)).toBe('—');
      expect(imageAge('nope')).toBe('—');
    });
  });

  describe('actionIcon exact matches', () => {
    it('maps the exact container lifecycle failure actions to the failure icon', () => {
      expect(actionIcon('container-exited')).toBe('xmark');
      expect(actionIcon('container-oom-killed')).toBe('xmark');
    });

    it('falls back to the info icon for an empty action', () => {
      expect(actionIcon('')).toBe('info');
    });
  });
});
