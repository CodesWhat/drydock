import { ddEnvVars } from '../configuration/index.js';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  DEFAULT_AUDIT_RETENTION_DAYS,
  getAuditRetentionDays,
  MAX_AUDIT_RETENTION_DAYS,
  readAuditRetention,
} from './audit-retention.js';

afterEach(() => {
  delete ddEnvVars.DD_AUDIT_RETENTION_DAYS;
});

describe('audit retention', () => {
  test('defaults to 30 days when DD_AUDIT_RETENTION_DAYS is unset or blank', () => {
    expect(readAuditRetention()).toEqual({ days: DEFAULT_AUDIT_RETENTION_DAYS, invalid: false });
    ddEnvVars.DD_AUDIT_RETENTION_DAYS = '   ';
    expect(readAuditRetention()).toEqual({ days: 30, invalid: false });
  });

  test('uses a whole number of days up to the maximum', () => {
    ddEnvVars.DD_AUDIT_RETENTION_DAYS = '90';
    expect(getAuditRetentionDays()).toBe(90);
    ddEnvVars.DD_AUDIT_RETENTION_DAYS = String(MAX_AUDIT_RETENTION_DAYS);
    expect(readAuditRetention()).toEqual({ days: 3650, invalid: false });
  });

  test.each(['0', '-5', 'abc', '1.5', '3651'])(
    'flags %s as invalid and uses the default',
    (value) => {
      ddEnvVars.DD_AUDIT_RETENTION_DAYS = value;
      expect(readAuditRetention()).toEqual({ days: 30, invalid: true });
      expect(getAuditRetentionDays()).toBe(30);
    },
  );
});
