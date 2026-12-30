import { onMounted, onUnmounted, ref } from 'vue';

export function useHeaderPopover(wrapper: string, width: number, onClose?: () => void) {
  const open = ref(false);
  const style = ref<Record<string, string>>({});
  let trigger: HTMLElement | undefined;

  function close() {
    if (!open.value) return;
    open.value = false;
    onClose?.();
  }

  function toggle(event: MouseEvent) {
    if (open.value) return close();
    trigger = event.currentTarget as HTMLElement;
    const rect = trigger.getBoundingClientRect();
    const top = rect.bottom + 4;
    const right = Math.max(
      8,
      Math.min(window.innerWidth - rect.right, window.innerWidth - width - 8),
    );
    style.value = {
      position: 'fixed',
      top: `${top}px`,
      right: `${right}px`,
      width: `min(${width}px, calc(100vw - 16px))`,
      maxHeight: `calc(100dvh - ${top + 8}px)`,
      overflowY: 'auto',
    };
    open.value = true;
  }

  function outside(event: Event) {
    if (event.target instanceof Element && !event.target.closest(wrapper)) close();
  }

  function handleEscape(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !open.value) return;
    event.preventDefault();
    event.stopPropagation();
    close();
    trigger?.focus();
  }

  onMounted(() => {
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    // Capture phase, so an open panel underneath never sees the same Escape.
    document.addEventListener('keydown', handleEscape, true);
    window.addEventListener('resize', close);
  });
  onUnmounted(() => {
    document.removeEventListener('pointerdown', outside);
    document.removeEventListener('focusin', outside);
    document.removeEventListener('keydown', handleEscape, true);
    window.removeEventListener('resize', close);
  });
  return { open, style, toggle, close };
}
