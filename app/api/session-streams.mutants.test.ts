const { mockWarn, mockIsApiKeyLive } = vi.hoisted(() => ({
  mockWarn: vi.fn(),
  mockIsApiKeyLive: vi.fn(),
}));

vi.mock('../log/index.js', () => ({ default: { child: () => ({ warn: mockWarn }) } }));
vi.mock('../store/session.js', () => ({ getSession: vi.fn() }));
vi.mock('../store/api-key.js', () => ({ isApiKeyLive: mockIsApiKeyLive }));
vi.mock('./totp-identity.js', () => ({
  checkSessionIdentity: vi.fn(),
  isSecondFactorRequired: vi.fn(),
}));
vi.mock('./totp-orphans.js', () => ({ listOrphanedFactors: vi.fn() }));

import { closeStreamsForRevokedApiKeys, trackApiKeyStream } from './session-streams.js';

test('a key that cannot be re-read is logged with the reason and without the key id', () => {
  vi.useFakeTimers();
  mockIsApiKeyLive.mockImplementation(() => {
    throw new Error('database is locked');
  });
  trackApiKeyStream(
    { kind: 'api-key', username: 'ci', keyId: 'key-secret-id', scopes: ['read'] } as never,
    vi.fn(),
  );

  vi.advanceTimersByTime(15_000);

  expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('database is locked'));
  expect(JSON.stringify(mockWarn.mock.calls)).not.toContain('key-secret-id');
  closeStreamsForRevokedApiKeys(['key-secret-id']);
  vi.useRealTimers();
});
