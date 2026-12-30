import { flushPromises, mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import { i18n } from '@/boot/i18n';

const mockUpdateContainer = vi.fn();
const mockGetContainerUpdateStartedMessage = vi.fn().mockReturnValue('Update started');
const mockGetContainerAlreadyUpToDateMessage = vi.fn().mockReturnValue('Already up to date');
const mockToast = {
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
};
const mockUpdateMode = ref<'notify' | 'manual' | 'auto'>('manual');

vi.mock('@/services/container-actions', () => ({
  updateContainer: (...args: any[]) => mockUpdateContainer(...args),
}));

vi.mock('@/utils/container-update', () => ({
  getContainerAlreadyUpToDateMessage: (...args: any[]) =>
    mockGetContainerAlreadyUpToDateMessage(...args),
  getContainerUpdateStartedMessage: (...args: any[]) =>
    mockGetContainerUpdateStartedMessage(...args),
  isStaleContainerUpdateError: (error: unknown) =>
    error instanceof Error && error.message === 'No update available for this container',
  runContainerUpdateRequest: async (args: {
    request: () => Promise<unknown>;
    isStaleError?: (error: unknown) => boolean;
  }) => {
    try {
      await args.request();
      return 'accepted';
    } catch (error: unknown) {
      if (args.isStaleError?.(error) === true) {
        return 'stale';
      }
      throw error;
    }
  },
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => mockToast,
}));

vi.mock('@/composables/useUpdateMode', () => ({
  useUpdateMode: () => ({ updateMode: mockUpdateMode }),
}));

import ContainerUpdateDialog from '@/components/containers/ContainerUpdateDialog.vue';

function factory(props: Record<string, any> = {}) {
  return mount(ContainerUpdateDialog, {
    attachTo: document.body,
    props: {
      containerId: null,
      ...props,
    },
  });
}

describe('ContainerUpdateDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateMode.value = 'manual';
  });

  it('localizes a real-service HTTP failure and keeps the dialog available for retry', async () => {
    const previousLocale = i18n.global.locale.value;
    const previousFetch = globalThis.fetch;
    i18n.global.locale.value = 'fr';
    const service = await vi.importActual<typeof import('@/services/container-actions')>(
      '@/services/container-actions',
    );
    mockUpdateContainer.mockImplementation(service.updateContainer);
    globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response('{}', { status: 500 }));
    const w = factory({ containerId: 'abc123', containerName: 'nginx' });
    try {
      await nextTick();
      const updateBtn = [...document.body.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Mettre à jour',
      )!;
      updateBtn.click();
      await flushPromises();
      expect(document.body.textContent).toContain('Echec de la mise à jour');
      expect(mockToast.error).toHaveBeenCalledWith(
        'Échec de la mise à jour : nginx',
        'Echec de la mise à jour',
      );
      expect(w.emitted('update:containerId')).toBeUndefined();
      expect(updateBtn.disabled).toBe(false);
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({}));
      updateBtn.click();
      await flushPromises();
      expect(w.emitted('updated')).toEqual([['abc123']]);
      expect(w.emitted('update:containerId')).toEqual([[null]]);
    } finally {
      w.unmount();
      i18n.global.locale.value = previousLocale;
      globalThis.fetch = previousFetch;
    }
  });

  describe('open / close via prop', () => {
    it('is not rendered when containerId is null', () => {
      const w = factory({ containerId: null });
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
      w.unmount();
    });

    it('renders the dialog when containerId is set', async () => {
      const w = factory({ containerId: 'abc123' });
      await nextTick();
      expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();
      w.unmount();
    });

    it('emits update:containerId null when Cancel is clicked', async () => {
      const w = factory({ containerId: 'abc123' });
      await nextTick();
      const cancelBtn = [...document.body.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Cancel'),
      );
      expect(cancelBtn).toBeTruthy();
      cancelBtn!.click();
      await nextTick();
      expect(w.emitted('update:containerId')).toEqual([[null]]);
      w.unmount();
    });
  });

  describe('confirm message', () => {
    it('shows tag change message when currentTag and newTag are provided', async () => {
      const w = factory({
        containerId: 'abc123',
        containerName: 'my-nginx',
        currentTag: '1.25',
        newTag: '1.26',
        updateKind: 'patch',
      });
      await nextTick();
      const desc = document.getElementById('container-update-dialog-desc');
      expect(desc?.textContent).toContain('1.25');
      expect(desc?.textContent).toContain('1.26');
      expect(desc?.textContent).toContain('patch');
      w.unmount();
    });

    it('shows digest change message when updateKind is digest', async () => {
      const w = factory({
        containerId: 'abc123',
        containerName: 'my-nginx',
        currentTag: '1.25',
        newTag: '1.25',
        updateKind: 'digest',
      });
      await nextTick();
      const desc = document.getElementById('container-update-dialog-desc');
      expect(desc?.textContent).toContain('digest change');
      w.unmount();
    });

    it('shows generic message when no tags are provided', async () => {
      const w = factory({ containerId: 'abc123', containerName: 'my-nginx' });
      await nextTick();
      const desc = document.getElementById('container-update-dialog-desc');
      expect(desc?.textContent).toContain('my-nginx');
      expect(desc?.textContent).toContain('latest discovered image');
      w.unmount();
    });

    it('falls back to containerId in message when containerName is not provided', async () => {
      const w = factory({ containerId: 'abc123' });
      await nextTick();
      const desc = document.getElementById('container-update-dialog-desc');
      expect(desc?.textContent).toContain('abc123');
      w.unmount();
    });
  });

  describe('confirm action', () => {
    it('calls updateContainer with the containerId on confirm', async () => {
      mockUpdateContainer.mockResolvedValue(undefined);
      const w = factory({ containerId: 'abc123', containerName: 'my-nginx' });
      await nextTick();
      const updateBtn = [...document.body.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Update',
      );
      expect(updateBtn).toBeTruthy();
      updateBtn!.click();
      await flushPromises();
      expect(mockUpdateContainer).toHaveBeenCalledWith('abc123');
      w.unmount();
    });

    it('emits updated and closes after successful update', async () => {
      mockUpdateContainer.mockResolvedValue(undefined);
      const w = factory({ containerId: 'abc123' });
      await nextTick();
      const updateBtn = [...document.body.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Update',
      );
      updateBtn!.click();
      await flushPromises();
      expect(w.emitted('updated')).toEqual([['abc123']]);
      expect(w.emitted('update:containerId')).toEqual([[null]]);
      w.unmount();
    });

    it('shows a started toast after the update request is accepted', async () => {
      mockUpdateContainer.mockResolvedValue(undefined);
      const w = factory({ containerId: 'abc123', containerName: 'my-nginx' });
      await nextTick();
      const updateBtn = [...document.body.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Update',
      );
      updateBtn!.click();
      await flushPromises();
      expect(mockGetContainerUpdateStartedMessage).toHaveBeenCalledWith(
        'my-nginx',
        expect.any(Function),
      );
      expect(mockToast.success).toHaveBeenCalledWith('Update started');
      w.unmount();
    });

    it('shows an up-to-date toast and closes when the update is stale', async () => {
      mockUpdateContainer.mockRejectedValue(new Error('No update available for this container'));
      const w = factory({ containerId: 'abc123', containerName: 'my-nginx' });
      await nextTick();
      const updateBtn = [...document.body.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Update',
      );
      updateBtn!.click();
      await flushPromises();
      expect(mockGetContainerAlreadyUpToDateMessage).toHaveBeenCalledWith(
        'my-nginx',
        expect.any(Function),
      );
      expect(mockToast.info).toHaveBeenCalledWith('Already up to date');
      expect(w.emitted('updated')).toBeUndefined();
      expect(w.emitted('update:containerId')).toEqual([[null]]);
      w.unmount();
    });

    it('shows error and keeps dialog open when update fails', async () => {
      mockUpdateContainer.mockRejectedValue(new Error('Network error'));
      const w = factory({ containerId: 'abc123' });
      await nextTick();
      const updateBtn = [...document.body.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Update',
      );
      updateBtn!.click();
      await flushPromises();
      expect(w.emitted('updated')).toBeUndefined();
      expect(w.emitted('update:containerId')).toBeUndefined();
      expect(document.body.textContent).toContain('Network error');
      w.unmount();
    });

    it('does not call updateContainer when already in progress', async () => {
      let resolveUpdate!: () => void;
      mockUpdateContainer.mockReturnValue(
        new Promise<void>((r) => {
          resolveUpdate = r;
        }),
      );
      const w = factory({ containerId: 'abc123' });
      await nextTick();
      const updateBtn = [...document.body.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Update'),
      );
      updateBtn!.click();
      await nextTick();
      updateBtn!.click();
      resolveUpdate();
      await flushPromises();
      expect(mockUpdateContainer).toHaveBeenCalledTimes(1);
      w.unmount();
    });

    it('does not submit when update eligibility has a hard blocker', async () => {
      mockUpdateContainer.mockResolvedValue(undefined);
      const w = factory({
        containerId: 'abc123',
        containerName: 'my-nginx',
        updateEligibility: {
          eligible: false,
          evaluatedAt: '2026-04-01T00:00:00.000Z',
          blockers: [
            {
              reason: 'last-update-rolled-back',
              severity: 'hard',
              message: 'Last update attempt rolled back.',
              actionable: true,
            },
          ],
        },
      });
      await nextTick();

      const updateBtn = [...document.body.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Update',
      );
      expect(updateBtn?.hasAttribute('disabled')).toBe(true);

      updateBtn!.click();
      const overlay = document.body.querySelector('.fixed') as HTMLElement | null;
      overlay!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: false }));
      await flushPromises();

      expect(mockUpdateContainer).not.toHaveBeenCalled();
      expect(mockToast.warning).toHaveBeenCalledWith('Last update attempt rolled back.');
      w.unmount();
    });

    it('disables click and Enter submission in notify mode', async () => {
      mockUpdateMode.value = 'notify';
      mockUpdateContainer.mockResolvedValue(undefined);
      const w = factory({ containerId: 'abc123', containerName: 'my-nginx' });
      try {
        await nextTick();

        const updateBtn = [...document.body.querySelectorAll('button')].find(
          (button) => button.textContent?.trim() === 'Update',
        );
        expect(updateBtn?.hasAttribute('disabled')).toBe(true);

        updateBtn!.click();
        const overlay = document.body.querySelector('.fixed') as HTMLElement;
        overlay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: false }));
        await flushPromises();

        expect(mockUpdateContainer).not.toHaveBeenCalled();
        expect(w.emitted('updated')).toBeUndefined();
        expect(w.emitted('update:containerId')).toBeUndefined();
        expect(mockToast.warning).toHaveBeenCalled();
      } finally {
        w.unmount();
      }
    });

    it('clears error when containerId prop changes', async () => {
      mockUpdateContainer.mockRejectedValue(new Error('Fail'));
      const w = factory({ containerId: 'abc123' });
      await nextTick();
      const updateBtn = [...document.body.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Update',
      );
      updateBtn!.click();
      await flushPromises();
      expect(document.body.textContent).toContain('Fail');

      await w.setProps({ containerId: 'other-id' });
      await nextTick();
      expect(document.body.textContent).not.toContain('Fail');
      w.unmount();
    });
  });

  describe('keyboard handling', () => {
    it('closes dialog on Escape key', async () => {
      const w = factory({ containerId: 'abc123' });
      await nextTick();
      const overlay = document.body.querySelector('.fixed') as HTMLElement | null;
      expect(overlay).toBeTruthy();
      overlay!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: false }));
      await nextTick();
      expect(w.emitted('update:containerId')).toEqual([[null]]);
      w.unmount();
    });

    it('confirms dialog on Enter key', async () => {
      mockUpdateContainer.mockResolvedValue(undefined);
      const w = factory({ containerId: 'abc123' });
      await nextTick();
      const overlay = document.body.querySelector('.fixed') as HTMLElement | null;
      expect(overlay).toBeTruthy();
      overlay!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: false }));
      await flushPromises();
      expect(mockUpdateContainer).toHaveBeenCalledWith('abc123');
      w.unmount();
    });

    it('does not confirm on Enter with modifier keys', async () => {
      mockUpdateContainer.mockResolvedValue(undefined);
      const w = factory({ containerId: 'abc123' });
      await nextTick();
      const overlay = document.body.querySelector('.fixed') as HTMLElement | null;
      expect(overlay).toBeTruthy();
      overlay!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: false }),
      );
      await flushPromises();
      expect(mockUpdateContainer).not.toHaveBeenCalled();
      w.unmount();
    });

    it('does not handle keyboard events when dialog is closed', async () => {
      const w = factory({ containerId: null });
      await nextTick();
      // No overlay rendered when dialog is closed
      expect(document.body.querySelector('.fixed')).toBeNull();
      expect(w.emitted('update:containerId')).toBeUndefined();
      w.unmount();
    });
  });

  describe('dialog semantics', () => {
    it('has correct ARIA attributes', async () => {
      const w = factory({ containerId: 'abc123' });
      await nextTick();
      const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement | null;
      expect(dialog?.getAttribute('aria-modal')).toBe('true');
      expect(dialog?.getAttribute('aria-labelledby')).toBe('container-update-dialog-title');
      expect(dialog?.getAttribute('aria-describedby')).toBe('container-update-dialog-desc');
      expect(document.getElementById('container-update-dialog-title')?.textContent).toContain(
        'Update container',
      );
      w.unmount();
    });
  });
});

