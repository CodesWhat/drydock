import { readonly, ref } from 'vue';

export const STAR_REPO_URL = 'https://github.com/CodesWhat/drydock';

// Versioned so a future redesign can re-ask without clobbering other keys.
export const STAR_NUDGE_STORAGE_KEY = 'dd-star-nudge-v1';

const visible = ref(false);

function hasBeenShown(): boolean {
  try {
    return localStorage.getItem(STAR_NUDGE_STORAGE_KEY) !== null;
  } catch {
    // Storage unreadable: fail closed so the card can never repeat.
    return true;
  }
}

function markShown(): boolean {
  try {
    localStorage.setItem(STAR_NUDGE_STORAGE_KEY, '1');
    return true;
  } catch {
    // Storage unwritable: we can't remember it, so don't show it.
    return false;
  }
}

/**
 * One-time "star us on GitHub" card, shown after the first successful update
 * the UI observes. The seen flag is written the moment the card is shown, so
 * it never repeats whether or not it was dismissed. Nothing leaves the browser.
 */
export function useStarNudge() {
  function showAfterUpdateSuccess() {
    if (visible.value || hasBeenShown() || !markShown()) {
      return;
    }
    visible.value = true;
  }

  function dismiss() {
    visible.value = false;
  }

  return { visible: readonly(visible), showAfterUpdateSuccess, dismiss };
}
