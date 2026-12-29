import { flushPromises } from '@vue/test-utils';
import { ref } from 'vue';
import LoginView from '@/views/LoginView.vue';
import { mountWithPlugins } from '../helpers/mount';

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ query: {} }),
}));

vi.mock('@/services/auth', () => ({
  getStrategies: vi.fn(),
  loginBasic: vi.fn(),
  completeLoginChallenge: vi.fn(),
  cancelLoginChallenge: vi.fn(),
  setRememberMe: vi.fn(),
  getOidcRedirection: vi.fn(),
}));

vi.mock('@/theme/useTheme', () => ({
  useTheme: vi.fn(() => ({ isDark: ref(false) })),
}));

import { getStrategies, loginBasic } from '@/services/auth';

async function mountLogin() {
  vi.mocked(getStrategies).mockResolvedValue({
    providers: [{ type: 'basic', name: 'basic' }],
    errors: [],
  });
  const wrapper = mountWithPlugins(LoginView);
  await flushPromises();
  return wrapper;
}

describe('LoginView accessibility', () => {
  it.each(['username', 'password'])('ties the visible label to the %s input', async (field) => {
    const wrapper = await mountLogin();
    expect(wrapper.find(`label[for="${field}"]`).exists()).toBe(true);
    wrapper.unmount();
  });

  it('keeps the password reveal button in the tab order', async () => {
    const wrapper = await mountLogin();
    const toggle = wrapper.get('button[aria-label="Show password"]');
    expect(toggle.attributes('tabindex')).not.toBe('-1');
    wrapper.unmount();
  });

  it('announces a rejected sign-in', async () => {
    vi.mocked(loginBasic).mockRejectedValue(new Error('Username or password error'));
    const wrapper = await mountLogin();
    await wrapper.get('#username').setValue('admin');
    await wrapper.get('#password').setValue('wrong');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).not.toBe('');
    wrapper.unmount();
  });
});
