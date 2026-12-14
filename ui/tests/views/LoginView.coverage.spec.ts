import { flushPromises, type VueWrapper } from '@vue/test-utils';
import { i18n } from '@/boot/i18n';
import LoginSecondFactorStep from '@/components/LoginSecondFactorStep.vue';
import LoginView from '@/views/LoginView.vue';
import { mountWithPlugins } from '../helpers/mount';

const state = await vi.hoisted(async () => {
  const { ref } = await import('vue');
  return {
    isDark: ref(false),
    query: { value: {} as Record<string, unknown> },
    push: vi.fn(),
  };
});

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: state.push }),
  useRoute: () => ({
    get query() {
      return state.query.value;
    },
  }),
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
  useTheme: () => ({ isDark: state.isDark }),
}));

import {
  cancelLoginChallenge,
  completeLoginChallenge,
  getOidcRedirection,
  getStrategies,
  loginBasic,
  setRememberMe,
} from '@/services/auth';

const mockGetStrategies = getStrategies as ReturnType<typeof vi.fn>;
const mockLoginBasic = loginBasic as ReturnType<typeof vi.fn>;
const mockComplete = completeLoginChallenge as ReturnType<typeof vi.fn>;
const mockCancel = cancelLoginChallenge as ReturnType<typeof vi.fn>;
const mockSetRememberMe = setRememberMe as ReturnType<typeof vi.fn>;
const mockGetOidcRedirection = getOidcRedirection as ReturnType<typeof vi.fn>;

const mounted: VueWrapper[] = [];
const t = (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {});

