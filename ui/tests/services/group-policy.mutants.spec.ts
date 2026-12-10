import {
  createGroupPolicy,
  deleteGroupPolicy,
  GroupPolicyHttpError,
  listGroupPolicies,
  replaceGroupPolicy,
} from '@/services/group-policy';

function response(
  body: unknown,
  init: { ok?: boolean; status?: number; contentType?: string } = {},
) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    headers: { get: () => init.contentType ?? 'application/json' },
    json: vi.fn().mockResolvedValue(body),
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

describe('group policy service mutant kills', () => {
  it('names the http error class', async () => {
    fetchMock.mockResolvedValue(response({ error: 'nope' }, { ok: false, status: 409 }));
    const error = await listGroupPolicies().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GroupPolicyHttpError);
    expect((error as Error).name).toBe('GroupPolicyHttpError');
  });

  it('falls back to the status message when the error field is not a string', async () => {
    fetchMock.mockResolvedValue(response({ error: 42 }, { ok: false, status: 500 }));
    const error = await listGroupPolicies().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GroupPolicyHttpError);
    expect(error).toMatchObject({
      status: 500,
      message: 'Group policy request failed (HTTP 500)',
    });
  });

  it('falls back when the error body is a bare number', async () => {
    fetchMock.mockResolvedValue(response(7, { ok: false, status: 504 }));
    await expect(listGroupPolicies()).rejects.toMatchObject({
      status: 504,
      message: 'Group policy request failed (HTTP 504)',
    });
  });

  it('treats a null success body as an empty list', async () => {
    fetchMock.mockResolvedValue(response(null));
    await expect(listGroupPolicies()).resolves.toEqual([]);
  });

  it('names the Group policies context when list gets HTML back', async () => {
    fetchMock.mockResolvedValue(response('<html>', { contentType: 'text/html' }));
    await expect(listGroupPolicies()).rejects.toThrow(/^Group policies returned HTML/);
  });

  it('names the Group policies context when create gets a non-JSON content type', async () => {
    fetchMock.mockResolvedValue(response('x', { contentType: 'text/plain' }));
    await expect(createGroupPolicy('g', { updatePolicy: {}, actions: {} })).rejects.toThrow(
      'Group policies returned text/plain instead of JSON.',
    );
  });

  it('names the Group policies context when replace gets a non-JSON content type', async () => {
    fetchMock.mockResolvedValue(response('x', { contentType: 'text/plain' }));
    await expect(replaceGroupPolicy('p1', 1, { updatePolicy: {}, actions: {} })).rejects.toThrow(
      'Group policies returned text/plain instead of JSON.',
    );
  });

  it('names the Group policies context when delete gets a non-JSON content type', async () => {
    fetchMock.mockResolvedValue(response('x', { contentType: 'text/plain' }));
    await expect(deleteGroupPolicy('p1', 1)).rejects.toThrow(
      'Group policies returned text/plain instead of JSON.',
    );
  });
});
