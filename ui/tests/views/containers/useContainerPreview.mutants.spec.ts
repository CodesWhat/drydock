import { ref } from 'vue';
import { useContainerPreview } from '@/views/containers/useContainerPreview';

const { previewContainer, toastError } = vi.hoisted(() => ({
  previewContainer: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/services/preview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/preview')>()),
  previewContainer,
}));
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ error: toastError }) }));

const FAILED_DETAIL = 'containerComponents.preview.toasts.failedDetail';
const FAILED_TITLE = 'containerComponents.preview.toasts.failedTitle';

function setup(initial: string | undefined) {
  const selected = ref<string | undefined>(initial);
  return { selected, preview: useContainerPreview({ selectedContainerId: selected }) };
}

function composeFor(compose: unknown) {
  previewContainer.mockResolvedValue({ compose });
  const ctx = setup('c1');
  return ctx.preview.runContainerPreview().then(() => ctx.preview.detailComposePreview.value);
}

describe('useContainerPreview mutant killers', () => {
  beforeEach(() => {
    previewContainer.mockReset();
    toastError.mockReset();
  });

  describe('compose preview normalization', () => {
    it('returns null when compose is null, undefined or a primitive', async () => {
      expect(await composeFor(null)).toBeNull();
      expect(await composeFor(undefined)).toBeNull();
      expect(await composeFor('compose.yml')).toBeNull();
    });

    it('drops non-string and blank file entries and trims the rest', async () => {
      expect(await composeFor({ files: [1, ' a.yml ', null, '   ', 'b.yml'] })).toStrictEqual({
        files: ['a.yml', 'b.yml'],
      });
    });

    it.each([
      ['files', { files: ['a.yml'] }, { files: ['a.yml'] }],
      ['service', { service: ' web ' }, { files: [], service: 'web' }],
      ['writableFile', { writableFile: ' x.yml ' }, { files: [], writableFile: 'x.yml' }],
      ['patch', { patch: '@@ diff' }, { files: [], patch: '@@ diff' }],
      ['willWrite', { willWrite: false }, { files: [], willWrite: false }],
    ])('is not null when only %s is present', async (_name, compose, expected) => {
      expect(await composeFor(compose)).toStrictEqual(expected);
    });

    it('is not null when only a resolved env-file change is present', async () => {
      const envTag = {
        ok: true,
        summary: 'TAG: 1.0.0 -> 1.1.0 in /stack/.env',
        variable: 'TAG',
        envFile: '/stack/.env',
        currentValue: '1.0.0',
        nextValue: '1.1.0',
        services: ['app'],
      };
      expect(await composeFor({ envTag })).toStrictEqual({ files: [], envTag });
    });

    it('is not null when only an env-file refusal is present, and drops a malformed one', async () => {
      const envTag = { ok: false, code: 'variable-not-in-env-file', reason: 'TAG is missing' };
      expect(await composeFor({ envTag })).toStrictEqual({ files: [], envTag });
      expect(await composeFor({ envTag: { ok: false } })).toBeNull();
    });

    it('is null when every field is empty or the wrong type', async () => {
      expect(
        await composeFor({
          files: 'a.yml',
          service: '  ',
          writableFile: 3,
          patch: '  ',
          willWrite: 'yes',
        }),
      ).toBeNull();
    });

    it('omits a non-boolean willWrite and keeps the other fields', async () => {
      expect(await composeFor({ files: ['a.yml'], willWrite: 'yes' })).toStrictEqual({
        files: ['a.yml'],
      });
    });

    it('omits willWrite when it is absent', async () => {
      const result = await composeFor({ service: 'web' });
      expect(result).not.toBeNull();
      expect('willWrite' in (result as object)).toBe(false);
    });
  });

  describe('error handling', () => {
    it('shows the localized fallback for a rejection that carries no message', async () => {
      previewContainer.mockRejectedValue({});
      const { preview } = setup('c1');
      await preview.runContainerPreview();
      expect(preview.previewError.value).toBe(FAILED_DETAIL);
    });

    it.each([null, undefined, 'boom'])('survives a %s rejection', async (reason) => {
      previewContainer.mockRejectedValue(reason);
      const { preview } = setup('c1');
      await expect(preview.runContainerPreview()).resolves.toBeUndefined();
      expect(preview.previewError.value).toBe(reason ?? FAILED_DETAIL);
      expect(preview.previewErrorAction.value).toBeNull();
    });

    it('raises a toast with the localized title and the message', async () => {
      previewContainer.mockRejectedValue(new Error('nope'));
      const { preview } = setup('c1');
      await preview.runContainerPreview();
      expect(toastError).toHaveBeenCalledWith(FAILED_TITLE, 'nope');
    });
  });

  describe('request generations', () => {
    it('ignores a response from before resetPreview even after a new request starts', async () => {
      const first = Promise.withResolvers<unknown>();
      const second = Promise.withResolvers<unknown>();
      previewContainer.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const { preview } = setup('c1');

      const run1 = preview.runContainerPreview();
      preview.resetPreview();
      const run2 = preview.runContainerPreview();
      expect(previewContainer).toHaveBeenCalledTimes(2);

      first.resolve({ stale: true });
      await run1;
      expect(preview.detailPreview.value).toBeNull();
      expect(preview.previewLoading.value).toBe(true);

      second.resolve({ fresh: true });
      await run2;
      expect(preview.detailPreview.value).toEqual({ fresh: true });
      expect(preview.previewLoading.value).toBe(false);
    });

    it('does not start a second request for the same container while loading', async () => {
      const pending = Promise.withResolvers<unknown>();
      previewContainer.mockReturnValue(pending.promise);
      const { preview } = setup('c1');

      const run1 = preview.runContainerPreview();
      await preview.runContainerPreview();
      expect(previewContainer).toHaveBeenCalledTimes(1);

      pending.resolve({});
      await run1;
    });

    it('does nothing without a selected container', async () => {
      const { preview } = setup(undefined);
      await preview.runContainerPreview();
      expect(previewContainer).not.toHaveBeenCalled();
    });

    it('lets a stale completion leave the newer request guarded by its own container id', async () => {
      const first = Promise.withResolvers<unknown>();
      const second = Promise.withResolvers<unknown>();
      const third = Promise.withResolvers<unknown>();
      previewContainer
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
        .mockReturnValueOnce(third.promise);
      const { selected, preview } = setup('c1');

      const run1 = preview.runContainerPreview();
      selected.value = 'c2';
      const run2 = preview.runContainerPreview();
      expect(previewContainer).toHaveBeenCalledTimes(2);

      first.resolve({ stale: true });
      await run1;
      expect(preview.previewLoading.value).toBe(true);

      selected.value = 'c3';
      const run3 = preview.runContainerPreview();
      expect(previewContainer).toHaveBeenCalledTimes(3);

      first.resolve({});
      second.resolve({});
      third.resolve({});
      await Promise.all([run2, run3]);
    });
  });
});
