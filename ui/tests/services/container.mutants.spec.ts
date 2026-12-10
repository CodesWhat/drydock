import { i18n } from '@/boot/i18n';
import {
  getAllContainers,
  getContainerDependencies,
  getContainerGroups,
  getContainerIntermediateReleaseNotes,
  getContainerLogs,
  getContainerRecentStatus,
  getContainerReleaseNotes,
  getContainerSbom,
  getContainerSummary,
  getContainerTriggers,
  getContainerTriggersWithReasons,
  getContainerUpdateOperations,
  getContainerVulnerabilities,
  getSecurityVulnerabilityOverview,
  getUpdateOperationById,
  previewUpdateChain,
  refreshAllContainers,
  refreshContainer,
  revealContainerEnv,
  runTrigger,
  scanAllContainersApi,
  scanContainer,
  updateContainerPolicy,
  updateDependencyGroup,
} from '@/services/container';

global.fetch = vi.fn();

const t = (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {});

function okResponse(payload: unknown): Response {
  return { ok: true, status: 200, json: async () => payload } as unknown as Response;
}

function invalidJsonResponse(ok: boolean, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    json: async () => {
      throw new SyntaxError('Unexpected token');
    },
  } as unknown as Response;
}

function failedResponse(status: number, statusText?: string, payload?: unknown): Response {
  return {
    ok: false,
    status,
    ...(statusText === undefined ? {} : { statusText }),
    json: async () => payload,
  } as unknown as Response;
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(fetch).mockReset();
});

describe('getAllContainers query string and signal detection', () => {
  async function urlFor(options: unknown): Promise<unknown[]> {
    vi.mocked(fetch).mockResolvedValueOnce(okResponse({ data: [] }));
    await getAllContainers(options as never);
    return vi.mocked(fetch).mock.calls[0];
  }

  it('omits a zero limit but keeps a zero offset', async () => {
    const [url] = await urlFor({ limit: 0, offset: 0 });
    expect(url).toBe('/api/v1/containers?offset=0');
  });

  it('omits negative, fractional-below-one, non-finite and non-numeric values', async () => {
    expect((await urlFor({ limit: -1, offset: -1 }))[0]).toBe('/api/v1/containers');
    vi.mocked(fetch).mockClear();
    expect((await urlFor({ limit: Number.NaN, offset: Number.NaN }))[0]).toBe('/api/v1/containers');
    vi.mocked(fetch).mockClear();
    expect(
      (await urlFor({ limit: Number.POSITIVE_INFINITY, offset: Number.POSITIVE_INFINITY }))[0],
    ).toBe('/api/v1/containers');
    vi.mocked(fetch).mockClear();
    expect((await urlFor({ limit: '5', offset: '5' }))[0]).toBe('/api/v1/containers');
  });

  it('floors fractional limit and offset values', async () => {
    const [url] = await urlFor({ limit: 2.9, offset: 3.7 });
    expect(url).toBe('/api/v1/containers?limit=2&offset=3');
  });

  it('passes an AbortSignal argument through to fetch', async () => {
    const controller = new AbortController();
    const [url, init] = await urlFor(controller.signal);
    expect(url).toBe('/api/v1/containers');
    expect(init).toEqual({ credentials: 'include', signal: controller.signal });
  });

  it('passes a signal inside the options object through to fetch', async () => {
    const controller = new AbortController();
    const [url, init] = await urlFor({ signal: controller.signal, limit: 4 });
    expect(url).toBe('/api/v1/containers?limit=4');
    expect(init).toEqual({ credentials: 'include', signal: controller.signal });
  });

  it('does not mistake an options object with an aborted field for a signal', async () => {
    const [url, init] = await urlFor({ aborted: false, limit: 5 });
    expect(url).toBe('/api/v1/containers?limit=5');
    expect(init).toEqual({ credentials: 'include' });
  });

  it('does not mistake an options object with an addEventListener field for a signal', async () => {
    const [url, init] = await urlFor({ addEventListener: () => {}, limit: 6 });
    expect(url).toBe('/api/v1/containers?limit=6');
    expect(init).toEqual({ credentials: 'include' });
  });

  it('does not mistake a non-object argument for a signal', async () => {
    const [url, init] = await urlFor('not-a-signal');
    expect(url).toBe('/api/v1/containers');
    expect(init).toEqual({ credentials: 'include' });
  });
});

