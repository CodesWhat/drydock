import {
  createUser,
  deleteUser,
  listUsers,
  type UsersHttpError,
  updateUser,
} from '@/services/users';

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    headers: { get: () => 'application/json' },
    json: vi.fn().mockResolvedValue(body),
  } as unknown as Response;
}

function brokenJsonResponse() {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: vi.fn().mockRejectedValue(new SyntaxError('bad json')),
  } as unknown as Response;
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('users service mutant guards', () => {
  it('names the error class and leaves reason unset when the server gives none', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'nope' }, { ok: false, status: 404 }));

    const error = (await deleteUser('abc').catch((e: unknown) => e)) as UsersHttpError;

    expect(error.name).toBe('UsersHttpError');
    expect(error.reason).toBeUndefined();
  });

  it('falls back to the status message when the server error is blank', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: '   ' }, { ok: false, status: 404 }));

    await expect(deleteUser('abc')).rejects.toThrow('Failed to delete the user (HTTP 404)');
  });

  it('ignores a conflict reason on a non-409 response', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        { error: 'bad', details: { reason: 'username-taken' } },
        { ok: false, status: 500 },
      ),
    );

    const error = (await deleteUser('abc').catch((e: unknown) => e)) as UsersHttpError;

    expect(error.status).toBe(500);
    expect(error.reason).toBeUndefined();
  });

  it('uses the operation specific fallback message for each failed request', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, { ok: false, status: 503 }));

    await expect(listUsers()).rejects.toThrow('Failed to load users (HTTP 503)');
    await expect(createUser({ username: 'a', password: 'b', role: 'viewer' })).rejects.toThrow(
      'Failed to create the user (HTTP 503)',
    );
    await expect(updateUser('abc', { role: 'admin' })).rejects.toThrow(
      'Failed to update the user (HTTP 503)',
    );
    await expect(deleteUser('abc')).rejects.toThrow('Failed to delete the user (HTTP 503)');
  });

  it('returns an empty list when the response body is null', async () => {
    fetchMock.mockResolvedValue(jsonResponse(null));

    await expect(listUsers()).resolves.toStrictEqual([]);
  });

  it('names the Users API when a success body is not valid JSON', async () => {
    fetchMock.mockResolvedValue(brokenJsonResponse());
    await expect(listUsers()).rejects.toThrow('Users returned invalid JSON.');

    fetchMock.mockResolvedValue(brokenJsonResponse());
    await expect(createUser({ username: 'a', password: 'b', role: 'viewer' })).rejects.toThrow(
      'Users returned invalid JSON.',
    );

    fetchMock.mockResolvedValue(brokenJsonResponse());
    await expect(updateUser('abc', { role: 'admin' })).rejects.toThrow(
      'Users returned invalid JSON.',
    );
  });

  it('sends JSON content type and credentials on create and update', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));

    await createUser({ username: 'a', password: 'b', role: 'viewer' });
    await updateUser('abc', { role: 'admin' });

    for (const [, init] of fetchMock.mock.calls) {
      expect(init.headers).toStrictEqual({ 'Content-Type': 'application/json' });
      expect(init.credentials).toBe('include');
    }
  });

  it('requests the plain id URL for update and delete', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));

    await updateUser('abc', { role: 'admin' });
    await deleteUser('abc');

    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/users/abc');
    expect(fetchMock.mock.calls[1][0]).toBe('/api/v1/users/abc');
    expect(fetchMock.mock.calls[1][1]).toStrictEqual({
      method: 'DELETE',
      credentials: 'include',
    });
  });
});
