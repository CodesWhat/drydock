import { i18n } from '@/boot/i18n';
import { getAgents } from '@/services/agent';
import { getAllNotificationRules } from '@/services/notification';
import { getAllRegistries } from '@/services/registry';
import { getSecurityRuntime, getServer, manageSecurityAsset } from '@/services/server';
import { getAllTriggers } from '@/services/trigger';
import { getAllWatchers } from '@/services/watcher';

const t = (key: string) => i18n.global.t(key);

function failure(status: number, statusText?: string, json?: () => Promise<unknown>) {
  return {
    ok: false,
    status,
    ...(statusText === undefined ? {} : { statusText }),
    json: json ?? (async () => ({})),
  } as unknown as Response;
}

describe('load error message mutant guards', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe.each([
    ['getAgents', () => getAgents(), 'agentsView.list.loadError'],
    ['getAllNotificationRules', () => getAllNotificationRules(), 'notificationsView.loadError'],
    ['getAllRegistries', () => getAllRegistries(), 'registriesView.loadError'],
    ['getAllTriggers', () => getAllTriggers(), 'triggersView.loadError'],
    ['getAllWatchers', () => getAllWatchers(), 'watchersView.loadError'],
    ['getServer', () => getServer(), 'serversView.loadError'],
    ['getSecurityRuntime', () => getSecurityRuntime(), 'securityView.runtimeLoadError'],
    [
      'manageSecurityAsset',
      () => manageSecurityAsset('trivy', 'pull'),
      'securityView.runtimeTools.assetOperationFailed',
    ],
  ])('%s', (_name, request, key) => {
    it('omits the status text suffix when the response has none', async () => {
      vi.mocked(fetch).mockResolvedValue(failure(500));

      await expect(request()).rejects.toThrow(
        new RegExp(`^${t(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(HTTP 500\\)$`),
      );
    });

    it('appends the status text when the response has it', async () => {
      vi.mocked(fetch).mockResolvedValue(failure(502, 'Bad Gateway'));

      await expect(request()).rejects.toThrow(`${t(key)} (HTTP 502): Bad Gateway`);
    });
  });

  describe('server error details', () => {
    const base = () => t('securityView.runtimeLoadError');

    it('appends the server error to the message', async () => {
      vi.mocked(fetch).mockResolvedValue(
        failure(500, '', async () => ({ error: 'database offline' })),
      );

      await expect(getSecurityRuntime()).rejects.toThrow(`${base()} (HTTP 500) (database offline)`);
    });

    it.each([
      ['an empty error', { error: '' }],
      ['a non-string error', { error: 5 }],
      ['no error field', {}],
      ['a null body', null],
    ])('adds no details for %s', async (_name, body) => {
      vi.mocked(fetch).mockResolvedValue(failure(500, '', async () => body));

      await expect(getSecurityRuntime()).rejects.toThrow(
        new RegExp(`^${base().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(HTTP 500\\)$`),
      );
    });

    it('adds no details when the error body cannot be parsed', async () => {
      vi.mocked(fetch).mockResolvedValue(
        failure(500, '', async () => {
          throw new SyntaxError('bad json');
        }),
      );

      await expect(getSecurityRuntime()).rejects.toThrow(
        new RegExp(`^${base().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(HTTP 500\\)$`),
      );
    });

    it('adds the details for a failed asset operation too', async () => {
      vi.mocked(fetch).mockResolvedValue(failure(500, '', async () => ({ error: 'no disk' })));

      await expect(manageSecurityAsset('grype', 'warm')).rejects.toThrow(
        `${t('securityView.runtimeTools.assetOperationFailed')} (HTTP 500) (no disk)`,
      );
    });
  });
});
