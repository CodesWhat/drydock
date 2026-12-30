import { redactDebugDump } from './redact.js';

describe('debug/redact key tokens', () => {
  test('a sensitive word split across key segments is still redacted', () => {
    expect(redactDebugDump({ to_ken: 'abc', host: 'h' })).toEqual({
      to_ken: '[REDACTED]',
      host: 'h',
    });
  });

  test.each([
    'DD_NOTIFICATION_DISCORD_B_Url',
    'dd_notification_discord_b_url',
    'DD_NOTIFICATION_DISCORD_B_uRL',
    'DD_NOTIFICATION_PUSHOVER_B_User',
    'DD_AUTH_BASIC_B_PaSs',
    'DD_REGISTRY_CUSTOM_B_Auth',
  ])('the variable %s is redacted whatever its letter case', (key) => {
    expect(redactDebugDump({ [key]: 'sentinel' })).toEqual({ [key]: '[REDACTED]' });
  });

  test('a mixed-case variable that holds ordinary data stays readable', () => {
    const payload = { DD_NOTIFICATION_SMTP_A_User: 'me', DD_WATCHER_LOCAL_Cron: '0 * * * *' };
    expect(redactDebugDump(payload)).toEqual(payload);
  });

  test('a lowercase field that is not a Drydock variable keeps its url', () => {
    const payload = { project_url: 'https://example.com', add_url: 'https://example.com' };
    expect(redactDebugDump(payload)).toEqual(payload);
  });
});
