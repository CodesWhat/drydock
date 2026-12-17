import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import ReleaseNotesLink from '@/components/containers/ReleaseNotesLink.vue';

vi.mock('@/services/container', () => ({
  getContainerIntermediateReleaseNotes: vi.fn(),
}));

import { getContainerIntermediateReleaseNotes } from '@/services/container';

describe('ReleaseNotesLink coverage', () => {
  const globalConfig = {
    stubs: { AppIcon: { template: '<span />', props: ['name', 'size'] } },
  };

  const updateNotes = {
    title: 'v2.0.0 Release',
    body: 'Update body.',
    url: 'https://github.com/example/repo/releases/tag/v2.0.0',
    publishedAt: '2026-03-10T12:00:00Z',
    provider: 'github',
  };
  const currentNotes = {
    title: 'v1.5.0 Release',
    body: 'Current body.',
    url: 'https://github.com/example/repo/releases/tag/v1.5.0',
    publishedAt: '2026-01-01T00:00:00Z',
    provider: 'github',
  };

  function rect(top: number, bottom: number): DOMRect {
    return {
      top,
      right: 400,
      bottom,
      left: 360,
      width: 40,
      height: bottom - top,
      x: 360,
      y: top,
      toJSON: () => ({}),
    } as DOMRect;
  }

  async function openIconPopover(props: Record<string, unknown>) {
    const wrapper = mount(ReleaseNotesLink, {
      props: { iconOnly: true, ...props },
      global: globalConfig,
      attachTo: document.body,
    });
    const trigger = wrapper.get<HTMLElement>(
      '[data-test="release-notes-link"], [data-test="current-release-notes-link"]',
    );
    await trigger.trigger('click');
    await nextTick();
    return { wrapper, trigger };
  }

  function popoverElement() {
    return document.body.querySelector<HTMLElement>('[data-test="release-notes-popover"]');
  }

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  describe('labels', () => {
    it('sameNotes is false when only update notes are provided', () => {
      const wrapper = mount(ReleaseNotesLink, {
        props: { releaseNotes: updateNotes },
        global: globalConfig,
      });

      // sameNotes is only read by the template when both sets exist, so reach the guard directly.
      expect((wrapper.vm as unknown as { sameNotes: boolean }).sameNotes).toBe(false);
    });

    it('sameNotes is false when only current notes are provided', () => {
      const wrapper = mount(ReleaseNotesLink, {
        props: { currentReleaseNotes: currentNotes },
        global: globalConfig,
      });

      expect((wrapper.vm as unknown as { sameNotes: boolean }).sameNotes).toBe(false);
    });

    it('falls back to the plain label when the current notes have no title', async () => {
      const { wrapper } = await openIconPopover({
        currentReleaseNotes: { ...currentNotes, title: '' },
      });

      const label = popoverElement()?.querySelector('[data-test="current-release-notes-panel"]');
      expect(label?.textContent?.trim()).toBe('Release notes');
      wrapper.unmount();
    });

    it('falls back to the plain label when the update notes have no title', async () => {
      const { wrapper } = await openIconPopover({
        releaseNotes: { ...updateNotes, title: '' },
      });

      const label = popoverElement()?.querySelector('[data-test="update-release-notes-panel"]');
      expect(label?.textContent?.trim()).toBe('Release notes');
      wrapper.unmount();
    });

    it('omits the available suffix when only update notes exist', async () => {
      const { wrapper } = await openIconPopover({ releaseNotes: updateNotes });

      const label = popoverElement()?.querySelector('[data-test="update-release-notes-panel"]');
      expect(label?.textContent?.trim()).toBe('Release notes - v2.0.0 Release');
      wrapper.unmount();
    });
  });

  describe('popover placement', () => {
    it('uses fallback viewport sizes when the window reports zero dimensions', async () => {
      vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(0);
      vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(0);
      const wrapper = mount(ReleaseNotesLink, {
        props: { releaseNotes: updateNotes, iconOnly: true },
        global: globalConfig,
        attachTo: document.body,
      });
      const trigger = wrapper.get<HTMLElement>('[data-test="release-notes-link"]');
      vi.spyOn(trigger.element, 'getBoundingClientRect').mockReturnValue(rect(10, 50));

      await trigger.trigger('click');
      await nextTick();

      expect(popoverElement()?.style.width).toBe('364px');
      wrapper.unmount();
    });

    it('places the popover above the trigger when there is more room above', async () => {
      vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(300);
      const wrapper = mount(ReleaseNotesLink, {
        props: { releaseNotes: updateNotes, iconOnly: true },
        global: globalConfig,
        attachTo: document.body,
      });
      const trigger = wrapper.get<HTMLElement>('[data-test="release-notes-link"]');
      vi.spyOn(trigger.element, 'getBoundingClientRect').mockReturnValue(rect(250, 280));

      await trigger.trigger('click');
      await nextTick();

      const popover = popoverElement();
      expect(popover?.style.bottom).toBe('56px');
      expect(popover?.style.top).toBe('');
      expect(popover?.style.maxHeight).toBe('236px');
      wrapper.unmount();
    });
  });

  describe('keyboard handling', () => {
    it('ignores keydown events that are not keyboard events', async () => {
      const { wrapper } = await openIconPopover({ releaseNotes: updateNotes });

      globalThis.dispatchEvent(new Event('keydown'));
      await nextTick();

      expect(popoverElement()).not.toBeNull();
      wrapper.unmount();
    });

    async function openWithThreeControls() {
      const opened = await openIconPopover({ releaseNotes: updateNotes });
      const panel = document.body.querySelector('[data-test="update-release-notes-panel"]');
      panel?.querySelector('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await nextTick();
      const controls = Array.from(
        popoverElement()?.querySelectorAll<HTMLElement>('button, a[href]') ?? [],
      );
      expect(controls).toHaveLength(3);
      return { ...opened, controls };
    }

    function pressTab(shiftKey: boolean) {
      const event = new KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      globalThis.dispatchEvent(event);
      return event;
    }

    it('leaves Tab alone when focus is on a middle control', async () => {
      const { wrapper, controls } = await openWithThreeControls();
      controls[1].focus();

      expect(pressTab(false).defaultPrevented).toBe(false);
      expect(pressTab(true).defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(controls[1]);
      wrapper.unmount();
    });

    it('pulls focus into the dialog when Tab is pressed from outside it', async () => {
      const { wrapper, trigger, controls } = await openWithThreeControls();

      trigger.element.focus();
      expect(pressTab(false).defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(controls[0]);

      trigger.element.focus();
      expect(pressTab(true).defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(controls[2]);
      wrapper.unmount();
    });

    it('does nothing on Tab when the dialog has no focusable controls', async () => {
      const { wrapper } = await openIconPopover({ releaseNotes: updateNotes });
      // The template ref is only reachable through the instance proxy here.
      (wrapper.vm as unknown as { iconPopoverElement: HTMLElement | null }).iconPopoverElement =
        document.createElement('div');

      expect(pressTab(false).defaultPrevented).toBe(false);
      wrapper.unmount();
    });

    it('does nothing on Tab when the dialog element is gone', async () => {
      const { wrapper } = await openIconPopover({ releaseNotes: updateNotes });
      (wrapper.vm as unknown as { iconPopoverElement: HTMLElement | null }).iconPopoverElement =
        null;

      expect(pressTab(false).defaultPrevented).toBe(false);
      wrapper.unmount();
    });
  });

  describe('inline panels', () => {
    it('keeps expanded current, update and intermediate bodies open when clicked inside', async () => {
      vi.mocked(getContainerIntermediateReleaseNotes).mockResolvedValueOnce({
        releaseNotes: [
          {
            title: 'v1.9.0',
            body: 'Intermediate body.',
            url: 'https://github.com/example/repo/releases/tag/v1.9.0',
            publishedAt: '2026-02-01T00:00:00Z',
            provider: 'github',
          },
        ],
        hiddenCount: 0,
      });
      const bodyClick = vi.fn();
      const wrapper = mount(ReleaseNotesLink, {
        props: {
          releaseNotes: updateNotes,
          currentReleaseNotes: currentNotes,
          containerId: 'c1',
          fromTag: 'v1.5.0',
          toTag: 'v2.0.0',
        },
        global: globalConfig,
        attachTo: document.body,
      });
      document.body.addEventListener('click', bodyClick);
      await flushPromises();

      await wrapper.get('[data-test="current-release-notes-panel"] button').trigger('click');
      await wrapper.get('[data-test="update-release-notes-panel"] button').trigger('click');
      await wrapper.get('[data-test="intermediate-release-note-row"] button').trigger('click');
      bodyClick.mockClear();

      const bodies = [
        wrapper.get('[data-test="current-release-notes-panel"] .font-semibold'),
        wrapper.get('[data-test="update-release-notes-panel"] .font-semibold'),
        wrapper.get('[data-test="intermediate-release-note-row"] p'),
      ];
      for (const body of bodies) {
        body.element.parentElement?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      }

      expect(bodyClick).not.toHaveBeenCalled();
      expect(wrapper.text()).toContain('Intermediate body.');
      document.body.removeEventListener('click', bodyClick);
      wrapper.unmount();
    });
  });

  describe('fallback release link popover', () => {
    it('closes from the close button and restores focus to the trigger', async () => {
      const wrapper = mount(ReleaseNotesLink, {
        props: { releaseLink: 'https://example.com/releases', iconOnly: true },
        global: globalConfig,
        attachTo: document.body,
      });
      const trigger = wrapper.get<HTMLElement>('[data-test="release-link"]');
      await trigger.trigger('click');
      await nextTick();

      document.body
        .querySelector<HTMLElement>(
          '[data-test="release-notes-popover"] button[aria-label="Close"]',
        )
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await nextTick();

      expect(popoverElement()).toBeNull();
      expect(document.activeElement).toBe(trigger.element);
      wrapper.unmount();
    });
  });

  describe('request identity changes in icon mode', () => {
    it('resets without prefetching when the identity changes while iconOnly', async () => {
      vi.mocked(getContainerIntermediateReleaseNotes).mockResolvedValue({
        releaseNotes: [],
        hiddenCount: 0,
      });
      const wrapper = mount(ReleaseNotesLink, {
        props: {
          releaseNotes: updateNotes,
          iconOnly: true,
          containerId: 'c1',
          fromTag: 'v1.0.0',
          toTag: 'v2.0.0',
        },
        global: globalConfig,
        attachTo: document.body,
      });
      await flushPromises();
      expect(getContainerIntermediateReleaseNotes).not.toHaveBeenCalled();

      await wrapper.setProps({ containerId: 'c2' });
      await flushPromises();

      expect(getContainerIntermediateReleaseNotes).not.toHaveBeenCalled();
      wrapper.unmount();
    });
  });

  describe('intermediate notes in the icon popover', () => {
    it('expands and collapses rows and only links http(s) urls', async () => {
      vi.mocked(getContainerIntermediateReleaseNotes).mockResolvedValueOnce({
        releaseNotes: [
          {
            title: 'v1.9.0',
            body: 'Safe body.',
            url: 'https://github.com/example/repo/releases/tag/v1.9.0',
            publishedAt: '2026-02-01T00:00:00Z',
            provider: 'github',
          },
          {
            title: 'v1.8.5',
            body: 'Unsafe link body.',
            url: 'javascript:alert(1)',
            publishedAt: '2026-01-15T00:00:00Z',
            provider: 'github',
          },
        ],
        hiddenCount: 0,
      });
      const { wrapper } = await openIconPopover({
        releaseNotes: updateNotes,
        containerId: 'c1',
        fromTag: 'v1.8.0',
        toTag: 'v2.0.0',
      });
      await flushPromises();

      const rowButtons = () =>
        Array.from(
          document.body.querySelectorAll<HTMLElement>(
            '[data-test="intermediate-release-note-row"] button',
          ),
        );
      const rows = () =>
        Array.from(
          document.body.querySelectorAll<HTMLElement>(
            '[data-test="intermediate-release-note-row"]',
          ),
        );
      expect(rowButtons()).toHaveLength(2);
      expect(rows()[0].textContent).not.toContain('Safe body.');

      rowButtons()[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await nextTick();
      expect(rows()[0].textContent).toContain('Safe body.');
      expect(rows()[0].querySelector('a')?.getAttribute('href')).toBe(
        'https://github.com/example/repo/releases/tag/v1.9.0',
      );

      rowButtons()[1].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await nextTick();
      expect(rows()[1].textContent).toContain('Unsafe link body.');
      expect(rows()[1].querySelector('a')).toBeNull();

      rowButtons()[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await nextTick();
      expect(rows()[0].textContent).not.toContain('Safe body.');
      wrapper.unmount();
    });
  });
});
