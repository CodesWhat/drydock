import { mapComponentsToList, mapComponentToItem } from '../../../api/component.js';
import Http, { isMetadataAddress } from './Http.js';

// Mock axios
vi.mock('axios', () => ({ default: vi.fn() }));
const enrichMock = vi.hoisted(() => ({ fn: vi.fn((payload) => payload) }));
vi.mock('../../../api/sse-container-enrichment.js', () => ({
  enrichContainerLifecyclePayloadWithEligibility: enrichMock.fn,
}));
var logMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../../../log/index.js', () => ({
  default: {
    child: () => logMock,
  },
}));

var dnsMockControl = vi.hoisted(() => ({
  lookupImpl: null as null | ((hostname: string) => Promise<{ address: string; family: number }[]>),
  calls: [] as { hostname: string; options: unknown }[],
}));

vi.mock('node:dns/promises', async () => {
  return {
    lookup: (hostname: string, options: unknown) => {
      dnsMockControl.calls.push({ hostname, options });
      if (dnsMockControl.lookupImpl !== null) {
        return dnsMockControl.lookupImpl(hostname);
      }
      // Default: resolve to a normal RFC-1918 address (not metadata)
      return Promise.resolve([{ address: '192.168.1.50', family: 4 }]);
    },
  };
});

describe('HTTP Trigger', () => {
  let http;

  beforeEach(async () => {
    http = new Http();
    vi.clearAllMocks();
  });

  test('should create instance', async () => {
    expect(http).toBeDefined();
    expect(http).toBeInstanceOf(Http);
  });

  test('should have correct configuration schema', async () => {
    const schema = http.getConfigurationSchema();
    expect(schema).toBeDefined();
  });

  test('should validate configuration with URL', async () => {
    const config = {
      url: 'https://example.com/webhook',
    };

    expect(() => http.validateConfiguration(config)).not.toThrow();
  });

  test('should allow configuration without auth object', async () => {
    const config = {
      url: 'https://example.com/webhook',
    };

    expect(() => http.validateConfiguration(config)).not.toThrow();
  });

  test('should fail validation when BASIC auth is missing credentials', async () => {
    const config = {
      url: 'https://example.com/webhook',
      auth: { type: 'BASIC' },
    };

    expect(() => http.validateConfiguration(config)).toThrow('"auth.user" is required');
  });

  test('should fail validation when BASIC auth is missing password', async () => {
    const config = {
      url: 'https://example.com/webhook',
      auth: { type: 'BASIC', user: 'user' },
    };

    expect(() => http.validateConfiguration(config)).toThrow('"auth.password" is required');
  });

  test('should fail validation when BEARER auth is missing token', async () => {
    const config = {
      url: 'https://example.com/webhook',
      auth: { type: 'BEARER' },
    };

    expect(() => http.validateConfiguration(config)).toThrow('"auth.bearer" is required');
  });

  test('should fail validation when lowercase basic auth is missing credentials', async () => {
    const config = {
      url: 'https://example.com/webhook',
      auth: { type: 'basic' },
    };

    expect(() => http.validateConfiguration(config)).toThrow('"auth.user" is required');
  });

  test('should fail validation when lowercase bearer auth is missing token', async () => {
    const config = {
      url: 'https://example.com/webhook',
      auth: { type: 'bearer' },
    };

    expect(() => http.validateConfiguration(config)).toThrow('"auth.bearer" is required');
  });

  test('should validate configuration with complete BASIC auth', async () => {
    const config = {
      url: 'https://example.com/webhook',
      auth: { type: 'BASIC', user: 'user', password: 'pass' },
    };

    expect(http.validateConfiguration(config)).toMatchObject(config);
  });

  test('should validate configuration with complete BEARER auth', async () => {
    const config = {
      url: 'https://example.com/webhook',
      auth: { type: 'BEARER', bearer: 'token' },
    };

    expect(http.validateConfiguration(config)).toMatchObject(config);
  });

  test('should reject unsupported URL schemes', async () => {
    const config = {
      url: 'ftp://example.com/webhook',
    };

    expect(() => http.validateConfiguration(config)).toThrow();
  });

  test('should reject unsupported proxy URL schemes', async () => {
    const config = {
      url: 'https://example.com/webhook',
      proxy: 'ftp://proxy:21',
    };

    expect(() => http.validateConfiguration(config)).toThrow();
  });

  test('should validate GET method explicitly', async () => {
    const config = {
      url: 'https://example.com/webhook',
      method: 'GET',
    };

    expect(http.validateConfiguration(config)).toMatchObject(config);
  });

  test('should validate POST method explicitly', async () => {
    const config = {
      url: 'https://example.com/webhook',
      method: 'POST',
    };

    expect(http.validateConfiguration(config)).toMatchObject(config);
  });

  test('should reject unsupported HTTP methods', async () => {
    const config = {
      url: 'https://example.com/webhook',
      method: 'PUT',
    };

    expect(() => http.validateConfiguration(config)).toThrow();
  });

  test('should default auth type to BASIC during validation', async () => {
    const config = {
      url: 'https://example.com/webhook',
      auth: { user: 'user', password: 'pass' },
    };

    expect(http.validateConfiguration(config)).toMatchObject({
      ...config,
      auth: { type: 'BASIC', user: 'user', password: 'pass' },
    });
  });

  test('should reject unsupported auth types', async () => {
    const config = {
      url: 'https://example.com/webhook',
      auth: { type: 'TOKEN' },
    };

    expect(() => http.validateConfiguration(config)).toThrow();
  });

  test('should throw error when URL is missing', async () => {
    const config = {};

    expect(() => http.validateConfiguration(config)).toThrow();
  });

  test('should trigger with container', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
    });
    const container = { name: 'test' };

    await http.trigger(container);
    expect(axios).toHaveBeenCalledWith({
      method: 'POST',
      url: 'https://example.com/webhook',
      timeout: 30000,
      maxRedirects: 0,
      lookup: expect.any(Function),
      data: container,
    });
  });

  test('should add updateEligibility to the single-container payload', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    const updateEligibility = {
      eligible: true,
      blockers: [],
      evaluatedAt: '2026-11-29T00:00:00.000Z',
      actionPolicy: { state: 'manual' },
    };
    enrichMock.fn.mockImplementationOnce((payload) => ({ ...payload, updateEligibility }));
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
    });

    await http.trigger({ id: 'c1', name: 'test' });
    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { id: 'c1', name: 'test', updateEligibility },
      }),
    );
  });

  test('should leave actionPolicy out when no compatible action trigger exists', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    const actual = await vi.importActual<typeof import('../../../api/sse-container-enrichment.js')>(
      '../../../api/sse-container-enrichment.js',
    );
    enrichMock.fn.mockImplementationOnce(actual.enrichContainerLifecyclePayloadWithEligibility);
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
    });

    await http.trigger({ id: 'c1', name: 'test' });
    const body = axios.mock.calls[0][0].data;
    expect(body.updateEligibility).toBeDefined();
    expect(body.updateEligibility.actionPolicy).toBeUndefined();
    expect(body.updateEligibility).not.toHaveProperty('actionPolicy');
  });

  test('should not enrich payloads that carry a notificationEvent', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    enrichMock.fn.mockImplementation((payload) => ({ ...payload, updateEligibility: {} }));
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
    });

    const agentPayload = {
      id: 'agent-edge',
      name: 'edge',
      notificationEvent: { kind: 'agent-disconnect', agentName: 'edge' },
    };
    await http.trigger(agentPayload);
    await http.triggerBatch([agentPayload, { id: 'c1' }]);
    enrichMock.fn.mockImplementation((payload) => payload);
    expect(axios).toHaveBeenNthCalledWith(1, expect.objectContaining({ data: agentPayload }));
    expect(axios).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ data: [agentPayload, { id: 'c1', updateEligibility: {} }] }),
    );
  });

  test.each([
    ['null', null],
    ['a string', 'plain text payload'],
    ['a number', 42],
  ])('should pass %s payloads through without throwing', async (_label, payload) => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    enrichMock.fn.mockImplementation((value) => value);
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
    });

    await http.trigger(payload);

    expect(enrichMock.fn).toHaveBeenCalledWith(payload);
    expect(axios).toHaveBeenCalledWith(expect.objectContaining({ data: payload }));
  });

  test('should add updateEligibility to each container of a raw batch payload', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    enrichMock.fn.mockImplementation((payload) => ({
      ...payload,
      updateEligibility: { id: payload.id },
    }));
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
    });

    await http.triggerBatch([{ id: 'a' }, { id: 'b' }]);
    enrichMock.fn.mockImplementation((payload) => payload);
    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          { id: 'a', updateEligibility: { id: 'a' } },
          { id: 'b', updateEligibility: { id: 'b' } },
        ],
      }),
    );
  });

  test('should trigger batch with containers', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
    });
    const containers = [{ name: 'test1' }, { name: 'test2' }];

    await http.triggerBatch(containers);
    expect(axios).toHaveBeenCalledWith({
      method: 'POST',
      url: 'https://example.com/webhook',
      timeout: 30000,
      maxRedirects: 0,
      lookup: expect.any(Function),
      data: containers,
    });
  });

  test('should use GET method with query string', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
      method: 'GET',
    });
    const container = { name: 'test' };

    await http.trigger(container);
    expect(axios).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://example.com/webhook',
      timeout: 30000,
      maxRedirects: 0,
      lookup: expect.any(Function),
      params: container,
    });
  });

  test('should use BASIC auth', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
      auth: { type: 'BASIC', user: 'user', password: 'pass' },
    });
    const container = { name: 'test' };

    await http.trigger(container);
    expect(axios).toHaveBeenCalledWith({
      method: 'POST',
      url: 'https://example.com/webhook',
      timeout: 30000,
      maxRedirects: 0,
      lookup: expect.any(Function),
      data: container,
      auth: { username: 'user', password: 'pass' },
    });
  });

  test('should default auth type to BASIC when type is omitted', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
      auth: { user: 'user', password: 'pass' },
    });

    await http.trigger({ name: 'test' });

    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: { username: 'user', password: 'pass' },
      }),
    );
  });

  test('should fallback to BASIC auth when auth type is an empty string at runtime', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
      auth: { type: 'BASIC', user: 'user', password: 'pass' },
    });

    http.configuration.auth.type = '';
    await http.trigger({ name: 'test' });

    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: { username: 'user', password: 'pass' },
      }),
    );
  });

  test('should use BEARER auth', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
      auth: { type: 'BEARER', bearer: 'token' },
    });
    const container = { name: 'test' };

    await http.trigger(container);
    expect(axios).toHaveBeenCalledWith({
      method: 'POST',
      url: 'https://example.com/webhook',
      timeout: 30000,
      maxRedirects: 0,
      lookup: expect.any(Function),
      data: container,
      headers: { Authorization: 'Bearer token' },
    });
  });

  test('should fail closed on unknown auth type', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    http.configuration = {
      url: 'https://example.com/webhook',
      method: 'POST',
      auth: { type: 'UNKNOWN' },
    };
    const container = { name: 'test' };

    await expect(http.trigger(container)).rejects.toThrow('auth type "UNKNOWN" is unsupported');
    expect(axios).not.toHaveBeenCalled();
  });

  test('should fail closed when BASIC auth credentials are incomplete', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    http.configuration = {
      url: 'https://example.com/webhook',
      method: 'POST',
      auth: { type: 'BASIC', user: 'user' },
    };

    await expect(http.trigger({ name: 'test' })).rejects.toThrow('basic auth password is missing');
    expect(axios).not.toHaveBeenCalled();
  });

  test('should fail closed when BEARER token is missing', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    http.configuration = {
      url: 'https://example.com/webhook',
      method: 'POST',
      auth: { type: 'BEARER' },
    };

    await expect(http.trigger({ name: 'test' })).rejects.toThrow('bearer token is missing');
    expect(axios).not.toHaveBeenCalled();
  });

  test('should handle request with no auth and no proxy', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    http.configuration = {
      url: 'https://example.com/webhook',
      method: 'POST',
    };
    const container = { name: 'test' };

    await http.trigger(container);
    expect(axios).toHaveBeenCalledWith({
      method: 'POST',
      url: 'https://example.com/webhook',
      timeout: 30000,
      maxRedirects: 0,
      lookup: expect.any(Function),
      data: container,
    });
  });

  test('should fail closed when BASIC auth username is missing', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    http.configuration = {
      url: 'https://example.com/webhook',
      method: 'POST',
      auth: { type: 'BASIC', password: 'pass' },
    };

    await expect(http.trigger({ name: 'test' })).rejects.toThrow('basic auth username is missing');
    expect(axios).not.toHaveBeenCalled();
  });

  test('should omit data and params for non-GET/POST methods', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    http.configuration = {
      url: 'https://example.com/webhook',
      method: 'PUT',
    };
    const container = { name: 'test' };

    await http.trigger(container);
    expect(axios).toHaveBeenCalledWith({
      method: 'PUT',
      url: 'https://example.com/webhook',
      timeout: 30000,
      maxRedirects: 0,
      lookup: expect.any(Function),
    });
  });

  test('should use proxy', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
      proxy: 'http://proxy:8080',
    });
    const container = { name: 'test' };

    await http.trigger(container);
    expect(axios).toHaveBeenCalledWith({
      method: 'POST',
      url: 'https://example.com/webhook',
      timeout: 30000,
      maxRedirects: 0,
      lookup: expect.any(Function),
      data: container,
      proxy: { host: 'proxy', port: 8080 },
    });
  });

  test('should use default http proxy port when none is specified', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
      proxy: 'http://proxy',
    });

    await http.trigger({ name: 'test' });

    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: { host: 'proxy', port: 80 },
      }),
    );
  });

  test('should use default https proxy port when none is specified', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
      proxy: 'https://secure-proxy',
    });

    await http.trigger({ name: 'test' });

    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: { host: 'secure-proxy', port: 443 },
      }),
    );
  });

  test('should send proxy credentials from the proxy URL userinfo, decoded', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
      proxy: 'http://us%3Aer:p%40ss@proxy.local:3128',
    });

    await http.trigger({ name: 'test' });
    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: {
          host: 'proxy.local',
          port: 3128,
          auth: { username: 'us:er', password: 'p@ss' },
        },
      }),
    );
  });

  test('should keep the raw proxy credential when it has a malformed escape', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
      proxy: 'http://user%zz:pw%@proxy.local:3128',
    });

    await http.trigger({ name: 'test' });
    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: {
          host: 'proxy.local',
          port: 3128,
          auth: { username: 'user%zz', password: 'pw%' },
        },
      }),
    );
  });

  test('should send proxy auth with an empty password when only a user is given', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
      proxy: 'http://onlyuser@proxy.local:3128',
    });

    await http.trigger({ name: 'test' });
    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: {
          host: 'proxy.local',
          port: 3128,
          auth: { username: 'onlyuser', password: '' },
        },
      }),
    );
  });

  test('should fail closed on unsupported proxy URL schemes at runtime', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    http.configuration = {
      url: 'https://example.com/webhook',
      method: 'POST',
      proxy: 'ftp://proxy:21',
    };

    await expect(http.trigger({ name: 'test' })).rejects.toThrow(
      'proxy URL scheme "ftp:" is unsupported',
    );
    expect(axios).not.toHaveBeenCalled();
  });

  test('should trigger batch with runtimeContext.title only — envelope with empty body', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
    });
    const containers = [{ name: 'app1' }];

    await http.triggerBatch(containers, {
      title: 'Security scan: 1 finding',
      eventKind: 'security-alert-digest',
    });

    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          title: 'Security scan: 1 finding',
          body: '',
          eventKind: 'security-alert-digest',
          containers,
        },
      }),
    );
  });

  test('should trigger batch with runtimeContext.body only — envelope with empty title', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
    });
    const containers = [{ name: 'app1' }];

    await http.triggerBatch(containers, { body: '- app1: 1 critical' });

    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          title: '',
          body: '- app1: 1 critical',
          eventKind: undefined,
          containers,
        },
      }),
    );
  });

  test('should trigger batch with full runtimeContext — full envelope', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
    });
    const containers = [{ name: 'app1' }];
    const runtimeContext = {
      title: 'Security scan: 1 finding',
      body: '- app1: 1 critical',
      eventKind: 'security-alert-digest',
    };

    await http.triggerBatch(containers, runtimeContext);

    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          title: 'Security scan: 1 finding',
          body: '- app1: 1 critical',
          eventKind: 'security-alert-digest',
          containers,
        },
      }),
    );
  });

  test('should use centralized outbound timeout when env override is set', async () => {
    const previousTimeout = process.env.DD_OUTBOUND_HTTP_TIMEOUT_MS;
    process.env.DD_OUTBOUND_HTTP_TIMEOUT_MS = '1234';

    try {
      const { default: axios } = await import('axios');
      axios.mockResolvedValue({ data: {} });
      await http.register('trigger', 'http', 'test', {
        url: 'https://example.com/webhook',
      });

      await http.trigger({ name: 'test' });

      expect(axios).toHaveBeenCalledWith(
        expect.objectContaining({
          timeout: 1234,
        }),
      );
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.DD_OUTBOUND_HTTP_TIMEOUT_MS;
      } else {
        process.env.DD_OUTBOUND_HTTP_TIMEOUT_MS = previousTimeout;
      }
    }
  });
});

