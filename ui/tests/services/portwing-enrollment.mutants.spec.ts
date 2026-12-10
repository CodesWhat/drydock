import { i18n } from '@/boot/i18n';
import {
  listPortwingEnrollmentCodes,
  mintPortwingEnrollmentCode,
  revokePortwingEnrollmentCode,
} from '@/services/portwing-enrollment';
import { ApiError } from '@/utils/error';

function stubFetch(response: Response) {
  const mock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal('fetch', mock);
  return mock;
}

async function caught(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    return error as ApiError;
  }
  throw new Error('expected the call to reject');
}

const mintInput = { label: 'l', expiresInHours: 24 };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('portwing enrollment service mutation guards', () => {
  it.each([401, 403])(
    'maps %i to the localized forbidden message without reading the body',
    async (status) => {
      const response = Response.json({ error: 'server says something else' }, { status });
      const json = vi.spyOn(response, 'json');
      stubFetch(response);
      const error = await caught(listPortwingEnrollmentCodes());
      expect(error).toBeInstanceOf(ApiError);
      expect(error.status).toBe(status);
      expect(error.message).toBe(i18n.global.t('agentsView.enrollment.forbidden'));
      expect(error.message).not.toContain('server says something else');
      expect(json).not.toHaveBeenCalled();
    },
  );

  it('does not treat other 4xx statuses as forbidden', async () => {
    stubFetch(new Response('{}', { status: 404 }));
    const error = await caught(listPortwingEnrollmentCodes());
    expect(error.message).not.toBe(i18n.global.t('agentsView.enrollment.forbidden'));
    expect(error.message).toContain('(HTTP 404)');
  });

  it('falls back when the error field is not a string', async () => {
    stubFetch(Response.json({ error: 5 }, { status: 500 }));
    const error = await caught(mintPortwingEnrollmentCode(mintInput));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(500);
    expect(error.message).toContain('(HTTP 500)');
  });

  it('uses the localized load, mint and revoke fallbacks', async () => {
    const load = i18n.global.t('agentsView.enrollment.loadError');
    const mint = i18n.global.t('agentsView.enrollment.errors.mint');
    const revoke = i18n.global.t('agentsView.enrollment.errors.revoke');
    expect(load).not.toBe('');
    expect(mint).not.toBe('');
    expect(revoke).not.toBe('');

    stubFetch(new Response('', { status: 500 }));
    expect((await caught(listPortwingEnrollmentCodes())).message).toBe(`${load} (HTTP 500)`);
    stubFetch(new Response('', { status: 500 }));
    expect((await caught(mintPortwingEnrollmentCode(mintInput))).message).toBe(
      `${mint} (HTTP 500)`,
    );
    stubFetch(new Response('', { status: 500 }));
    expect((await caught(revokePortwingEnrollmentCode('abc'))).message).toBe(
      `${revoke} (HTTP 500)`,
    );
  });

  it('names the enrollment codes in a non-JSON list response error', async () => {
    stubFetch(
      new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    );
    const error = await caught(listPortwingEnrollmentCodes());
    expect(error.message).toContain('Portwing enrollment codes');
  });

  it('names the enrollment codes in a non-JSON mint response error', async () => {
    stubFetch(
      new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    );
    const error = await caught(mintPortwingEnrollmentCode(mintInput));
    expect(error.message).toContain('Portwing enrollment codes');
  });
});
