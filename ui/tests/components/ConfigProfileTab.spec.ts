import { flushPromises } from '@vue/test-utils';
import ConfigProfileTab from '@/components/config/ConfigProfileTab.vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { revokeOtherSessions } from '@/services/auth';
import * as service from '@/services/totp-factor';
import { useToastStore } from '@/stores/toast';
import { mountWithPlugins } from '../helpers/mount';

vi.mock('@/services/totp-factor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/totp-factor')>();
  return { ...actual, getTotpFactor: vi.fn() };
});

vi.mock('@/services/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/auth')>();
  return { ...actual, revokeOtherSessions: vi.fn() };
});

const profileData = {
  username: 'eve',
  displayName: 'Eve',
  email: '',
  role: 'admin',
  provider: 'basic',
  lastLogin: '',
  sessions: 1,
};

describe('ConfigProfileTab', () => {
  it('carries the two-factor section below the profile card', async () => {
    vi.mocked(service.getTotpFactor).mockResolvedValue({
      status: 'unenrolled',
      recoveryCodesRemaining: 0,
      managementAllowed: true,
    });

    const wrapper = mountWithPlugins(ConfigProfileTab, {
      props: {
        profileInitials: 'E',
        profileDisplayName: 'Eve',
        profileData,
        profileLoading: false,
        profileError: '',
      },
    });
    await flushPromises();

    expect(wrapper.text()).toContain('Two-factor authentication');
    expect(wrapper.find('[data-testid="totp-enable"]').exists()).toBe(true);
    wrapper.unmount();
  });

  describe('sign out other sessions', () => {
    function mountTab(data: typeof profileData & { sessionLogin?: boolean }) {
      vi.mocked(service.getTotpFactor).mockResolvedValue({
        status: 'unenrolled',
        recoveryCodesRemaining: 0,
        managementAllowed: true,
      });
      return mountWithPlugins(ConfigProfileTab, {
        props: {
          profileInitials: 'E',
          profileDisplayName: 'Eve',
          profileData: data,
          profileLoading: false,
          profileError: '',
        },
      });
    }

    afterEach(() => {
      useConfirmDialog().dismiss();
      vi.mocked(revokeOtherSessions).mockReset();
    });

    it('hides the button unless the profile is a session login', async () => {
      const wrapper = mountTab(profileData);
      await flushPromises();
      expect(wrapper.find('[data-testid="sign-out-other-sessions"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it('asks first, then signs out the others, toasts the count and asks for a refresh', async () => {
      vi.mocked(revokeOtherSessions).mockResolvedValue(3);
      const wrapper = mountTab({ ...profileData, sessionLogin: true });
      await flushPromises();

      await wrapper.get('[data-testid="sign-out-other-sessions"]').trigger('click');
      expect(useConfirmDialog().visible.value).toBe(true);
      expect(revokeOtherSessions).not.toHaveBeenCalled();

      await useConfirmDialog().accept();
      await flushPromises();

      expect(revokeOtherSessions).toHaveBeenCalledTimes(1);
      expect(wrapper.emitted('refresh')).toHaveLength(1);
      expect(useToastStore().visibleToasts.some((toast) => toast.title.includes('3'))).toBe(true);
      wrapper.unmount();
    });

    it('does nothing when the confirmation is dismissed', async () => {
      const wrapper = mountTab({ ...profileData, sessionLogin: true });
      await flushPromises();

      await wrapper.get('[data-testid="sign-out-other-sessions"]').trigger('click');
      useConfirmDialog().dismiss();
      await flushPromises();

      expect(revokeOtherSessions).not.toHaveBeenCalled();
      wrapper.unmount();
    });

    it('shows an error and does not refresh when the call fails', async () => {
      vi.mocked(revokeOtherSessions).mockRejectedValue(new Error('boom'));
      const wrapper = mountTab({ ...profileData, sessionLogin: true });
      await flushPromises();

      await wrapper.get('[data-testid="sign-out-other-sessions"]').trigger('click');
      await useConfirmDialog().accept();
      await flushPromises();

      expect(wrapper.get('[data-testid="sign-out-other-sessions-error"]').text()).toContain(
        'Unable to sign out other sessions',
      );
      expect(wrapper.emitted('refresh')).toBeUndefined();
      wrapper.unmount();
    });
  });
});