// ---- Security: SSRF metadata guard (finding 3) ----

describe('isMetadataAddress helper', () => {
  test('169.254.169.254 is a metadata address (AWS IMDSv1)', () => {
    expect(isMetadataAddress('169.254.169.254')).toBe(true);
  });

  test('169.254.0.1 is a metadata/link-local address', () => {
    expect(isMetadataAddress('169.254.0.1')).toBe(true);
  });

  test('169.254.255.255 is a metadata/link-local address', () => {
    expect(isMetadataAddress('169.254.255.255')).toBe(true);
  });

  test('192.168.1.50 is NOT a metadata address (RFC-1918, allowed)', () => {
    expect(isMetadataAddress('192.168.1.50')).toBe(false);
  });

  test('10.0.0.1 is NOT a metadata address (RFC-1918, allowed)', () => {
    expect(isMetadataAddress('10.0.0.1')).toBe(false);
  });

  test('1.2.3.4 is NOT a metadata address (public)', () => {
    expect(isMetadataAddress('1.2.3.4')).toBe(false);
  });

  test('fe80::1 is a metadata/link-local IPv6 address', () => {
    expect(isMetadataAddress('fe80::1')).toBe(true);
  });

  test('fe80:0000:0000:0000:0000:0000:0000:0001 is link-local IPv6', () => {
    expect(isMetadataAddress('fe80:0000:0000:0000:0000:0000:0000:0001')).toBe(true);
  });

  test('fd00:ec2::254 is the AWS metadata IPv6 address', () => {
    expect(isMetadataAddress('fd00:ec2::254')).toBe(true);
  });

  test('::1 is NOT a metadata address', () => {
    expect(isMetadataAddress('::1')).toBe(false);
  });

  test('2001:db8::1 is NOT a metadata address', () => {
    expect(isMetadataAddress('2001:db8::1')).toBe(false);
  });
});