describe('HTTP failure messages without a status text', () => {
  async function messageOf(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('expected rejection');
  }

  it('getAllContainers', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(500));
    expect(await messageOf(getAllContainers())).toBe(
      `${t('containersView.error.loadFailed')} (HTTP 500)`,
    );
  });

  it('getContainerRecentStatus', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(500));
    expect(await messageOf(getContainerRecentStatus())).toBe(
      `${t('dashboardView.dataLoadFailed')} (HTTP 500)`,
    );
  });

  it('refreshAllContainers', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(500));
    expect(await messageOf(refreshAllContainers())).toBe(
      `${t('containersView.error.recheckFailed')} (HTTP 500)`,
    );
  });

  it('getContainerUpdateOperations', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(500));
    expect(await messageOf(getContainerUpdateOperations('c1'))).toBe(
      `${t('containerComponents.backups.operationHistoryLoadFailed')} (c1) (HTTP 500)`,
    );
  });

  it('getContainerUpdateOperations with a status text', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(503, 'Unavailable'));
    expect(await messageOf(getContainerUpdateOperations('c1'))).toBe(
      `${t('containerComponents.backups.operationHistoryLoadFailed')} (c1) (HTTP 503): Unavailable`,
    );
  });

  it('getContainerTriggersWithReasons', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(500));
    expect(await messageOf(getContainerTriggersWithReasons('c1'))).toBe(
      `${t('containerComponents.triggers.toasts.loadFailed')} (c1) (HTTP 500)`,
    );
  });

  it('getContainerVulnerabilities', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(500));
    expect(await messageOf(getContainerVulnerabilities('c1'))).toBe(
      `${t('containerComponents.security.loadVulnerabilitiesFailed')} (c1) (HTTP 500)`,
    );
  });

  it('getSecurityVulnerabilityOverview', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(500));
    expect(await messageOf(getSecurityVulnerabilityOverview())).toBe(
      `${t('containerComponents.vulnerabilities.loadFailed')} (HTTP 500)`,
    );
  });

  it('getContainerSbom', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(500));
    expect(await messageOf(getContainerSbom('c1'))).toBe(
      `${t('containerComponents.sbomDetail.loadFailed')} (c1) (HTTP 500)`,
    );
  });

  it('updateContainerPolicy when the body cannot be parsed', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(invalidJsonResponse(false, 500));
    expect(await messageOf(updateContainerPolicy('c1', 'enable'))).toBe(
      `${t('containerComponents.policy.toasts.failedDetail')} (enable) (HTTP 500)`,
    );
  });

  it('updateContainerPolicy appends the server error', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(400, 'Bad Request', { error: 'nope' }));
    expect(await messageOf(updateContainerPolicy('c1', 'enable'))).toBe(
      `${t('containerComponents.policy.toasts.failedDetail')} (enable) (HTTP 400): Bad Request (nope)`,
    );
  });

  it('updateContainerPolicy ignores an empty or missing error', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(400, '', { error: '' }));
    expect(await messageOf(updateContainerPolicy('c1', 'enable'))).toBe(
      `${t('containerComponents.policy.toasts.failedDetail')} (enable) (HTTP 400)`,
    );
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(400, '', null));
    expect(await messageOf(updateContainerPolicy('c1', 'enable'))).toBe(
      `${t('containerComponents.policy.toasts.failedDetail')} (enable) (HTTP 400)`,
    );
  });

  it('updateDependencyGroup when the body cannot be parsed', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(invalidJsonResponse(false, 502));
    expect(await messageOf(updateDependencyGroup('root'))).toBe(
      `${t('containerComponents.confirmDialogs.dependencyGroup.failedDetail', { name: 'root' })} (HTTP 502)`,
    );
  });

  it('updateDependencyGroup appends the server error', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(409, 'Conflict', { error: 'stale' }));
    expect(await messageOf(updateDependencyGroup('root'))).toBe(
      `${t('containerComponents.confirmDialogs.dependencyGroup.failedDetail', { name: 'root' })} (HTTP 409): Conflict (stale)`,
    );
  });

  it('updateDependencyGroup ignores an empty error', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(409, '', { error: '' }));
    expect(await messageOf(updateDependencyGroup('root'))).toBe(
      `${t('containerComponents.confirmDialogs.dependencyGroup.failedDetail', { name: 'root' })} (HTTP 409)`,
    );
  });

  it('scanContainer when the body cannot be parsed', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(invalidJsonResponse(false, 500));
    expect(await messageOf(scanContainer('c1'))).toBe(
      `${t('containerComponents.actionToasts.scanFailedDetail', { name: 'c1' })} (HTTP 500)`,
    );
  });

  it('scanContainer appends the server error', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(500, 'Boom', { error: 'scanner down' }));
    expect(await messageOf(scanContainer('c1'))).toBe(
      `${t('containerComponents.actionToasts.scanFailedDetail', { name: 'c1' })} (HTTP 500): Boom (scanner down)`,
    );
  });

  it('scanContainer ignores an empty error', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(failedResponse(500, '', { error: '' }));
    expect(await messageOf(scanContainer('c1'))).toBe(
      `${t('containerComponents.actionToasts.scanFailedDetail', { name: 'c1' })} (HTTP 500)`,
    );
  });
});