describe('ContainerUpdateDialog focus', () => {
  let opener: HTMLButtonElement;
  let wrapper: ReturnType<typeof factory> | undefined;

  const dialog = () => document.body.querySelector('[role="dialog"]') as HTMLElement;
  const buttons = () => Array.from(dialog().querySelectorAll('button'));

  function press(key: string, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    (document.activeElement ?? document.body).dispatchEvent(event);
    return event;
  }

  async function open() {
    wrapper = factory({ containerName: 'nginx' });
    await wrapper.setProps({ containerId: 'abc123' });
    await flushPromises();
  }

  async function closed() {
    await wrapper?.setProps({ containerId: null });
    await flushPromises();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateMode.value = 'manual';
    mockUpdateContainer.mockResolvedValue(undefined);
    document.body.innerHTML = '';
    opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
  });

  it('focuses the dialog itself on open, without a ring', async () => {
    await open();
    expect(dialog().getAttribute('tabindex')).toBe('-1');
    expect(dialog().classList.contains('outline-none')).toBe(true);
    expect(document.activeElement).toBe(dialog());
  });

  it('keeps Tab and Shift+Tab inside the dialog', async () => {
    await open();
    expect(press('Tab', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(buttons()[1]);
    press('Tab');
    expect(document.activeElement).toBe(buttons()[0]);
  });

  it('closes on Escape without reaching listeners underneath, and returns focus', async () => {
    const below = vi.fn();
    globalThis.addEventListener('keydown', below);
    await open();
    const event = press('Escape');
    globalThis.removeEventListener('keydown', below);
    expect(event.defaultPrevented).toBe(true);
    expect(below).not.toHaveBeenCalled();
    expect(wrapper?.emitted('update:containerId')).toEqual([[null]]);
    await closed();
    expect(document.activeElement).toBe(opener);
  });

  it('confirms on Enter from the dialog but not on a held Enter', async () => {
    await open();
    press('Enter', { repeat: true });
    expect(mockUpdateContainer).not.toHaveBeenCalled();
    press('Enter');
    await flushPromises();
    expect(mockUpdateContainer).toHaveBeenCalledTimes(1);
  });

  it('keeps focus in the dialog while the update runs', async () => {
    mockUpdateContainer.mockReturnValue(new Promise(() => {}));
    await open();
    buttons()[1].focus();
    buttons()[1].click();
    expect(document.activeElement).toBe(dialog());
  });

  it('cancels the backdrop press so it cannot take focus back from the opener', async () => {
    await open();
    const event = new MouseEvent('pointerdown', { bubbles: true, cancelable: true });
    (dialog().parentElement as HTMLElement).dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(wrapper?.emitted('update:containerId')).toEqual([[null]]);
  });

  it('does not focus an opener that is gone', async () => {
    await open();
    opener.remove();
    await closed();
    expect(document.activeElement).not.toBe(opener);
  });
});