describe('isMetadataAddress — anchoring and link-local boundaries', () => {
  test.each(['9169.254.1.1', '169.254.1.1x', '169.254.1.1.5', 'x169.254.1.1'])(
    'IPv4 link-local pattern is anchored: %s is NOT blocked',
    (address) => {
      expect(isMetadataAddress(address)).toBe(false);
    },
  );

  test.each(['z::ffff:169.254.1.1', '::ffff:169.254.1.1.5', '::ffff:169.254.1.1x'])(
    'dotted-quad mapped pattern is anchored: %s is NOT blocked',
    (address) => {
      expect(isMetadataAddress(address)).toBe(false);
    },
  );

  test.each(['z::ffff:a9fe:a9fe', '::ffff:a9fe:a9fe1', '::ffff:a9fe:a9fe:5'])(
    'hex-pair mapped pattern is anchored: %s is NOT blocked',
    (address) => {
      expect(isMetadataAddress(address)).toBe(false);
    },
  );

  test.each(['fe80::1', 'fe90::1', 'fea0::1', 'feb0::1', 'febf::1', 'FEBF::1'])(
    '%s is in fe80::/10 and is blocked',
    (address) => {
      expect(isMetadataAddress(address)).toBe(true);
    },
  );

  test.each(['fec0::1', 'fe70::1', 'xfe80::1', 'xfe90::1', 'ff80::1', 'abcfe80'])(
    '%s is outside fe80::/10 and is NOT blocked',
    (address) => {
      expect(isMetadataAddress(address)).toBe(false);
    },
  );

  test('a bare fe80 prefix without a colon is still treated as link-local', () => {
    expect(isMetadataAddress('fe80')).toBe(true);
    expect(isMetadataAddress('fe80abcd')).toBe(true);
  });
});