describe('API context labels in response parsing errors', () => {
  const cases: [string, string, () => Promise<unknown>][] = [
    ['getContainerSummary', 'Container summary API', () => getContainerSummary()],
    ['getContainerRecentStatus', 'Container recent status API', () => getContainerRecentStatus()],
    ['refreshAllContainers', 'Container refresh API', () => refreshAllContainers()],
    ['refreshContainer', 'Container refresh API', () => refreshContainer('c1')],
    ['getContainerTriggers', 'Container triggers API', () => getContainerTriggers('c1')],
    [
      'getContainerTriggersWithReasons',
      'Container triggers API',
      () => getContainerTriggersWithReasons('c1'),
    ],
    [
      'runTrigger',
      'Container trigger API',
      () => runTrigger({ containerId: 'c1', triggerType: 'slack', triggerName: 'n' }),
    ],
    ['getContainerLogs', 'Container logs API', () => getContainerLogs('c1')],
    [
      'getContainerUpdateOperations',
      'Container update operations API',
      () => getContainerUpdateOperations('c1'),
    ],
    [
      'getContainerVulnerabilities',
      'Container vulnerabilities API',
      () => getContainerVulnerabilities('c1'),
    ],
    [
      'getSecurityVulnerabilityOverview',
      'Container vulnerabilities API',
      () => getSecurityVulnerabilityOverview(),
    ],
    ['getContainerSbom', 'Container SBOM API', () => getContainerSbom('c1')],
    ['updateContainerPolicy', 'Container policy API', () => updateContainerPolicy('c1', 'enable')],
    ['getContainerGroups', 'Container groups API', () => getContainerGroups()],
    ['getContainerDependencies', 'Container dependencies API', () => getContainerDependencies()],
    ['previewUpdateChain', 'Container update-chain preview API', () => previewUpdateChain('c1')],
    ['updateDependencyGroup', 'Dependency group update API', () => updateDependencyGroup('c1')],
    ['scanAllContainersApi', 'Container scan API', () => scanAllContainersApi()],
    ['scanContainer', 'Container scan API', () => scanContainer('c1')],
    [
      'getContainerReleaseNotes',
      'Container release notes API',
      () => getContainerReleaseNotes('c1'),
    ],
    [
      'getContainerIntermediateReleaseNotes',
      'Container intermediate release notes API',
      () => getContainerIntermediateReleaseNotes('c1', 'a', 'b'),
    ],
    [
      'getUpdateOperationById',
      'Container update operation API',
      () => getUpdateOperationById('op-1'),
    ],
    ['revealContainerEnv', 'Container env API', () => revealContainerEnv('c1')],
  ];

  it.each(cases)('%s names its API when the body is not JSON', async (_name, label, call) => {
    vi.mocked(fetch).mockResolvedValueOnce(invalidJsonResponse(true));
    await expect(call()).rejects.toThrow(`${label} returned invalid JSON.`);
  });

  describe('error-body parsing failures that are swallowed', () => {
    const swallowed: [string, string, () => Promise<unknown>][] = [
      [
        'updateContainerPolicy',
        'Container policy API',
        () => updateContainerPolicy('c1', 'enable'),
      ],
      ['updateDependencyGroup', 'Dependency group update API', () => updateDependencyGroup('c1')],
      ['scanAllContainersApi', 'Container scan API', () => scanAllContainersApi()],
      ['scanContainer', 'Container scan API', () => scanContainer('c1')],
      ['revealContainerEnv', 'Container env API', () => revealContainerEnv('c1')],
    ];

    it.each(swallowed)('%s records which API failed to parse', async (_name, label, call) => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      try {
        vi.mocked(fetch).mockResolvedValueOnce(invalidJsonResponse(false, 500));
        await expect(call()).rejects.toThrow();
        expect(debugSpy).toHaveBeenCalledTimes(1);
        expect(String(debugSpy.mock.calls[0][0])).toContain(`${label} returned invalid JSON.`);
      } finally {
        debugSpy.mockRestore();
      }
    });
  });
});

describe('getContainerIntermediateReleaseNotes payload normalisation', () => {
  const note = {
    title: 'v1.9.0',
    body: 'Body',
    url: 'https://github.com/org/repo/releases/tag/v1.9.0',
    publishedAt: '2026-02-01T00:00:00Z',
    provider: 'github',
  };

  it('returns an empty result for a null payload', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(okResponse(null));
    await expect(getContainerIntermediateReleaseNotes('c1', 'a', 'b')).resolves.toEqual({
      releaseNotes: [],
      hiddenCount: 0,
    });
  });

  it('returns zero hidden for a missing, negative, zero or non-numeric hiddenCount', async () => {
    for (const hiddenCount of [undefined, -3, 0, '4', null]) {
      vi.mocked(fetch).mockResolvedValueOnce(okResponse({ releaseNotes: [note], hiddenCount }));
      const result = await getContainerIntermediateReleaseNotes('c1', 'a', 'b');
      expect(result?.hiddenCount).toBe(0);
      expect(result?.releaseNotes).toHaveLength(1);
    }
  });

  it('keeps a positive hiddenCount', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(okResponse({ releaseNotes: [], hiddenCount: 7 }));
    const result = await getContainerIntermediateReleaseNotes('c1', 'a', 'b');
    expect(result).toEqual({ releaseNotes: [], hiddenCount: 7 });
  });
});
