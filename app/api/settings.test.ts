import { createMockResponse } from '../test/helpers.js';
import { validateOpenApiJsonResponse } from './openapi-contract.js';

const deprecatedPutDeprecation = '@1772236800';
const deprecatedPutSunset = 'Fri, 01 Jan 2027 00:00:00 GMT';

const { mockRouter, mockGetSettings, mockUpdateSettings, mockLogWarn, mockRecordAuditEvent } =
  vi.hoisted(() => ({
    mockRecordAuditEvent: vi.fn(),
    mockRouter: { use: vi.fn(), get: vi.fn(), put: vi.fn(), patch: vi.fn() },
    mockGetSettings: vi.fn(() => ({ internetlessMode: false, updateMode: 'manual' })),
    mockUpdateSettings: vi.fn((settings) => ({
      internetlessMode: false,
      updateMode: 'manual',
      ...settings,
    })),
    mockLogWarn: vi.fn(),
  }));

vi.mock('./audit-events.js', () => ({ recordAuditEvent: mockRecordAuditEvent }));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));

vi.mock('../store/settings', () => ({
  UPDATE_MODES: ['notify', 'manual', 'auto'],
  getSettings: mockGetSettings,
  updateSettings: mockUpdateSettings,
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({ info: vi.fn(), warn: mockLogWarn, debug: vi.fn(), error: vi.fn() })),
  },
}));

import * as settingsRouter from './settings.js';

describe('Settings Router', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('should initialize router with nocache and routes', () => {
    const router = settingsRouter.init();

    expect(router.use).toHaveBeenCalledWith('nocache-middleware');
    expect(router.get).toHaveBeenCalledWith('/', expect.any(Function));
    expect(router.patch).toHaveBeenCalledWith('/', expect.any(Function));
    expect(router.put).toHaveBeenCalledWith('/', expect.any(Function));
  });

  test('should return settings', () => {
    settingsRouter.init();
    const handler = mockRouter.get.mock.calls.find((call) => call[0] === '/')[1];
    const res = createMockResponse();

    handler({}, res);

    expect(mockGetSettings).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      internetlessMode: false,
      updateMode: 'manual',
    });
    const contractValidation = validateOpenApiJsonResponse({
      path: '/api/v1/settings',
      method: 'get',
      statusCode: '200',
      payload: res.json.mock.calls[0][0],
    });
    expect(contractValidation.valid).toBe(true);
    expect(contractValidation.errors).toStrictEqual([]);
  });

  test('should update settings when payload is valid', () => {
    settingsRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/')[1];
    const res = createMockResponse();

    handler(
      {
        body: {
          internetlessMode: true,
        },
      },
      res,
    );

    expect(mockUpdateSettings).toHaveBeenCalledWith({
      internetlessMode: true,
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      internetlessMode: true,
      updateMode: 'manual',
    });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'settings-updated',
      status: 'success',
      containerName: 'settings',
      details: 'fields=internetlessMode',
    });
    const contractValidation = validateOpenApiJsonResponse({
      path: '/api/v1/settings',
      method: 'patch',
      statusCode: '200',
      payload: res.json.mock.calls[0][0],
    });
    expect(contractValidation.valid).toBe(true);
    expect(contractValidation.errors).toStrictEqual([]);
  });

  test('should update the global update mode when payload is valid', () => {
    settingsRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/')[1];
    const res = createMockResponse();

    handler({ body: { updateMode: 'auto' } }, res);

    expect(mockUpdateSettings).toHaveBeenCalledWith({ updateMode: 'auto' });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ internetlessMode: false, updateMode: 'auto' });
  });

  test('should reject an unsupported update mode', () => {
    settingsRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/')[1];
    const res = createMockResponse();

    handler({ body: { updateMode: 'sometimes' } }, res);

    expect(mockUpdateSettings).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('should reject invalid settings payload', () => {
    settingsRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/')[1];
    const res = createMockResponse();

    handler(
      {
        body: {
          internetlessMode: 'yes',
        },
      },
      res,
    );

    expect(mockUpdateSettings).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid request parameters',
      code: 'bad-request',
    });
  });

  test('should reject empty settings payload', () => {
    settingsRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/')[1];
    const res = createMockResponse();

    handler({ body: undefined }, res);

    expect(mockUpdateSettings).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Invalid request parameters',
      code: 'bad-request',
    });
  });

  test('should keep PUT route as a compatibility alias and return deprecation headers', () => {
    settingsRouter.init();
    const handler = mockRouter.put.mock.calls.find((call) => call[0] === '/')[1];
    const res = {
      ...createMockResponse(),
      setHeader: vi.fn(),
    };

    handler(
      {
        body: {
          internetlessMode: true,
        },
      },
      res,
    );

    expect(mockUpdateSettings).toHaveBeenCalledWith({
      internetlessMode: true,
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      internetlessMode: true,
      updateMode: 'manual',
    });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'settings-updated', status: 'success' }),
    );
    expect(res.setHeader).toHaveBeenCalledWith('Deprecation', deprecatedPutDeprecation);
    expect(res.setHeader).toHaveBeenCalledWith('Sunset', deprecatedPutSunset);
    // Pinned to the versioned path. `/api/settings` returns 410 since v1.6.0
    // removed the unversioned alias, so a warning naming it would send the
    // consumer to a dead endpoint.
    expect(mockLogWarn).toHaveBeenCalledWith(
      'PUT /api/v1/settings is deprecated and will be removed in API v2. Use PATCH /api/v1/settings instead.',
    );

    // RFC 9745: Deprecation is the instant the resource BECAME deprecated
    // (past/current), never the same instant as the future Sunset removal
    // date.
    const deprecationEpochMs = Number(deprecatedPutDeprecation.replace('@', '')) * 1000;
    const sunsetEpochMs = Date.parse(deprecatedPutSunset);
    expect(deprecationEpochMs).toBeLessThan(sunsetEpochMs);
  });

  test('should not return deprecation headers on PATCH', () => {
    settingsRouter.init();
    const handler = mockRouter.patch.mock.calls.find((call) => call[0] === '/')[1];
    const res = {
      ...createMockResponse(),
      setHeader: vi.fn(),
    };

    handler(
      {
        body: {
          internetlessMode: true,
        },
      },
      res as any,
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.setHeader).not.toHaveBeenCalledWith('Deprecation', deprecatedPutDeprecation);
    expect(res.setHeader).not.toHaveBeenCalledWith('Sunset', deprecatedPutSunset);
  });
});

describe('Settings Router edge handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function patchHandler() {
    settingsRouter.init();
    return mockRouter.patch.mock.calls.find((call) => call[0] === '/')[1];
  }

  test('strips unknown fields from a settings update', () => {
    const res = createMockResponse();

    patchHandler()({ body: { internetlessMode: true, unexpected: 'x' } }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockUpdateSettings).toHaveBeenCalledWith({ internetlessMode: true });
  });

  test('audits every updated field, comma separated', () => {
    patchHandler()({ body: { internetlessMode: true, updateMode: 'auto' } }, createMockResponse());

    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'settings-updated',
      status: 'success',
      containerName: 'settings',
      details: 'fields=internetlessMode,updateMode',
    });
  });
});