describe('isMetadataAddress — IPv4-mapped IPv6 normalization', () => {
  // --- blocked ---
  test('::ffff:169.254.169.254 (dotted-quad mapped) is blocked', () => {
    expect(isMetadataAddress('::ffff:169.254.169.254')).toBe(true);
  });

  test('::FFFF:169.254.169.254 (mixed case) is blocked', () => {
    expect(isMetadataAddress('::FFFF:169.254.169.254')).toBe(true);
  });

  test('0:0:0:0:0:ffff:169.254.169.254 (uncompressed dotted-quad mapped) is blocked', () => {
    expect(isMetadataAddress('0:0:0:0:0:ffff:169.254.169.254')).toBe(true);
  });

  test('::ffff:a9fe:a9fe (hex-pair mapped for 169.254.169.254) is blocked', () => {
    expect(isMetadataAddress('::ffff:a9fe:a9fe')).toBe(true);
  });

  test('0:0:0:0:0:ffff:a9fe:a9fe (uncompressed hex-pair mapped) is blocked', () => {
    expect(isMetadataAddress('0:0:0:0:0:ffff:a9fe:a9fe')).toBe(true);
  });

  test('::169.254.169.254 (obsolete IPv4-compatible form) is blocked', () => {
    expect(isMetadataAddress('::169.254.169.254')).toBe(true);
  });

  // --- allowed ---
  test('::ffff:8.8.8.8 (public DNS) is NOT blocked', () => {
    expect(isMetadataAddress('::ffff:8.8.8.8')).toBe(false);
  });

  test('::ffff:10.0.0.5 (RFC-1918, intentionally allowed) is NOT blocked', () => {
    expect(isMetadataAddress('::ffff:10.0.0.5')).toBe(false);
  });
});

