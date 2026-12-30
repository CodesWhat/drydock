import {
  actionIcon,
  actionLabel,
  auditDateBound,
  formatAbsoluteTime,
  imageAge,
  statusBg,
  statusColor,
  statusLabel,
  targetLabel,
  timeAgo,
} from '@/utils/audit-helpers';

describe('audit-helpers', () => {
  it('identifies GPU thresholds with and without a translator', () => {
    expect(actionIcon('gpu-threshold')).toBe('gpu');
    expect(targetLabel('gpu-threshold')).toBe('GPU');
    expect(targetLabel('gpu-threshold', { t: (key) => key, te: () => true })).toBe('gpuView.title');
  });

  describe('auditDateBound', () => {
    it('starts a from date at local midnight', () => {
      expect(auditDateBound('2026-11-29', 'from')).toBe(
        new Date(2026, 10, 29, 0, 0, 0, 0).toISOString(),
      );
    });

    it('ends a to date at the last local millisecond of the day', () => {
      expect(auditDateBound('2026-11-29', 'to')).toBe(
        new Date(2026, 10, 29, 23, 59, 59, 999).toISOString(),
      );
    });

    it('covers a whole local day from one end to the other', () => {
      const from = Date.parse(auditDateBound('2026-06-15', 'from') as string);
      const to = Date.parse(auditDateBound('2026-06-15', 'to') as string);
      // 24 hours less a millisecond, give or take a DST shift of an hour.
      expect(Math.abs(to - from - (24 * 60 * 60 * 1000 - 1))).toBeLessThanOrEqual(60 * 60 * 1000);
    });

    it.each([
      '',
      'yesterday',
      '2026-1-5',
      '2026-11-29T10:00',
      '2026-02-31',
      '2026-13-01',
      '2026-00-10',
    ])('rejects %j as a date', (value) => {
      expect(auditDateBound(value, 'from')).toBeUndefined();
      expect(auditDateBound(value, 'to')).toBeUndefined();
    });
  });

  describe('statusColor', () => {
    it('returns success color', () => {
      expect(statusColor('success')).toBe('var(--dd-success-text)');
    });
    it('returns error/danger color', () => {
      expect(statusColor('error')).toBe('var(--dd-danger-text)');
    });
    it('returns info color for info', () => {
      expect(statusColor('info')).toBe('var(--dd-info-text)');
    });
    it('returns info color for unknown status', () => {
      expect(statusColor('unknown')).toBe('var(--dd-info-text)');
    });
  });

  describe('statusBg', () => {
    it('returns success-muted bg', () => {
      expect(statusBg('success')).toBe('var(--dd-success-muted)');
    });
    it('returns danger-muted bg', () => {
      expect(statusBg('error')).toBe('var(--dd-danger-muted)');
    });
    it('returns info-muted bg for info', () => {
      expect(statusBg('info')).toBe('var(--dd-info-muted)');
    });
    it('returns info-muted bg for unknown status', () => {
      expect(statusBg('other')).toBe('var(--dd-info-muted)');
    });
  });

  describe('statusLabel', () => {
    it('title-cases success/error/info without i18n', () => {
      expect(statusLabel('success')).toBe('Success');
      expect(statusLabel('error')).toBe('Error');
      expect(statusLabel('info')).toBe('Info');
    });
    it('title-cases an unrecognized status without i18n', () => {
      expect(statusLabel('pending')).toBe('Pending');
    });
    it('uses i18n translation when key exists', () => {
      const i18n = {
        te: (key: string) => key === 'auditView.status.success',
        t: (key: string) => (key === 'auditView.status.success' ? '成功' : key),
      };
      expect(statusLabel('success', i18n)).toBe('成功');
    });
    it('falls back to title-case when i18n key is missing', () => {
      const i18n = {
        te: (_key: string) => false,
        t: (key: string) => key,
      };
      expect(statusLabel('info', i18n)).toBe('Info');
    });
    it('falls back to title-case for an unrecognized status when i18n key is missing', () => {
      const i18n = {
        te: (_key: string) => false,
        t: (key: string) => key,
      };
      expect(statusLabel('pending', i18n)).toBe('Pending');
    });
  });

  describe('actionLabel', () => {
    it('title-cases hyphenated actions', () => {
      expect(actionLabel('update-available')).toBe('Update Available');
    });
    it('handles single-word actions', () => {
      expect(actionLabel('preview')).toBe('Preview');
    });
    it('handles multi-segment actions', () => {
      expect(actionLabel('hook-pre-success')).toBe('Hook Pre Success');
    });
    it('uses i18n translation when key exists', () => {
      const i18n = {
        te: (key: string) => key === 'auditView.actions.container-update',
        t: (key: string) => (key === 'auditView.actions.container-update' ? '容器更新' : key),
      };
      expect(actionLabel('container-update', i18n)).toBe('容器更新');
    });
    it('falls back to title-case when i18n key is missing', () => {
      const i18n = {
        te: (_key: string) => false,
        t: (key: string) => key,
      };
      expect(actionLabel('hook-pre-success', i18n)).toBe('Hook Pre Success');
    });
    it('falls back to title-case when i18n param is omitted', () => {
      expect(actionLabel('container-update')).toBe('Container Update');
    });
  });

  describe('actionIcon', () => {
    it.each([
      ['update-available', 'updates'],
      ['update-applied', 'check'],
      ['update-failed', 'xmark'],
      ['notification-delivery-failed', 'xmark'],
      ['security-alert', 'security'],
      ['agent-disconnect', 'network'],
      ['container-stopped', 'stop'],
      ['container-exited', 'xmark'],
      ['container-oom-killed', 'xmark'],
      ['container-restart-loop', 'restart'],
      ['rollback', 'restart'],
      ['auto-rollback', 'restart'],
      ['container-start', 'play'],
      ['container-stop', 'stop'],
      ['container-restart', 'restart'],
      ['autoheal-restart', 'restart'],
      ['container-added', 'containers'],
      ['container-removed', 'trash'],
      ['webhook-watch', 'bolt'],
      ['webhook-update', 'bolt'],
      ['hook-pre-success', 'triggers'],
      ['hook-post-failed', 'triggers'],
      ['hook-label-ignored', 'triggers'],
      ['preview', 'search'],
      ['unknown-action', 'info'],
    ] as const)('returns %s icon for "%s"', (action, expected) => {
      expect(actionIcon(action)).toBe(expected);
    });
  });

  describe('targetLabel', () => {
    it('returns Agent for agent-disconnect', () => {
      expect(targetLabel('agent-disconnect')).toBe('Agent');
    });
    it.each(['group-policy-set', 'group-policy-cleared'])('returns Group for %s', (action) => {
      expect(targetLabel(action)).toBe('Group');
    });
    it('uses i18n translation for group policy target when key exists', () => {
      const i18n = {
        te: (key: string) => key === 'auditView.target.group',
        t: (key: string) => (key === 'auditView.target.group' ? 'グループ' : key),
      };
      expect(targetLabel('group-policy-set', i18n)).toBe('グループ');
    });
    it('returns Container for other actions', () => {
      expect(targetLabel('update-available')).toBe('Container');
    });
    it('returns Container for unknown actions', () => {
      expect(targetLabel('something')).toBe('Container');
    });
    it('uses i18n translation for agent-disconnect when key exists', () => {
      const i18n = {
        te: (key: string) => key === 'auditView.target.agent',
        t: (key: string) => (key === 'auditView.target.agent' ? '代理' : key),
      };
      expect(targetLabel('agent-disconnect', i18n)).toBe('代理');
    });
    it('uses i18n translation for container target when key exists', () => {
      const i18n = {
        te: (key: string) => key === 'auditView.target.container',
        t: (key: string) => (key === 'auditView.target.container' ? '容器' : key),
      };
      expect(targetLabel('update-available', i18n)).toBe('容器');
    });
    it('falls back to hardcoded strings when i18n keys are missing', () => {
      const i18n = {
        te: (_key: string) => false,
        t: (key: string) => key,
      };
      expect(targetLabel('agent-disconnect', i18n)).toBe('Agent');
      expect(targetLabel('update-available', i18n)).toBe('Container');
    });
  });

  describe('timeAgo', () => {
    const enRtf = new Intl.RelativeTimeFormat('en', { numeric: 'always', style: 'short' });
    const enDtf = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' });

    it('returns "just now" for timestamps less than 60 seconds ago', () => {
      const now = new Date().toISOString();
      expect(timeAgo(now)).toBe('just now');
    });

    it('returns "just now" for future timestamps', () => {
      const future = new Date(Date.now() + 60_000).toISOString();
      expect(timeAgo(future)).toBe('just now');
    });

    it('returns minutes ago', () => {
      const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
      expect(timeAgo(fiveMinAgo)).toBe(enRtf.format(-5, 'minute'));
    });

    it('returns 1m ago at exactly 60 seconds', () => {
      const oneMinAgo = new Date(Date.now() - 60_000).toISOString();
      expect(timeAgo(oneMinAgo)).toBe(enRtf.format(-1, 'minute'));
    });

    it('returns hours ago', () => {
      const threeHrsAgo = new Date(Date.now() - 3 * 3_600_000).toISOString();
      expect(timeAgo(threeHrsAgo)).toBe(enRtf.format(-3, 'hour'));
    });

    it('returns days ago', () => {
      const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
      expect(timeAgo(twoDaysAgo)).toBe(enRtf.format(-2, 'day'));
    });

    it('returns date format for 7+ days ago', () => {
      const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
      const expected = enDtf.format(tenDaysAgo);
      expect(timeAgo(tenDaysAgo.toISOString())).toBe(expected);
    });

    it('returns the raw string for invalid dates', () => {
      expect(timeAgo('not-a-date')).toBe('not-a-date');
    });

    it('returns 59m ago at boundary', () => {
      const fiftyNineMin = new Date(Date.now() - 59 * 60_000).toISOString();
      expect(timeAgo(fiftyNineMin)).toBe(enRtf.format(-59, 'minute'));
    });

    it('returns 1h ago at 60 minutes', () => {
      const sixtyMin = new Date(Date.now() - 60 * 60_000).toISOString();
      expect(timeAgo(sixtyMin)).toBe(enRtf.format(-1, 'hour'));
    });

    it('returns 23h ago at boundary', () => {
      const twentyThreeHrs = new Date(Date.now() - 23 * 3_600_000).toISOString();
      expect(timeAgo(twentyThreeHrs)).toBe(enRtf.format(-23, 'hour'));
    });

    it('returns 1d ago at 24 hours', () => {
      const twentyFourHrs = new Date(Date.now() - 24 * 3_600_000).toISOString();
      expect(timeAgo(twentyFourHrs)).toBe(enRtf.format(-1, 'day'));
    });

    it('returns 6d ago at boundary', () => {
      const sixDays = new Date(Date.now() - 6 * 86_400_000).toISOString();
      expect(timeAgo(sixDays)).toBe(enRtf.format(-6, 'day'));
    });

    it('uses the provided locale for formatting', () => {
      const deRtf = new Intl.RelativeTimeFormat('de', { numeric: 'always', style: 'short' });
      const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
      expect(timeAgo(fiveMinAgo, 'de')).toBe(deRtf.format(-5, 'minute'));
    });

    it('uses Intl.DateTimeFormat with locale for 7+ days', () => {
      const deDtf = new Intl.DateTimeFormat('de', { month: 'short', day: 'numeric' });
      const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
      expect(timeAgo(tenDaysAgo.toISOString(), 'de')).toBe(deDtf.format(tenDaysAgo));
    });

    it('uses t param for just now when provided', () => {
      const mockT = (key: string) => key;
      const now = new Date().toISOString();
      expect(timeAgo(now, undefined, mockT)).toBe('common.timeAgo.justNow');
    });

    it('falls back to hardcoded just now when t is not provided', () => {
      const now = new Date().toISOString();
      expect(timeAgo(now)).toBe('just now');
    });
  });

  describe('formatAbsoluteTime', () => {
    it('returns empty string for undefined', () => {
      expect(formatAbsoluteTime(undefined)).toBe('');
    });

    it('returns empty string for null', () => {
      expect(formatAbsoluteTime(null)).toBe('');
    });

    it('returns empty string for empty string', () => {
      expect(formatAbsoluteTime('')).toBe('');
    });

    it('returns empty string for an invalid date string', () => {
      expect(formatAbsoluteTime('not-a-date')).toBe('');
    });

    it('returns a formatted string for a valid ISO timestamp', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-09T12:00:00.000Z'));
      const result = formatAbsoluteTime('2026-04-09T13:30:00.000Z');
      expect(result).toMatch(/\d{2}:\d{2}:\d{2}/);
      expect(result).toMatch(/[A-Z][a-z]{2}/);
      vi.useRealTimers();
    });
  });

  describe('imageAge', () => {
    it.each([
      [5, '5min'],
      [180, '3h'],
      [10 * 1440, '10j'],
      [30 * 1440, '4sem.'],
      [90 * 1440, '2\u00a0mois'],
      [730 * 1440, '1a'],
    ])('localizes an age of %s minutes in French', (minutes, expected) => {
      const timestamp = new Date(Date.now() - Number(minutes) * 60_000).toISOString();
      expect(imageAge(timestamp, undefined, 'fr')).toBe(expected);
    });

    it('localizes future dates without a translation callback', () => {
      const future = new Date(Date.now() + 60_000).toISOString();
      expect(imageAge(future, undefined, 'fr')).toBe('maintenant');
    });

    it('returns em dash for undefined', () => {
      expect(imageAge(undefined)).toBe('\u2014');
    });

    it('returns em dash for invalid date', () => {
      expect(imageAge('not-a-date')).toBe('\u2014');
    });

    it('returns "now" for future timestamps', () => {
      const future = new Date(Date.now() + 60_000).toISOString();
      expect(imageAge(future)).toBe('now');
    });

    it('returns minutes for recent images', () => {
      const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
      expect(imageAge(fiveMinAgo)).toBe('5m');
    });

    it('returns hours', () => {
      const threeHrsAgo = new Date(Date.now() - 3 * 3_600_000).toISOString();
      expect(imageAge(threeHrsAgo)).toBe('3h');
    });

    it('returns days for under 2 weeks', () => {
      const tenDays = new Date(Date.now() - 10 * 86_400_000).toISOString();
      expect(imageAge(tenDays)).toBe('10d');
    });

    it('returns weeks for 14-59 days', () => {
      const thirtyDays = new Date(Date.now() - 30 * 86_400_000).toISOString();
      expect(imageAge(thirtyDays)).toBe('4w');
    });

    it('returns months for 60-364 days', () => {
      const ninetyDays = new Date(Date.now() - 90 * 86_400_000).toISOString();
      expect(imageAge(ninetyDays)).toBe('2 months');
    });

    it('returns years for 365+ days', () => {
      const twoYears = new Date(Date.now() - 730 * 86_400_000).toISOString();
      expect(imageAge(twoYears)).toBe('1y');
    });

    it('returns em dash for empty string', () => {
      expect(imageAge('')).toBe('\u2014');
    });

    it('uses t param for now when provided and date is in the future', () => {
      const mockT = (key: string) => key;
      const future = new Date(Date.now() + 60_000).toISOString();
      expect(imageAge(future, mockT)).toBe('common.imageAge.now');
    });

    it('falls back to hardcoded now when t is not provided and date is in the future', () => {
      const future = new Date(Date.now() + 60_000).toISOString();
      expect(imageAge(future)).toBe('now');
    });
  });
});
