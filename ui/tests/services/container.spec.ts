import { i18n } from '@/boot/i18n';
import {
  type ContainerGroup,
  deleteContainer,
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

describe('getContainerGroups', () => {
  beforeEach(() => {
    vi.mocked(fetch).mockClear();
  });

  it('unwraps the real groups envelope without changing container identities', async () => {
    const groups: ContainerGroup[] = [
      {
        name: 'stack',
        containers: [
          { id: 'local-web', name: 'web', displayName: 'web', updateAvailable: true },
          { id: 'edge-web', name: 'web', displayName: 'web', updateAvailable: false },
        ],
        containerCount: 2,
        updatesAvailable: 1,
      },
    ];
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: groups, total: 1 }),
    } as Response);
    await expect(getContainerGroups()).resolves.toEqual(groups);
    expect(fetch).toHaveBeenCalledWith('/api/v1/containers/groups', { credentials: 'include' });
  });

  it('preserves a group-list API failure', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, statusText: 'Forbidden' } as Response);
    await expect(getContainerGroups()).rejects.toThrow('Failed to get container groups: Forbidden');
  });
});

import { ApiError } from '@/utils/error';

// Mock fetch globally
global.fetch = vi.fn();

describe('Container Service', () => {
  beforeEach(() => {
    vi.mocked(fetch).mockClear();
  });

  describe('getAllContainers', () => {
    it('fetches all containers successfully', async () => {
      const mockContainers = [
        { id: '1', name: 'container1' },
        { id: '2', name: 'container2' },
      ];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: mockContainers, total: 2 }),
      } as any);

      const containers = await getAllContainers();

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers', {
        credentials: 'include',
      });
      expect(containers).toEqual(mockContainers);
    });

    it('serves the last known list only after a network failure', async () => {
      localStorage.clear();
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [{ id: '1' }], total: 1 }),
      } as any);
      await getAllContainers();

      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'));
      expect(await getAllContainers()).toEqual([{ id: '1' }]);

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
      } as any);
      await expect(getAllContainers()).rejects.toThrow(
        'Failed to load containers (HTTP 502): Bad Gateway',
      );
    });

    it('does not remember paged lists', async () => {
      localStorage.clear();
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [{ id: '1' }], total: 1 }),
      } as any);
      await getAllContainers({ limit: 10 });

      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await expect(getAllContainers({ limit: 10 })).rejects.toThrow('Failed to fetch');
    });

    it('includes vulnerability details when requested', async () => {
      const mockContainers = [{ id: '1', name: 'container1' }];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: mockContainers, total: 1 }),
      } as any);

      const containers = await getAllContainers({ includeVulnerabilities: true });

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers?includeVulnerabilities=true', {
        credentials: 'include',
      });
      expect(containers).toEqual(mockContainers);
    });

    it('supports limit/offset query params', async () => {
      const mockContainers = [{ id: '2', name: 'container2' }];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: mockContainers, total: 1 }),
      } as any);

      const containers = await getAllContainers({ limit: 10, offset: 20 });

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers?limit=10&offset=20', {
        credentials: 'include',
      });
      expect(containers).toEqual(mockContainers);
    });

    it('supports array payload shape', async () => {
      const mockContainers = [{ id: '3', name: 'container3' }];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockContainers,
      } as any);

      const containers = await getAllContainers();
      expect(containers).toEqual(mockContainers);
    });

    it('supports items payload shape', async () => {
      const mockContainers = [{ id: '4', name: 'container4' }];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ items: mockContainers }),
      } as any);

      const containers = await getAllContainers();
      expect(containers).toEqual(mockContainers);
    });

    it('supports entries payload shape', async () => {
      const mockContainers = [{ id: 'ignored' }];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ entries: mockContainers }),
      } as any);

      const containers = await getAllContainers();
      expect(containers).toEqual(mockContainers);
    });

    it('returns empty array when payload is not an object', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => 'not-an-object',
      } as any);

      const containers = await getAllContainers();
      expect(containers).toEqual([]);
    });

    it('accepts AbortSignal as the first argument for backward compatibility', async () => {
      const controller = new AbortController();
      const mockContainers = [{ id: '1', name: 'container1' }];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: mockContainers, total: 1 }),
      } as any);

      const containers = await getAllContainers(controller.signal);

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers', {
        credentials: 'include',
        signal: controller.signal,
      });
      expect(containers).toEqual(mockContainers);
    });

    it('throws when response is not ok', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      } as any);

      await expect(getAllContainers()).rejects.toThrow(
        'Failed to load containers (HTTP 500): Internal Server Error',
      );
    });

    it('throws a clear error when the endpoint returns the HTML app shell', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(
        new Response('<!DOCTYPE html><html><body>Drydock</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }) as any,
      );

      let thrown: unknown;
      try {
        await getAllContainers();
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain('API returned HTML instead of JSON');
      expect((thrown as Error).message).not.toContain('Unexpected token');
    });
  });

  describe('getContainerSummary', () => {
    it('fetches container summary successfully', async () => {
      const mockSummary = {
        containers: { total: 5, running: 4, stopped: 1 },
        security: { issues: 2 },
      };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockSummary,
      } as any);

      const summary = await getContainerSummary();

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/summary', {
        credentials: 'include',
      });
      expect(summary).toEqual(mockSummary);
    });

    it('throws when summary response is not ok', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        statusText: 'Service Unavailable',
      } as any);

      await expect(getContainerSummary()).rejects.toThrow(
        'Failed to get container summary: Service Unavailable',
      );
    });
  });

  describe('getContainerRecentStatus', () => {
    it('fetches recent status map successfully', async () => {
      const mockStatusMap = {
        statuses: {
          api: 'failed',
          worker: 'updated',
        },
      };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockStatusMap,
      } as any);

      const recentStatus = await getContainerRecentStatus();

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/recent-status', {
        credentials: 'include',
      });
      expect(recentStatus).toEqual(mockStatusMap);
    });

    it('throws when recent status response is not ok', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
      } as any);

      await expect(getContainerRecentStatus()).rejects.toThrow(
        'Failed to load dashboard data (HTTP 503): Service Unavailable',
      );
    });
  });

  describe('refreshAllContainers', () => {
    it('refreshes all containers successfully', async () => {
      const mockResult = { refreshed: 10 };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      } as any);

      const result = await refreshAllContainers();

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/watch', {
        method: 'POST',
        credentials: 'include',
      });
      expect(result).toEqual(mockResult);
    });

    it('throws when refresh fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
      } as any);

      await expect(refreshAllContainers()).rejects.toThrow(
        'Failed to recheck containers (HTTP 503): Service Unavailable',
      );
    });
  });

  describe('refreshContainer', () => {
    it('refreshes specific container successfully', async () => {
      const mockResult = { id: 'container1', refreshed: true };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockResult,
      } as any);

      const result = await refreshContainer('container1');

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/container1/watch', {
        method: 'POST',
        credentials: 'include',
      });
      expect(result).toEqual(mockResult);
    });

    it('returns undefined when container not found (404)', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 404,
      } as any);

      const result = await refreshContainer('nonexistent');
      expect(result).toBeUndefined();
    });

    it('throws when refresh fails with non-404 error', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      } as any);

      await expect(refreshContainer('c1')).rejects.toThrow(
        'Recheck failed for c1 (HTTP 500): Internal Server Error',
      );
    });
  });

  describe('deleteContainer', () => {
    it('deletes container successfully', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
      } as any);

      const result = await deleteContainer('container1');

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/container1', {
        method: 'DELETE',
        credentials: 'include',
        headers: { 'X-DD-Confirm-Action': 'container-delete' },
      });
      expect(result).toBeDefined();
    });

    it('throws when delete fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
      } as any);

      await expect(deleteContainer('c1')).rejects.toThrow(
        'Failed to delete c1 (HTTP 403): Forbidden',
      );
    });
  });

  describe('getContainerTriggers', () => {
    it('fetches container triggers successfully', async () => {
      const mockTriggers = [
        { type: 'webhook', name: 'trigger1' },
        { type: 'email', name: 'trigger2' },
      ];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockTriggers,
      } as any);

      const triggers = await getContainerTriggers('container1');

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/container1/triggers', {
        credentials: 'include',
      });
      expect(triggers).toEqual(mockTriggers);
    });

    it('unwraps container triggers from data envelope payloads', async () => {
      const mockTriggers = [
        { type: 'webhook', name: 'trigger1' },
        { type: 'email', name: 'trigger2' },
      ];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: mockTriggers, total: 2 }),
      } as any);

      const triggers = await getContainerTriggers('container1');
      expect(triggers).toEqual(mockTriggers);
    });

    it('throws when fetching triggers fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        statusText: 'Not Found',
      } as any);

      await expect(getContainerTriggers('c1')).rejects.toThrow(
        'Failed to get triggers for container c1: Not Found',
      );
    });
  });

  describe('getContainerTriggersWithReasons', () => {
    it('reads the associated triggers and the unassociatedTriggers reason list from one response (DR-78)', async () => {
      const mockTriggers = [
        { type: 'webhook', name: 'trigger1' },
        { type: 'email', name: 'trigger2' },
      ];
      const mockUnassociated = [
        { id: 'docker.deploy', type: 'docker', name: 'deploy', reason: 'agentOwnership' },
      ];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: mockTriggers,
          total: 2,
          unassociatedTriggers: mockUnassociated,
        }),
      } as any);

      const result = await getContainerTriggersWithReasons('container1');

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/container1/triggers', {
        credentials: 'include',
      });
      expect(result).toEqual({
        data: mockTriggers,
        unassociatedTriggers: mockUnassociated,
        notificationSkips: [],
      });
    });

    it('returns an empty unassociatedTriggers array when the response has no such field', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [], total: 0 }),
      } as any);

      const result = await getContainerTriggersWithReasons('container1');
      expect(result).toEqual({ data: [], unassociatedTriggers: [], notificationSkips: [] });
    });

    it('passes the notificationSkips list through when the response carries one (DR-85)', async () => {
      const skips = [
        { trigger: 'smtp.ops', reason: 'threshold-not-met', at: '2026-10-19T10:00:00.000Z' },
      ];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [], total: 0, notificationSkips: skips }),
      } as any);

      const result = await getContainerTriggersWithReasons('container1');
      expect(result.notificationSkips).toEqual(skips);
    });

    it('throws when fetching triggers fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      } as any);

      await expect(getContainerTriggersWithReasons('c1')).rejects.toThrow(
        `${i18n.global.t('containerComponents.triggers.toasts.loadFailed')} (c1) (HTTP 404): Not Found`,
      );
    });
  });

  describe('runTrigger', () => {
    it('runs trigger without agent successfully', async () => {
      const mockResult = { success: true };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      } as any);

      const result = await runTrigger({
        containerId: 'container1',
        triggerType: 'webhook',
        triggerName: 'trigger1',
      });

      expect(fetch).toHaveBeenCalledWith(
        '/api/v1/containers/container1/triggers/webhook/trigger1',
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
        },
      );
      expect(result).toEqual(mockResult);
    });

    it('runs trigger with agent successfully', async () => {
      const mockResult = { success: true };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      } as any);

      const result = await runTrigger({
        containerId: 'container1',
        triggerType: 'webhook',
        triggerName: 'trigger1',
        triggerAgent: 'agent1',
      });

      expect(fetch).toHaveBeenCalledWith(
        '/api/v1/containers/container1/triggers/webhook/trigger1/agent1',
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
        },
      );
      expect(result).toEqual(mockResult);
    });

    it('throws when trigger run fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        statusText: 'Bad Request',
      } as any);

      await expect(
        runTrigger({
          containerId: 'c1',
          triggerType: 'webhook',
          triggerName: 't1',
        }),
      ).rejects.toThrow('Failed to run trigger webhook/t1: Bad Request');
    });
  });

  describe('updateContainerPolicy', () => {
    it('updates container policy successfully', async () => {
      const mockResult = { updated: true };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      } as any);

      const result = await updateContainerPolicy('c1', 'enable', { schedule: '0 * * * *' });

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/c1/update-policy', {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'enable', schedule: '0 * * * *' }),
      });
      expect(result).toEqual(mockResult);
    });

    it('updates container policy with no extra payload', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ updated: true }),
      } as any);

      await updateContainerPolicy('c1', 'disable');

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/c1/update-policy', {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'disable' }),
      });
    });

    it('throws with error detail when response body has error', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        json: async () => ({ error: 'Invalid action' }),
      } as any);

      await expect(updateContainerPolicy('c1', 'invalid')).rejects.toThrow(
        'Failed to update policy (invalid) (HTTP 400): Bad Request (Invalid action)',
      );
    });

    it('throws without detail when response body has no error field', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        json: async () => ({}),
      } as any);

      await expect(updateContainerPolicy('c1', 'invalid')).rejects.toThrow(
        'Failed to update policy (invalid) (HTTP 400): Bad Request',
      );
    });

    it('throws without detail when response body parsing fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => {
          throw new Error('parse error');
        },
      } as any);

      await expect(updateContainerPolicy('c1', 'enable')).rejects.toThrow(
        'Failed to update policy (enable) (HTTP 500): Internal Server Error',
      );
    });

    it('logs parse failures when response json throws a non-Error value', async () => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => {
          throw 'parse-failed';
        },
      } as any);

      try {
        await expect(updateContainerPolicy('c1', 'enable')).rejects.toThrow(
          'Failed to update policy (enable) (HTTP 500): Internal Server Error',
        );
        expect(debugSpy).toHaveBeenCalledWith(
          'Unable to parse policy update response payload: parse-failed',
        );
      } finally {
        debugSpy.mockRestore();
      }
    });
  });

  describe('revealContainerEnv', () => {
    it('reveals env vars successfully', async () => {
      const mockResult = {
        env: [
          { key: 'DB_PASSWORD', value: 'secret', sensitive: true },
          { key: 'PATH', value: '/usr/local/bin', sensitive: false },
        ],
      };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      } as any);

      const result = await revealContainerEnv('c1');

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/c1/env/reveal', {
        method: 'POST',
        credentials: 'include',
      });
      expect(result).toEqual(mockResult);
    });

    it('throws when response is not ok', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      } as any);

      await expect(revealContainerEnv('missing')).rejects.toThrow(
        'Failed to reveal value (HTTP 404): Not Found',
      );
    });

    it('surfaces the server error message, such as an agent that needs upgrading', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 501,
        statusText: 'Not Implemented',
        json: async () => ({ error: 'Env reveal needs the agent upgraded to this version' }),
      } as any);

      await expect(revealContainerEnv('c1')).rejects.toThrow(
        'Env reveal needs the agent upgraded to this version',
      );
    });

    it('falls back to the HTTP failure when the error body has no message', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => ({ error: '  ' }),
      } as any);

      await expect(revealContainerEnv('c1')).rejects.toThrow(
        'Failed to reveal value (HTTP 500): Internal Server Error',
      );
    });
  });

  describe('scanContainer', () => {
    it('scans container successfully', async () => {
      const mockResult = { id: 'c1', security: { scan: { status: 'passed' } } };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      } as any);

      const result = await scanContainer('c1');

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/c1/scan', {
        method: 'POST',
        credentials: 'include',
      });
      expect(result).toEqual(mockResult);
    });

    it('passes abort signal when provided', async () => {
      const mockResult = { id: 'c1', security: { scan: { status: 'passed' } } };
      const controller = new AbortController();
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      } as any);

      const result = await scanContainer('c1', controller.signal);

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/c1/scan', {
        method: 'POST',
        credentials: 'include',
        signal: controller.signal,
      });
      expect(result).toEqual(mockResult);
    });

    it('throws with error detail when response body has error', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        json: async () => ({ error: 'Image not found' }),
      } as any);

      await expect(scanContainer('c1')).rejects.toThrow(
        'Scan failed for c1 (HTTP 400): Bad Request (Image not found)',
      );
    });

    it('throws without detail when response body has no error field', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        json: async () => ({}),
      } as any);

      await expect(scanContainer('c1')).rejects.toThrow(
        'Scan failed for c1 (HTTP 400): Bad Request',
      );
    });

    it('throws without detail when response body parsing fails', async () => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => {
          throw new Error('parse error');
        },
      } as any);

      try {
        await expect(scanContainer('c1')).rejects.toThrow(
          'Scan failed for c1 (HTTP 500): Internal Server Error',
        );
        expect(debugSpy).toHaveBeenCalledWith('Unable to parse scan response payload: parse error');
      } finally {
        debugSpy.mockRestore();
      }
    });

    it('logs parse failures when response json throws a non-Error value', async () => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => {
          throw 'scan-parse-failed';
        },
      } as any);

      try {
        await expect(scanContainer('c1')).rejects.toThrow(
          'Scan failed for c1 (HTTP 500): Internal Server Error',
        );
        expect(debugSpy).toHaveBeenCalledWith(
          'Unable to parse scan response payload: scan-parse-failed',
        );
      } finally {
        debugSpy.mockRestore();
      }
    });

    it('throws ApiError with HTTP status', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => ({}),
      } as any);

      const thrown = await scanContainer('c1').catch((error) => error);

      expect(thrown).toBeInstanceOf(ApiError);
      expect(thrown).toEqual(
        expect.objectContaining({
          name: 'ApiError',
          status: 500,
          message: 'Scan failed for c1 (HTTP 500): Internal Server Error',
        }),
      );
    });

    it('explains a 429 in plain words without the HTTP status or server text', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        json: async () => ({
          error: 'Another scan or SBOM generation is still running. Try again in a moment.',
        }),
      } as any);

      const thrown = await scanContainer('c1').catch((error) => error);

      expect(thrown).toBeInstanceOf(ApiError);
      expect(thrown).toEqual(
        expect.objectContaining({
          name: 'ApiError',
          status: 429,
          message: 'Another scan or SBOM generation is still running. Try again in a moment.',
        }),
      );
    });
  });

  describe('getContainerLogs', () => {
    it('fetches container logs successfully', async () => {
      const mockLogs = { logs: 'line1\nline2\nline3' };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockLogs,
      } as any);

      const result = await getContainerLogs('container1');

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/container1/logs?tail=100', {
        credentials: 'include',
      });
      expect(result).toEqual(mockLogs);
    });

    it('fetches container logs with custom tail count', async () => {
      const mockLogs = { logs: 'line1' };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockLogs,
      } as any);

      const result = await getContainerLogs('container1', 50);

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/container1/logs?tail=50', {
        credentials: 'include',
      });
      expect(result).toEqual(mockLogs);
    });

    it('throws when fetching logs fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        statusText: 'Internal Server Error',
      } as any);

      await expect(getContainerLogs('c1')).rejects.toThrow(
        'Failed to get logs for container c1: Internal Server Error',
      );
    });
  });

  describe('getContainerUpdateOperations', () => {
    it('fetches update operations successfully', async () => {
      const operations = [
        {
          id: 'op-1',
          status: 'rolled-back',
          phase: 'rolled-back',
          rollbackReason: 'health_gate_failed',
        },
      ];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => operations,
      } as any);

      const result = await getContainerUpdateOperations('container1');

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/container1/update-operations', {
        credentials: 'include',
      });
      expect(result).toEqual(operations);
    });

    it('unwraps update operations from data envelope payloads', async () => {
      const operations = [
        {
          id: 'op-1',
          status: 'rolled-back',
          phase: 'rolled-back',
          rollbackReason: 'health_gate_failed',
        },
      ];
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: operations, total: 1 }),
      } as any);

      const result = await getContainerUpdateOperations('container1');
      expect(result).toEqual(operations);
    });

    it('throws when fetching update operations fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
      } as any);

      await expect(getContainerUpdateOperations('c1')).rejects.toThrow(
        `${i18n.global.t('containerComponents.backups.operationHistoryLoadFailed')} (c1) (HTTP 502): Bad Gateway`,
      );
    });
  });

  describe('getContainerVulnerabilities', () => {
    it('fetches container vulnerabilities successfully', async () => {
      const mockResult = {
        status: 'scanned',
        summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
        vulnerabilities: [{ id: 'CVE-2026-1', severity: 'CRITICAL' }],
      };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      } as any);

      const result = await getContainerVulnerabilities('container1');

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/container1/vulnerabilities', {
        credentials: 'include',
      });
      expect(result).toEqual(mockResult);
    });

    it('throws when fetching vulnerabilities fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      } as any);

      await expect(getContainerVulnerabilities('c1')).rejects.toThrow(
        'Failed to load vulnerabilities (c1) (HTTP 500): Internal Server Error',
      );
    });
  });

  describe('getSecurityVulnerabilityOverview', () => {
    it('fetches aggregated vulnerabilities successfully', async () => {
      const mockResult = {
        totalContainers: 2,
        scannedContainers: 1,
        latestScannedAt: '2026-03-01T10:00:00.000Z',
        images: [
          {
            image: 'nginx',
            containerIds: ['c1'],
            vulnerabilities: [{ id: 'CVE-2026-1', severity: 'CRITICAL' }],
          },
        ],
      };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      } as any);

      const result = await getSecurityVulnerabilityOverview();

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/security/vulnerabilities', {
        credentials: 'include',
      });
      expect(result).toEqual(mockResult);
    });

    it('throws when fetching aggregated vulnerabilities fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      } as any);

      await expect(getSecurityVulnerabilityOverview()).rejects.toThrow(
        'Failed to load vulnerability data (HTTP 500): Internal Server Error',
      );
    });
  });

  describe('getContainerSbom', () => {
    it('fetches container SBOM successfully', async () => {
      const mockResult = {
        format: 'spdx-json',
        document: { spdxVersion: 'SPDX-2.3' },
      };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      } as any);

      const result = await getContainerSbom('container1');

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/container1/sbom?format=spdx-json', {
        credentials: 'include',
      });
      expect(result).toEqual(mockResult);
    });

    it('fetches container SBOM with a custom format', async () => {
      const mockResult = {
        format: 'cyclonedx-json',
        document: { bomFormat: 'CycloneDX' },
      };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      } as any);

      const result = await getContainerSbom('container1', 'cyclonedx-json');

      expect(fetch).toHaveBeenCalledWith(
        '/api/v1/containers/container1/sbom?format=cyclonedx-json',
        {
          credentials: 'include',
        },
      );
      expect(result).toEqual(mockResult);
    });

    it('throws when fetching SBOM fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
      } as any);

      await expect(getContainerSbom('c1')).rejects.toThrow(
        'Failed to load SBOM (c1) (HTTP 400): Bad Request',
      );
    });
  });

  describe('scanAllContainersApi', () => {
    it('sends optional request correlation and preserves its acceptance echo', async () => {
      const requestId = 'a'.repeat(32);
      const result = { cycleId: 'accepted', requestId, scheduledCount: 1200 };
      vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => result } as Response);
      const controller = new AbortController();
      expect(await scanAllContainersApi(controller.signal, requestId)).toEqual(result);
      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/scan-all', {
        method: 'POST',
        credentials: 'include',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId }),
      });
    });

    it.each([null, {}, { error: 7 }, { error: { message: 'nested' } }, { error: '   ' }])(
      'uses a localized fallback for unusable error data %j',
      async (payload) => {
        vi.mocked(fetch).mockResolvedValueOnce({
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          json: async () => payload,
        } as any);
        const failure = await scanAllContainersApi().catch((error) => error);
        expect(failure).toBeInstanceOf(ApiError);
        expect(failure.status).toBe(503);
        expect(failure.message).toBe('Failed to start the scan.');
      },
    );

    it('posts to scan-all and returns cycleId + scheduledCount', async () => {
      const mockResult = { cycleId: 'cycle-abc', scheduledCount: 5 };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      } as any);

      const result = await scanAllContainersApi();

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/scan-all', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
      });
      expect(result).toEqual(mockResult);
    });

    it('passes abort signal when provided', async () => {
      const controller = new AbortController();
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ cycleId: 'cycle-sig', scheduledCount: 2 }),
      } as any);

      const result = await scanAllContainersApi(controller.signal);

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/scan-all', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
      });
      expect(result).toEqual({ cycleId: 'cycle-sig', scheduledCount: 2 });
    });

    it('throws ApiError with 429 on rate limit', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        json: async () => ({}),
      } as any);

      const thrown = await scanAllContainersApi().catch((e) => e);

      expect(thrown).toBeInstanceOf(ApiError);
      expect(thrown.status).toBe(429);
      expect(thrown.message).toBe('Failed to start the scan.');
    });

    it('throws with error detail when response body has error', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        json: async () => ({ error: 'Scanner not configured' }),
      } as any);

      await expect(scanAllContainersApi()).rejects.toThrow('Scanner not configured');
    });

    it('throws without detail when response body has no error field', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        json: async () => ({}),
      } as any);

      await expect(scanAllContainersApi()).rejects.toThrow('Failed to start the scan.');
    });

    it('throws without detail when response body parsing fails', async () => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => {
          throw new Error('parse error');
        },
      } as any);

      try {
        await expect(scanAllContainersApi()).rejects.toThrow('Failed to start the scan.');
        expect(debugSpy).toHaveBeenCalledWith(
          'Unable to parse scan-all response payload: parse error',
        );
      } finally {
        debugSpy.mockRestore();
      }
    });

    it('logs parse failures when response json throws a non-Error value', async () => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => {
          throw 'scan-all-parse-failed';
        },
      } as any);

      try {
        await expect(scanAllContainersApi()).rejects.toThrow('Failed to start the scan.');
        expect(debugSpy).toHaveBeenCalledWith(
          'Unable to parse scan-all response payload: scan-all-parse-failed',
        );
      } finally {
        debugSpy.mockRestore();
      }
    });
  });

  describe('getContainerReleaseNotes', () => {
    it('fetches release notes successfully', async () => {
      const mockNotes = {
        title: 'Release 2.0',
        body: 'New features',
        url: 'https://github.com/org/repo/releases/tag/v2.0',
        publishedAt: '2026-01-15T00:00:00Z',
        provider: 'github',
      };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockNotes,
      } as any);

      const result = await getContainerReleaseNotes('c1');
      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/c1/release-notes', {
        credentials: 'include',
      });
      expect(result).toEqual(mockNotes);
    });

    it('returns null when release notes are not found (404)', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      } as any);

      const result = await getContainerReleaseNotes('c1');
      expect(result).toBeNull();
    });

    it('throws when fetching release notes fails with non-404 error', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      } as any);

      await expect(getContainerReleaseNotes('c1')).rejects.toThrow(
        'Failed to get release notes for container c1: Internal Server Error',
      );
    });
  });

  describe('getContainerIntermediateReleaseNotes', () => {
    const validNote = {
      title: 'v1.9.0',
      body: 'Intermediate release body.',
      url: 'https://github.com/org/repo/releases/tag/v1.9.0',
      publishedAt: '2026-02-01T00:00:00Z',
      provider: 'github',
    };

    it('returns mapped release notes and hiddenCount on 200', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ releaseNotes: [validNote], hiddenCount: 2 }),
      } as any);

      const result = await getContainerIntermediateReleaseNotes('c1', 'v1.8.0', 'v2.0.0');

      expect(fetch).toHaveBeenCalledWith(
        '/api/v1/containers/c1/intermediate-release-notes?from=v1.8.0&to=v2.0.0',
        { credentials: 'include' },
      );
      expect(result).not.toBeNull();
      expect(result!.releaseNotes).toHaveLength(1);
      expect(result!.releaseNotes[0]).toMatchObject({ title: 'v1.9.0' });
      expect(result!.hiddenCount).toBe(2);
    });

    it('returns null on 404', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      } as any);

      const result = await getContainerIntermediateReleaseNotes('c1', 'v1.0', 'v2.0');
      expect(result).toBeNull();
    });

    it('throws on non-404 error', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      } as any);

      await expect(getContainerIntermediateReleaseNotes('c1', 'v1.0', 'v2.0')).rejects.toThrow(
        'Failed to get intermediate release notes for container c1: Internal Server Error',
      );
    });

    it('normalizes negative hiddenCount to 0', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ releaseNotes: [validNote], hiddenCount: -3 }),
      } as any);

      const result = await getContainerIntermediateReleaseNotes('c1', 'v1.0', 'v2.0');
      expect(result!.hiddenCount).toBe(0);
    });

    it('normalizes absent hiddenCount to 0', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ releaseNotes: [validNote] }),
      } as any);

      const result = await getContainerIntermediateReleaseNotes('c1', 'v1.0', 'v2.0');
      expect(result!.hiddenCount).toBe(0);
    });

    it('passes through a valid positive hiddenCount', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ releaseNotes: [], hiddenCount: 5 }),
      } as any);

      const result = await getContainerIntermediateReleaseNotes('c1', 'v1.0', 'v2.0');
      expect(result!.hiddenCount).toBe(5);
    });

    it('returns empty releaseNotes when payload releaseNotes is not an array', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ releaseNotes: null, hiddenCount: 0 }),
      } as any);

      const result = await getContainerIntermediateReleaseNotes('c1', 'v1.0', 'v2.0');
      expect(result!.releaseNotes).toEqual([]);
    });

    it('filters out notes that fail normalization (missing fields)', async () => {
      const incompleteNote = { title: 'missing body/url/etc' };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ releaseNotes: [incompleteNote, validNote], hiddenCount: 0 }),
      } as any);

      const result = await getContainerIntermediateReleaseNotes('c1', 'v1.0', 'v2.0');
      expect(result!.releaseNotes).toHaveLength(1);
      expect(result!.releaseNotes[0].title).toBe('v1.9.0');
    });
  });

  describe('getUpdateOperationById', () => {
    it('fetches and returns an update operation by id', async () => {
      const mockOperation = { id: 'op-1', status: 'succeeded', containerName: 'nginx' };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockOperation,
      } as any);

      const result = await getUpdateOperationById('op-1');

      expect(fetch).toHaveBeenCalledWith('/api/v1/update-operations/op-1', {
        credentials: 'include',
      });
      expect(result).toEqual(mockOperation);
    });

    it('returns null when operation is not found (404)', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      } as any);

      const result = await getUpdateOperationById('op-missing');
      expect(result).toBeNull();
    });

    it('throws when fetching operation fails with non-404 error', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      } as any);

      await expect(getUpdateOperationById('op-1')).rejects.toThrow(
        'Failed to get update operation op-1: Internal Server Error',
      );
    });

    it('encodes special characters in operation id', async () => {
      const mockOperation = { id: 'op/1', status: 'failed', containerName: 'nginx' };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockOperation,
      } as any);

      await getUpdateOperationById('op/1');

      expect(fetch).toHaveBeenCalledWith('/api/v1/update-operations/op%2F1', {
        credentials: 'include',
      });
    });
  });

  describe('getContainerDependencies', () => {
    it('fetches the resolved dependency graph successfully', async () => {
      const mockGraph = {
        nodes: [{ id: 'c1', name: 'db', displayName: 'db', watcher: 'local' }],
        edges: [{ from: 'c1', to: 'c2', action: 'update', source: 'label' }],
        cycles: [],
        unresolved: [],
        crossHostIgnored: [],
      };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockGraph,
      } as any);

      const result = await getContainerDependencies();

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/dependencies', {
        credentials: 'include',
      });
      expect(result).toEqual(mockGraph);
    });

    it('throws when the dependency graph response is not ok', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        statusText: 'Internal Server Error',
      } as any);

      await expect(getContainerDependencies()).rejects.toThrow(
        'Failed to get container dependencies: Internal Server Error',
      );
    });
  });

  describe('previewUpdateChain', () => {
    it('fetches the update-chain preview successfully', async () => {
      const mockPreview = {
        waves: [{ index: 0, containers: [{ id: 'c1', name: 'db', actionKind: 'update' }] }],
        warnings: { cycles: [], unresolved: [] },
      };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockPreview,
      } as any);

      const result = await previewUpdateChain('c1');

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/c1/update-chain-preview', {
        method: 'POST',
        credentials: 'include',
      });
      expect(result).toEqual(mockPreview);
    });

    it('throws when the update-chain preview response is not ok', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      } as any);

      await expect(previewUpdateChain('c1')).rejects.toThrow(
        'Failed to load the dependency chain preview for c1. (HTTP 404): Not Found',
      );
    });

    it('URL-encodes the container id path segment (PR #681 review #7)', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ waves: [], warnings: { cycles: [], unresolved: [] } }),
      } as any);

      await previewUpdateChain('c1/../evil');

      expect(fetch).toHaveBeenCalledWith('/api/v1/containers/c1%2F..%2Fevil/update-chain-preview', {
        method: 'POST',
        credentials: 'include',
      });
    });
  });

  describe('updateDependencyGroup', () => {
    it('posts the bulk dependency-group update with the confirmation header and no expectedContainerIds', async () => {
      const mockResult = {
        message: 'Dependency group update requests processed',
        accepted: [
          {
            containerId: 'c1',
            containerName: 'db',
            operationId: 'op-1',
            wave: 0,
            actionKind: 'update',
          },
        ],
        rejected: [],
      };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResult,
      } as any);

      const result = await updateDependencyGroup('c1');

      expect(fetch).toHaveBeenCalledWith('/api/v1/dependency-groups/c1/update', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-DD-Confirm-Action': 'dependency-group-update',
        },
        body: JSON.stringify({}),
      });
      expect(result).toEqual(mockResult);
    });

    it('includes expectedContainerIds in the request body when provided', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ message: 'ok', accepted: [], rejected: [] }),
      } as any);

      await updateDependencyGroup('c1', ['c1', 'c2']);

      expect(fetch).toHaveBeenCalledWith(
        '/api/v1/dependency-groups/c1/update',
        expect.objectContaining({
          body: JSON.stringify({ expectedContainerIds: ['c1', 'c2'] }),
        }),
      );
    });

    it('URL-encodes the rootId path segment (PR #681 review #7)', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ message: 'ok', accepted: [], rejected: [] }),
      } as any);

      await updateDependencyGroup('c1/../evil');

      expect(fetch).toHaveBeenCalledWith(
        '/api/v1/dependency-groups/c1%2F..%2Fevil/update',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    it('throws an ApiError with the response status when the update response is not ok', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        json: async () => ({}),
      } as any);

      const thrown = await updateDependencyGroup('c1').catch((e) => e);

      expect(thrown).toBeInstanceOf(ApiError);
      expect(thrown.status).toBe(403);
      expect(thrown.message).toBe(
        'Failed to update the dependency chain for c1. (HTTP 403): Forbidden',
      );
    });

    it('throws ApiError with status 409 and the chain-divergence detail on a stale preview', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 409,
        statusText: 'Conflict',
        json: async () => ({ error: 'Dependency chain has changed since it was last previewed' }),
      } as any);

      const thrown = await updateDependencyGroup('c1', ['c1']).catch((e) => e);

      expect(thrown).toBeInstanceOf(ApiError);
      expect(thrown.status).toBe(409);
      expect(thrown.message).toBe(
        'Failed to update the dependency chain for c1. (HTTP 409): Conflict (Dependency chain has changed since it was last previewed)',
      );
    });

    it('throws without detail when the error response body cannot be parsed', async () => {
      const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => {
          throw new SyntaxError('bad json');
        },
      } as any);

      await expect(updateDependencyGroup('c1')).rejects.toThrow(
        'Failed to update the dependency chain for c1. (HTTP 500): Internal Server Error',
      );
      expect(debugSpy).toHaveBeenCalledWith(
        expect.stringContaining('Unable to parse dependency group update response payload'),
      );
      debugSpy.mockRestore();
    });
  });
});
