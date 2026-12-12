import { normalizePreviewPayload, PreviewRequestError, previewContainer } from '@/services/preview';

function failingResponse(body: unknown) {
  return {
    ok: false,
    status: 400,
    statusText: 'Bad Request',
    json: () => Promise.resolve(body),
  };
}

describe('preview service mutant guards', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('names the preview error class', () => {
    const error = new PreviewRequestError({ code: 'x', message: 'm', status: 400 });
    expect(error.name).toBe('PreviewRequestError');
    expect(error.message).toBe('m');
  });

  it('drops non-object details and non-object action values from the error body', async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(
        failingResponse({ code: 'c', message: 'm', details: 'oops', action: 'oops' }),
      );

    const failure = await previewContainer('id').catch((error) => error);

    expect(failure.details).toBeUndefined();
    expect(failure.action).toBeUndefined();
  });

  it('drops numeric details from the error body', async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(failingResponse({ code: 'c', message: 'm', details: 5 }));

    const failure = await previewContainer('id').catch((error) => error);

    expect(failure.details).toBeUndefined();
  });

  it.each([
    ['no code and no label', { href: '/registries' }],
    ['no code and a whitespace-only label', { label: '   ', href: '/registries' }],
    ['a code that does not match the href', { code: 'open-trigger-settings', href: '/registries' }],
    ['an unknown code on a trigger href', { code: 'bogus', href: '/triggers' }],
  ])('drops an action with %s', async (_name, action) => {
    global.fetch = vi.fn().mockResolvedValue(failingResponse({ code: 'c', message: 'm', action }));

    const failure = await previewContainer('id').catch((error) => error);

    expect(failure.action).toBeUndefined();
  });

  it('keeps a label-only action whose label has surrounding whitespace', async () => {
    global.fetch = vi.fn().mockResolvedValue(
      failingResponse({
        code: 'c',
        message: 'm',
        action: { label: '  Open  ', href: '/triggers' },
      }),
    );

    const failure = await previewContainer('id').catch((error) => error);

    expect(failure.action).toEqual({ code: 'open-trigger-settings', href: '/triggers' });
  });

  it('trims a JSON array string before parsing it', () => {
    const result = normalizePreviewPayload({ composeFiles: '  ["/a.yml", "/b.yml"]  ' });
    expect(result.compose?.files).toEqual(['/a.yml', '/b.yml']);
  });

  it('splits comma strings, trimming entries and dropping empty ones', () => {
    const result = normalizePreviewPayload({ composeFiles: 'a.yml, b.yml,, ,c.yml,' });
    expect(result.compose?.files).toEqual(['a.yml', 'b.yml', 'c.yml']);
  });

  it('splits newline separated strings', () => {
    const result = normalizePreviewPayload({ composeFiles: 'a.yml\n\nb.yml\n' });
    expect(result.compose?.files).toEqual(['a.yml', 'b.yml']);
  });

  it('treats a whitespace-only patch string as no patch', () => {
    const result = normalizePreviewPayload({ composePatch: '  \n ' });
    expect(result.compose).toBeUndefined();
  });

  it('keeps an explicit willWrite over the dryRun inference', () => {
    const result = normalizePreviewPayload({
      composeService: 'web',
      composeWillWrite: true,
      dryRun: true,
    });
    expect(result.compose?.willWrite).toBe(true);
  });

  it('does not infer willWrite when only dryRun is present', () => {
    const result = normalizePreviewPayload({ dryRun: false });
    expect(result.compose).toBeUndefined();
    expect('compose' in result).toBe(false);
  });

  it('does not infer willWrite from a non-boolean dryRun', () => {
    const result = normalizePreviewPayload({ composeService: 'web', dryRun: 'yes' });
    expect(result.compose).toStrictEqual({ files: [], service: 'web' });
  });

  it('keeps compose when only an explicit willWrite is present', () => {
    const result = normalizePreviewPayload({ composeWillWrite: false });
    expect(result.compose).toStrictEqual({ files: [], willWrite: false });
  });

  it('omits willWrite and other optional keys when they are unknown', () => {
    const result = normalizePreviewPayload({ composeFiles: 'a.yml' });
    expect(result.compose).toStrictEqual({ files: ['a.yml'] });
  });

  it('removes a raw compose key when nothing normalizes from it', () => {
    const result = normalizePreviewPayload({ compose: 'raw', other: 1 });
    expect('compose' in result).toBe(false);
    expect(result).toStrictEqual({ other: 1 });
  });
});
