<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { ROUTES } from '../router/routes';
import whaleLogo from '../assets/whale-logo.png';
import {
  cancelLoginChallenge,
  completeLoginChallenge,
  getOidcRedirection,
  getStrategies,
  loginBasic,
  setRememberMe,
} from '../services/auth';
import { useTheme } from '../theme/useTheme';
import { errorMessage } from '../utils/error';
import AppIconButton from '../components/AppIconButton.vue';
import LoginSecondFactorStep from '../components/LoginSecondFactorStep.vue';

const router = useRouter();
const route = useRoute();
const { isDark } = useTheme();
const { t, locale } = useI18n();

interface Strategy {
  type: string;
  name: string;
  redirect?: boolean;
}

interface AuthProviderError {
  provider: string;
  error: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isStrategy(value: unknown): value is Strategy {
  if (!isRecord(value)) {
    return false;
  }
  if (typeof value.type !== 'string' || typeof value.name !== 'string') {
    return false;
  }
  return typeof value.redirect === 'undefined' || typeof value.redirect === 'boolean';
}

function isAuthProviderError(value: unknown): value is AuthProviderError {
  return isRecord(value) && typeof value.provider === 'string' && typeof value.error === 'string';
}

function parseStrategies(value: unknown): Strategy[] {
  return Array.isArray(value) ? value.filter(isStrategy) : [];
}

function parseAuthProviderErrors(value: unknown): AuthProviderError[] {
  return Array.isArray(value) ? value.filter(isAuthProviderError) : [];
}

function extractOidcRedirect(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const redirect = value.redirect ?? value.url;
  return typeof redirect === 'string' ? redirect : undefined;
}

function extractStringArray(value: unknown, key: string): string[] {
  if (!isRecord(value) || !Array.isArray(value[key])) {
    return [];
  }
  return value[key].filter((item): item is string => typeof item === 'string');
}

function normalizePathname(pathname: string): string {
  const normalized = pathname.replace(/\/+$/, '');
  return normalized.length > 0 ? normalized : '/';
}

function toEndpointKey(url: URL): string {
  return `${url.origin}${normalizePathname(url.pathname)}`;
}

function isAllowedOidcRedirect(value: unknown, redirect: string): boolean {
  const parsedUrl = new URL(redirect, globalThis.location.origin);
  const isHttp = parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:';
  if (!isHttp) {
    return false;
  }

  const strictEndpoints = extractStringArray(value, 'strictEndpoints');
  if (strictEndpoints.length > 0) {
    return strictEndpoints.includes(toEndpointKey(parsedUrl));
  }

  const allowedOrigins = extractStringArray(value, 'allowedOrigins');
  if (allowedOrigins.length > 0) {
    return allowedOrigins.includes(parsedUrl.origin);
  }

  return false;
}

const strategies = ref<Strategy[]>([]);
const loading = ref(true);
const error = ref('');
const username = ref('');
const password = ref('');
const showPassword = ref(false);
const submitting = ref(false);
const rememberMe = ref(false);

interface ChallengeState {
  methods: string[];
  expiresAt: string;
}

// Notices are kept as keys so they re-render in the new language on a switch.
interface ChallengeNotice {
  key: string;
  seconds?: number;
}

// Mirrors the server, which drops a challenge after five wrong proofs.
const MAX_CHALLENGE_ATTEMPTS = 5;

const challenge = ref<ChallengeState | undefined>();
const challengeNotice = ref<ChallengeNotice | undefined>();
// The challenge id is a credential: it stays in this closure, never in
// reactive state, storage, the URL or a log line.
let challengeId: string | undefined;
let challengeAttempts = 0;
let challengeExpiryTimer: ReturnType<typeof setTimeout> | undefined;
const secondFactor = ref<{ focus: () => void } | null>(null);

const hasBasic = ref(false);
const oidcStrategies = ref<Strategy[]>([]);
const connectionLost = ref(false);
const authErrors = ref<AuthProviderError[]>([]);

const INITIAL_RETRY_DELAY_MS = 5_000;
const MAX_RETRY_DELAY_MS = 30_000;

let retryDelayMs = INITIAL_RETRY_DELAY_MS;
let connectivityTimer: ReturnType<typeof setTimeout> | undefined;
const oidcLayoutClass = computed(() => {
  const count = oidcStrategies.value.length;
  if (count <= 1) {
    return 'grid grid-cols-1 gap-3';
  }
  if (count === 2) {
    return 'grid grid-cols-2 gap-3';
  }
  if (count === 3) {
    return 'grid grid-cols-3 gap-3';
  }
  return 'flex flex-col gap-3';
});

onMounted(async () => {
  try {
    await loadStrategies();
  } catch (failure: unknown) {
    if (!showRateLimitNotice(failure)) {
      error.value = t('loginView.errors.loadFailed');
      connectionLost.value = true;
      scheduleConnectivityRetry();
    }
  } finally {
    loading.value = false;
  }
});

const destination = computed(() => {
  const next = route.query.next;
  return typeof next === 'string' &&
    next.startsWith('/') &&
    !next.startsWith('//') &&
    !next.includes('\\')
    ? next
    : ROUTES.DASHBOARD;
});
const destinationPath = computed(() => destination.value.split(/[?#]/, 1)[0]);

function navigateAfterLogin() {
  router.push(destination.value);
}

function clearChallengeExpiryTimer() {
  if (challengeExpiryTimer) {
    clearTimeout(challengeExpiryTimer);
    challengeExpiryTimer = undefined;
  }
}

function endChallenge(notice?: ChallengeNotice) {
  clearChallengeExpiryTimer();
  challengeId = undefined;
  challengeAttempts = 0;
  challenge.value = undefined;
  challengeNotice.value = notice;
}

function beginChallenge(payload: Record<string, unknown>): boolean {
  const candidate = payload.challenge;
  if (!isRecord(candidate) || typeof candidate.id !== 'string') {
    return false;
  }
  const expiresAt = typeof candidate.expiresAt === 'string' ? candidate.expiresAt : '';
  const methods = extractStringArray(candidate, 'methods');
  challengeId = candidate.id;
  challengeAttempts = 0;
  challenge.value = { methods, expiresAt };
  challengeNotice.value = undefined;
  password.value = '';
  showPassword.value = false;

  const remainingMs = new Date(expiresAt).getTime() - Date.now();
  if (Number.isNaN(remainingMs) || remainingMs <= 0) {
    endChallenge({ key: 'challengeExpired' });
    return true;
  }
  challengeExpiryTimer = setTimeout(() => {
    // The server has already dropped it by now; there is nothing to cancel.
    endChallenge({ key: 'challengeExpired' });
  }, remainingMs);
  return true;
}

async function handleBasicLogin() {
  if (submitting.value) {
    return;
  }
  error.value = '';
  challengeNotice.value = undefined;
  submitting.value = true;
  try {
    const result: unknown = await loginBasic(username.value, password.value, rememberMe.value);
    if (isRecord(result) && 'challenge' in result && beginChallenge(result)) {
      return;
    }
    navigateAfterLogin();
  } catch (loginError: unknown) {
    const loginErrorMessage = errorMessage(loginError).trim();
    if (
      loginErrorMessage.length === 0 ||
      loginErrorMessage === 'Username or password error' ||
      loginErrorMessage === 'Unauthorized'
    ) {
      error.value = t('loginView.errors.invalidCredentials');
    } else {
      error.value = loginErrorMessage;
    }
  } finally {
    submitting.value = false;
  }
}

function challengeFailureNotice(failure: unknown): ChallengeNotice {
  const status = isRecord(failure) && typeof failure.status === 'number' ? failure.status : 0;
  if (status === 401) {
    return { key: 'challengeInvalid' };
  }
  if (status === 400) {
    return { key: 'challengeMalformed' };
  }
  if (status === 423 || status === 429) {
    const seconds = isRecord(failure) ? failure.retryAfterSeconds : undefined;
    return typeof seconds === 'number'
      ? { key: 'challengeLocked', seconds }
      : { key: 'challengeLockedLater' };
  }
  return { key: 'challengeUnavailable' };
}

async function handleChallengeSubmit(proof: { code: string } | { recoveryCode: string }) {
  const id = challengeId;
  if (submitting.value || id === undefined) {
    return;
  }
  challengeNotice.value = undefined;
  submitting.value = true;
  try {
    await completeLoginChallenge(id, proof, rememberMe.value);
    if (challengeId !== id) {
      return;
    }
    endChallenge();
    navigateAfterLogin();
  } catch (failure: unknown) {
    if (challengeId !== id) {
      return;
    }
    const notice = challengeFailureNotice(failure);
    if (notice.key === 'challengeInvalid') {
      challengeAttempts += 1;
      if (challengeAttempts >= MAX_CHALLENGE_ATTEMPTS) {
        endChallenge({ key: 'challengeExpired' });
        return;
      }
    }
    challengeNotice.value = notice;
    await nextTick();
    secondFactor.value?.focus();
  } finally {
    submitting.value = false;
  }
}

function handleChallengeCancel() {
  const id = challengeId;
  endChallenge();
  if (id !== undefined) {
    void cancelLoginChallenge(id);
  }
}

function formatRetryTime(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  const [unit, amount] = seconds < 60 ? ['second', Math.max(1, seconds)] : ['minute', minutes];
  return new Intl.NumberFormat(locale.value, {
    style: 'unit',
    unit: unit as string,
    unitDisplay: 'long',
  }).format(amount as number);
}

const challengeNoticeText = computed(() => {
  const notice = challengeNotice.value;
  if (!notice) {
    return '';
  }
  if (notice.seconds !== undefined) {
    return t(`loginView.errors.${notice.key}`, { time: formatRetryTime(notice.seconds) });
  }
  return t(`loginView.errors.${notice.key}`);
});

async function handleOidc(name: string) {
  try {
    await setRememberMe(rememberMe.value);
    const result = await getOidcRedirection(name);
    const redirect = extractOidcRedirect(result);

    if (typeof redirect === 'string' && isAllowedOidcRedirect(result, redirect)) {
      const parsedUrl = new URL(redirect, globalThis.location.origin);
      globalThis.location.assign(parsedUrl.toString());
      return;
    }
    error.value = t('loginView.errors.oidcFailed', { name });
  } catch {
    error.value = t('loginView.errors.oidcFailed', { name });
  }
}

function oidcIcon(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes('github')) return 'github';
  if (lower.includes('gitlab')) return 'gitlab';
  if (lower.includes('google')) return 'google';
  if (lower.includes('microsoft') || lower.includes('azure')) return 'microsoft';
  if (lower.includes('okta')) return 'key';
  return 'sign-in';
}

async function loadStrategies() {
  const response = await getStrategies();
  const data = parseStrategies(response.providers);
  strategies.value = data;
  hasBasic.value = data.some((s: Strategy) => s.type === 'basic');
  oidcStrategies.value = data.filter((s: Strategy) => s.type === 'oidc');
  authErrors.value = parseAuthProviderErrors(response.errors);
  error.value = '';
  connectionLost.value = false;
  retryDelayMs = INITIAL_RETRY_DELAY_MS;
  clearConnectivityRetry();

  // If anonymous strategy exists, skip login entirely
  if (data.some((s: Strategy) => s.type === 'anonymous')) {
    navigateAfterLogin();
    return;
  }

  // If only one OIDC provider with auto-redirect, go straight there
  if (!hasBasic.value && oidcStrategies.value.length === 1 && oidcStrategies.value[0].redirect) {
    await handleOidc(oidcStrategies.value[0].name);
  }
}

function formatAuthProviderError(authProviderError: AuthProviderError): string {
  const [rawType, ...nameParts] = authProviderError.provider.split(':');
  const providerType = rawType?.toLowerCase() ?? '';
  const providerName = nameParts.join(':').trim();

  if (providerType === 'basic') {
    return t('loginView.errors.providerBasic', {
      name: providerName || 'default',
      error: authProviderError.error,
    });
  }
  if (providerType === 'oidc') {
    return t('loginView.errors.providerOidc', {
      name: providerName || 'default',
      error: authProviderError.error,
    });
  }
  if (providerName.length > 0) {
    return t('loginView.errors.providerNamed', {
      type: providerType,
      name: providerName,
      error: authProviderError.error,
    });
  }
  return t('loginView.errors.providerGeneric', {
    provider: authProviderError.provider,
    error: authProviderError.error,
  });
}

async function checkConnectivity() {
  try {
    await loadStrategies();
  } catch (failure: unknown) {
    if (!showRateLimitNotice(failure)) {
      connectionLost.value = true;
      scheduleConnectivityRetry();
    }
  }
}

/**
 * A 429 means the server answered and is rate limiting us, which is not a lost
 * connection. Show how long to wait and retry once that time has passed.
 */
function showRateLimitNotice(failure: unknown): boolean {
  if (!isRecord(failure) || failure.status !== 429) {
    return false;
  }
  const seconds =
    typeof failure.retryAfterSeconds === 'number' ? failure.retryAfterSeconds : undefined;
  error.value =
    seconds === undefined
      ? t('loginView.errors.rateLimitedLater')
      : t('loginView.errors.rateLimited', { time: formatRetryTime(seconds) });
  connectionLost.value = false;
  scheduleConnectivityRetry(seconds === undefined ? undefined : Math.max(1, seconds) * 1000);
  return true;
}

function scheduleConnectivityRetry(delayOverrideMs?: number) {
  clearConnectivityRetry();
  connectivityTimer = setTimeout(checkConnectivity, delayOverrideMs ?? retryDelayMs);
  if (delayOverrideMs === undefined) {
    retryDelayMs = Math.min(retryDelayMs * 2, MAX_RETRY_DELAY_MS);
  }
}

function clearConnectivityRetry() {
  if (connectivityTimer) {
    clearTimeout(connectivityTimer);
    connectivityTimer = undefined;
  }
}

onUnmounted(() => {
  clearConnectivityRetry();
  handleChallengeCancel();
});
</script>

<template>
  <div class="min-h-screen flex items-center justify-center px-4 py-8 dd-bg">
    <!-- Login card — starts invisible, fades in once strategies are loaded -->
    <Transition name="login-card">
      <div
        v-if="!loading"
        class="w-full dd-rounded-lg overflow-hidden"
        style="max-width: var(--dd-layout-dialog-max-width); background-color: var(--dd-bg-card); box-shadow: var(--dd-shadow-modal);"
      >
      <div class="p-8">
        <!-- Logo -->
        <div class="flex justify-center mb-5">
          <img :src="whaleLogo" alt="Drydock" class="h-20 w-auto login-logo" :style="isDark ? { filter: 'invert(1)' } : {}" />
        </div>

        <!-- Heading -->
        <h1 class="text-lg font-semibold text-center mb-6 dd-text">
          {{ t('loginView.heading') }}
        </h1>

        <!-- Error message -->
        <div
          v-if="error"
          role="alert"
          class="mb-4 px-3 py-2 text-xs dd-rounded dd-bg-danger-muted dd-text-danger"
        >
          {{ error }}
        </div>

        <!-- Second-factor notices (wrong code, lockout, expiry, service fault) -->
        <div
          v-if="challengeNoticeText"
          role="alert"
          class="mb-4 px-3 py-2 text-xs dd-rounded dd-bg-danger-muted dd-text-danger"
        >
          {{ challengeNoticeText }}
        </div>

        <!-- Second-factor step -->
        <LoginSecondFactorStep
          v-if="challenge"
          ref="secondFactor"
          :methods="challenge.methods"
          :expires-at="challenge.expiresAt"
          :submitting="submitting"
          @submit="handleChallengeSubmit"
          @cancel="handleChallengeCancel"
        />

        <!-- Basic auth form -->
        <form v-if="hasBasic && !challenge" @submit.prevent="handleBasicLogin" class="space-y-5">
          <div>
            <label for="username" class="block text-2xs-plus font-medium uppercase tracking-wider mb-2.5 dd-text-muted">
              {{ t('loginView.username.label') }}
            </label>
            <input
              v-model="username"
              id="username"
              name="username"
              type="text"
              autocomplete="username"
              required
              class="w-full px-3 py-2.5 text-sm dd-rounded dd-text dd-placeholder outline-none transition-colors"
              style="background-color: var(--dd-bg-inset);"
              :placeholder="t('loginView.username.placeholder')"
            />
          </div>

          <div>
            <label for="password" class="block text-2xs-plus font-medium uppercase tracking-wider mb-2.5 dd-text-muted">
              {{ t('loginView.password.label') }}
            </label>
            <div class="relative">
              <input
                v-model="password"
                id="password"
                name="password"
                :type="showPassword ? 'text' : 'password'"
                autocomplete="current-password"
                required
                class="w-full px-3 py-2.5 pr-10 text-sm dd-rounded dd-text dd-placeholder outline-none transition-colors"
                style="background-color: var(--dd-bg-inset);"
                :placeholder="t('loginView.password.placeholder')"
              />
              <AppIconButton
                :icon="showPassword ? 'eye-slash' : 'eye'"
                size="xs"
                variant="muted"
                :aria-label="showPassword ? t('loginView.password.hide') : t('loginView.password.show')"
                class="absolute right-3 top-1/2 -translate-y-1/2"
                @click="showPassword = !showPassword"
              />
            </div>
          </div>

          <AppButton size="none" variant="plain" weight="none"
            type="submit"
            :disabled="submitting"
            class="w-full py-2.5 text-sm font-semibold dd-rounded transition-colors cursor-pointer"
            style="background-color: var(--dd-primary); color: var(--dd-primary-fg);"
          >
            <template v-if="submitting">
              <AppIcon name="spinner" :size="14" class="dd-spin mr-2" />
              {{ t('loginView.submit.signingIn') }}
            </template>
            <template v-else>{{ t('loginView.submit.signIn') }}</template>
          </AppButton>
        </form>

        <!-- OIDC separator (only if both basic and OIDC exist) -->
        <div v-if="!challenge && hasBasic && oidcStrategies.length > 0" class="flex items-center gap-3 my-6">
          <div class="flex-1 h-px" style="background-color: var(--dd-border-strong);" />
          <span class="text-2xs-plus dd-text-muted">{{ t('loginView.separator') }}</span>
          <div class="flex-1 h-px" style="background-color: var(--dd-border-strong);" />
        </div>

        <!-- OIDC provider buttons -->
        <div v-if="!challenge && oidcStrategies.length > 0" :class="oidcLayoutClass">
          <AppButton size="none" variant="plain" weight="none"
            v-for="strategy in oidcStrategies"
            :key="strategy.name"
            type="button"
            class="flex items-center justify-center gap-2 py-2 text-xs font-medium dd-rounded dd-text-secondary transition-colors hover:dd-bg-elevated cursor-pointer"
            style="background-color: var(--dd-bg-inset);"
            @click="handleOidc(strategy.name)"
          >
            <AppIcon :name="oidcIcon(strategy.name)" :size="13" />
            {{ strategy.name }}
          </AppButton>
        </div>

        <!-- Remember me (shown for all auth methods) -->
        <label v-if="!challenge && (hasBasic || oidcStrategies.length > 0)"
               class="flex items-center gap-2 mt-4 cursor-pointer select-none">
          <input
            v-model="rememberMe"
            type="checkbox"
            class="w-3.5 h-3.5 dd-rounded-sm accent-[var(--dd-primary)]"
          />
          <span class="text-2xs-plus dd-text-muted">{{ t('loginView.rememberMe') }}</span>
        </label>

        <!-- No strategies available -->
        <div v-if="!challenge && !hasBasic && oidcStrategies.length === 0" class="text-center text-sm">
          <div v-if="authErrors.length > 0" class="mt-3 text-left space-y-2">
            <div
              v-for="(authProviderError, index) in authErrors"
              :key="index"
              class="px-3 py-2 text-xs dd-rounded dd-bg-danger-muted dd-text-danger"
            >
              {{ formatAuthProviderError(authProviderError) }}
            </div>
          </div>
          <p v-else class="dd-text-muted">{{ t('loginView.noMethods') }}</p>
        </div>
      </div>
      <div v-if="destinationPath && destinationPath !== ROUTES.DASHBOARD" data-test="login-destination" class="dd-bg-elevated px-6 py-3 text-xs dd-text-secondary text-center">
        {{ t('loginView.destination') }} <bdi class="break-all font-semibold">{{ destinationPath }}</bdi>
      </div>
      </div>
    </Transition>

    <!-- Connection Lost Overlay -->
    <Transition name="fade">
      <div v-if="connectionLost"
           class="fixed inset-0 z-modal bg-black/70 backdrop-blur-sm flex items-center justify-center">
        <div class="w-full max-w-[var(--dd-layout-overlay-max-width)] mx-4 dd-rounded-lg overflow-hidden shadow-2xl text-center"
             :style="{ backgroundColor: 'var(--dd-bg-card)', border: '1px solid var(--dd-border-strong)' }">
          <div class="flex flex-col items-center px-6 py-8 gap-3">
            <div class="disconnect-bounce h-10 mb-1">
              <img :src="whaleLogo" alt="" class="h-10 w-auto"
                   :style="[{ transform: 'rotate(180deg) scaleX(-1)' }, isDark ? { filter: 'invert(1)' } : {}]" />
            </div>
            <h2 class="text-sm font-bold dd-text">{{ t('loginView.connectionLost.title') }}</h2>
            <p class="text-2xs-plus dd-text-muted leading-relaxed">
              {{ t('loginView.connectionLost.body') }}
            </p>
            <div class="flex items-center gap-2 mt-1">
              <AppIcon name="spinner" :size="12" class="dd-spin dd-text-muted" />
              <span class="text-2xs dd-text-muted">{{ t('loginView.connectionLost.reconnecting') }}</span>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
@media (prefers-reduced-motion: no-preference) {
  .login-logo {
    animation: bounce var(--dd-duration-pulse) ease-in-out 1;
  }
}
@keyframes bounce {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(var(--dd-motion-bounce-y)); }
}
.login-card-enter-active {
  transition: opacity var(--dd-duration-emphasis) ease, transform var(--dd-duration-emphasis) ease;
}
.login-card-enter-from {
  opacity: 0;
  transform: translateY(var(--dd-motion-card-enter-y));
}
.fade-enter-active, .fade-leave-active {
  transition: opacity var(--dd-duration-enter) ease;
}
.fade-enter-from, .fade-leave-to {
  opacity: 0;
}
.disconnect-bounce {
  animation: bounce var(--dd-duration-pulse) ease-in-out infinite;
}
</style>
