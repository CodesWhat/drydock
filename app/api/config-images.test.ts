import { createMockResponse } from '../test/helpers.js';
import { patchWatcherImages, readWatcherImages } from './config-images.js';
import { validateOpenApiJsonResponse } from './openapi-contract.js';

const { mockSnapshot, mockWrite, mockAudit } = vi.hoisted(() => ({
  mockSnapshot: vi.fn(),
  mockWrite: vi.fn(),
  mockAudit: vi.fn(),
}));
vi.mock('../configuration/file/editor-images.js', () => ({
  getWatcherImagesSnapshot: mockSnapshot,
  writeWatcherImages: mockWrite,
}));
vi.mock('./audit-events.js', () => ({ recordAuditEvent: mockAudit }));

const PATH_TEMPLATE = '/api/v1/config/editor/watchers/{name}/images';

const outcome = {
  status: 200,
  saved: true,
  applied: true,
  revision: 'r'.repeat(43),
  added: ['ghcr.io/acme/new:1'],
  changed: [{ from: 'nginx:1.25', to: 'nginx:1.26' }],
  removed: ['redis:7'],
  errors: [] as Array<{ message: string }>,
};

function request(overrides: Record<string, unknown> = {}) {
  return { params: { name: 'staging' }, body: { revision: 'x' }, ...overrides } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET image list', () => {
  test('returns the snapshot and audits the read without entries', async () => {
    mockSnapshot.mockResolvedValueOnce({
      watcher: 'staging',
      path: '/config/images.yml',
      available: true,
      writable: true,
      entries: [{ name: 'a', image: 'a:1', labels: { 'dd.display.name': 'private-sentinel' } }],
    });
    const res = createMockResponse();

    await readWatcherImages(request(), res);

    expect(mockSnapshot).toHaveBeenCalledWith('staging');
    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockAudit).toHaveBeenCalledWith({
      action: 'config-read',
      containerName: 'diagnostics',
      status: 'info',
      details: 'Read the image list of file watcher staging',
    });
    expect(JSON.stringify(mockAudit.mock.calls)).not.toContain('private-sentinel');
  });

  test('answers 404 when no file watcher has the name', async () => {
    mockSnapshot.mockResolvedValueOnce(undefined);
    const res = createMockResponse();

    await readWatcherImages(request(), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockAudit).not.toHaveBeenCalled();
    expect(
      validateOpenApiJsonResponse({
        path: PATH_TEMPLATE,
        method: 'get',
        statusCode: '404',
        payload: (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0],
      }),
    ).toEqual({ valid: true, errors: [] });
  });

  test('sanitizes a read failure', async () => {
    mockSnapshot.mockRejectedValueOnce(new Error('private-sentinel'));
    const res = createMockResponse();

    await readWatcherImages(request(), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(JSON.stringify((res.json as ReturnType<typeof vi.fn>).mock.calls)).not.toContain(
      'private-sentinel',
    );
  });
});

describe('PATCH image list', () => {
  test('audits the action, the watcher and the image references that were added, changed and removed', async () => {
    mockWrite.mockResolvedValueOnce({ ...outcome });
    const res = createMockResponse();
    const req = request();

    await patchWatcherImages(req, res);

    expect(mockWrite).toHaveBeenCalledWith('staging', (req as { body: unknown }).body);
    expect(res.status).toHaveBeenCalledWith(200);
    const { status: _status, ...payload } = outcome;
    expect(res.json).toHaveBeenCalledWith(payload);
    expect(mockAudit).toHaveBeenCalledWith({
      action: 'config-written',
      containerName: 'diagnostics',
      status: 'info',
      details:
        'Image list edit for file watcher staging: saved=true, applied=true; ' +
        'added: ghcr.io/acme/new:1; changed: nginx:1.25 -> nginx:1.26; removed: redis:7',
    });
    expect(
      validateOpenApiJsonResponse({
        path: PATH_TEMPLATE,
        method: 'patch',
        statusCode: '200',
        payload: (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0],
      }),
    ).toEqual({ valid: true, errors: [] });
  });

  test('records a refused edit as an error with nothing listed', async () => {
    mockWrite.mockResolvedValueOnce({
      status: 409,
      saved: false,
      applied: false,
      added: [],
      changed: [],
      removed: [],
      errors: [{ message: 'The image list file is read-only' }],
      readOnlyReason: 'read-only-filesystem',
    });
    const res = createMockResponse();

    await patchWatcherImages(request(), res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        details:
          'Image list edit for file watcher staging: saved=false, applied=false; added: none; changed: none; removed: none',
      }),
    );
  });

  test('does not misreport a saved write when the audit fails afterward', async () => {
    mockWrite.mockResolvedValueOnce({ ...outcome, errors: [] });
    mockAudit.mockImplementationOnce(() => {
      throw new Error('private-sentinel');
    });
    const res = createMockResponse();

    await patchWatcherImages(request(), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect((res.json as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({
      saved: true,
      applied: true,
      errors: [{ message: 'The image list outcome could not be audited' }],
    });
    expect(JSON.stringify((res.json as ReturnType<typeof vi.fn>).mock.calls)).not.toContain(
      'private-sentinel',
    );
  });

  test('answers 404 when no file watcher has the name', async () => {
    mockWrite.mockResolvedValueOnce(undefined);
    const res = createMockResponse();

    await patchWatcherImages(request(), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  test('sanitizes a failure', async () => {
    mockWrite.mockRejectedValueOnce(new Error('private-sentinel'));
    const res = createMockResponse();

    await patchWatcherImages(request(), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(JSON.stringify((res.json as ReturnType<typeof vi.fn>).mock.calls)).not.toContain(
      'private-sentinel',
    );
  });

  test.each([
    [
      'anonymous access',
      { kind: 'anonymous', username: 'anonymous' },
      'Anonymous access cannot change the configuration file.',
    ],
    [
      'a session that signed in with a recovery code',
      {
        kind: 'session',
        username: 'scott',
        identity: {
          type: 'local',
          subjectId: 's'.repeat(64),
          providerId: 'basic.default',
          assurance: 'recovery',
          factorVersion: 1,
          issuedAt: 1,
        },
      },
      'A session that signed in with a recovery code cannot change the configuration file.',
    ],
  ])(
    'refuses %s before reading the body, with nothing written or audited',
    async (_label, principal, message) => {
      const res = createMockResponse();
      const req = {
        principal,
        get params(): never {
          throw new Error('the parameters were read');
        },
        get body(): never {
          throw new Error('the body was read');
        },
      };

      await patchWatcherImages(req as never, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect((res.json as ReturnType<typeof vi.fn>).mock.calls[0][0].error).toContain(message);
      expect(mockWrite).not.toHaveBeenCalled();
      expect(mockAudit).not.toHaveBeenCalled();
    },
  );
});
