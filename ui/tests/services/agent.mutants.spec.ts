import { i18n } from '@/boot/i18n';
import { clearAgentAudiencePin } from '@/services/agent';

const t = (key: string) => i18n.global.t(key);

function failure(status: number, json: () => Promise<unknown>) {
  return { ok: false, status, json } as unknown as Response;
}

describe('agent audience pin mutant guards', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['a null body', null],
    ['a non-object body', 'oops'],
    ['a non-string error', { error: 5 }],
    ['a blank error', { error: '   ' }],
    ['no error', {}],
  ])('falls back to the clear error for %s', async (_name, body) => {
    vi.mocked(fetch).mockResolvedValue(failure(500, async () => body));

    await expect(clearAgentAudiencePin('edge')).rejects.toMatchObject({
      message: `${t('agentsView.detail.signing.clearError')} (HTTP 500)`,
      status: 500,
    });
  });

  it('prefers a trimmed server message', async () => {
    vi.mocked(fetch).mockResolvedValue(failure(500, async () => ({ error: '  pin locked  ' })));

    await expect(clearAgentAudiencePin('edge')).rejects.toMatchObject({
      message: 'pin locked',
      status: 500,
    });
  });

  it('names the pin endpoint when a success body is not valid JSON', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => {
        throw new SyntaxError('bad json');
      },
    } as unknown as Response);

    await expect(clearAgentAudiencePin('edge')).rejects.toThrow(
      'Agent audience pin returned invalid JSON.',
    );
  });
});
