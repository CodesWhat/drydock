const mockGetAgentsMutants = vi.fn();

vi.mock('@/services/agent', () => ({
  getAgents: (...args: unknown[]) => mockGetAgentsMutants(...args),
}));

describe('useAgentHosts mutant kills', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.resetModules();
  });

  async function loadComposable() {
    return await import('@/composables/useAgentHosts');
  }

  it('trims the agent name when tracking Portwing agents', async () => {
    mockGetAgentsMutants.mockResolvedValueOnce([
      { name: ' pw ', host: 'pw.local', portwing: true },
    ]);
    const { useAgentHosts } = await loadComposable();
    const hosts = useAgentHosts({ autoLoad: false });
    await hosts.loadAgentHosts();
    expect(hosts.isPortwingAgent('pw')).toBe(true);
    expect(hosts.isPortwingAgent(' pw ')).toBe(false);
  });

  it('retries the load after a failure', async () => {
    mockGetAgentsMutants
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce([{ name: 'a', host: 'a.local' }]);
    const { useAgentHosts } = await loadComposable();
    const hosts = useAgentHosts({ autoLoad: false });

    await hosts.loadAgentHosts();
    expect(hosts.loaded.value).toBe(false);
    expect(hosts.hostsByAgent.value).toEqual({});

    await hosts.loadAgentHosts();
    expect(mockGetAgentsMutants).toHaveBeenCalledTimes(2);
    expect(hosts.loaded.value).toBe(true);
    expect(hosts.hostsByAgent.value).toEqual({ a: 'a.local' });
  });

  it('discards a partially built host map when the load fails midway', async () => {
    let nameReads = 0;
    const flaky = {
      get name() {
        nameReads += 1;
        // buildHostMap reads the name twice; the Portwing pass is the third read.
        if (nameReads > 2) throw new Error('boom');
        return 'a';
      },
      host: 'a.local',
    };
    mockGetAgentsMutants.mockResolvedValueOnce([flaky]);
    const { useAgentHosts } = await loadComposable();
    const hosts = useAgentHosts({ autoLoad: false });

    await hosts.loadAgentHosts();

    expect(hosts.hostsByAgent.value).toEqual({});
    expect(hosts.isPortwingAgent('a')).toBe(false);
    expect(hosts.loaded.value).toBe(false);
  });

  it('returns the fallback for a missing agent name even if an agent is named "undefined"', async () => {
    mockGetAgentsMutants.mockResolvedValueOnce([
      { name: 'undefined', host: 'weird.local', portwing: true },
    ]);
    const { useAgentHosts } = await loadComposable();
    const hosts = useAgentHosts({ autoLoad: false });
    await hosts.loadAgentHosts();

    expect(hosts.resolveHost(undefined, 'fallback')).toBe('fallback');
    expect(hosts.resolveHost('undefined', 'fallback')).toBe('weird.local');
    expect(hosts.isPortwingAgent(undefined)).toBe(false);
    expect(hosts.isPortwingAgent('undefined')).toBe(true);
  });

  it('uses the fallback for names that only exist on the object prototype', async () => {
    mockGetAgentsMutants.mockResolvedValueOnce([{ name: 'a', host: 'a.local' }]);
    const { useAgentHosts } = await loadComposable();
    const hosts = useAgentHosts({ autoLoad: false });
    await hosts.loadAgentHosts();

    expect(hosts.resolveHost('toString', 'fallback')).toBe('fallback');
    expect(hosts.resolveHost('constructor', 'fallback')).toBe('fallback');
    expect(hosts.resolveHost('__proto__', 'fallback')).toBe('fallback');
  });

  it('returns the fallback for an unknown agent', async () => {
    mockGetAgentsMutants.mockResolvedValueOnce([{ name: 'a', host: 'a.local' }]);
    const { useAgentHosts } = await loadComposable();
    const hosts = useAgentHosts({ autoLoad: false });
    await hosts.loadAgentHosts();

    expect(hosts.resolveHost('b', 'fallback')).toBe('fallback');
    expect(hosts.resolveHost('a', 'fallback')).toBe('a.local');
  });
});