describe('HTTP Trigger SSRF guard — IPv4-mapped IPv6 end-to-end', () => {
  let http;

  beforeEach(async () => {
    http = new Http();
    vi.clearAllMocks();
  });

  test('rejects bracketed ::ffff:169.254.169.254 URL without executing request', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'http://[::ffff:169.254.169.254]/latest/meta-data',
    });

    await expect(http.trigger({ name: 'test' })).rejects.toThrow(/metadata.*address/i);
    expect(axios).not.toHaveBeenCalled();
  });

  test('rejects bracketed ::FFFF:169.254.169.254 (mixed case) URL', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'http://[::FFFF:169.254.169.254]/latest/meta-data',
    });

    await expect(http.trigger({ name: 'test' })).rejects.toThrow(/metadata.*address/i);
    expect(axios).not.toHaveBeenCalled();
  });

  test('allows bracketed ::ffff:8.8.8.8 (public address)', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'http://[::ffff:8.8.8.8]/webhook',
    });

    await expect(http.trigger({ name: 'test' })).resolves.toBeDefined();
    expect(axios).toHaveBeenCalled();
  });
});

describe('HTTP Trigger SSRF guard', () => {
  let http;

  beforeEach(async () => {
    http = new Http();
    vi.clearAllMocks();
    dnsMockControl.lookupImpl = null;
  });

  afterEach(() => {
    dnsMockControl.lookupImpl = null;
  });

  test('rejects literal 169.254.169.254 URL without executing request', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'http://169.254.169.254/latest/meta-data/',
    });

    await expect(http.trigger({ name: 'test' })).rejects.toThrow(/metadata.*address/i);
    expect(axios).not.toHaveBeenCalled();
  });

  test('rejects hostname that resolves to 169.254.x.x (mocked dns)', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'http://metadata.internal/data',
    });

    dnsMockControl.lookupImpl = async () => [{ address: '169.254.169.254', family: 4 }];

    await expect(http.trigger({ name: 'test' })).rejects.toThrow(/metadata.*address/i);
    expect(axios).not.toHaveBeenCalled();
  });

  test('allows RFC-1918 target (192.168.x.x) — normal self-hosted use case', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'http://192.168.1.10/webhook',
    });

    // Default mock resolves to RFC-1918 192.168.1.50
    await expect(http.trigger({ name: 'test' })).resolves.toBeDefined();
    expect(axios).toHaveBeenCalled();
  });

  test('allowmetadata=true bypasses the guard for 169.254.169.254', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'http://169.254.169.254/latest/meta-data/',
      allowmetadata: true,
    });

    await expect(http.trigger({ name: 'test' })).resolves.toBeDefined();
    expect(axios).toHaveBeenCalled();
  });

  test('rejects IPv6 link-local URL in brackets [fe80::1]', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'http://[fe80::1]/webhook',
    });

    await expect(http.trigger({ name: 'test' })).rejects.toThrow(/metadata.*address/i);
    expect(axios).not.toHaveBeenCalled();
  });

  test('DNS resolution failure does not mask the error — original axios error propagates', async () => {
    const { default: axios } = await import('axios');
    axios.mockRejectedValue(new Error('connect ECONNREFUSED'));
    await http.register('trigger', 'http', 'test', {
      url: 'http://nonexistent-host.example/webhook',
    });

    dnsMockControl.lookupImpl = async () => {
      throw new Error('ENOTFOUND nonexistent-host.example');
    };

    await expect(http.trigger({ name: 'test' })).rejects.toThrow(/ENOTFOUND/);
    expect(axios).not.toHaveBeenCalled();
  });

  test('validateConfiguration accepts allowmetadata boolean option', () => {
    expect(() =>
      http.validateConfiguration({ url: 'http://example.com/webhook', allowmetadata: true }),
    ).not.toThrow();
  });

  test('validateConfiguration defaults allowmetadata to false', () => {
    const result = http.validateConfiguration({ url: 'http://example.com/webhook' });
    expect(result.allowmetadata).toBe(false);
  });

  test('disables redirects so a validated URL cannot redirect to metadata', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
    });

    await http.trigger({ name: 'test' });

    expect(axios).toHaveBeenCalledWith(
      expect.objectContaining({
        maxRedirects: 0,
      }),
    );
  });

  test('revalidates and pins the DNS address used by the outbound socket', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    let lookupCount = 0;
    dnsMockControl.lookupImpl = async () => {
      lookupCount += 1;
      return lookupCount === 1
        ? [{ address: '203.0.113.10', family: 4 }]
        : [{ address: '169.254.169.254', family: 4 }];
    };
    await http.register('trigger', 'http', 'test', {
      url: 'https://rebind.example/webhook',
    });

    await http.trigger({ name: 'test' });

    const requestOptions = axios.mock.calls[0][0];
    await expect(
      new Promise((resolve, reject) => {
        requestOptions.lookup('rebind.example', {}, (error, address, family) => {
          if (error) {
            reject(error);
            return;
          }
          resolve({ address, family });
        });
      }),
    ).rejects.toThrow(/metadata.*address/i);
    expect(lookupCount).toBe(2);
  });

  test('returns every validated address when the HTTP client requests all DNS records', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://multi-address.example/webhook',
    });
    await http.trigger({ name: 'test' });

    const records = [
      { address: '203.0.113.10', family: 4 },
      { address: '2001:db8::10', family: 6 },
    ];
    dnsMockControl.lookupImpl = async () => records;
    const requestOptions = axios.mock.calls[0][0];
    const result = await new Promise((resolve, reject) => {
      requestOptions.lookup('multi-address.example', { all: true }, (error, addresses) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(addresses);
      });
    });

    expect(result).toEqual(records);
  });

  test('returns the first validated address and family for a single-address lookup', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://single-address.example/webhook',
    });
    await http.trigger({ name: 'test' });

    dnsMockControl.lookupImpl = async () => [{ address: '2001:db8::20', family: 6 }];
    const requestOptions = axios.mock.calls[0][0];
    const result = await new Promise((resolve, reject) => {
      requestOptions.lookup('single-address.example', { family: 6 }, (error, address, family) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ address, family });
      });
    });

    expect(result).toEqual({ address: '2001:db8::20', family: 6 });
  });

  test('rejects a connection-time DNS lookup that returns no addresses', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://empty-dns.example/webhook',
    });
    await http.trigger({ name: 'test' });

    dnsMockControl.lookupImpl = async () => [];
    const requestOptions = axios.mock.calls[0][0];
    await expect(
      new Promise((resolve, reject) => {
        requestOptions.lookup('empty-dns.example', {}, (error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(undefined);
        });
      }),
    ).rejects.toThrow(/returned no addresses/);
  });

  test('normalizes connection-time DNS rejection reasons to Error objects', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://lookup-error.example/webhook',
    });
    await http.trigger({ name: 'test' });

    const requestOptions = axios.mock.calls[0][0];
    for (const reason of [new Error('resolver failed'), 'resolver failed as text']) {
      dnsMockControl.lookupImpl = async () => {
        throw reason;
      };
      await expect(
        new Promise((resolve, reject) => {
          requestOptions.lookup('lookup-error.example', {}, (error) => {
            if (error) {
              reject(error);
              return;
            }
            resolve(undefined);
          });
        }),
      ).rejects.toBeInstanceOf(Error);
    }
  });
});

