import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import AppIconButton from '@/components/AppIconButton.vue';
import DetailPanel from '@/components/DetailPanel.vue';

const mountedWrappers: Array<ReturnType<typeof mount>> = [];

function factory(props: Record<string, any> = {}, slots: Record<string, any> = {}) {
  const wrapper = mount(DetailPanel, {
    props: { open: true, isMobile: false, ...props },
    slots,
    // Attached to the document so focus-trap assertions against
    // document.activeElement behave the way they do in a real browser —
    // jsdom only tracks activeElement for connected elements.
    attachTo: document.body,
    global: {
      stubs: { AppIcon: { template: '<span class="app-icon-stub" />', props: ['name', 'size'] } },
    },
  });
  mountedWrappers.push(wrapper);
  return wrapper;
}

describe('DetailPanel', () => {
  afterEach(() => {
    while (mountedWrappers.length) {
      mountedWrappers.pop()?.unmount();
    }
  });

  describe('visibility', () => {
    it('renders panel when open is true', () => {
      const w = factory({ open: true });
      expect(w.find('aside').exists()).toBe(true);
    });

    it('does not render panel when open is false', () => {
      const w = factory({ open: false });
      expect(w.find('aside').exists()).toBe(false);
    });
  });

  describe('mobile overlay', () => {
    it('shows overlay backdrop when open and mobile', () => {
      const w = factory({ open: true, isMobile: true });
      const overlay = w.find('.fixed.inset-0');
      expect(overlay.exists()).toBe(true);
    });

    it('does not show overlay when not mobile', () => {
      const w = factory({ open: true, isMobile: false });
      expect(w.find('.fixed.inset-0.bg-black\\/50').exists()).toBe(false);
    });

    it('emits update:open false when overlay is clicked', async () => {
      const w = factory({ open: true, isMobile: true });
      await w.find('.fixed.inset-0').trigger('click');
      expect(w.emitted('update:open')?.[0]).toEqual([false]);
    });

    it('uses fixed positioning on mobile', () => {
      const w = factory({ open: true, isMobile: true });
      expect(w.find('aside').classes()).toContain('fixed');
    });

    it('uses sticky positioning on desktop', () => {
      const w = factory({ open: true, isMobile: false });
      expect(w.find('aside').classes()).toContain('sticky');
    });

    it('uses the logical end-0 offset on mobile (RTL-safe) instead of right-0', () => {
      const w = factory({ open: true, isMobile: true });
      const classes = w.find('aside').classes();
      expect(classes).toContain('end-0');
      expect(classes).not.toContain('right-0');
    });

    it('allows the mobile toolbar and its leading controls to wrap without widening the panel', () => {
      const w = factory({ open: true, isMobile: true });
      const toolbar = w.get('[data-test="detail-panel-toolbar"]');
      const leading = w.get('[data-test="detail-panel-toolbar-leading"]');

      expect(toolbar.classes()).toContain('flex-wrap');
      expect(leading.classes()).toContain('flex-wrap');
      expect(leading.classes()).toContain('min-w-0');
      expect(leading.classes()).toContain('flex-1');
    });
  });

  describe('close button', () => {
    it('labels the close control and keeps its 44px touch target', () => {
      const w = factory({ isMobile: true });
      const closeButton = w
        .findAll('button')
        .find((button) => button.attributes('aria-label') === 'Close details panel');

      expect(closeButton?.text()).toBe('Close');
      expect(closeButton?.classes()).toContain('min-h-11');
    });

    it('emits update:open false when close button is clicked', async () => {
      const w = factory();
      const closeBtn = w
        .findAll('button')
        .find((b) => b.attributes('aria-label') === 'Close details panel');
      expect(closeBtn).toBeDefined();
      await closeBtn?.trigger('click');
      expect(w.emitted('update:open')?.[0]).toEqual([false]);
    });

    it('emits update:open false when Escape is pressed while open', async () => {
      const w = factory({ open: true });
      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      expect(w.emitted('update:open')?.[0]).toEqual([false]);
    });

    it('does not emit close on Escape when panel is already closed', async () => {
      const w = factory({ open: false });
      globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      expect(w.emitted('update:open')).toBeUndefined();
    });
  });

  describe('accessibility', () => {
    it('renders desktop panel with dialog role', () => {
      const w = factory({ open: true, isMobile: false });
      const panel = w.find('aside');
      expect(panel.attributes('role')).toBe('dialog');
      expect(panel.attributes('aria-modal')).toBeUndefined();
      expect(panel.attributes('aria-label')).toBeTruthy();
    });

    it('renders mobile panel with aria-modal=true', () => {
      const w = factory({ open: true, isMobile: true });
      const panel = w.find('aside');
      expect(panel.attributes('role')).toBe('dialog');
      expect(panel.attributes('aria-modal')).toBe('true');
    });

    it('adds aria-label to the close button', () => {
      const w = factory();
      const closeBtn = w
        .findAll('button')
        .find((b) => b.attributes('aria-label') === 'Close details panel');
      expect(closeBtn).toBeDefined();
    });

    it('carries tabindex="-1" so the panel can receive programmatic focus', () => {
      const w = factory();
      expect(w.find('aside').attributes('tabindex')).toBe('-1');
    });
  });

  describe('focus management', () => {
    it('moves focus to the panel when opened on mobile (modal)', async () => {
      const w = factory({ open: true, isMobile: true });
      await nextTick();
      expect(document.activeElement).toBe(w.find('aside').element);
    });

    it('restores focus to the previously focused element when the mobile panel closes', async () => {
      const trigger = document.createElement('button');
      document.body.appendChild(trigger);
      trigger.focus();
      expect(document.activeElement).toBe(trigger);

      const w = factory({ open: true, isMobile: true });
      await nextTick();
      expect(document.activeElement).toBe(w.find('aside').element);

      await w.setProps({ open: false });
      await nextTick();
      expect(document.activeElement).toBe(trigger);

      trigger.remove();
    });

    it('does not move focus when opened on desktop (non-modal sidebar)', async () => {
      const trigger = document.createElement('button');
      document.body.appendChild(trigger);
      trigger.focus();
      expect(document.activeElement).toBe(trigger);

      const w = factory({ open: true, isMobile: false });
      await nextTick();

      expect(document.activeElement).toBe(trigger);
      expect(document.activeElement).not.toBe(w.find('aside').element);

      trigger.remove();
    });

    it('does not steal focus back when switching between rows on desktop', async () => {
      const w = factory({ open: true, isMobile: false });
      await nextTick();

      const otherRow = document.createElement('button');
      document.body.appendChild(otherRow);
      otherRow.focus();
      expect(document.activeElement).toBe(otherRow);

      // Re-opening (e.g. selecting a different row) must not pull focus
      // back into the desktop panel — it stays non-modal.
      await w.setProps({ open: false });
      await w.setProps({ open: true });
      await nextTick();

      expect(document.activeElement).toBe(otherRow);

      otherRow.remove();
    });
  });

  describe('size controls', () => {
    it('renders S/M/L buttons when showSizeControls is true (default)', () => {
      const w = factory();
      const sizeButtons = w.findAll('button').filter((b) => ['S', 'M', 'L'].includes(b.text()));
      expect(sizeButtons).toHaveLength(3);
    });

    it('hides size controls when showSizeControls is false', () => {
      const w = factory({ showSizeControls: false });
      const sizeButtons = w.findAll('button').filter((b) => ['S', 'M', 'L'].includes(b.text()));
      expect(sizeButtons).toHaveLength(0);
    });

    it('hides size controls on mobile even when showSizeControls is true', () => {
      const w = factory({ isMobile: true, showSizeControls: true });
      const sizeButtons = w.findAll('button').filter((b) => ['S', 'M', 'L'].includes(b.text()));
      expect(sizeButtons).toHaveLength(0);
    });

    it('emits update:size when a size button is clicked', async () => {
      const w = factory({ size: 'sm' });
      const mBtn = w.findAll('button').find((b) => b.text() === 'M');
      expect(mBtn).toBeDefined();
      await mBtn?.trigger('click');
      expect(w.emitted('update:size')?.[0]).toEqual(['md']);
    });

    it('emits update:size lg when L button is clicked', async () => {
      const w = factory({ size: 'sm' });
      const lBtn = w.findAll('button').find((b) => b.text() === 'L');
      expect(lBtn).toBeDefined();
      await lBtn?.trigger('click');
      expect(w.emitted('update:size')?.[0]).toEqual(['lg']);
    });

    it('emits update:size sm when S button is clicked', async () => {
      const w = factory({ size: 'lg' });
      const sBtn = w.findAll('button').find((b) => b.text() === 'S');
      expect(sBtn).toBeDefined();
      await sBtn?.trigger('click');
      expect(w.emitted('update:size')?.[0]).toEqual(['sm']);
    });
  });

  describe('full page button', () => {
    it('uses the 44px icon-button size for the full-page control', () => {
      const w = factory({ showFullPage: true });
      const fullPageButton = w
        .findAllComponents(AppIconButton)
        .find((button) => button.attributes('aria-label') === 'Open full page view');

      expect(fullPageButton?.props('size')).toBe('sm');
    });

    it('renders full page button when showFullPage is true', () => {
      const w = factory({ showFullPage: true });
      const fpBtn = w
        .findAll('button')
        .find((b) => b.find('.app-icon-stub').exists() && !b.text().trim());
      expect(fpBtn).toBeTruthy();
    });

    it('does not render full page button when showFullPage is false (default)', () => {
      const w = factory();
      const fpBtn = w
        .findAll('button')
        .find((b) => b.attributes('aria-label') === 'Open full page view');
      expect(fpBtn).toBeUndefined();
    });

    it('emits full-page when full page button is clicked', async () => {
      const w = factory({ showFullPage: true });
      const fpBtn = w
        .findAll('button')
        .find((b) => b.attributes('aria-label') === 'Open full page view');
      expect(fpBtn).toBeDefined();
      await fpBtn?.trigger('click');
      expect(w.emitted('full-page')).toHaveLength(1);
    });
  });

  describe('panel width style', () => {
    it('uses sm width token for sm size', () => {
      const w = factory({ size: 'sm' });
      const style = w.find('aside').attributes('style');
      expect(style).toContain('flex: 0 0 var(--dd-layout-panel-width-sm)');
      expect(style).toContain('width: var(--dd-layout-panel-width-sm)');
    });

    it('uses md width token for md size', () => {
      const w = factory({ size: 'md' });
      const style = w.find('aside').attributes('style');
      expect(style).toContain('flex: 0 0 var(--dd-layout-panel-width-md)');
      expect(style).toContain('width: var(--dd-layout-panel-width-md)');
    });

    it('uses lg width token for lg size', () => {
      const w = factory({ size: 'lg' });
      const style = w.find('aside').attributes('style');
      expect(style).toContain('flex: 0 0 var(--dd-layout-panel-width-lg)');
      expect(style).toContain('width: var(--dd-layout-panel-width-lg)');
    });

    it('does not set flex on mobile', () => {
      const w = factory({ isMobile: true, size: 'md' });
      const style = w.find('aside').attributes('style') ?? '';
      expect(style).not.toContain('flex: 0 0 var(--dd-layout-panel-width-md)');
      expect(style).toContain('width: 100%');
    });
  });

  describe('layout spacing', () => {
    it('applies me-[15px] on desktop to center in the scrollbar gap', () => {
      const w = factory({ open: true, isMobile: false });
      expect(w.find('aside').classes()).toContain('me-[15px]');
    });

    it('does not apply me-[15px] on mobile', () => {
      const w = factory({ open: true, isMobile: true });
      expect(w.find('aside').classes()).not.toContain('me-[15px]');
    });

    // ────────────────────────────────────────────────────────────────────────
    // DO NOT MODIFY THIS BLOCK WITHOUT READING THE COMMENT BELOW.
    //
    // This combination has regressed at least twice. Each time someone
    // "simplifies" one half (the mt-4/sm:mt-6 OR the height calc) without
    // understanding the other half, the panel either floats above the content
    // or stops short of the page bottom on the Containers and Audit pages.
    //
    // The math, on desktop:
    //   topbar height        = 48px (h-12 on <header> in AppLayout)
    //   AppLayout main py-6  = 24px top + 24px bottom
    //   --dd-layout-main-viewport-offset = 96px = 48 + 24 + 24
    //
    // DataViewLayout uses negative margins (-my-6) to escape the main padding,
    // so the panel's natural position is flush with the topbar (viewport y=48).
    // We need it at viewport y=72 (topbar + top padding) so its bottom lands at
    // 100vh - 24 (matching the bottom padding):
    //
    //   top    = 48 (escape) + 24 (mt-6)            = 72
    //   bottom = top + (100vh - 96) = 100vh - 24    ✓
    //
    // BOTH the `mt-4 sm:mt-6` class AND the `100vh - var(--dd-layout-main-viewport-offset)`
    // height MUST stay. Removing either one breaks alignment. There is no
    // `1.5rem` subtraction — that was an old workaround that double-counted.
    //
    // If you think you have a cleaner approach, redo the math above with the
    // current AppLayout values first, then update this comment along with the
    // assertions. Do not just delete the assertions to make a refactor pass.
    // ────────────────────────────────────────────────────────────────────────
    it('LOCKED: aligns top edge with main content padding and reaches the bottom padding on desktop', () => {
      const w = factory({ open: true, isMobile: false });
      const aside = w.find('aside');
      const style = aside.attributes('style');
      expect(style).toContain('calc(100vh - var(--dd-layout-main-viewport-offset))');
      expect(style).not.toContain('1.5rem');
      expect(aside.classes()).toContain('mt-4');
      expect(aside.classes()).toContain('sm:mt-6');
      expect(aside.classes()).toContain('sticky');
      expect(aside.classes()).toContain('top-0');
    });
  });

  describe('scroll containment', () => {
    it('caps desktop height to the space below notices minus both main gutters', () => {
      const panel = factory({ open: true, isMobile: false }).get('aside').element;
      expect(panel.style.maxHeight).toBe('calc(100% - 3rem)');
      expect(parseFloat(panel.style.minHeight)).toBe(0);
    });

    it('fits short mobile viewports without a fixed minimum', () => {
      const panel = factory({ open: true, isMobile: true }).get('aside').element;
      expect(panel.style.height).toBe('100dvh');
      expect(parseFloat(panel.style.minHeight)).toBe(0);
    });

    it('applies shared scroll containment utilities to the main scroll viewport', () => {
      const w = factory({}, { default: '<div class="test-content">Content</div>' });
      const scrollViewport = w.find('aside .overflow-y-auto');

      expect(scrollViewport.exists()).toBe(true);
      expect(scrollViewport.classes()).toContain('overscroll-contain');
      expect(scrollViewport.classes()).toContain('dd-scroll-stable');
      expect(scrollViewport.classes()).toContain('dd-touch-scroll');
    });
  });

  describe('slots', () => {
    it('renders header slot', () => {
      const w = factory({}, { header: '<h2 class="test-header">Title</h2>' });
      expect(w.find('.test-header').exists()).toBe(true);
    });

    it('renders subtitle slot', () => {
      const w = factory({}, { subtitle: '<span class="test-subtitle">Sub</span>' });
      expect(w.find('.test-subtitle').exists()).toBe(true);
    });

    it('renders tabs slot', () => {
      const w = factory({}, { tabs: '<div class="test-tabs">Tabs</div>' });
      expect(w.find('.test-tabs').exists()).toBe(true);
    });

    it('renders default slot', () => {
      const w = factory({}, { default: '<div class="test-content">Content</div>' });
      expect(w.find('.test-content').exists()).toBe(true);
    });

    it('renders toolbar slot', () => {
      const w = factory({}, { toolbar: '<button class="test-toolbar">Tool</button>' });
      expect(w.find('.test-toolbar').exists()).toBe(true);
    });
  });
});
