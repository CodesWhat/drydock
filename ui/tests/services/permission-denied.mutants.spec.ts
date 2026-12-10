const deniedToasts = vi.hoisted(() => ({ warning: vi.fn() }));
vi.mock('@/composables/useToast', () => ({ useToast: () => deniedToasts }));
vi.mock('@/boot/i18n', () => ({ i18n: { global: { t: (key: string) => key } } }));

const ROLE_BODY = JSON.stringify({ error: 'Role does not permit this action' });

describe('installPermissionDeniedToast mutation guards', () => {
  const realFetch = globalThis.fetch;
  let upstream: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();
    deniedToasts.warning.mockReset();
    upstream = vi.fn();
    globalThis.fetch = upstream as unknown as typeof fetch;
    const { installPermissionDeniedToast } = await import('@/services/permission-denied');
    installPermissionDeniedToast();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it.each([200, 401, 404, 500])(
    'does not toast a %i even with the role denial text',
    async (status) => {
      upstream.mockResolvedValueOnce(new Response(ROLE_BODY, { status }));
      const result = await fetch('/x');
      expect(result.status).toBe(status);
      expect(deniedToasts.warning).not.toHaveBeenCalled();
    },
  );

  it('deniedToasts exactly once for a role denial', async () => {
    upstream.mockResolvedValueOnce(new Response(ROLE_BODY, { status: 403 }));
    await fetch('/x');
    expect(deniedToasts.warning).toHaveBeenCalledTimes(1);
  });
});