describe('HTTP Trigger SSRF guard — mutation-pinned behavior', () => {
  let http;

  const callLookup = (requestOptions, hostname: string, lookupOptions: object) =>
    new Promise<unknown[]>((resolve) => {
      requestOptions.lookup(hostname, lookupOptions, (...args: unknown[]) => resolve(args));
    });

  beforeEach(async () => {
    http = new Http();
    vi.clearAllMocks();
    dnsMockControl.lookupImpl = null;
    dnsMockControl.calls.length = 0;
  });

  afterEach(() => {
    dnsMockControl.lookupImpl = null;
  });

  async function requestOptionsFor(configuration: object) {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://lookup.example/webhook',
      ...configuration,
    });
    await http.trigger({ name: 'test' });
    dnsMockControl.calls.length = 0;
    return axios.mock.calls[0][0];
  }

  test('a hostname that merely starts with an IPv4-looking label still goes through DNS', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'http://1.2.3.4.example.com/webhook',
    });
    dnsMockControl.lookupImpl = async () => [{ address: '169.254.169.254', family: 4 }];

    await expect(http.trigger({ name: 'test' })).rejects.toThrow(
      'HTTP trigger blocked: "1.2.3.4.example.com" resolves to metadata/link-local address "169.254.169.254". Set allowmetadata=true to override.',
    );
    expect(axios).not.toHaveBeenCalled();
  });

  test('literal metadata IP error message names the host', async () => {
    await http.register('trigger', 'http', 'test', {
      url: 'http://169.254.169.254/latest',
    });

    await expect(http.trigger({ name: 'test' })).rejects.toThrow(
      'HTTP trigger blocked: "169.254.169.254" is a metadata/link-local address. Set allowmetadata=true to override.',
    );
  });

  test('guard applies when allowmetadata is absent from the configuration', async () => {
    const { default: axios } = await import('axios');
    http.configuration = { url: 'http://169.254.169.254/latest', method: 'GET' };

    await expect(http.sendHttpRequest({ name: 'test' })).rejects.toThrow(/metadata.*address/i);
    expect(axios).not.toHaveBeenCalled();
  });

  test('installs the safe lookup when allowmetadata is absent from the configuration', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    http.configuration = { url: 'https://example.com/webhook', method: 'GET' };

    await http.sendHttpRequest({ name: 'test' });

    expect(typeof axios.mock.calls[0][0].lookup).toBe('function');
  });

  test('allowmetadata=true installs no lookup at all', async () => {
    const { default: axios } = await import('axios');
    axios.mockResolvedValue({ data: {} });
    await http.register('trigger', 'http', 'test', {
      url: 'https://example.com/webhook',
      allowmetadata: true,
    });

    await http.trigger({ name: 'test' });

    expect(axios.mock.calls[0][0]).not.toHaveProperty('lookup');
  });

  test.each([4, 6])('forwards family %i to the DNS lookup', async (family) => {
    const requestOptions = await requestOptionsFor({});
    dnsMockControl.lookupImpl = async () => [{ address: '203.0.113.10', family }];

    await callLookup(requestOptions, 'lookup.example', { family });

    expect(dnsMockControl.calls).toHaveLength(1);
    expect(dnsMockControl.calls[0].options).toStrictEqual({ all: true, family });
  });

  test.each([
    ['an unsupported number', { family: 5 }],
    ['a string', { family: '4' }],
    ['zero', { family: 0 }],
    ['no family', {}],
  ])('omits family from the DNS lookup for %s', async (_label, lookupOptions) => {
    const requestOptions = await requestOptionsFor({});
    dnsMockControl.lookupImpl = async () => [{ address: '203.0.113.10', family: 4 }];

    await callLookup(requestOptions, 'lookup.example', lookupOptions);

    expect(dnsMockControl.calls).toHaveLength(1);
    expect(dnsMockControl.calls[0].options).toStrictEqual({ all: true });
  });

  test('blocked-address error carries the exact message and an empty address', async () => {
    const requestOptions = await requestOptionsFor({});
    dnsMockControl.lookupImpl = async () => [{ address: '169.254.169.254', family: 4 }];

    const [error, address, family] = await callLookup(requestOptions, 'rebind.example', {});

    expect((error as Error).message).toBe(
      'HTTP trigger blocked: "rebind.example" resolves to metadata/link-local address "169.254.169.254". Set allowmetadata=true to override.',
    );
    expect(address).toBe('');
    expect(family).toBeUndefined();
  });

  test('empty-result error carries the exact message and an empty address', async () => {
    const requestOptions = await requestOptionsFor({});
    dnsMockControl.lookupImpl = async () => [];

    const [error, address] = await callLookup(requestOptions, 'empty.example', {});

    expect((error as Error).message).toBe(
      'HTTP trigger DNS lookup returned no addresses for "empty.example"',
    );
    expect(address).toBe('');
  });

  test('resolver failure is passed through with an empty address', async () => {
    const requestOptions = await requestOptionsFor({});
    const failure = new Error('resolver failed');
    dnsMockControl.lookupImpl = async () => {
      throw failure;
    };

    const [error, address] = await callLookup(requestOptions, 'broken.example', {});

    expect(error).toBe(failure);
    expect(address).toBe('');

    dnsMockControl.lookupImpl = async () => {
      throw 'plain text failure';
    };
    const [wrapped, wrappedAddress] = await callLookup(requestOptions, 'broken.example', {});
    expect((wrapped as Error).message).toBe('plain text failure');
    expect(wrappedAddress).toBe('');
  });
});

