import type { DirectiveBinding } from 'vue';
import { tooltip } from '@/directives/tooltip';

type Hook = (el: HTMLElement, binding: DirectiveBinding<any>) => void;

const mounted = tooltip.mounted as Hook;
const updated = tooltip.updated as Hook;
const beforeUnmount = tooltip.beforeUnmount as (el: HTMLElement) => void;

function binding(value: unknown): DirectiveBinding<any> {
  return { value } as DirectiveBinding<any>;
}

function createAnchor(): HTMLElement {
  const el = document.createElement('button');
  document.body.appendChild(el);
  return el;
}

function getTip(): HTMLElement | null {
  return document.body.querySelector('.dd-tooltip-popup');
}

interface Box {
  top?: number;
  left?: number;
  width?: number;
  height?: number;
}

function toRect({ top = 0, left = 0, width = 0, height = 0 }: Box): DOMRect {
  return {
    top,
    left,
    width,
    height,
    bottom: top + height,
    right: left + width,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

/** Fake layout: the shared popup measures as `tipBox`, every other element as `anchorBox`. */
function stubLayout(anchorBox: Box, tipBox: Box) {
  return vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    return toRect(this.classList.contains('dd-tooltip-popup') ? tipBox : anchorBox);
  });
}

describe('tooltip directive mutation pins', () => {
  const originalInnerWidth = window.innerWidth;

  beforeEach(() => {
    vi.useFakeTimers();
    window.innerWidth = 1000;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    window.innerWidth = originalInnerWidth;
    vi.useRealTimers();
  });

  describe('positioning', () => {
    it('puts the popup above the anchor, one gap higher than the anchor top minus the popup height', () => {
      stubLayout({ top: 200, left: 300, width: 100, height: 30 }, { width: 60, height: 30 });
      const el = createAnchor();
      mounted(el, binding('Above'));

      el.dispatchEvent(new Event('mouseenter'));

      const tip = getTip()!;
      expect(tip.dataset.placement).toBe('top');
      expect(tip.style.top).toBe('162px');
      // anchor centre (350) minus half the popup width (30)
      expect(tip.style.left).toBe('320px');

      beforeUnmount(el);
    });

    it('flips below the anchor when the popup would cross the top edge, placed one gap under the anchor bottom', () => {
      stubLayout({ top: 20, left: 300, width: 100, height: 30 }, { width: 60, height: 30 });
      const el = createAnchor();
      mounted(el, binding('Below'));

      el.dispatchEvent(new Event('mouseenter'));

      const tip = getTip()!;
      expect(tip.dataset.placement).toBe('bottom');
      expect(tip.style.top).toBe('58px');

      beforeUnmount(el);
    });

    it('keeps the top placement when the popup lands exactly on the viewport padding', () => {
      // 46 - 30 - 8 = 8, which is the padding itself, so it still fits above.
      stubLayout({ top: 46, left: 300, width: 100, height: 30 }, { width: 60, height: 30 });
      const el = createAnchor();
      mounted(el, binding('Edge'));

      el.dispatchEvent(new Event('mouseenter'));

      const tip = getTip()!;
      expect(tip.dataset.placement).toBe('top');
      expect(tip.style.top).toBe('8px');

      beforeUnmount(el);
    });

    it('clamps the left edge to the viewport padding', () => {
      stubLayout({ top: 200, left: 0, width: 20, height: 30 }, { width: 100, height: 30 });
      const el = createAnchor();
      mounted(el, binding('Left clamp'));

      el.dispatchEvent(new Event('mouseenter'));

      expect(getTip()!.style.left).toBe('8px');

      beforeUnmount(el);
    });

    it('clamps the right edge so the popup stays a padding inside the viewport', () => {
      stubLayout({ top: 200, left: 980, width: 20, height: 30 }, { width: 100, height: 30 });
      const el = createAnchor();
      mounted(el, binding('Right clamp'));

      el.dispatchEvent(new Event('mouseenter'));

      // 1000 - 100 - 8
      expect(getTip()!.style.left).toBe('892px');

      beforeUnmount(el);
    });
  });

  describe('content is never parsed as HTML', () => {
    it('renders markup in the tooltip text as inert text', () => {
      const el = createAnchor();
      mounted(el, binding('<img src=x onerror="window.__tooltipPwned = true"><b>bold</b>'));

      el.dispatchEvent(new Event('mouseenter'));

      const tip = getTip()!;
      expect(tip.textContent).toBe('<img src=x onerror="window.__tooltipPwned = true"><b>bold</b>');
      expect(tip.children).toHaveLength(0);
      expect((window as unknown as Record<string, unknown>).__tooltipPwned).toBeUndefined();

      beforeUnmount(el);
    });
  });

  describe('switching anchors', () => {
    it('dismisses the previous anchor tooltip (re-appends the popup) when another anchor takes over', () => {
      const a = createAnchor();
      const b = createAnchor();
      mounted(a, binding('A'));
      mounted(b, binding('B'));

      a.dispatchEvent(new Event('mouseenter'));
      const tip = getTip()!;
      const appendSpy = vi.spyOn(document.body, 'appendChild');

      b.dispatchEvent(new Event('mouseenter'));

      // hideTooltip() detached the popup, so showing for B has to attach it again.
      expect(appendSpy.mock.calls.filter(([node]) => node === tip)).toHaveLength(1);
      expect(tip.textContent).toBe('B');

      beforeUnmount(a);
      beforeUnmount(b);
    });

    it('does not tear the popup down when the same anchor shows again', () => {
      const el = createAnchor();
      mounted(el, binding('Same'));

      el.dispatchEvent(new Event('mouseenter'));
      const tip = getTip()!;
      const appendSpy = vi.spyOn(document.body, 'appendChild');

      el.dispatchEvent(new Event('focus'));

      expect(appendSpy.mock.calls.filter(([node]) => node === tip)).toHaveLength(0);
      expect(tip.classList.contains('dd-tooltip-visible')).toBe(true);

      beforeUnmount(el);
    });

    it('leaves another anchor tooltip alone when a hidden anchor fires hide', () => {
      const a = createAnchor();
      const b = createAnchor();
      mounted(a, binding('A'));
      mounted(b, binding('B'));

      a.dispatchEvent(new Event('mouseenter'));
      expect(getTip()!.textContent).toBe('A');

      b.dispatchEvent(new Event('blur'));
      b.dispatchEvent(new Event('mouseleave'));

      expect(getTip()).not.toBeNull();
      expect(getTip()!.textContent).toBe('A');
      expect(getTip()!.classList.contains('dd-tooltip-visible')).toBe(true);

      beforeUnmount(a);
      beforeUnmount(b);
    });
  });

  describe('show and hide state', () => {
    it('only treats mouseenter as the pointer arriving, not focus', () => {
      const el = createAnchor();
      mounted(el, binding('Keyboard'));

      el.dispatchEvent(new Event('focus'));
      expect(getTip()).not.toBeNull();
      el.dispatchEvent(new Event('blur'));
      expect(getTip()).toBeNull();

      // A text change after a keyboard-only focus must not summon the tooltip.
      updated(el, binding('Changed'));
      expect(getTip()).toBeNull();

      beforeUnmount(el);
    });

    it('does not suppress the native title when the binding text is empty', () => {
      const el = createAnchor();
      el.setAttribute('title', 'Native');
      mounted(el, binding(''));

      el.dispatchEvent(new Event('mouseenter'));

      expect(getTip()).toBeNull();
      expect(el.getAttribute('title')).toBe('Native');

      beforeUnmount(el);
    });

    it('suppresses the native title once a delayed tooltip appears', () => {
      const el = createAnchor();
      mounted(el, binding({ value: 'Later', showDelay: 100 }));
      expect(el.getAttribute('title')).toBe('Later');

      el.dispatchEvent(new Event('mouseenter'));
      vi.advanceTimersByTime(100);

      expect(getTip()!.textContent).toBe('Later');
      expect(el.getAttribute('title')).toBeNull();

      el.dispatchEvent(new Event('mouseleave'));
      expect(el.getAttribute('title')).toBe('Later');

      beforeUnmount(el);
    });

    it('does not rewrite a title it never suppressed when a hide event fires', () => {
      const el = createAnchor();
      el.setAttribute('title', 'Native');
      mounted(el, binding('Tip'));

      el.setAttribute('title', 'Set elsewhere');
      el.dispatchEvent(new Event('blur'));

      expect(el.getAttribute('title')).toBe('Set elsewhere');

      beforeUnmount(el);
    });
  });

  describe('unmounting', () => {
    it('detaches every listener it attached', () => {
      const el = createAnchor();
      mounted(el, binding('Gone'));
      beforeUnmount(el);

      for (const type of ['mouseenter', 'focus']) {
        el.dispatchEvent(new Event(type));
        expect(getTip()).toBeNull();
      }

      // Hide-side listeners cannot be told apart by behaviour once unbound, so check the removals.
      const hideEl = createAnchor();
      mounted(hideEl, binding('Hide'));
      const removeSpy = vi.spyOn(hideEl, 'removeEventListener');
      beforeUnmount(hideEl);
      expect(removeSpy.mock.calls.map(([type]) => type).sort()).toEqual([
        'blur',
        'focus',
        'mousedown',
        'mouseenter',
        'mouseleave',
      ]);
    });

    it('puts back the original title that was on the element when it was bound', () => {
      const el = createAnchor();
      el.setAttribute('title', 'Native');
      mounted(el, binding('Tip'));

      el.setAttribute('title', 'Mangled meanwhile');
      beforeUnmount(el);

      expect(el.getAttribute('title')).toBe('Native');
    });

    it('does not touch the title when the title APIs disagree about whether one existed', () => {
      const el = createAnchor();
      const proto = HTMLElement.prototype;
      vi.spyOn(el, 'hasAttribute').mockImplementation((name) =>
        name === 'title' ? true : proto.hasAttribute.call(el, name),
      );
      vi.spyOn(el, 'getAttribute').mockImplementation((name) =>
        name === 'title' ? null : proto.getAttribute.call(el, name),
      );
      mounted(el, binding('Odd'));

      const setSpy = vi.spyOn(el, 'setAttribute');
      const removeSpy = vi.spyOn(el, 'removeAttribute');
      beforeUnmount(el);

      expect(setSpy.mock.calls.filter(([name]) => name === 'title')).toEqual([]);
      expect(removeSpy.mock.calls.filter(([name]) => name === 'title')).toEqual([]);
    });
  });

  describe('updates', () => {
    it('keeps the live title in sync after an update while the tooltip is showing', () => {
      const el = createAnchor();
      mounted(el, binding('One'));
      el.dispatchEvent(new Event('mouseenter'));
      expect(el.getAttribute('title')).toBeNull();

      updated(el, binding('Two'));
      expect(getTip()!.textContent).toBe('Two');

      el.dispatchEvent(new Event('mouseleave'));
      expect(el.getAttribute('title')).toBe('Two');

      beforeUnmount(el);
    });

    it('goes back to the element own title when the binding empties while the tooltip is up', () => {
      const el = createAnchor();
      el.setAttribute('title', 'Native');
      mounted(el, binding('Tip'));

      el.dispatchEvent(new Event('mouseenter'));
      expect(el.getAttribute('title')).toBeNull();

      updated(el, binding(''));

      expect(getTip()).toBeNull();
      expect(el.getAttribute('title')).toBe('Native');

      beforeUnmount(el);
    });

    it('retexts a tooltip shown by keyboard focus when the binding changes', () => {
      const el = createAnchor();
      mounted(el, binding('Focus one'));
      el.dispatchEvent(new Event('focus'));
      const tip = getTip()!;

      updated(el, binding('Focus two'));

      expect(tip.textContent).toBe('Focus two');

      beforeUnmount(el);
    });

    it('re-measures the popup against the anchor when the text of a focused tooltip changes', () => {
      stubLayout({ top: 200, left: 300, width: 100, height: 30 }, { width: 60, height: 30 });
      const el = createAnchor();
      mounted(el, binding('Focus one'));
      el.dispatchEvent(new Event('focus'));
      expect(getTip()!.style.top).toBe('162px');

      stubLayout({ top: 200, left: 300, width: 100, height: 30 }, { width: 60, height: 50 });
      updated(el, binding('Focus two'));

      expect(getTip()!.style.top).toBe('142px');

      beforeUnmount(el);
    });

    it('keeps the native title suppressed when a click-hidden tooltip is re-shown by an update', () => {
      const el = createAnchor();
      mounted(el, binding('Copy'));
      el.dispatchEvent(new Event('mouseenter'));
      el.dispatchEvent(new Event('mousedown'));
      expect(el.getAttribute('title')).toBe('Copy');

      updated(el, binding('Copied'));

      expect(getTip()!.textContent).toBe('Copied');
      expect(el.getAttribute('title')).toBeNull();

      el.dispatchEvent(new Event('mouseleave'));
      expect(el.getAttribute('title')).toBe('Copied');

      beforeUnmount(el);
    });

    it('does not adopt the missing title of a hovered anchor as its own title', () => {
      const el = createAnchor();
      mounted(el, binding('A'));
      el.dispatchEvent(new Event('mouseenter'));
      expect(el.getAttribute('title')).toBeNull();

      // The title was suppressed, not removed by the component, so an update must not adopt null.
      updated(el, binding('B'));
      el.dispatchEvent(new Event('mouseleave'));

      expect(el.getAttribute('title')).toBe('B');

      beforeUnmount(el);
    });
  });
});
