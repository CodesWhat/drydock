import {
  listPortwingEnrollmentCodes,
  mintPortwingEnrollmentCode,
  revokePortwingEnrollmentCode,
} from '@/services/portwing-enrollment';
import { ApiError } from '@/utils/error';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('portwing enrollment service', () => {
  it('lists codes', async () => {
    const rows = [
      {
        codeId: '0123456789ab',
        label: 'x',
        createdAt: 'c',
        createdBy: 'user:a',
        expiresAt: 'e',
        status: 'pending',
      },
    ];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(rows)));
    await expect(listPortwingEnrollmentCodes()).resolves.toEqual(rows);
    expect(fetch).toHaveBeenCalledWith('/api/v1/portwing/enrollment-codes', {
      credentials: 'include',
    });
  });

  it('treats a non-array list body as empty', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ nope: true })));
    await expect(listPortwingEnrollmentCodes()).resolves.toEqual([]);
  });

  it('turns 401 and 403 into a forbidden ApiError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 403 })));
    await expect(listPortwingEnrollmentCodes()).rejects.toMatchObject({ status: 403 });
    await expect(listPortwingEnrollmentCodes()).rejects.toBeInstanceOf(ApiError);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 401 })));
    await expect(mintPortwingEnrollmentCode({ label: 'l', expiresInHours: 24 })).rejects.toThrow(
      /admin session/,
    );
  });

  it('uses the server error text, then falls back to the localized message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ error: 'too many pending' }, { status: 409 })),
    );
    await expect(mintPortwingEnrollmentCode({ label: 'l', expiresInHours: 24 })).rejects.toThrow(
      'too many pending',
    );
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>', { status: 502 })));
    await expect(listPortwingEnrollmentCodes()).rejects.toThrow('(HTTP 502)');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ error: '  ' }, { status: 500 })),
    );
    await expect(mintPortwingEnrollmentCode({ label: 'l', expiresInHours: 24 })).rejects.toThrow(
      'Failed to mint code (HTTP 500)',
    );
  });

  it('posts a mint request and returns the one-time code', async () => {
    const minted = {
      codeId: '0123456789ab',
      code: 'dde_0123456789ab_AAAAAAAAAAAAAAAAAAAAAA',
      label: 'l',
      createdAt: 'c',
      createdBy: 'user:a',
      expiresAt: 'e',
      status: 'pending',
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(minted, { status: 201 })));
    await expect(mintPortwingEnrollmentCode({ label: 'l', expiresInHours: 72 })).resolves.toEqual(
      minted,
    );
    expect(fetch).toHaveBeenCalledWith('/api/v1/portwing/enrollment-codes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ label: 'l', expiresInHours: 72 }),
    });
  });

  it('revokes a code and surfaces failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    await expect(revokePortwingEnrollmentCode('0123456789ab')).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledWith('/api/v1/portwing/enrollment-codes/0123456789ab', {
      method: 'DELETE',
      credentials: 'include',
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('null', { status: 409 })));
    await expect(revokePortwingEnrollmentCode('0123456789ab')).rejects.toThrow('(HTTP 409)');
  });
});