describe('HTTP Trigger credential masking', () => {
  let http;

  beforeEach(async () => {
    http = new Http();
    vi.clearAllMocks();
  });

  test('maskConfiguration should mask the nested basic and bearer credentials', async () => {
    http.configuration = {
      url: 'https://example.com/webhook',
      method: 'POST',
      auth: {
        type: 'BEARER',
        user: 'operator',
        password: 'sekret-password-value',
        bearer: 'sekret-bearer-value',
      },
      allowmetadata: false,
    };

    const masked = http.maskConfiguration();

    expect(masked).toEqual({
      url: 'https://example.com/webhook',
      method: 'POST',
      auth: {
        type: 'BEARER',
        user: 'operator',
        password: '[REDACTED]',
        bearer: '[REDACTED]',
      },
      allowmetadata: false,
    });
    expect(JSON.stringify(masked)).not.toContain('sekret-bearer-value');
    expect(JSON.stringify(masked)).not.toContain('sekret-password-value');
  });

  test('maskConfiguration should only mask the secret fields that are set', async () => {
    http.configuration = {
      url: 'https://example.com/webhook',
      method: 'POST',
      auth: { type: 'BASIC', user: 'operator', password: 'sekret-password-value' },
      allowmetadata: false,
    };

    const masked = http.maskConfiguration();

    expect(masked.auth).toStrictEqual({
      type: 'BASIC',
      user: 'operator',
      password: '[REDACTED]',
    });
    expect(masked.auth).not.toHaveProperty('bearer');
  });

  test('maskConfiguration should return the configuration unchanged when no auth is set', async () => {
    http.configuration = {
      url: 'https://example.com/webhook',
      method: 'POST',
      allowmetadata: false,
    };

    expect(http.maskConfiguration()).toEqual({
      url: 'https://example.com/webhook',
      method: 'POST',
      allowmetadata: false,
    });
  });

  describe('proxy credential masking', () => {
    const maskProxy = (proxy: string, extra = {}) => {
      http.configuration = {
        url: 'https://example.com/webhook',
        method: 'POST',
        allowmetadata: false,
        proxy,
        ...extra,
      };
      return http.maskConfiguration().proxy;
    };

    test('replaces user and password with a placeholder, keeping scheme, host, port and path', () => {
      expect(maskProxy('http://user:p%40ss@proxy.local:3128')).toBe(
        'http://[REDACTED]@proxy.local:3128',
      );
      expect(maskProxy('https://user:pw@proxy.local:3128/a/b?x=1')).toBe(
        'https://[REDACTED]@proxy.local:3128/a/b?x=1',
      );
    });

    test('redacts password-only and user-only userinfo', () => {
      expect(maskProxy('http://:onlypass@proxy.local:3128')).toBe(
        'http://[REDACTED]@proxy.local:3128',
      );
      expect(maskProxy('http://onlyuser@proxy.local:3128')).toBe(
        'http://[REDACTED]@proxy.local:3128',
      );
    });

    test('never echoes raw or decoded credentials with encoded characters', () => {
      const masked = maskProxy('http://u%3Aser:p%40ss%3Aw%2Frd@proxy.local:3128') as string;
      expect(masked).toBe('http://[REDACTED]@proxy.local:3128');
      for (const leaked of ['u%3Aser', 'p%40ss', 'u:ser', 'p@ss', 'w%2Frd']) {
        expect(masked).not.toContain(leaked);
      }
    });

    test('keeps bracketed IPv6 hosts', () => {
      expect(maskProxy('http://user:pw@[::1]:3128')).toBe('http://[REDACTED]@[::1]:3128');
    });

    test('leaves a proxy URL without userinfo unchanged', () => {
      expect(maskProxy('http://proxy.local:3128')).toBe('http://proxy.local:3128');
    });

    test('redacts a malformed proxy value whole', () => {
      expect(maskProxy('user:secretpw@not a url')).toBe('[REDACTED]');
      expect(maskProxy('http://user:secretpw@')).toBe('[REDACTED]');
      expect(maskProxy('secretpw@proxy.local:3128')).toBe('[REDACTED]');
    });

    test('masks the proxy alongside nested auth credentials', () => {
      const masked = http.maskConfiguration.call({
        configuration: {
          url: 'https://example.com/webhook',
          proxy: 'http://user:proxysecret@proxy.local:3128',
          auth: { type: 'BASIC', user: 'operator', password: 'authsecret' },
        },
      });
      expect(masked.proxy).toBe('http://[REDACTED]@proxy.local:3128');
      expect(masked.auth.password).toBe('[REDACTED]');
      expect(JSON.stringify(masked)).not.toContain('proxysecret');
    });

    test.each([
      ['without auth', {}],
      ['with auth', { auth: { type: 'BASIC', user: 'operator', password: 'authsecret' } }],
    ])('API trigger item does not leak proxy credentials (%s)', (_label, extra) => {
      http.configuration = {
        url: 'https://example.com/webhook',
        method: 'POST',
        allowmetadata: false,
        proxy: 'http://user:proxysecret@proxy.local:3128',
        ...extra,
      };
      const item = mapComponentToItem('http.test', http, 'trigger');
      const serialized = JSON.stringify(item);
      expect(serialized).not.toContain('proxysecret');
      expect(serialized).not.toContain('user:');
      expect((item.configuration as Record<string, unknown>).proxy).toBe('[REDACTED]');
    });

    test.each([
      ['without auth', {}],
      ['with auth', { auth: { type: 'BASIC', user: 'operator', password: 'authsecret' } }],
    ])(
      'trigger list (agent API, debug dump, container triggers) does not leak proxy credentials (%s)',
      (_label, extra) => {
        http.configuration = {
          url: 'https://example.com/webhook',
          method: 'POST',
          allowmetadata: false,
          proxy: 'http://user:proxysecret@proxy.local:3128',
          ...extra,
        };
        http.type = 'http';
        http.name = 'test';
        const items = mapComponentsToList({ 'http.test': http }, 'trigger');
        expect(JSON.stringify(items)).not.toContain('proxysecret');
      },
    );

    test.each([
      ['without auth', {}],
      ['with auth', { auth: { type: 'BASIC', user: 'operator', password: 'authsecret' } }],
    ])('registration log does not leak proxy credentials (%s)', async (_label, extra) => {
      await http.register('trigger', 'http', 'proxylog', {
        url: 'https://example.com/webhook',
        method: 'POST',
        proxy: 'http://user:proxysecret@proxy.local:3128',
        auto: false,
        ...extra,
      });
      const logged = logMock.info.mock.calls.map((call) => String(call[0])).join('\n');
      expect(logged).toContain('Register with configuration');
      expect(logged).not.toContain('proxysecret');
    });
  });

  test('register should not log the bearer credential', async () => {
    await http.register('trigger', 'http', 'webhook', {
      url: 'https://example.com/webhook',
      method: 'POST',
      auth: { type: 'BEARER', bearer: 'sekret-bearer-value' },
      auto: false,
    });

    const loggedLines = logMock.info.mock.calls.map((call) => String(call[0]));
    expect(loggedLines.some((line) => line.startsWith('Register with configuration'))).toBe(true);
    for (const line of loggedLines) {
      expect(line).not.toContain('sekret-bearer-value');
    }
  });
});
