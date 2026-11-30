import { clearAgentAudiencePin, getAgentRoster, getAgents } from '@/services/agent';
import { ApiError } from '@/utils/error';

global.fetch = vi.fn();

describe('Agent Service', () => {
  beforeEach(() => {
    vi.mocked(fetch).mockReset();
  });

  it('reads the roster with credentials and projects only exact names', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({
        data: [{ name: 'Local', host: 'private' }, { name: 'local' }],
        total: 2,
      }),
    );
    expect(await getAgentRoster()).toEqual([{ name: 'Local' }, { name: 'local' }]);
    expect(fetch).toHaveBeenCalledWith('/api/v1/agents/roster', { credentials: 'include' });
  });

  it.each([
    null,
    [],
    {},
    { data: null },
    { data: [null] },
    { data: [7] },
    { data: [{}] },
    { data: [{ name: 7 }] },
    { data: [{ name: '' }] },
  ])(
    'rejects malformed roster payloads rather than treating them as an empty roster: %j',
    async (payload) => {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json(payload));
      await expect(getAgentRoster()).rejects.toThrow('Invalid agent roster response');
    },
  );

  it('accepts an authoritative empty roster', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [], total: 0 }));
    expect(await getAgentRoster()).toEqual([]);
  });

  it.each([403, 404, 503])('rejects HTTP %i roster failures', async (status) => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('', { status }));
    await expect(getAgentRoster()).rejects.toThrow(`Failed to get agent roster: ${status}`);
  });

  it('rejects unreadable JSON and network failures', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response('{', { headers: { 'content-type': 'application/json' } }),
    );
    await expect(getAgentRoster()).rejects.toThrow('invalid JSON');
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
    await expect(getAgentRoster()).rejects.toThrow('offline');
  });

  describe('getAgents', () => {
    it('fetches agents successfully', async () => {
      const mockAgents = [
        { name: 'node1', connected: true },
        { name: 'node2', connected: false },
      ];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockAgents,
      } as any);

      const agents = await getAgents();

      expect(fetch).toHaveBeenCalledWith('/api/v1/agents', { credentials: 'include' });
      expect(agents).toEqual(mockAgents);
    });

    it('unwraps agents from collection envelope payloads', async () => {
      const mockAgents = [
        { name: 'node1', connected: true },
        { name: 'node2', connected: false },
      ];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: mockAgents, total: 2 }),
      } as any);

      const agents = await getAgents();
      expect(agents).toEqual(mockAgents);
    });

    it('throws an error when request fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      } as any);

      await expect(getAgents()).rejects.toThrow(
        'Failed to load agents (HTTP 500): Internal Server Error',
      );
    });
  });

  describe('clearAgentAudiencePin', () => {
    it('deletes the pin for the named agent and returns the result', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json({ cleared: true, previous: 'a', audience: 'b' }),
      );
      await expect(clearAgentAudiencePin('edge node')).resolves.toEqual({
        cleared: true,
        previous: 'a',
        audience: 'b',
      });
      expect(fetch).toHaveBeenCalledWith('/api/v1/agents/edge%20node/audience-pin', {
        method: 'DELETE',
        credentials: 'include',
      });
    });

    it.each([401, 403])('turns HTTP %i into a localized forbidden error', async (status) => {
      vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status }));
      const failure = await clearAgentAudiencePin('edge').catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ApiError);
      expect(failure).toMatchObject({
        status,
        message: 'Only an admin signed in with a normal session can clear a pin.',
      });
    });

    it('uses the server error text when there is one', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json({ error: 'ID is set by configuration' }, { status: 409 }),
      );
      await expect(clearAgentAudiencePin('edge')).rejects.toMatchObject({
        status: 409,
        message: 'ID is set by configuration',
      });
    });

    it('falls back to the localized message when the body has no usable error', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(new Response('<html>', { status: 502 }));
      await expect(clearAgentAudiencePin('edge')).rejects.toThrow(
        'Could not clear the agent ID pin (HTTP 502)',
      );
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: '  ' }, { status: 500 }));
      await expect(clearAgentAudiencePin('edge')).rejects.toThrow('(HTTP 500)');
      vi.mocked(fetch).mockResolvedValueOnce(Response.json(null, { status: 500 }));
      await expect(clearAgentAudiencePin('edge')).rejects.toThrow('(HTTP 500)');
    });
  });
});
