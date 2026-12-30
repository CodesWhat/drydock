import { onBeforeUpdate, onUpdated, type Ref } from 'vue';

export function findTopologyNode(root: Element, key: string): HTMLElement | undefined {
  return Array.from(root.querySelectorAll<HTMLElement>('[data-node]')).find(
    (element) => element.dataset.node === key,
  );
}

/**
 * Keep keyboard focus on a `[data-node]` element across a re-render. A browser drops
 * focus when it moves a node, and a live update can move or replace one. When the node
 * is gone, focus goes to the `data-group` node that held it.
 */
export function useKeepNodeFocus(root: Ref<HTMLElement | null>) {
  let held: { element: HTMLElement; node: string; group: string | undefined } | undefined;

  onBeforeUpdate(() => {
    const active = document.activeElement as HTMLElement | null;
    // Vue can start a second patch after the first one has detached the focused node.
    if (active === document.body) return;
    const node = active?.dataset.node;
    held =
      active && node && root.value?.contains(active)
        ? { element: active, node, group: active.dataset.group }
        : undefined;
  });

  onUpdated(() => {
    const previous = held;
    held = undefined;
    if (!previous || document.activeElement !== document.body) return;
    const { element, node, group } = previous;
    // An updated component is mounted, so its root element is there.
    const target = element.isConnected
      ? element
      : (findTopologyNode(root.value!, node) ?? (group && findTopologyNode(root.value!, group)));
    if (target) target.focus({ preventScroll: true });
  });
}
