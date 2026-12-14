import {
  getPreviewUpdateKind,
  normalizeComposeEnvTagPreview,
  normalizePreviewPayload,
  PreviewRequestError,
  previewContainer,
} from '@/services/preview';

describe('preview service', () => {
  it.each([
    [{ kind: 'tag', remoteValue: '2.0' }, 'tag'],
    ['digest', 'digest'],
    [undefined, undefined],
    [null, null],
    [{ kind: '' }, { kind: '' }],
    [{ legacy: 'value' }, { legacy: 'value' }],
    [[], []],
  ])('preserves the preview update-kind display fallback for %j', (input, expected) => {
    expect(getPreviewUpdateKind(input)).toEqual(expected);
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('calls POST /api/containers/:id/preview', async () => {
    const mockResponse = { currentImage: 'nginx:1.0', newImage: 'nginx:1.1' };
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockResponse),
    });

    const result = await previewContainer('abc-123');

    expect(global.fetch).toHaveBeenCalledWith('/api/v1/containers/abc-123/preview', {
      method: 'POST',
      credentials: 'include',
    });
    expect(result).toEqual(mockResponse);
  });

  it('preserves typed actionable preview failures from the API', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: () =>
        Promise.resolve({
          code: 'registry-auth-failed',
          message: 'Authentication failed for ghcr.io: 401 Unauthorized',
          details: { registry: 'ghcr.io' },
          action: { code: 'open-registry-settings', href: '/registries' },
        }),
    });

    const failure = await previewContainer('bad-id').catch((error) => error);

    expect(failure).toBeInstanceOf(PreviewRequestError);
    expect(failure).toMatchObject({
      code: 'registry-auth-failed',
      message: 'Authentication failed for ghcr.io: 401 Unauthorized',
      status: 401,
      details: { registry: 'ghcr.io' },
      action: { code: 'open-registry-settings', href: '/registries' },
    });
  });

  it('normalizes the legacy label-only action from an older server to a stable action code', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: () =>
        Promise.resolve({
          code: 'registry-auth-failed',
          message: 'Authentication failed',
          action: { label: 'Open registry settings', href: '/registries' },
        }),
    });

    const failure = await previewContainer('bad-id').catch((error) => error);

    expect(failure.action).toEqual({
      code: 'open-registry-settings',
      href: '/registries',
    });
  });

  it('normalizes a legacy trigger action to the trigger-settings code', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      json: () =>
        Promise.resolve({
          code: 'trigger-config-invalid',
          message: 'Trigger configuration is incomplete',
          action: { label: 'Open trigger settings', href: '/triggers' },
        }),
    });

    const failure = await previewContainer('bad-id').catch((error) => error);

    expect(failure.action).toEqual({
      code: 'open-trigger-settings',
      href: '/triggers',
    });
  });

  it('returns a typed fallback when an older server sends no preview error body', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      json: () => Promise.reject(new Error('not json')),
    });

    const failure = await previewContainer('bad-id').catch((error) => error);

    expect(failure).toMatchObject({
      code: 'preview-http-error',
      message: 'Failed to generate update preview (HTTP 502): Bad Gateway',
      status: 502,
    });
  });

  it.each([
    [{ label: 42, href: '/registries' }, 'Bad Gateway'],
    [{ label: 'Unsafe link', href: 'https://attacker.example' }, ''],
  ])(
    'drops malformed preview actions and handles optional status text',
    async (action, statusText) => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        statusText,
        json: () =>
          Promise.resolve({
            code: ' ',
            message: ' ',
            details: [],
            action,
          }),
      });

      const failure = await previewContainer('bad-id').catch((error) => error);

      expect(failure).toMatchObject({
        code: 'preview-http-error',
        message: `Failed to generate update preview (HTTP 502)${statusText ? `: ${statusText}` : ''}`,
        status: 502,
        details: undefined,
        action: undefined,
      });
    },
  );

  it('normalizes compose preview fields while preserving generic preview fields', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          containerName: 'web',
          currentImage: 'nginx:1.0',
          newImage: 'nginx:1.1',
          composeFiles: '/opt/stack/compose.yml,/opt/stack/compose.override.yml',
          composeService: 'web',
          composeWillWrite: false,
          composePatchPreview: '@@ -1,3 +1,3 @@',
        }),
    });

    const result = await previewContainer('compose-123');

    expect(result).toMatchObject({
      containerName: 'web',
      currentImage: 'nginx:1.0',
      newImage: 'nginx:1.1',
      compose: {
        files: ['/opt/stack/compose.yml', '/opt/stack/compose.override.yml'],
        service: 'web',
        willWrite: false,
        patch: '@@ -1,3 +1,3 @@',
      },
    });
  });

  it('deduplicates compose files collected from compose context variants', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          compose: {
            files: ['__dedupe_probe__/a.yml', '__dedupe_probe__/b.yml'],
            composeFiles: ['__dedupe_probe__/a.yml'],
          },
          composePreview: {
            paths: ['__dedupe_probe__/b.yml', '__dedupe_probe__/c.yml'],
          },
          composeContext: {
            file: '__dedupe_probe__/c.yml',
          },
          composeFiles: '__dedupe_probe__/a.yml,__dedupe_probe__/d.yml',
          composePaths: '__dedupe_probe__/d.yml',
          compose_file: '__dedupe_probe__/e.yml',
        }),
    });

    const result = await previewContainer('compose-dedupe');

    expect(result.compose?.files).toEqual([
      '__dedupe_probe__/a.yml',
      '__dedupe_probe__/b.yml',
      '__dedupe_probe__/c.yml',
      '__dedupe_probe__/d.yml',
      '__dedupe_probe__/e.yml',
    ]);
  });

  it('normalizes patch arrays and infers willWrite from dryRun when explicit write flags are absent', () => {
    const result = normalizePreviewPayload({
      compose: {
        files: [' /opt/stack/compose.yml ', '', 42],
        patch: ['@@ -1,3 +1,3 @@  ', '   ', '+ image: nginx:1.1', null],
      },
      composePreview: {
        composeFiles: '["/opt/stack/compose.yml", "/opt/stack/compose.override.yml"]',
      },
      dryRun: true,
    });

    expect(result.compose).toEqual({
      files: ['/opt/stack/compose.yml', '/opt/stack/compose.override.yml'],
      patch: '@@ -1,3 +1,3 @@\n+ image: nginx:1.1',
      willWrite: false,
    });
  });

  it('infers compose.willWrite=true when dryRun is false and compose metadata exists', () => {
    const result = normalizePreviewPayload({
      composePreview: {
        service: 'api',
      },
      dryRun: false,
    });

    expect(result.compose).toEqual({
      files: [],
      service: 'api',
      willWrite: true,
    });
  });

  it('returns an empty payload when preview payload is invalid', () => {
    expect(normalizePreviewPayload(null)).toEqual({});
    expect(normalizePreviewPayload('invalid')).toEqual({});
    expect(normalizePreviewPayload(['invalid'])).toEqual({});
  });

  it('treats blank compose string fields as empty and omits compose when no details remain', () => {
    const result = normalizePreviewPayload({
      composeFiles: '   ',
      composePaths: '\n  ',
    });

    expect(result).toEqual({
      composeFiles: '   ',
      composePaths: '\n  ',
    });
    expect(result.compose).toBeUndefined();
  });

  it('omits malformed empty compose objects instead of inferring compose details', () => {
    const result = normalizePreviewPayload({
      compose: {},
      composePreview: {},
      composeContext: {},
      dryRun: false,
    });

    expect(result.compose).toBeUndefined();
    expect(result).toEqual({
      composePreview: {},
      composeContext: {},
      dryRun: false,
    });
  });

  it('falls back from blank service values, keeps writable file details, and tolerates non-array parse results', () => {
    const parseSpy = vi.spyOn(JSON, 'parse').mockReturnValueOnce({ unexpected: true });

    const result = normalizePreviewPayload({
      composeFiles: '["/opt/stack/compose.yml"]',
      compose: {
        service: '   ',
      },
      composeService: 'api',
      composeWritableFile: '/opt/stack/compose.yml',
      composePatch: '',
    });

    expect(result.compose).toEqual({
      files: ['["/opt/stack/compose.yml"]'],
      service: 'api',
      writableFile: '/opt/stack/compose.yml',
    });

    parseSpy.mockRestore();
  });

  describe('compose.envTag', () => {
    const okEnvTag = {
      ok: true,
      envFile: '/stack/.env',
      variable: 'TAG',
      currentValue: '1.0.0',
      nextValue: '1.1.0',
      services: ['app', ' migrate ', 7],
      summary: 'TAG: 1.0.0 -> 1.1.0 in /stack/.env',
    };

    it('keeps the summary and the affected services of a resolved env-file change', () => {
      const result = normalizePreviewPayload({
        compose: { files: ['/stack/compose.yml'], service: 'app', envTag: okEnvTag },
      });

      expect(result.compose?.envTag).toEqual({
        ok: true,
        summary: 'TAG: 1.0.0 -> 1.1.0 in /stack/.env',
        variable: 'TAG',
        envFile: '/stack/.env',
        currentValue: '1.0.0',
        nextValue: '1.1.0',
        services: ['app', 'migrate'],
      });
    });

    it('accepts a resolved change that lists no services', () => {
      const { services: _services, ...withoutServices } = okEnvTag;

      expect(normalizeComposeEnvTagPreview(withoutServices)).toMatchObject({
        ok: true,
        services: [],
      });
    });

    it('keeps the refusal code and reason', () => {
      const result = normalizePreviewPayload({
        compose: {
          envTag: { ok: false, code: 'env-file-outside-stack', reason: 'The env file is outside.' },
        },
      });

      expect(result.compose).toEqual({
        files: [],
        envTag: { ok: false, code: 'env-file-outside-stack', reason: 'The env file is outside.' },
      });
    });

    it.each([
      ['not an object', 'nope'],
      ['an array', []],
      ['neither ok nor refused', { code: 'x', reason: 'y' }],
      ['a resolved change missing its summary', { ...okEnvTag, summary: undefined }],
      ['a resolved change missing its variable', { ...okEnvTag, variable: '' }],
      ['a resolved change missing its file', { ...okEnvTag, envFile: undefined }],
      ['a resolved change missing its current value', { ...okEnvTag, currentValue: 1 }],
      ['a resolved change missing its next value', { ...okEnvTag, nextValue: ' ' }],
      ['a refusal without a code', { ok: false, reason: 'because' }],
      ['a refusal without a reason', { ok: false, code: 'x' }],
    ])('drops %s', (_name, envTag) => {
      expect(normalizeComposeEnvTagPreview(envTag)).toBeUndefined();
      expect(normalizePreviewPayload({ compose: { envTag } }).compose).toBeUndefined();
    });
  });

  it('drops empty patch arrays from compose preview metadata', () => {
    const result = normalizePreviewPayload({
      compose: {
        patch: ['   ', '', '\t'],
      },
    });

    expect(result.compose).toBeUndefined();
  });
});
