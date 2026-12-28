import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { type Build, BuildApiError, type RebuildRequest, rebuildBuild } from '../services/builds';
import { errorMessage } from '../utils/error';
import { useConfirmDialog } from './useConfirmDialog';

const NEEDS_VALUES = new Set([
  'image-build-args-required',
  'image-build-secrets-required',
  'image-build-git-auth-required',
]);

interface RebuildHooks {
  started: (build: Build) => void;
  /** Some values were never stored, so the user has to type them again. */
  needsValues: (id: string) => void;
}

/** Rebuild from the stored source, asking before a tag moves. */
export function useRebuild(hooks: RebuildHooks) {
  const { t } = useI18n();
  const confirm = useConfirmDialog();
  const busy = ref(false);
  const error = ref('');

  function askToReplace(id: string, request: RebuildRequest, failure: BuildApiError, tag: string) {
    const users = (failure.details.containers ?? []) as { name: string }[];
    confirm.require({
      header: t('buildsView.detail.replaceTitle', { tag }),
      message: users.length
        ? t('buildsView.detail.replaceBody', { names: users.map((user) => user.name).join(', ') })
        : t('buildsView.detail.replaceNone'),
      severity: 'warn',
      acceptLabel: t('buildsView.detail.replace'),
      rejectLabel: t('common.cancel'),
      accept: () =>
        rebuild(id, tag, { ...request, replace: { imageId: failure.details.imageId as string } }),
    });
  }

  async function rebuild(id: string, tag: string, request: RebuildRequest = {}) {
    busy.value = true;
    error.value = '';
    try {
      hooks.started(await rebuildBuild(id, request));
    } catch (failure: unknown) {
      const code = failure instanceof BuildApiError ? failure.code : '';
      if (code === 'image-tag-exists') {
        askToReplace(id, request, failure as BuildApiError, tag);
      } else if (NEEDS_VALUES.has(code)) {
        hooks.needsValues(id);
      } else {
        error.value = errorMessage(failure);
      }
    } finally {
      busy.value = false;
    }
  }

  return { rebuild, busy, error };
}