async function mountLogin(providers: unknown = [], errors: unknown = []) {
  mockGetStrategies.mockResolvedValue({ providers, errors });
  const wrapper = mountWithPlugins(LoginView);
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

function oidcButtons(wrapper: VueWrapper) {
  return wrapper.findAll('button[type="button"]').filter((button) => {
    return button.find('.app-icon-stub').exists() && button.text().length > 0;
  });
}

async function signIn(wrapper: VueWrapper) {
  await wrapper.get('input#username').setValue('admin');
  await wrapper.get('input#password').setValue('secret');
  await wrapper.get('form').trigger('submit');
  await flushPromises();
}

function stubLocation() {
  const assign = vi.fn();
  vi.stubGlobal('location', {
    ...window.location,
    origin: window.location.origin,
    href: window.location.href,
    assign,
  });
  return assign;
}

describe('LoginView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.isDark.value = false;
    state.query.value = {};
    mockSetRememberMe.mockResolvedValue(undefined);
    mockCancel.mockResolvedValue(undefined);
  });

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) {
      wrapper.unmount();
    }
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe('strategy payload parsing', () => {
    it('treats non-array providers and errors as empty', async () => {
      const wrapper = await mountLogin('nope', 'nope');
      expect(wrapper.text()).toContain(t('loginView.noMethods'));
    });

    it('drops malformed strategies and provider errors', async () => {
      const wrapper = await mountLogin(
        [
          null,
          'oidc',
          { type: 1, name: 'numeric-type' },
          { type: 'oidc', name: 7 },
          { type: 'oidc', name: 'Bad Redirect', redirect: 'yes' },
          { type: 'oidc', name: 'Kept', redirect: false },
        ],
        [],
      );
      const labels = oidcButtons(wrapper).map((button) => button.text());
      expect(labels).toEqual(['Kept']);

      const onlyErrors = await mountLogin(
        [],
        [null, { provider: 1, error: 'x' }, { provider: 'basic:Z', error: 'bad hash' }],
      );
      const alerts = onlyErrors.findAll('.dd-text-danger').map((el) => el.text());
      expect(alerts).toEqual([
        t('loginView.errors.providerBasic', { name: 'Z', error: 'bad hash' }),
      ]);
    });

    it.each([
      {
        provider: 'basic',
        message: t('loginView.errors.providerBasic', { name: 'default', error: 'e' }),
      },
      {
        provider: 'oidc:Okta',
        message: t('loginView.errors.providerOidc', { name: 'Okta', error: 'e' }),
      },
      {
        provider: 'oidc',
        message: t('loginView.errors.providerOidc', { name: 'default', error: 'e' }),
      },
      {
        provider: 'SAML:Corp:east',
        message: t('loginView.errors.providerNamed', {
          type: 'saml',
          name: 'Corp:east',
          error: 'e',
        }),
      },
      {
        provider: 'ldap',
        message: t('loginView.errors.providerGeneric', { provider: 'ldap', error: 'e' }),
      },
    ])('formats the $provider provider error', async ({ provider, message }) => {
      const wrapper = await mountLogin([], [{ provider, error: 'e' }]);
      expect(wrapper.text()).toContain(message);
    });
  });

  describe('OIDC buttons', () => {
    it.each([
      { names: ['One'], layout: 'grid-cols-1' },
      { names: ['One', 'Two'], layout: 'grid-cols-2' },
      { names: ['One', 'Two', 'Three'], layout: 'grid-cols-3' },
      { names: ['One', 'Two', 'Three', 'Four'], layout: 'flex-col' },
    ])('lays out $names.length provider(s) with $layout', async ({ names, layout }) => {
      const wrapper = await mountLogin(names.map((name) => ({ type: 'oidc', name })));
      const first = oidcButtons(wrapper)[0];
      expect(first?.element.parentElement?.className).toContain(layout);
    });

    it.each([
      ['GitLab', 'gitlab'],
      ['Microsoft', 'microsoft'],
      ['Azure AD', 'microsoft'],
      ['Okta', 'key'],
      ['Google', 'google'],
      ['Keycloak', 'sign-in'],
    ])('uses the %s icon', async (name, icon) => {
      const wrapper = await mountLogin([{ type: 'oidc', name }]);
      expect(oidcButtons(wrapper)[0]?.get('.app-icon-stub').attributes('data-icon')).toBe(icon);
    });

    it('redirects straight away for a single auto-redirect provider', async () => {
      const assign = stubLocation();
      const redirect = `${window.location.origin}/auth/oidc/Okta/cb`;
      mockGetOidcRedirection.mockResolvedValue({
        redirect,
        allowedOrigins: [window.location.origin],
      });
      await mountLogin([{ type: 'oidc', name: 'Okta', redirect: true }]);
      expect(mockSetRememberMe).toHaveBeenCalledWith(false);
      expect(assign).toHaveBeenCalledWith(redirect);
    });

    it('does not auto-redirect when basic auth is also offered', async () => {
      const assign = stubLocation();
      await mountLogin([
        { type: 'basic', name: 'basic' },
        { type: 'oidc', name: 'Okta', redirect: true },
      ]);
      expect(mockGetOidcRedirection).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
    });

    async function clickOidc(result: unknown) {
      const assign = stubLocation();
      mockGetOidcRedirection.mockResolvedValue(result);
      const wrapper = await mountLogin([{ type: 'oidc', name: 'Corp' }]);
      await oidcButtons(wrapper)[0]?.trigger('click');
      await flushPromises();
      return { wrapper, assign };
    }

    const failed = t('loginView.errors.oidcFailed', { name: 'Corp' });

    it.each([
      ['a non-object answer', null],
      ['an answer without a redirect', {}],
      ['a non-string redirect', { redirect: 5 }],
    ])('reports a failure for %s', async (_label, result) => {
      const { wrapper, assign } = await clickOidc(result);
      expect(wrapper.text()).toContain(failed);
      expect(assign).not.toHaveBeenCalled();
    });

    it('rejects a non-http redirect even when its origin is allowed', async () => {
      const { wrapper, assign } = await clickOidc({
        redirect: 'javascript:alert(1)',
        allowedOrigins: ['null'],
      });
      expect(wrapper.text()).toContain(failed);
      expect(assign).not.toHaveBeenCalled();
    });

    it('rejects a redirect when the backend lists no endpoints or origins', async () => {
      const { wrapper, assign } = await clickOidc({
        redirect: `${window.location.origin}/cb`,
        strictEndpoints: 'not-a-list',
        allowedOrigins: [],
      });
      expect(wrapper.text()).toContain(failed);
      expect(assign).not.toHaveBeenCalled();
    });

    it('falls back to the allowed origins when no strict endpoints are listed', async () => {
      const redirect = `${window.location.origin}/anywhere?x=1`;
      const { assign } = await clickOidc({ redirect, allowedOrigins: [window.location.origin] });
      expect(assign).toHaveBeenCalledWith(redirect);
    });

    it('rejects an origin that is not allowed', async () => {
      const { wrapper, assign } = await clickOidc({
        redirect: 'https://evil.example/cb',
        allowedOrigins: [window.location.origin],
      });
      expect(wrapper.text()).toContain(failed);
      expect(assign).not.toHaveBeenCalled();
    });

    it('matches a root-path redirect against its normalized endpoint key', async () => {
      const { assign } = await clickOidc({
        redirect: 'https://idp.example',
        strictEndpoints: ['https://idp.example/'],
      });
      expect(assign).toHaveBeenCalledWith('https://idp.example/');
    });
  });

  describe('post-login navigation', () => {
    it.each([
      ['/containers?filter=1', '/containers?filter=1'],
      ['/config?tab=groupPolicies', '/config?tab=groupPolicies'],
      ['//evil.example', '/'],
      ['https://evil.example', '/'],
      [['/a', '/b'], '/'],
      [undefined, '/'],
    ])('sends next=%j to %s', async (next, destination) => {
      state.query.value = next === undefined ? {} : { next };
      mockLoginBasic.mockResolvedValue({});
      const wrapper = await mountLogin([{ type: 'basic', name: 'basic' }]);
      await signIn(wrapper);
      expect(state.push).toHaveBeenCalledWith(destination);
    });
  });

  describe('second-factor challenge edges', () => {
    const futureIso = () => new Date(Date.now() + 300_000).toISOString();

    async function toCodeStep() {
      mockLoginBasic.mockResolvedValue({
        challenge: { id: 'challenge-id', expiresAt: futureIso(), methods: ['totp'] },
      });
      const wrapper = await mountLogin([{ type: 'basic', name: 'basic' }]);
      await signIn(wrapper);
      return wrapper;
    }

    it.each([
      ['a non-object challenge', { challenge: 'abc' }],
      ['a challenge without an id', { challenge: { id: 5 } }],
    ])('falls through to a normal login for %s', async (_label, payload) => {
      mockLoginBasic.mockResolvedValue(payload);
      const wrapper = await mountLogin([{ type: 'basic', name: 'basic' }]);
      await signIn(wrapper);
      expect(wrapper.findComponent(LoginSecondFactorStep).exists()).toBe(false);
      expect(state.push).toHaveBeenCalledWith('/');
    });

    it('treats a challenge with no expiry as already expired', async () => {
      mockLoginBasic.mockResolvedValue({ challenge: { id: 'challenge-id' } });
      const wrapper = await mountLogin([{ type: 'basic', name: 'basic' }]);
      await signIn(wrapper);
      expect(wrapper.findComponent(LoginSecondFactorStep).exists()).toBe(false);
      expect(wrapper.get('[role="alert"]').text()).toBe(t('loginView.errors.challengeExpired'));
      expect(wrapper.find('input#password').exists()).toBe(true);
    });

    it('ignores a second submit from the step while the first is in flight', async () => {
      let resolveComplete: (value: unknown) => void = () => undefined;
      mockComplete.mockReturnValue(new Promise((resolve) => (resolveComplete = resolve)));
      const wrapper = await toCodeStep();
      const step = wrapper.getComponent(LoginSecondFactorStep);

      step.vm.$emit('submit', { code: '123456' });
      step.vm.$emit('submit', { code: '123456' });
      await flushPromises();
      expect(mockComplete).toHaveBeenCalledTimes(1);

      resolveComplete({});
      await flushPromises();
      expect(state.push).toHaveBeenCalledTimes(1);
    });

    it('drops a late failure for a challenge that was cancelled meanwhile', async () => {
      let rejectComplete: (reason: unknown) => void = () => undefined;
      mockComplete.mockReturnValue(new Promise((_resolve, reject) => (rejectComplete = reject)));
      const wrapper = await toCodeStep();
      wrapper.getComponent(LoginSecondFactorStep).vm.$emit('submit', { code: '123456' });
      await flushPromises();
      await wrapper.get('button[data-testid="login-challenge-cancel"]').trigger('click');

      rejectComplete(Object.assign(new Error('late'), { status: 401 }));
      await flushPromises();
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
      expect(wrapper.find('input#password').exists()).toBe(true);
    });
  });

  describe('dark theme', () => {
    it('inverts the logo on the card and on the connection-lost overlay', async () => {
      state.isDark.value = true;
      const card = await mountLogin([{ type: 'basic', name: 'basic' }]);
      expect(card.get('img.login-logo').attributes('style')).toContain('invert(1)');

      mockGetStrategies.mockRejectedValue(new Error('offline'));
      const lost = mountWithPlugins(LoginView);
      mounted.push(lost);
      await flushPromises();
      const overlayLogo = lost.get('.disconnect-bounce img');
      expect(overlayLogo.attributes('style')).toContain('invert(1)');
      expect(overlayLogo.attributes('style')).toContain('rotate(180deg)');
    });

    it('leaves the logo untouched in the light theme', async () => {
      const wrapper = await mountLogin([{ type: 'basic', name: 'basic' }]);
      expect(wrapper.get('img.login-logo').attributes('style') ?? '').not.toContain('invert');
    });
  });
});
