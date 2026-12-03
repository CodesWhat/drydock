<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useConfirmDialog } from '../../composables/useConfirmDialog';
import { useToast } from '../../composables/useToast';
import { revokeOtherSessions } from '../../services/auth';
import ConfigTotpFactor from './ConfigTotpFactor.vue';

const { t } = useI18n();
const { require: requireConfirm } = useConfirmDialog();
const { addToast } = useToast();

interface ProfileData {
  username: string;
  displayName: string;
  email: string;
  role: string;
  provider: string;
  lastLogin: string;
  sessions: number;
  /** True when the caller is signed in with a session rather than a key or header. */
  sessionLogin?: boolean;
}

const props = defineProps<{
  profileInitials: string;
  profileDisplayName: string;
  profileData: ProfileData;
  profileLoading: boolean;
  profileError: string;
}>();

const emit = defineEmits<{ refresh: [] }>();

const signingOut = ref(false);
const signOutError = ref('');

function confirmSignOutOthers() {
  requireConfirm({
    header: t('configView.profile.signOutOthers.header'),
    message: t('configView.profile.signOutOthers.message'),
    acceptLabel: t('configView.profile.signOutOthers.accept'),
    rejectLabel: t('common.cancel'),
    severity: 'danger',
    accept: performSignOutOthers,
  });
}

async function performSignOutOthers() {
  signingOut.value = true;
  signOutError.value = '';
  try {
    const count = await revokeOtherSessions();
    addToast(t('configView.profile.signOutOthers.success', { count }), { tone: 'success' });
    emit('refresh');
  } catch {
    signOutError.value = t('configView.profile.signOutOthers.error');
  } finally {
    signingOut.value = false;
  }
}
</script>

<template>
  <div class="space-y-6">
    <div
      class="dd-rounded overflow-hidden"
      :style="{
        backgroundColor: 'var(--dd-bg-card)',
      }"
    >
      <div class="px-5 py-5 flex items-center gap-4">
        <div
          class="w-12 h-12 rounded-full flex items-center justify-center dd-text-heading-page shrink-0"
          style="background: var(--dd-primary); color: var(--dd-primary-fg);"
        >
          {{ props.profileInitials }}
        </div>
        <div class="min-w-0">
          <div class="dd-text-heading-section dd-text truncate">{{ props.profileDisplayName }}</div>
          <div class="dd-text-card-description truncate">
            {{ props.profileData.email || props.profileData.username || '—' }}
          </div>
          <span
            v-if="props.profileData.role"
            class="badge dd-text-badge-xs mt-1 inline-flex"
            :style="{ backgroundColor: 'var(--dd-primary-muted)', color: 'var(--dd-primary-badge)' }"
          >
            {{ props.profileData.role }}
          </span>
        </div>
      </div>
      <div class="p-5 space-y-4">
        <div v-if="props.profileLoading" class="flex items-center justify-center gap-2 dd-text-body dd-text-muted py-4">
          <AppIcon name="refresh" :size="12" class="animate-spin" />
          {{ t('configView.profile.loading') }}
        </div>
        <div
          v-else-if="props.profileError"
          class="dd-text-body px-3 py-2 dd-rounded"
          :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }"
        >
          {{ props.profileError }}
        </div>
        <template v-else>
          <div class="flex items-center justify-between py-2" :style="{ borderBottom: '1px solid var(--dd-border)' }">
            <span class="dd-text-label dd-text-muted">{{ t('configView.profile.fields.username') }}</span>
            <span class="dd-text-value font-medium dd-text">{{ props.profileData.username || '—' }}</span>
          </div>
          <div class="flex items-center justify-between py-2" :style="{ borderBottom: '1px solid var(--dd-border)' }">
            <span class="dd-text-label dd-text-muted">{{ t('configView.profile.fields.email') }}</span>
            <span class="dd-text-value font-medium dd-text">{{ props.profileData.email || '—' }}</span>
          </div>
          <div class="flex items-center justify-between py-2" :style="{ borderBottom: '1px solid var(--dd-border)' }">
            <span class="dd-text-label dd-text-muted">{{ t('configView.profile.fields.role') }}</span>
            <span class="dd-text-value font-medium dd-text">{{ props.profileData.role || '—' }}</span>
          </div>
          <div class="flex items-center justify-between py-2" :style="{ borderBottom: '1px solid var(--dd-border)' }">
            <span class="dd-text-label dd-text-muted">{{ t('configView.profile.fields.provider') }}</span>
            <span class="dd-text-value font-medium dd-text">{{ props.profileData.provider || '—' }}</span>
          </div>
          <div class="flex items-center justify-between py-2" :style="{ borderBottom: '1px solid var(--dd-border)' }">
            <span class="dd-text-label dd-text-muted">{{ t('configView.profile.fields.lastLogin') }}</span>
            <span class="dd-text-value font-medium dd-text">{{ props.profileData.lastLogin || '—' }}</span>
          </div>
          <div class="flex items-center justify-between py-2">
            <span class="dd-text-label dd-text-muted">{{ t('configView.profile.fields.activeSessions') }}</span>
            <span class="dd-text-value font-medium dd-text">{{ props.profileData.sessions }}</span>
          </div>
          <div v-if="props.profileData.sessionLogin" class="space-y-2">
            <button
              type="button"
              class="px-3 py-1.5 dd-rounded dd-text-body font-medium"
              data-testid="sign-out-other-sessions"
              :disabled="signingOut"
              :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }"
              @click="confirmSignOutOthers"
            >
              {{ t('configView.profile.signOutOthers.button') }}
            </button>
            <div
              v-if="signOutError"
              class="dd-text-body px-3 py-2 dd-rounded"
              data-testid="sign-out-other-sessions-error"
              :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }"
            >
              {{ signOutError }}
            </div>
          </div>
        </template>
      </div>
    </div>

    <ConfigTotpFactor />
  </div>
</template>
