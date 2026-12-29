import { readdirSync } from 'node:fs';
import {
  getAllTriggers,
  getTrigger,
  getTriggerProviderColor,
  getTriggerProviderIcon,
  getTriggerProviderLabel,
  getTriggerSkips,
  getTriggerTypeBadge,
  runTrigger,
  TRIGGER_PROVIDER_META,
} from '@/services/trigger';
import { resolveWorkspaceDir } from '../helpers/workspace-file';

global.fetch = vi.fn();

function mockCollections(actions: unknown, notificationTriggers: unknown = { data: [] }) {
  vi.mocked(fetch).mockImplementation((async (path: string) => ({
    ok: true,
    json: async () => (path === '/api/v1/actions' ? actions : notificationTriggers),
  })) as any);
}

describe('Trigger Service', () => {
  beforeEach(() => {
    vi.mocked(fetch).mockReset();
  });

  describe('getTriggerProviderIcon', () => {
    it.each([
      ['http', 'sh-globe'],
      ['smtp', 'sh-envelope'],
      ['slack', 'sh-slack'],
      ['discord', 'sh-discord'],
      ['telegram', 'sh-telegram'],
      ['mqtt', 'sh-mqtt'],
      ['kafka', 'sh-apache-kafka'],
      ['pushover', 'sh-pushover'],
      ['gotify', 'sh-gotify'],
      ['ntfy', 'sh-ntfy'],
      ['ifttt', 'sh-ifttt'],
      ['apprise', 'sh-apprise'],
      ['command', 'sh-terminal'],
      ['dockercompose', 'sh-docker'],
      ['rocketchat', 'sh-rocket-chat'],
      ['mattermost', 'sh-mattermost'],
      ['teams', 'sh-microsoft-teams'],
      ['matrix', 'sh-matrix'],
      ['googlechat', 'sh-google-chat'],
      ['docker', 'sh-docker'],
      ['unknown', 'sh-bolt'],
    ])('returns %s icon', (type, icon) => {
      expect(getTriggerProviderIcon(type)).toBe(icon);
    });
  });

  describe('trigger provider metadata', () => {
    const EXPECTED: Array<[string, string, string, string]> = [
      ['amqp', 'AMQP', 'sh-rabbitmq', '#FF6600'],
      ['apprise', 'Apprise', 'sh-apprise', '#3B82F6'],
      ['bark', 'Bark', 'sh-bolt', '#6B7280'],
      ['command', 'Command', 'sh-terminal', '#10B981'],
      ['discord', 'Discord', 'sh-discord', '#5865F2'],
      ['docker', 'Docker', 'sh-docker', '#2496ED'],
      ['dockercompose', 'Docker Compose', 'sh-docker', '#2496ED'],
      ['githubdispatch', 'GitHub Dispatch', 'sh-github', '#181717'],
      ['gitlabpipeline', 'GitLab Pipeline', 'sh-gitlab', '#FC6D26'],
      ['googlechat', 'Google Chat', 'sh-google-chat', '#34A853'],
      ['gotify', 'Gotify', 'sh-gotify', '#00BCD4'],
      ['http', 'HTTP', 'sh-globe', '#0096C7'],
      ['ifttt', 'IFTTT', 'sh-ifttt', '#33CCFF'],
      ['kafka', 'Kafka', 'sh-apache-kafka', '#231F20'],
      ['matrix', 'Matrix', 'sh-matrix', '#0DBD8B'],
      ['mattermost', 'Mattermost', 'sh-mattermost', '#0058CC'],
      ['mqtt', 'MQTT', 'sh-mqtt', '#660066'],
      ['nats', 'NATS', 'si-natsdotio', '#27AAE1'],
      ['ntfy', 'ntfy', 'sh-ntfy', '#57A143'],
      ['opsgenie', 'Opsgenie', 'si-opsgenie', '#172B4D'],
      ['pagerduty', 'PagerDuty', 'si-pagerduty', '#06AC38'],
      ['portainer', 'Portainer', 'sh-portainer', '#13BEF9'],
      ['prowl', 'Prowl', 'sh-bolt', '#6B7280'],
      ['pushover', 'Pushover', 'sh-pushover', '#249DF1'],
      ['rocketchat', 'Rocket.Chat', 'sh-rocket-chat', '#F5455C'],
      ['signal', 'Signal', 'sh-signal', '#3A76F0'],
      ['slack', 'Slack', 'sh-slack', '#4A154B'],
      ['smtp', 'SMTP', 'sh-envelope', '#EA4335'],
      ['teams', 'Microsoft Teams', 'sh-microsoft-teams', '#6264A7'],
      ['telegram', 'Telegram', 'sh-telegram', '#26A5E4'],
      ['uptimekuma', 'Uptime Kuma', 'sh-uptime-kuma', '#5CDD8B'],
      ['whatsapp', 'WhatsApp', 'sh-whatsapp', '#25D366'],
      ['xmpp', 'XMPP', 'sh-xmpp', '#002B5C'],
      ['zulip', 'Zulip', 'sh-zulip', '#6492FE'],
    ];

    it('covers all 34 providers', () => {
      expect(EXPECTED).toHaveLength(34);
    });

    it.each(EXPECTED)('%s has label, icon and colour', (type, label, icon, color) => {
      expect(getTriggerProviderLabel(type)).toBe(label);
      expect(getTriggerProviderIcon(type)).toBe(icon);
      expect(getTriggerProviderColor(type)).toBe(color);
      expect(TRIGGER_PROVIDER_META[type]).toEqual({ label, icon, color });
    });

    it('falls back for unknown types', () => {
      expect(getTriggerProviderLabel('mystery')).toBe('mystery');
      expect(getTriggerProviderIcon('mystery')).toBe('sh-bolt');
      expect(getTriggerProviderColor('mystery')).toBe('#6B7280');
      expect(getTriggerProviderLabel('constructor')).toBe('constructor');
      expect(getTriggerTypeBadge('toString').label).toBe('toString');
    });

    it('matches the provider directories under app/triggers/providers', () => {
      const dir = resolveWorkspaceDir(import.meta.url, 'app/triggers/providers');
      const providers = readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== 'mock')
        .map((entry) => entry.name)
        .sort();
      expect(Object.keys(TRIGGER_PROVIDER_META).sort()).toEqual(providers);
    });

    it('returns tinted badges for known tints and neutral with the label otherwise', () => {
      expect(getTriggerTypeBadge('slack')).toEqual({
        bg: 'var(--dd-info-muted)',
        text: 'var(--dd-info-text)',
        label: 'Slack',
      });
      expect(getTriggerTypeBadge('dockercompose')).toEqual({
        bg: 'var(--dd-info-muted)',
        text: 'var(--dd-info-text)',
        label: 'Docker Compose',
      });
      expect(getTriggerTypeBadge('pagerduty')).toEqual({
        bg: 'var(--dd-neutral-muted)',
        text: 'var(--dd-neutral-text)',
        label: 'PagerDuty',
      });
    });
  });

  describe('getAllTriggers', () => {
    it('fetches all triggers successfully', async () => {
      const mockTriggers = [{ type: 'webhook', name: 'hook1' }];
      mockCollections(mockTriggers);

      const result = await getAllTriggers();

      expect(fetch).toHaveBeenCalledWith('/api/v1/actions', { credentials: 'include' });
      expect(fetch).toHaveBeenCalledWith('/api/v1/notification-triggers', {
        credentials: 'include',
      });
      expect(result).toEqual(mockTriggers);
    });

    it('unwraps collection envelope with data array', async () => {
      const mockTriggers = [{ type: 'slack', name: 'alerts' }];
      mockCollections({ data: mockTriggers, total: 1 });

      const result = await getAllTriggers();
      expect(result).toEqual(mockTriggers);
    });

    it('unwraps collection envelope with items array', async () => {
      const mockTriggers = [{ type: 'webhook', name: 'item-shape' }];
      mockCollections({ items: mockTriggers, total: 1 });

      const result = await getAllTriggers();
      expect(result).toEqual(mockTriggers);
    });

    it('returns empty array for non-array non-object payload', async () => {
      mockCollections(null);

      const result = await getAllTriggers();
      expect(result).toEqual([]);
    });

    it('returns empty array for object without data array', async () => {
      mockCollections({ total: 0 });

      const result = await getAllTriggers();
      expect(result).toEqual([]);
    });

    it('merges both categories sorted by type then name', async () => {
      vi.mocked(fetch).mockImplementation((async (path: string) => ({
        ok: true,
        json: async () =>
          path === '/api/v1/actions'
            ? {
                data: [
                  { type: 'docker', name: 'b' },
                  { type: 'docker', name: 'a' },
                ],
              }
            : { data: [{ type: 'slack', name: 'x' }] },
      })) as any);

      const result = await getAllTriggers();

      expect(result).toEqual([
        { type: 'docker', name: 'a' },
        { type: 'docker', name: 'b' },
        { type: 'slack', name: 'x' },
      ]);
    });

    it('throws when fetching triggers fails', async () => {
      vi.mocked(fetch).mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => ({}),
      } as any);

      await expect(getAllTriggers()).rejects.toThrow(
        'Failed to load triggers (HTTP 500): Internal Server Error',
      );
    });

    it('omits the status text from the error when the response has none', async () => {
      vi.mocked(fetch).mockResolvedValue({
        ok: false,
        status: 503,
        statusText: '',
        json: async () => ({}),
      } as any);

      await expect(getAllTriggers()).rejects.toThrow('Failed to load triggers (HTTP 503)');
    });
  });

  describe('getTriggerProviderColor', () => {
    it.each([
      ['slack', '#4A154B'],
      ['discord', '#5865F2'],
      ['telegram', '#26A5E4'],
      ['smtp', '#EA4335'],
      ['mqtt', '#660066'],
      ['kafka', '#231F20'],
      ['http', '#0096C7'],
      ['pushover', '#249DF1'],
      ['gotify', '#00BCD4'],
      ['ntfy', '#57A143'],
      ['ifttt', '#33CCFF'],
      ['apprise', '#3B82F6'],
      ['command', '#10B981'],
      ['docker', '#2496ED'],
      ['dockercompose', '#2496ED'],
      ['rocketchat', '#F5455C'],
      ['mattermost', '#0058CC'],
      ['teams', '#6264A7'],
      ['matrix', '#0DBD8B'],
      ['googlechat', '#34A853'],
      ['unknown', '#6B7280'],
      [undefined, '#6B7280'],
    ])('returns %s color', (type, color) => {
      expect(getTriggerProviderColor(type)).toBe(color);
    });
  });

  describe('runTrigger', () => {
    it('runs trigger successfully and returns result', async () => {
      const mockResult = { success: true };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockResult,
      } as any);

      const container = { id: 'c1', name: 'test' };
      const result = await runTrigger({
        triggerType: 'webhook',
        triggerName: 'hook1',
        container,
      });

      expect(fetch).toHaveBeenCalledWith('/api/v1/notification-triggers/webhook/hook1', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(container),
      });
      expect(result).toEqual(mockResult);
    });

    it('throws when trigger run fails with error message', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Trigger execution failed' }),
      } as any);

      await expect(
        runTrigger({
          triggerType: 'webhook',
          triggerName: 'hook1',
          container: { id: 'c1' },
        }),
      ).rejects.toThrow('Trigger execution failed');
    });

    it('throws a contextual error when no error message is in the response', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({}),
      } as any);

      await expect(
        runTrigger({
          triggerType: 'webhook',
          triggerName: 'hook1',
          container: { id: 'c1' },
        }),
      ).rejects.toThrow('Trigger test failed (HTTP 400)');
    });

    it('routes action triggers through /api/v1/actions', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({}),
      } as any);

      await runTrigger({ triggerType: 'Docker', triggerName: 'local', container: { id: 'c1' } });

      expect(fetch).toHaveBeenCalledWith('/api/v1/actions/Docker/local', expect.any(Object));
    });

    it('runs agent-scoped trigger when agent is provided', async () => {
      const mockResult = { success: true };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockResult,
      } as any);

      const container = { id: 'c1', name: 'test' };
      const result = await runTrigger({
        triggerType: 'webhook',
        triggerName: 'hook1',
        triggerAgent: 'edge',
        container,
      });

      expect(fetch).toHaveBeenCalledWith('/api/v1/notification-triggers/webhook/hook1/edge', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(container),
      });
      expect(result).toEqual(mockResult);
    });
  });

  describe('getTriggerSkips', () => {
    const page = { data: [], total: 0, limit: 20, offset: 0, hasMore: false };

    it('fetches a local trigger skip page with pagination params', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => page } as any);

      const result = await getTriggerSkips({ type: 'slack', name: 'a b', limit: 20, offset: 40 });

      expect(fetch).toHaveBeenCalledWith(
        '/api/v1/notification-triggers/slack/a%20b/skips?limit=20&offset=40',
        {
          credentials: 'include',
        },
      );
      expect(result).toEqual(page);
    });

    it('fetches an agent trigger without a query string by default', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => page } as any);

      await getTriggerSkips({ type: 'slack', name: 'alerts', agent: 'edge' });

      expect(fetch).toHaveBeenCalledWith('/api/v1/notification-triggers/slack/alerts/edge/skips', {
        credentials: 'include',
      });
    });

    it('throws when the request fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        statusText: 'Not Found',
        json: async () => ({}),
      } as any);

      await expect(getTriggerSkips({ type: 'slack', name: 'alerts' })).rejects.toThrow(
        'Failed to get trigger skips: Not Found',
      );
    });
  });

  describe('getTrigger', () => {
    it('fetches a specific trigger by type and name', async () => {
      const mockTrigger = { id: 'slack.alerts', type: 'slack', name: 'alerts' };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockTrigger,
      } as any);

      const result = await getTrigger({ type: 'slack', name: 'alerts' });

      expect(fetch).toHaveBeenCalledWith('/api/v1/notification-triggers/slack/alerts', {
        credentials: 'include',
      });
      expect(result).toEqual(mockTrigger);
    });

    it('fetches action triggers from /api/v1/actions', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({}) } as any);

      await getTrigger({ type: 'command', name: 'run' });

      expect(fetch).toHaveBeenCalledWith('/api/v1/actions/command/run', {
        credentials: 'include',
      });
    });

    it('fetches the portainer action from /api/v1/actions', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({}) } as any);

      await getTrigger({ type: 'portainer', name: 'main' });

      expect(fetch).toHaveBeenCalledWith('/api/v1/actions/portainer/main', {
        credentials: 'include',
      });
    });

    it('throws when fetching a specific trigger fails', async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        statusText: 'Not Found',
        json: async () => ({}),
      } as any);

      await expect(getTrigger({ type: 'slack', name: 'alerts' })).rejects.toThrow(
        'Failed to get trigger: Not Found',
      );
    });

    it('fetches an agent-scoped trigger when agent is provided', async () => {
      const mockTrigger = { id: 'edge.slack.alerts', type: 'slack', name: 'alerts', agent: 'edge' };
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => mockTrigger,
      } as any);

      const result = await getTrigger({ agent: 'edge', type: 'slack', name: 'alerts' });

      expect(fetch).toHaveBeenCalledWith('/api/v1/notification-triggers/slack/alerts/edge', {
        credentials: 'include',
      });
      expect(result).toEqual(mockTrigger);
    });
  });
});
