import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import DataTable from '@/components/DataTable.vue';
import { preferences } from '@/preferences/store';

const columns = [
  { key: 'name', label: 'Name', size: 180, minSize: 120, maxSize: 260 },
  { key: 'status', label: 'Status', size: 120, minSize: 80, maxSize: 200 },
];

const rows = [
  { id: '1', name: 'Alpha', status: 'running' },
  { id: '2', name: 'Beta', status: 'stopped' },
];

function makeRows(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${i + 1}`,
    name: `Container ${i + 1}`,
    status: 'running',
  }));
}

function dispatchPointer(target: EventTarget, type: string, init: Record<string, unknown> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries(init)) {
    Object.defineProperty(event, key, { configurable: true, value });
  }
  target.dispatchEvent(event);
}

// These pointers don't exist for the document, so the real calls would throw NotFoundError.
beforeEach(() => {
  vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
  vi.spyOn(Element.prototype, 'releasePointerCapture').mockImplementation(() => {});
});

afterEach(() => {
  vi.mocked(Element.prototype.setPointerCapture).mockRestore();
  vi.mocked(Element.prototype.releasePointerCapture).mockRestore();
});

function factory(props: Record<string, any> = {}) {
  return mount(DataTable, {
    props: { columns, rows, rowKey: 'id', ...props },
    global: { stubs: { AppIcon: { template: '<span />' } } },
  });
}

function colStyle(w: ReturnType<typeof factory>, key: string) {
  return w.find(`colgroup col[data-col-key="${key}"]`).attributes('style') ?? '';
}

function renderedRowCount(w: ReturnType<typeof factory>) {
  return w.findAll('tbody tr').filter((tr) => !tr.attributes('aria-hidden')).length;
}

function stubGetter(proto: object, prop: string, read: () => number) {
  const original = Object.getOwnPropertyDescriptor(proto, prop);
  Object.defineProperty(proto, prop, { configurable: true, get: read });
  return () => {
    if (original) {
      Object.defineProperty(proto, prop, original);
    } else {
      delete (proto as any)[prop];
    }
  };
}

describe('DataTable coverage', () => {
  afterEach(() => {
    document.body.classList.remove('dd-col-resizing');
  });

  describe('persisted column widths', () => {
    it('forgets a persisted width on Escape and drops the bucket once it is empty', async () => {
      const w = factory({ storageKey: 'cov-escape-single' });
      const handle = w.find('thead th[data-col-key="name"] [role="separator"]');

      await handle.trigger('keydown', { key: 'ArrowRight' });
      expect(colStyle(w, 'name')).toContain('width: 190px');
      expect(preferences.tables.columnWidths['cov-escape-single']).toEqual({ name: 190 });

      await handle.trigger('keydown', { key: 'Escape' });
      expect(colStyle(w, 'name')).toContain('width: 180px');
      expect(preferences.tables.columnWidths['cov-escape-single']).toBeUndefined();
      w.unmount();
    });

    it('keeps the bucket when another column still has a persisted width', async () => {
      const w = factory({ storageKey: 'cov-escape-pair' });
      await w
        .find('thead th[data-col-key="name"] [role="separator"]')
        .trigger('keydown', { key: 'ArrowRight' });
      await w
        .find('thead th[data-col-key="status"] [role="separator"]')
        .trigger('keydown', { key: 'ArrowLeft' });
      expect(preferences.tables.columnWidths['cov-escape-pair']).toEqual({
        name: 190,
        status: 110,
      });

      await w
        .find('thead th[data-col-key="name"] [role="separator"]')
        .trigger('keydown', { key: 'Escape' });
      expect(colStyle(w, 'name')).toContain('width: 180px');
      expect(preferences.tables.columnWidths['cov-escape-pair']).toEqual({ status: 110 });
      w.unmount();
    });

    it('does nothing to storage when Escape hits a column that was never persisted', async () => {
      const w = factory({ storageKey: 'cov-escape-none' });
      await w
        .find('thead th[data-col-key="name"] [role="separator"]')
        .trigger('keydown', { key: 'Escape' });
      expect(colStyle(w, 'name')).toContain('width: 180px');
      expect(preferences.tables.columnWidths['cov-escape-none']).toBeUndefined();
      w.unmount();
    });

    it('uses 80px for an actions column width that is not a pixel value', () => {
      const w = factory({ showActions: true, actionsWidth: 'auto' });
      expect(colStyle(w, '__actions__')).toContain('width: 80px');
      w.unmount();
    });
  });

  describe('resize handle keyboard and pointer edge cases', () => {
    it('does not sort when the resize handle itself is clicked', async () => {
      const w = factory();
      await w.find('thead th[data-col-key="name"] [role="separator"]').trigger('click');
      expect(w.emitted('update:sortKey')).toBeUndefined();
      w.unmount();
    });

    it('jumps to the min and max widths with Home and End and ignores other keys', async () => {
      const w = factory();
      const handle = w.find('thead th[data-col-key="name"] [role="separator"]');

      await handle.trigger('keydown', { key: 'Home' });
      expect(colStyle(w, 'name')).toContain('width: 120px');
      await handle.trigger('keydown', { key: 'End' });
      expect(colStyle(w, 'name')).toContain('width: 260px');

      const other = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
      handle.element.dispatchEvent(other);
      await nextTick();
      expect(other.defaultPrevented).toBe(false);
      expect(colStyle(w, 'name')).toContain('width: 260px');
      w.unmount();
    });

    it('autosizes from rendered content when Enter is pressed on the handle', async () => {
      const w = factory();
      const cell = w.find('tbody td[data-col-key="name"]').element as HTMLElement;
      Object.defineProperty(cell, 'scrollWidth', { configurable: true, value: 200 });

      await w
        .find('thead th[data-col-key="name"] [role="separator"]')
        .trigger('keydown', { key: 'Enter' });
      expect(colStyle(w, 'name')).toContain('width: 224px');
      w.unmount();
    });

    it('ignores a right-button pointerdown on the handle', () => {
      const w = factory();
      dispatchPointer(w.find('[role="separator"]').element, 'pointerdown', {
        clientX: 100,
        pointerId: 1,
        button: 2,
      });
      expect(document.body.classList.contains('dd-col-resizing')).toBe(false);
      w.unmount();
    });

    it('lets a new drag replace one that never finished', async () => {
      const w = factory();
      const handle = w.find('thead th[data-col-key="name"] [role="separator"]').element;
      dispatchPointer(handle, 'pointerdown', { clientX: 100, pointerId: 1, button: 0 });
      dispatchPointer(handle, 'pointerdown', { clientX: 200, pointerId: 2, button: 0 });
      expect(document.body.classList.contains('dd-col-resizing')).toBe(true);

      dispatchPointer(document, 'pointermove', { clientX: 230, pointerId: 2 });
      await nextTick();
      expect(colStyle(w, 'name')).toContain('width: 210px');

      dispatchPointer(document, 'pointerup', { pointerId: 2 });
      expect(document.body.classList.contains('dd-col-resizing')).toBe(false);
      w.unmount();
    });

    it('ignores move and up events that belong to a different pointer', async () => {
      const w = factory();
      const handle = w.find('thead th[data-col-key="name"] [role="separator"]').element;
      dispatchPointer(handle, 'pointerdown', { clientX: 100, pointerId: 1, button: 0 });

      dispatchPointer(document, 'pointermove', { clientX: 160, pointerId: 9 });
      await nextTick();
      expect(colStyle(w, 'name')).toContain('width: 180px');

      dispatchPointer(document, 'pointerup', { pointerId: 9 });
      expect(document.body.classList.contains('dd-col-resizing')).toBe(true);

      dispatchPointer(document, 'pointerup', { pointerId: 1 });
      expect(document.body.classList.contains('dd-col-resizing')).toBe(false);
      w.unmount();
    });

    it('drops the drag listeners and body class when unmounted mid-drag', async () => {
      const w = factory();
      const handle = w.find('thead th[data-col-key="name"] [role="separator"]').element;
      dispatchPointer(handle, 'pointerdown', { clientX: 100, pointerId: 1, button: 0 });
      expect(document.body.classList.contains('dd-col-resizing')).toBe(true);

      const vm = w.vm as any;
      w.unmount();
      expect(document.body.classList.contains('dd-col-resizing')).toBe(false);

      dispatchPointer(document, 'pointermove', { clientX: 400, pointerId: 1 });
      await nextTick();
      expect(vm.liveColumnWidths.name).toBeUndefined();
    });
  });

  describe('header keyboard sorting', () => {
    it('sorts on Enter and Space and ignores other keys', async () => {
      const w = factory();
      const header = w.find('thead th[data-col-key="name"]');

      await header.trigger('keydown', { key: 'Enter' });
      expect(w.emitted('update:sortKey')?.at(-1)).toEqual(['name']);
      expect(w.emitted('update:sortAsc')?.at(-1)).toEqual([true]);

      await header.trigger('keydown', { key: ' ' });
      expect(w.emitted('update:sortKey')).toHaveLength(2);

      await header.trigger('keydown', { key: 'a' });
      expect(w.emitted('update:sortKey')).toHaveLength(2);
      w.unmount();
    });

    it('flips the direction when the active sort column is activated by keyboard', async () => {
      const w = factory({ sortKey: 'name', sortAsc: true });
      await w.find('thead th[data-col-key="name"]').trigger('keydown', { key: 'Enter' });
      expect(w.emitted('update:sortAsc')?.at(-1)).toEqual([false]);
      expect(w.emitted('update:sortKey')).toBeUndefined();
      w.unmount();
    });

    it('does not sort from the keyboard on non-sortable and icon columns', async () => {
      const w = factory({
        columns: [
          { key: 'name', label: 'Name', sortable: false },
          { key: 'icon', label: '', icon: true },
        ],
      });
      await w.find('thead th[data-col-key="name"]').trigger('keydown', { key: 'Enter' });
      await w.find('thead th[data-col-key="icon"]').trigger('keydown', { key: 'Enter' });
      expect(w.emitted('update:sortKey')).toBeUndefined();
      expect(w.emitted('update:sortAsc')).toBeUndefined();
      w.unmount();
    });

    it('does not sort from the keyboard while a column resize is in progress', async () => {
      const w = factory();
      dispatchPointer(
        w.find('thead th[data-col-key="status"] [role="separator"]').element,
        'pointerdown',
        { clientX: 100, pointerId: 1, button: 0 },
      );
      await w.find('thead th[data-col-key="name"]').trigger('keydown', { key: 'Enter' });
      expect(w.emitted('update:sortKey')).toBeUndefined();

      dispatchPointer(document, 'pointerup', { pointerId: 1 });
      await w.find('thead th[data-col-key="name"]').trigger('keydown', { key: 'Enter' });
      expect(w.emitted('update:sortKey')?.[0]).toEqual(['name']);
      w.unmount();
    });
  });

  describe('layout props', () => {
    it('caps the scroll area with maxHeight when virtual scrolling is off', () => {
      const w = factory({ maxHeight: '340px' });
      const viewport = w.find('.dd-data-table-scroll');
      expect(viewport.attributes('style')).toContain('max-height: 340px');
      expect(viewport.classes()).toContain('overflow-y-auto');
      w.unmount();
    });

    it('leaves the table layout automatic with no columns and no fixedLayout', () => {
      const w = factory({ columns: [], rows: [] });
      expect(w.find('table').attributes('style')).not.toContain('table-layout');
      w.unmount();
    });

    it('clips cells that opt into the clamp-2 overflow mode to two lines', () => {
      const w = factory({
        columns: [{ key: 'name', label: 'Name', overflow: 'clamp-2' }],
      });
      const content = w.find('tbody td[data-col-key="name"] > div');
      expect(content.classes()).toEqual(
        expect.arrayContaining(['line-clamp-2', 'whitespace-normal']),
      );
      w.unmount();
    });
  });

  describe('virtual scrolling window', () => {
    let restoreHeight: (() => void) | undefined;
    let mockedClientHeight = 0;

    beforeEach(() => {
      mockedClientHeight = 0;
      restoreHeight = stubGetter(HTMLElement.prototype, 'clientHeight', () => mockedClientHeight);
    });

    afterEach(() => {
      restoreHeight?.();
    });

    it('falls back to ten rows of height when virtualMaxHeight is not a pixel value', () => {
      const w = factory({ rows: makeRows(200), virtualScroll: true, virtualRowHeight: 40 });
      // 10 visible rows + the row at the boundary + 6 overscan.
      expect(renderedRowCount(w)).toBe(17);
      w.unmount();
    });

    it('treats a zero-pixel virtualMaxHeight like an unusable one', () => {
      const w = factory({
        rows: makeRows(200),
        virtualScroll: true,
        virtualRowHeight: 40,
        virtualMaxHeight: '0px',
      });
      expect(renderedRowCount(w)).toBe(17);
      w.unmount();
    });

    it('sizes the window from the measured viewport height when the browser reports one', async () => {
      mockedClientHeight = 100;
      const w = factory({
        rows: makeRows(200),
        virtualScroll: true,
        virtualRowHeight: 40,
        virtualOverscan: 0,
      });
      await nextTick();
      expect(renderedRowCount(w)).toBe(4);
      w.unmount();
    });

    it('clamps the scroll position when the row list shrinks below it', async () => {
      mockedClientHeight = 100;
      const w = factory({
        rows: makeRows(200),
        virtualScroll: true,
        virtualRowHeight: 40,
        virtualOverscan: 0,
      });
      await nextTick();
      const viewport = w.find('[data-test="data-table-scroll"]');
      (viewport.element as HTMLElement).scrollTop = 7000;
      await viewport.trigger('scroll');
      expect(w.text()).toContain('Container 176');

      await w.setProps({ rows: makeRows(10) });
      expect((viewport.element as HTMLElement).scrollTop).toBe(300);
      expect(w.text()).toContain('Container 10');
      w.unmount();
    });

    it('leaves the scroll position alone when the shrunken list still covers it', async () => {
      mockedClientHeight = 100;
      const w = factory({
        rows: makeRows(200),
        virtualScroll: true,
        virtualRowHeight: 40,
        virtualOverscan: 0,
      });
      await nextTick();
      const viewport = w.find('[data-test="data-table-scroll"]');
      (viewport.element as HTMLElement).scrollTop = 80;
      await viewport.trigger('scroll');

      await w.setProps({ rows: makeRows(100) });
      expect((viewport.element as HTMLElement).scrollTop).toBe(80);
      w.unmount();
    });

    it('re-windows and clamps when the row height changes', async () => {
      mockedClientHeight = 100;
      const w = factory({
        rows: makeRows(20),
        virtualScroll: true,
        virtualRowHeight: 40,
        virtualOverscan: 0,
      });
      await nextTick();
      const viewport = w.find('[data-test="data-table-scroll"]');
      (viewport.element as HTMLElement).scrollTop = 700;
      await viewport.trigger('scroll');
      expect(w.text()).toContain('Container 20');

      await w.setProps({ virtualRowHeight: 24 });
      // 20 rows * 24px = 480px content, 100px viewport.
      expect((viewport.element as HTMLElement).scrollTop).toBe(380);
      expect(w.text()).toContain('Container 20');
      w.unmount();
    });

    it('ignores row count changes while virtual scrolling is off', async () => {
      const w = factory({ rows: makeRows(5) });
      await w.setProps({ rows: makeRows(2) });
      expect(renderedRowCount(w)).toBe(2);
      w.unmount();
    });

    it('ignores scroll events while virtual scrolling is off', async () => {
      const w = factory({ rows: makeRows(30) });
      const viewport = w.find('.dd-data-table-scroll');
      (viewport.element as HTMLElement).scrollTop = 500;
      await viewport.trigger('scroll');
      expect(renderedRowCount(w)).toBe(30);
      expect(w.text()).toContain('Container 1');
      w.unmount();
    });

    it('resets the scroll position and renders every row when virtual scrolling is turned off', async () => {
      mockedClientHeight = 100;
      const w = factory({
        rows: makeRows(200),
        virtualScroll: true,
        virtualRowHeight: 40,
        virtualOverscan: 0,
      });
      await nextTick();
      const viewport = w.find('[data-test="data-table-scroll"]');
      (viewport.element as HTMLElement).scrollTop = 1200;
      await viewport.trigger('scroll');
      expect(renderedRowCount(w)).toBeLessThan(200);

      await w.setProps({ virtualScroll: false });
      expect((w.find('.dd-data-table-scroll').element as HTMLElement).scrollTop).toBe(0);
      expect(renderedRowCount(w)).toBe(200);
      w.unmount();
    });
  });

  describe('viewport observer lifecycle', () => {
    let restoreWidth: (() => void) | undefined;
    let mockedClientWidth = 0;
    let capturedCallback: ResizeObserverCallback | undefined;
    const originalResizeObserver = globalThis.ResizeObserver;

    class CapturingResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        capturedCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    beforeEach(() => {
      mockedClientWidth = 0;
      capturedCallback = undefined;
      restoreWidth = stubGetter(HTMLElement.prototype, 'clientWidth', () => mockedClientWidth);
    });

    afterEach(() => {
      restoreWidth?.();
      Object.defineProperty(globalThis, 'ResizeObserver', {
        value: originalResizeObserver,
        configurable: true,
        writable: true,
      });
    });

    it('measures once on mount and does not crash when ResizeObserver is unavailable', async () => {
      Object.defineProperty(globalThis, 'ResizeObserver', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      mockedClientWidth = 500;
      const w = factory({ preferCards: false });
      await nextTick();
      expect(w.find('[data-test="dd-card"]').exists()).toBe(true);
      expect(w.emitted('update:cardReflowForced')?.at(-1)).toEqual([true]);
      expect(w.find('[data-test="dd-card-sort-select"]').exists()).toBe(true);
      w.unmount();
    });

    it('tolerates a late observer callback after the table has unmounted', async () => {
      Object.defineProperty(globalThis, 'ResizeObserver', {
        value: CapturingResizeObserver,
        configurable: true,
        writable: true,
      });
      mockedClientWidth = 700;
      const w = factory();
      await nextTick();
      const vm = w.vm as any;
      expect(vm.viewportWidth).toBe(700);

      w.unmount();
      expect(() => capturedCallback?.([], {} as ResizeObserver)).not.toThrow();
      expect(vm.viewportWidth).toBe(0);
    });
  });

  describe('internal guards that the template cannot reach', () => {
    let restoreWidth: (() => void) | undefined;

    beforeEach(() => {
      restoreWidth = stubGetter(HTMLElement.prototype, 'clientWidth', () => 800);
    });

    afterEach(() => {
      restoreWidth?.();
    });

    it('measures a column from its resolved width when card mode has no table', async () => {
      const w = factory({ preferCards: true });
      await nextTick();
      expect(w.find('table').exists()).toBe(false);
      const vm = w.vm as any;
      expect(vm.measureColumnContentWidth('name')).toBe(vm.resolvedColumns[0].resolvedWidth);
      expect(vm.measureColumnContentWidth('missing')).toBe(0);
      w.unmount();
    });

    it('ignores width, autosize, resize and keyboard requests for an unknown column', async () => {
      const w = factory();
      await nextTick();
      const vm = w.vm as any;
      const event = {
        button: 0,
        key: 'ArrowLeft',
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };

      vm.setColumnWidth('missing', 100);
      vm.autosizeColumn('missing');
      vm.handleResizeKeydown('missing', event);
      vm.onResizeStart('missing', event);

      expect(vm.liveColumnWidths.missing).toBeUndefined();
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(document.body.classList.contains('dd-col-resizing')).toBe(false);
      expect(vm.resizeHandleAriaValue('missing', 'min')).toBe(0);
      w.unmount();
    });

    it('refuses to start a resize on an icon column', async () => {
      const w = factory({ columns: [{ key: 'icon', label: '', icon: true }, ...columns] });
      await nextTick();
      const vm = w.vm as any;
      vm.onResizeStart('icon', { button: 0, preventDefault: vi.fn(), stopPropagation: vi.fn() });
      expect(document.body.classList.contains('dd-col-resizing')).toBe(false);
      w.unmount();
    });

    it('reports the full row range and a zero first index when virtual scrolling is off', async () => {
      const w = factory({ rows: makeRows(3) });
      await nextTick();
      const vm = w.vm as any;
      expect(vm.visibleRangeStart).toBe(0);
      expect(vm.visibleRangeEnd).toBe(3);
      expect(vm.topSpacerHeight).toBe(0);
      expect(vm.bottomSpacerHeight).toBe(0);

      await w.setProps({ rows: [] });
      expect(vm.findFirstVisibleIndex(100)).toBe(0);
      w.unmount();
    });
  });
});
