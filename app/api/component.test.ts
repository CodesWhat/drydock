import { createMockResponse } from '../test/helpers.js';

const { mockRouter } = vi.hoisted(() => ({
  mockRouter: { use: vi.fn(), get: vi.fn() },
}));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));

vi.mock('sort-es', () => ({
  byValues: vi.fn((fns) => (a, b) => {
    for (const [getter, comparator] of fns) {
      const result = comparator(getter(a), getter(b));
      if (result !== 0) return result;
    }
    return 0;
  }),
  byString: vi.fn(() => (a, b) => a.localeCompare(b)),
}));

vi.mock('../registry', () => ({
  getState: vi.fn(() => ({
    watcher: {},
    trigger: {},
  })),
}));

import * as registry from '../registry/index.js';
import * as component from './component.js';

describe('Component Router', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('mapComponentToItem', () => {
    test('should map a component to an API item', () => {
      const comp = {
        type: 'docker',
        name: 'hub',
        maskConfiguration: vi.fn(() => ({ url: 'https://hub.docker.com' })),
        agent: undefined,
      };
      const result = component.mapComponentToItem('docker.hub', comp);
      expect(result).toEqual({
        id: 'docker.hub',
        type: 'docker',
        name: 'hub',
        configuration: { url: 'https://hub.docker.com' },
        agent: undefined,
      });
    });

    test('should strip url credentials from registry configuration', () => {
      // Test fixture credentials - not real secrets
      const comp = {
        type: 'custom',
        name: 'private',
        maskConfiguration: vi.fn(() => ({
          url: 'https://ci-user:s3cr3t-pass@registry.example.com:5000',
          password: '[REDACTED]',
        })),
      };
      const result = component.mapComponentToItem('custom.private', comp, 'registry');
      expect(result.configuration).toEqual({
        url: 'https://registry.example.com:5000',
        password: '[REDACTED]',
      });
      expect(JSON.stringify(result)).not.toContain('s3cr3t-pass');
    });

    test('should leave url credentials alone for components that are not registries', () => {
      const url = `https://ci-user:${['s3cr3t', 'pass'].join('-')}@watcher.example.com:2375`;
      const comp = {
        type: 'docker',
        name: 'remote',
        maskConfiguration: vi.fn(() => ({ host: url })),
      };

      expect(component.mapComponentToItem('docker.remote', comp, 'watcher').configuration).toEqual({
        host: url,
      });
      expect(component.mapComponentToItem('docker.remote', comp).configuration).toEqual({
        host: url,
      });
    });

    test('should strip url credentials from registry configuration without maskConfiguration', () => {
      // Test fixture credentials - not real secrets
      const comp = {
        type: 'custom',
        name: 'private',
        configuration: { url: 'https://ci-user:s3cr3t-pass@registry.example.com' },
      };
      const result = component.mapComponentToItem('custom.private', comp, 'registry');
      expect(result.configuration).toEqual({ url: 'https://registry.example.com' });
    });

    test('should strip scheme-less url credentials from registry configuration', () => {
      // Test fixture credentials - not real secrets
      const comp = {
        type: 'custom',
        name: 'private',
        configuration: { url: 'alice:s3cret@registry.example.com:5000' },
      };
      const result = component.mapComponentToItem('custom.private', comp, 'registry');
      expect(result.configuration).toEqual({ url: 'registry.example.com:5000' });
      expect(JSON.stringify(result)).not.toContain('s3cret');
      expect(JSON.stringify(result)).not.toContain('alice');
    });

    test('should include agent field when present', () => {
      const comp = {
        type: 'docker',
        name: 'hub',
        maskConfiguration: vi.fn(() => ({})),
        agent: 'remote-agent',
      };
      const result = component.mapComponentToItem('remote-agent.docker.hub', comp);
      expect(result.agent).toBe('remote-agent');
    });

    test('should fallback to raw configuration when maskConfiguration is unavailable', () => {
      const comp = {
        type: 'docker',
        name: 'hub',
        configuration: { url: 'https://hub.docker.com' },
      };
      const result = component.mapComponentToItem('docker.hub', comp);
      expect(result).toEqual({
        id: 'docker.hub',
        type: 'docker',
        name: 'hub',
        configuration: { url: 'https://hub.docker.com' },
        agent: undefined,
      });
    });

    test('should include metadata when component has getMetadata', () => {
      const comp = {
        type: 'basic',
        name: 'admin',
        maskConfiguration: vi.fn(() => ({ user: 'admin', hash: '[REDACTED]' })),
        getMetadata: vi.fn(() => ({ usesLegacyHash: true })),
      };
      const result = component.mapComponentToItem('basic.admin', comp);
      expect(result.metadata).toEqual({ usesLegacyHash: true });
    });

    test('should not include metadata when component lacks getMetadata', () => {
      const comp = {
        type: 'docker',
        name: 'hub',
        maskConfiguration: vi.fn(() => ({ url: 'https://hub.docker.com' })),
      };
      const result = component.mapComponentToItem('docker.hub', comp);
      expect(result.metadata).toBeUndefined();
    });

    test('should redact trigger infrastructure details from configuration', () => {
      const comp = {
        type: 'slack',
        name: 'ops',
        maskConfiguration: vi.fn(() => ({
          channel: 'C01234567',
          username: 'ops-bot',
          smtp: {
            host: 'smtp.internal.example.com',
          },
          webhook: {
            url: 'https://hooks.example.com/path',
          },
          cmd: 'curl https://hooks.example.com/secret-token',
          mode: 'simple',
        })),
      };
      const result = component.mapComponentToItem('slack.ops', comp, 'trigger');
      expect(result.configuration).toEqual({
        channel: '[REDACTED]',
        username: '[REDACTED]',
        smtp: {
          host: '[REDACTED]',
        },
        webhook: '[REDACTED]',
        cmd: '[REDACTED]',
        mode: 'simple',
      });
    });

    test('should handle null/empty/array infrastructure values while redacting trigger configuration', () => {
      const comp = {
        type: 'slack',
        name: 'ops',
        maskConfiguration: vi.fn(() => ({
          host: null,
          username: '',
          channelId: 42,
          urls: ['https://one.example', '', 7, null],
          mode: 'simple',
        })),
      };

      const result = component.mapComponentToItem('slack.ops', comp, 'trigger');
      expect(result.configuration).toEqual({
        host: null,
        username: '',
        channelId: '[REDACTED]',
        urls: ['[REDACTED]', '', '[REDACTED]', null],
        mode: 'simple',
      });
    });

    test('should redact top-level trigger configuration arrays recursively', () => {
      const comp = {
        type: 'slack',
        name: 'ops',
        maskConfiguration: vi.fn(() => [
          { webhook: 'https://hooks.example.com/path' },
          { mode: 'simple' },
        ]),
      };

      const result = component.mapComponentToItem('slack.ops', comp, 'trigger');
      expect(result.configuration).toEqual([{ webhook: '[REDACTED]' }, { mode: 'simple' }]);
    });

    test('should redact trigger credentials in infrastructure fallback sanitizer', () => {
      const comp = {
        type: 'slack',
        name: 'ops',
        maskConfiguration: vi.fn(() => ({
          apiKey: 'key-123',
          token: 'token-123',
          password: 'password-123',
          mode: 'simple',
        })),
      };

      const result = component.mapComponentToItem('slack.ops', comp, 'trigger');
      expect(result.configuration).toEqual({
        apiKey: '[REDACTED]',
        token: '[REDACTED]',
        password: '[REDACTED]',
        mode: 'simple',
      });
    });
  });

  describe('mapComponentsToList', () => {
    test('should map and sort components', () => {
      const components = {
        'docker.beta': {
          type: 'docker',
          name: 'beta',
          maskConfiguration: vi.fn(() => ({})),
        },
        'acr.alpha': {
          type: 'acr',
          name: 'alpha',
          maskConfiguration: vi.fn(() => ({})),
        },
      };
      const result = component.mapComponentsToList(components);
      expect(result).toHaveLength(2);
      expect(result[0].type).toBe('acr');
      expect(result[1].type).toBe('docker');
    });

    test('should return empty array for empty components', () => {
      const result = component.mapComponentsToList({});
      expect(result).toEqual([]);
    });

    test('should sort by name when type is identical', () => {
      const components = {
        'docker.zeta': {
          type: 'docker',
          name: 'zeta',
          maskConfiguration: vi.fn(() => ({})),
        },
        'docker.alpha': {
          type: 'docker',
          name: 'alpha',
          maskConfiguration: vi.fn(() => ({})),
        },
      };

      const result = component.mapComponentsToList(components);

      expect(result[0].name).toBe('alpha');
      expect(result[1].name).toBe('zeta');
    });

    test('should redact trigger infrastructure details when mapping trigger list', () => {
      const components = {
        'slack.ops': {
          type: 'slack',
          name: 'ops',
          maskConfiguration: vi.fn(() => ({
            channel: 'C01234567',
            mode: 'simple',
          })),
        },
      };

      const result = component.mapComponentsToList(components, 'trigger');

      expect(result).toEqual([
        {
          id: 'slack.ops',
          type: 'slack',
          name: 'ops',
          configuration: {
            channel: '[REDACTED]',
            mode: 'simple',
          },
          agent: undefined,
        },
      ]);
    });
  });

  describe('getById', () => {
    test('should return component by type.name id', () => {
      const comp = {
        type: 'docker',
        name: 'hub',
        maskConfiguration: vi.fn(() => ({ url: 'hub' })),
      };
      registry.getState.mockReturnValue({
        watcher: { 'docker.hub': comp },
      });

      const req = { params: { type: 'docker', name: 'hub' } };
      const res = createMockResponse();
      component.getById(req, res, 'watcher');

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        id: 'docker.hub',
        type: 'docker',
        name: 'hub',
        configuration: { url: 'hub' },
        agent: undefined,
      });
    });

    test('should return component by agent.type.name id', () => {
      const comp = {
        type: 'docker',
        name: 'hub',
        maskConfiguration: vi.fn(() => ({})),
        agent: 'myagent',
      };
      registry.getState.mockReturnValue({
        watcher: { 'myagent.docker.hub': comp },
      });

      const req = {
        params: { agent: 'myagent', type: 'docker', name: 'hub' },
      };
      const res = createMockResponse();
      component.getById(req, res, 'watcher');

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        id: 'myagent.docker.hub',
        type: 'docker',
        name: 'hub',
        configuration: {},
        agent: 'myagent',
      });
    });

    test('should return 404 when component is not found', () => {
      registry.getState.mockReturnValue({ watcher: {} });

      const req = { params: { type: 'docker', name: 'missing' } };
      const res = createMockResponse();
      component.getById(req, res, 'watcher');

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Component not found', code: 'not-found' });
    });
  });

  describe('init', () => {
    test('should create router with nocache and routes', () => {
      const router = component.init('watcher');

      expect(router.use).toHaveBeenCalledWith('nocache-middleware');
      expect(router.get).toHaveBeenCalledWith('/', expect.any(Function));
      expect(router.get).toHaveBeenCalledWith('/:type/:name', expect.any(Function));
      expect(router.get).toHaveBeenCalledWith('/:type/:name/:agent', expect.any(Function));
    });

    test('runs the pre-route hook before the by-id routes', () => {
      const order: string[] = [];
      mockRouter.get.mockImplementation((path: string) => order.push(path));
      const hook = vi.fn((router) => router.get('/:type/:name/skips', vi.fn()));

      component.init('trigger', undefined, hook);

      expect(hook).toHaveBeenCalledWith(mockRouter);
      expect(order.indexOf('/:type/:name/skips')).toBeLessThan(
        order.indexOf('/:type/:name/:agent'),
      );
      mockRouter.get.mockReset();
    });

    test('getAll handler should return list of components', () => {
      const comp = {
        type: 'docker',
        name: 'hub',
        maskConfiguration: vi.fn(() => ({})),
      };
      registry.getState.mockReturnValue({
        watcher: { 'docker.hub': comp },
      });

      component.init('watcher');
      const getAllHandler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];

      const res = createMockResponse();
      getAllHandler({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: [
          { id: 'docker.hub', type: 'docker', name: 'hub', configuration: {}, agent: undefined },
        ],
        total: 1,
        limit: 0,
        offset: 0,
        hasMore: false,
      });
    });

    test('getAll handler should apply limit/offset pagination', () => {
      registry.getState.mockReturnValue({
        watcher: {
          'docker.beta': { type: 'docker', name: 'beta', maskConfiguration: vi.fn(() => ({})) },
          'acr.alpha': { type: 'acr', name: 'alpha', maskConfiguration: vi.fn(() => ({})) },
          'docker.gamma': { type: 'docker', name: 'gamma', maskConfiguration: vi.fn(() => ({})) },
        },
      });

      component.init('watcher');
      const getAllHandler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];

      const res = createMockResponse();
      getAllHandler({ query: { limit: '1', offset: '1' } }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: [
          { id: 'docker.beta', type: 'docker', name: 'beta', configuration: {}, agent: undefined },
        ],
        total: 3,
        limit: 1,
        offset: 1,
        hasMore: true,
      });
    });

    test('getAll handler should normalize invalid pagination params', () => {
      registry.getState.mockReturnValue({
        watcher: {
          'docker.alpha': { type: 'docker', name: 'alpha', maskConfiguration: vi.fn(() => ({})) },
          'docker.beta': { type: 'docker', name: 'beta', maskConfiguration: vi.fn(() => ({})) },
          'docker.gamma': { type: 'docker', name: 'gamma', maskConfiguration: vi.fn(() => ({})) },
        },
      });

      component.init('watcher');
      const getAllHandler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];

      const res = createMockResponse();
      getAllHandler({ query: { limit: ['999', '1'], offset: '-5' } }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: [
          {
            id: 'docker.alpha',
            type: 'docker',
            name: 'alpha',
            configuration: {},
            agent: undefined,
          },
          { id: 'docker.beta', type: 'docker', name: 'beta', configuration: {}, agent: undefined },
          {
            id: 'docker.gamma',
            type: 'docker',
            name: 'gamma',
            configuration: {},
            agent: undefined,
          },
        ],
        total: 3,
        limit: 200,
        offset: 0,
        hasMore: false,
      });
    });

    test('getAll handler should return an empty page when offset exceeds available components', () => {
      registry.getState.mockReturnValue({
        watcher: {
          'docker.alpha': { type: 'docker', name: 'alpha', maskConfiguration: vi.fn(() => ({})) },
          'docker.beta': { type: 'docker', name: 'beta', maskConfiguration: vi.fn(() => ({})) },
        },
      });

      component.init('watcher');
      const getAllHandler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];

      const res = createMockResponse();
      getAllHandler({ query: { limit: '1', offset: '99' } }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        data: [],
        total: 2,
        limit: 1,
        offset: 99,
        hasMore: false,
      });
    });

    test('getAll handler should fallback when pagination values are non-numeric or query is missing', () => {
      registry.getState.mockReturnValue({
        watcher: {
          'docker.alpha': { type: 'docker', name: 'alpha', maskConfiguration: vi.fn(() => ({})) },
        },
      });

      component.init('watcher');
      const getAllHandler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
      const resWithInvalid = createMockResponse();
      const resWithUndefinedQuery = createMockResponse();

      getAllHandler({ query: { limit: 'oops', offset: 'oops' } }, resWithInvalid);
      getAllHandler({}, resWithUndefinedQuery);

      expect(resWithInvalid.status).toHaveBeenCalledWith(200);
      expect(resWithInvalid.json).toHaveBeenCalledWith({
        data: [
          {
            id: 'docker.alpha',
            type: 'docker',
            name: 'alpha',
            configuration: {},
            agent: undefined,
          },
        ],
        total: 1,
        limit: 0,
        offset: 0,
        hasMore: false,
      });
      expect(resWithUndefinedQuery.status).toHaveBeenCalledWith(200);
      expect(resWithUndefinedQuery.json).toHaveBeenCalledWith({
        data: [
          {
            id: 'docker.alpha',
            type: 'docker',
            name: 'alpha',
            configuration: {},
            agent: undefined,
          },
        ],
        total: 1,
        limit: 0,
        offset: 0,
        hasMore: false,
      });
    });

    test('getById handler via /:type/:name should work', () => {
      const comp = {
        type: 'docker',
        name: 'hub',
        maskConfiguration: vi.fn(() => ({})),
      };
      registry.getState.mockReturnValue({
        trigger: { 'docker.hub': comp },
      });

      component.init('trigger');
      const getByIdHandler = mockRouter.get.mock.calls.find((c) => c[0] === '/:type/:name')[1];

      const res = createMockResponse();
      getByIdHandler({ params: { type: 'docker', name: 'hub' } }, res);

      expect(res.status).toHaveBeenCalledWith(200);
    });

    test('getById handler via /:type/:name/:agent should work', () => {
      const comp = {
        type: 'docker',
        name: 'hub',
        maskConfiguration: vi.fn(() => ({})),
        agent: 'myagent',
      };
      registry.getState.mockReturnValue({
        trigger: { 'myagent.docker.hub': comp },
      });

      component.init('trigger');
      const getByIdHandler = mockRouter.get.mock.calls.find(
        (c) => c[0] === '/:type/:name/:agent',
      )[1];

      const res = createMockResponse();
      getByIdHandler({ params: { agent: 'myagent', type: 'docker', name: 'hub' } }, res);

      expect(res.status).toHaveBeenCalledWith(200);
    });

    describe('pagination edges', () => {
      function listWith(query: Record<string, string>) {
        registry.getState.mockReturnValue({
          watcher: {
            'docker.a': { type: 'docker', name: 'a', maskConfiguration: vi.fn(() => ({})) },
            'docker.b': { type: 'docker', name: 'b', maskConfiguration: vi.fn(() => ({})) },
            'docker.c': { type: 'docker', name: 'c', maskConfiguration: vi.fn(() => ({})) },
          },
        });
        component.init('watcher');
        const getAllHandler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
        const res = createMockResponse();
        getAllHandler({ query }, res);
        return res.json.mock.calls[0][0];
      }

      test('skips the offset when no limit is given', () => {
        const payload = listWith({ offset: '1' });
        expect(payload.data.map((item) => item.id)).toEqual(['docker.b', 'docker.c']);
        expect(payload.hasMore).toBe(false);
      });

      test('reports no more pages when the limit exceeds the remaining items', () => {
        const payload = listWith({ limit: '10' });
        expect(payload.data).toHaveLength(3);
        expect(payload.hasMore).toBe(false);
      });

      test('reports no more pages when the page ends exactly at the last item', () => {
        const payload = listWith({ limit: '2', offset: '1' });
        expect(payload.data.map((item) => item.id)).toEqual(['docker.b', 'docker.c']);
        expect(payload.hasMore).toBe(false);
      });
    });

    describe('filter', () => {
      const slack = { type: 'slack', name: 'a', maskConfiguration: vi.fn(() => ({})) };
      const docker = { type: 'docker', name: 'b', maskConfiguration: vi.fn(() => ({})) };
      const onlyDocker = (c) => c.type === 'docker';

      beforeEach(() => {
        registry.getState.mockReturnValue({
          trigger: { 'slack.a': slack, 'docker.b': docker },
        });
        mockRouter.get.mockClear();
      });

      test('getAll only lists and counts components accepted by the filter', () => {
        component.init('trigger', onlyDocker);
        const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/')[1];
        const res = createMockResponse();
        handler({ query: {} }, res);

        const body = res.json.mock.calls[0][0];
        expect(body.total).toBe(1);
        expect(body.data.map((d) => d.id)).toEqual(['docker.b']);
      });

      test('getById returns 404 for a component the filter rejects', () => {
        component.init('trigger', onlyDocker);
        const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/:type/:name')[1];
        const res = createMockResponse();
        handler({ params: { type: 'slack', name: 'a' } }, res);

        expect(res.status).toHaveBeenCalledWith(404);
      });

      test('getById returns a component the filter accepts', () => {
        component.init('trigger', onlyDocker);
        const handler = mockRouter.get.mock.calls.find((c) => c[0] === '/:type/:name')[1];
        const res = createMockResponse();
        handler({ params: { type: 'docker', name: 'b' } }, res);

        expect(res.status).toHaveBeenCalledWith(200);
      });
    });
  });
});
