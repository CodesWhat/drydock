<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import DataTable, { type DataTableColumn } from '../../components/DataTable.vue';
import { useConfirmDialog } from '../../composables/useConfirmDialog';
import {
  createUser,
  deleteUser,
  listUsers,
  updateUser,
  type UserRole,
  type UserView,
  UsersHttpError,
} from '../../services/users';
import { errorMessage } from '../../utils/error';

const { t } = useI18n();
const { require: requireConfirm } = useConfirmDialog();

const ROLES: readonly UserRole[] = ['viewer', 'operator', 'admin'];
const USERNAME_PATTERN = /^[A-Za-z0-9._@-]{1,64}$/;
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 1024;

const users = ref<UserView[]>([]);
const loading = ref(true);
const loadError = ref('');
const actionError = ref('');

const showForm = ref(false);
const submitting = ref(false);
const formUsername = ref('');
const formPassword = ref('');
const formRole = ref<UserRole>('viewer');
const formTouched = ref(false);

const resetTarget = ref<UserView | null>(null);
const resetPassword = ref('');
const resetTouched = ref(false);

const pendingRoleIds = ref<Set<string>>(new Set());
let refetchSeq = 0;
let formSession = 0;

const columns = computed<DataTableColumn[]>(() => [
  {
    key: 'username',
    label: t('usersTab.columns.username'),
    sortable: false,
    size: 200,
    minSize: 140,
    maxSize: 360,
    flex: 1,
    align: 'text-left',
    overflow: 'truncate',
    px: 'px-3',
  },
  {
    key: 'role',
    label: t('usersTab.columns.role'),
    sortable: false,
    size: 150,
    minSize: 120,
    maxSize: 220,
    align: 'text-left',
    px: 'px-3',
  },
  {
    key: 'source',
    label: t('usersTab.columns.source'),
    sortable: false,
    size: 130,
    minSize: 100,
    maxSize: 200,
    align: 'text-left',
    px: 'px-3',
  },
  {
    key: 'status',
    label: t('usersTab.columns.status'),
    sortable: false,
    size: 160,
    minSize: 110,
    maxSize: 240,
    align: 'text-left',
    px: 'px-3',
  },
  {
    key: 'twoFactor',
    label: t('usersTab.columns.twoFactor'),
    sortable: false,
    size: 90,
    minSize: 70,
    maxSize: 140,
    align: 'text-left',
    px: 'px-3',
  },
]);

const roleOptions = computed(() =>
  ROLES.map((role) => ({ id: role, label: t(`usersTab.roles.${role}`) })),
);

const hasEnvironmentUsers = computed(() => users.value.some((u) => u.source === 'environment'));

function isStaticTableRow() {
  return false;
}

function usernameValid(value: string): boolean {
  return USERNAME_PATTERN.test(value);
}

/** The first problem with a password, or undefined. The server stays the authority. */
function passwordProblem(value: string): string | undefined {
  if (value.length < MIN_PASSWORD_LENGTH || value.length > MAX_PASSWORD_LENGTH) {
    return t('usersTab.validation.password');
  }
  if (value.includes(':')) {
    return t('usersTab.validation.passwordColon');
  }
  return undefined;
}

const usernameError = computed(() =>
  formTouched.value && !usernameValid(formUsername.value)
    ? t('usersTab.validation.username')
    : undefined,
);
const passwordError = computed(() =>
  formTouched.value ? passwordProblem(formPassword.value) : undefined,
);
const resetError = computed(() =>
  resetTouched.value ? passwordProblem(resetPassword.value) : undefined,
);

const formValid = computed(
  () => usernameValid(formUsername.value) && passwordProblem(formPassword.value) === undefined,
);
const resetValid = computed(() => passwordProblem(resetPassword.value) === undefined);

function statusStyle(user: UserView): Record<string, string> {
  return user.disabled
    ? { backgroundColor: 'var(--dd-warning-muted)', color: 'var(--dd-warning-badge)' }
    : { backgroundColor: 'var(--dd-success-muted)', color: 'var(--dd-success-badge)' };
}

function sourceStyle(user: UserView): Record<string, string> {
  return user.source === 'environment'
    ? { backgroundColor: 'var(--dd-primary-muted)', color: 'var(--dd-primary-badge)' }
    : { backgroundColor: 'var(--dd-neutral-muted)', color: 'var(--dd-text-muted)' };
}

/** A specific message per 409 reason and for a 404, the server's text otherwise. */
function describeError(e: unknown, fallback: string): string {
  if (e instanceof UsersHttpError) {
    if (e.status === 404) {
      return t('usersTab.errors.notFound');
    }
    if (e.status === 409) {
      switch (e.reason) {
        case 'last-admin':
          return t('usersTab.errors.lastAdmin');
        case 'self-modification':
          return t('usersTab.errors.selfModification');
        case 'username-taken':
          return t('usersTab.errors.usernameTaken');
        case 'managed-by-environment':
          return t('usersTab.errors.managedByEnvironment');
        default:
          break;
      }
    }
  }
  return errorMessage(e, fallback);
}

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    users.value = await listUsers();
  } catch (e: unknown) {
    users.value = [];
    loadError.value = describeError(e, t('usersTab.errors.load'));
  } finally {
    loading.value = false;
  }
}

/** Reload without flashing the loading state over a table that is already showing. */
async function refetch() {
  loadError.value = '';
  const requestId = ++refetchSeq;
  try {
    const next = await listUsers();
    // An older response landing after a newer request started would show stale rows.
    if (requestId === refetchSeq) {
      users.value = next;
    }
  } catch (e: unknown) {
    loadError.value = describeError(e, t('usersTab.errors.load'));
  }
}

function resetForm() {
  formUsername.value = '';
  formPassword.value = '';
  formRole.value = 'viewer';
  formTouched.value = false;
}

function openForm() {
  actionError.value = '';
  closeReset();
  showForm.value = true;
}

function closeForm() {
  formSession += 1;
  showForm.value = false;
  resetForm();
}

function openReset(user: UserView) {
  actionError.value = '';
  closeForm();
  resetTarget.value = user;
  resetPassword.value = '';
  resetTouched.value = false;
}

function closeReset() {
  formSession += 1;
  resetTarget.value = null;
  resetPassword.value = '';
  resetTouched.value = false;
}

async function submitForm() {
  formTouched.value = true;
  if (!formValid.value || submitting.value) {
    return;
  }
  const session = formSession;
  submitting.value = true;
  actionError.value = '';
  try {
    await createUser({
      username: formUsername.value,
      password: formPassword.value,
      role: formRole.value,
    });
    if (session === formSession) {
      closeForm();
    }
    await refetch();
  } catch (e: unknown) {
    actionError.value = describeError(e, t('usersTab.errors.create'));
  } finally {
    submitting.value = false;
  }
}

async function mutate(user: UserView, change: Parameters<typeof updateUser>[1]) {
  actionError.value = '';
  try {
    await updateUser(user.id, change);
  } catch (e: unknown) {
    actionError.value = describeError(e, t('usersTab.errors.update'));
  }
  // A refused change leaves the list showing what the server still has.
  await refetch();
}

function changeRole(user: UserView, event: Event) {
  const next = (event.target as HTMLSelectElement).value as UserRole;
  if (next === user.role) {
    return;
  }
  const pending = new Set(pendingRoleIds.value).add(user.id);
  pendingRoleIds.value = pending;
  void mutate(user, { role: next }).finally(() => {
    const done = new Set(pendingRoleIds.value);
    done.delete(user.id);
    pendingRoleIds.value = done;
  });
}

function toggleDisabled(user: UserView) {
  void mutate(user, { disabled: !user.disabled });
}

async function submitReset() {
  resetTouched.value = true;
  const target = resetTarget.value;
  if (target === null || !resetValid.value || submitting.value) {
    return;
  }
  const session = formSession;
  submitting.value = true;
  actionError.value = '';
  try {
    await updateUser(target.id, { password: resetPassword.value });
    if (session === formSession) {
      closeReset();
    }
    await refetch();
  } catch (e: unknown) {
    actionError.value = describeError(e, t('usersTab.errors.update'));
  } finally {
    submitting.value = false;
  }
}

async function performDelete(user: UserView) {
  actionError.value = '';
  try {
    await deleteUser(user.id);
  } catch (e: unknown) {
    actionError.value = describeError(e, t('usersTab.errors.delete'));
  }
  await refetch();
}

function confirmDelete(user: UserView) {
  requireConfirm({
    header: t('usersTab.delete.header'),
    message: t('usersTab.delete.message', { name: user.username }),
    acceptLabel: t('usersTab.delete.accept'),
    rejectLabel: t('common.cancel'),
    severity: 'danger',
    accept: () => performDelete(user),
  });
}

void load();

defineExpose({ load });
</script>

<template>
  <div class="space-y-6">
    <div class="dd-rounded overflow-hidden" :style="{ backgroundColor: 'var(--dd-bg-card)' }">
      <div class="px-5 py-4 flex items-start justify-between gap-4">
        <div class="min-w-0">
          <div class="dd-text-heading-section dd-text">{{ t('usersTab.title') }}</div>
          <div class="dd-text-card-description">{{ t('usersTab.description') }}</div>
        </div>
        <AppButton variant="secondary" size="sm" @click="openForm">
          {{ t('usersTab.createButton') }}
        </AppButton>
      </div>

      <div class="p-5 space-y-4">
        <div
          v-if="loadError || actionError"
          role="alert"
          class="dd-text-body px-3 py-2 dd-rounded"
          :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }"
        >
          {{ loadError || actionError }}
        </div>

        <div v-if="showForm" class="dd-rounded p-4 space-y-3" :style="{ border: '1px solid var(--dd-border)' }">
          <div class="dd-text-label font-medium dd-text">{{ t('usersTab.form.title') }}</div>

          <label class="block space-y-1">
            <span class="dd-text-label dd-text-muted">{{ t('usersTab.form.username') }}</span>
            <input
              v-model="formUsername"
              type="text"
              autocomplete="off"
              maxlength="64"
              data-testid="user-form-username"
              class="w-full px-3 py-2 dd-rounded dd-text-value"
              :style="{ backgroundColor: 'var(--dd-bg)', border: '1px solid var(--dd-border)' }"
            />
            <span class="dd-text-card-description">{{ t('usersTab.form.usernameHint') }}</span>
            <span v-if="usernameError" class="dd-text-body" :style="{ color: 'var(--dd-danger-badge)' }">
              {{ usernameError }}
            </span>
          </label>

          <label class="block space-y-1">
            <span class="dd-text-label dd-text-muted">{{ t('usersTab.form.password') }}</span>
            <input
              v-model="formPassword"
              type="password"
              autocomplete="new-password"
              data-testid="user-form-password"
              class="w-full px-3 py-2 dd-rounded dd-text-value"
              :style="{ backgroundColor: 'var(--dd-bg)', border: '1px solid var(--dd-border)' }"
            />
            <span class="dd-text-card-description">{{ t('usersTab.form.passwordHint') }}</span>
            <span v-if="passwordError" class="dd-text-body" :style="{ color: 'var(--dd-danger-badge)' }">
              {{ passwordError }}
            </span>
          </label>

          <label class="block space-y-1">
            <span class="dd-text-label dd-text-muted">{{ t('usersTab.form.role') }}</span>
            <select
              v-model="formRole"
              data-testid="user-form-role"
              class="w-full px-3 py-2 dd-rounded dd-text-value"
              :style="{ backgroundColor: 'var(--dd-bg)', border: '1px solid var(--dd-border)' }"
            >
              <option v-for="option in roleOptions" :key="option.id" :value="option.id">
                {{ option.label }}
              </option>
            </select>
          </label>

          <div class="flex items-center gap-2">
            <AppButton variant="secondary" size="sm" :disabled="submitting" @click="submitForm">
              {{ t('usersTab.form.submit') }}
            </AppButton>
            <AppButton variant="plain" size="sm" @click="closeForm">
              {{ t('common.cancel') }}
            </AppButton>
          </div>
        </div>

        <div
          v-if="resetTarget"
          class="dd-rounded p-4 space-y-3"
          :style="{ border: '1px solid var(--dd-border)' }"
        >
          <div class="dd-text-label font-medium dd-text">
            {{ t('usersTab.form.resetTitle', { name: resetTarget.username }) }}
          </div>
          <label class="block space-y-1">
            <span class="dd-text-label dd-text-muted">{{ t('usersTab.form.password') }}</span>
            <input
              v-model="resetPassword"
              type="password"
              autocomplete="new-password"
              data-testid="user-reset-password"
              class="w-full px-3 py-2 dd-rounded dd-text-value"
              :style="{ backgroundColor: 'var(--dd-bg)', border: '1px solid var(--dd-border)' }"
            />
            <span class="dd-text-card-description">{{ t('usersTab.form.passwordHint') }}</span>
            <span v-if="resetError" class="dd-text-body" :style="{ color: 'var(--dd-danger-badge)' }">
              {{ resetError }}
            </span>
          </label>
          <div class="flex items-center gap-2">
            <AppButton variant="secondary" size="sm" :disabled="submitting" @click="submitReset">
              {{ t('usersTab.form.resetSubmit') }}
            </AppButton>
            <AppButton variant="plain" size="sm" @click="closeReset">
              {{ t('common.cancel') }}
            </AppButton>
          </div>
        </div>

        <div v-if="loading" class="flex items-center justify-center gap-2 dd-text-body dd-text-muted py-4">
          <AppIcon name="refresh" :size="12" class="animate-spin" />
          {{ t('usersTab.loading') }}
        </div>

        <div v-else-if="users.length === 0 && !loadError" class="dd-text-body dd-text-muted py-4">
          {{ t('usersTab.empty') }}
        </div>

        <DataTable
          v-else-if="users.length > 0"
          :columns="columns"
          :rows="users"
          row-key="id"
          storage-key="config-users"
          :row-interactive="isStaticTableRow"
          show-actions
          fixed-layout
        >
          <template #cell-username="{ row }">
            <span class="dd-text-value dd-text">{{ row.username }}</span>
            <span
              v-if="row.shadowed"
              class="badge dd-text-badge-xs inline-flex ml-2"
              data-testid="user-shadowed"
              :title="t('usersTab.shadowedTitle')"
              :style="{ backgroundColor: 'var(--dd-warning-muted)', color: 'var(--dd-warning-badge)' }"
            >
              {{ t('usersTab.shadowed') }}
            </span>
          </template>
          <template #cell-role="{ row }">
            <span v-if="row.source === 'environment'" class="dd-text-body dd-text-muted">
              {{ t(`usersTab.roles.${row.role}`) }}
            </span>
            <select
              v-else
              :value="row.role"
              :disabled="pendingRoleIds.has(row.id)"
              :aria-label="t('usersTab.roleSelectLabel', { name: row.username })"
              class="px-2 py-1 dd-rounded dd-text-body"
              :style="{ backgroundColor: 'var(--dd-bg)', border: '1px solid var(--dd-border)' }"
              @change="changeRole(row, $event)"
            >
              <option v-for="option in roleOptions" :key="option.id" :value="option.id">
                {{ option.label }}
              </option>
            </select>
          </template>
          <template #cell-source="{ row }">
            <span class="badge dd-text-badge-xs inline-flex" :style="sourceStyle(row)">
              {{ t(`usersTab.source.${row.source}`) }}
            </span>
          </template>
          <template #cell-status="{ row }">
            <span class="badge dd-text-badge-xs inline-flex" :style="statusStyle(row)">
              {{ row.disabled ? t('usersTab.status.disabled') : t('usersTab.status.active') }}
            </span>
          </template>
          <template #cell-twoFactor="{ row }">
            <span class="dd-text-body dd-text-muted">
              {{ row.twoFactor ? t('usersTab.twoFactor.on') : t('usersTab.twoFactor.off') }}
            </span>
          </template>
          <template #actions="{ row }">
            <template v-if="row.source === 'database'">
              <AppButton variant="plain" size="xs" @click="toggleDisabled(row)">
                {{ row.disabled ? t('usersTab.actions.enable') : t('usersTab.actions.disable') }}
              </AppButton>
              <AppButton variant="plain" size="xs" @click="openReset(row)">
                {{ t('usersTab.actions.resetPassword') }}
              </AppButton>
              <AppButton variant="text-danger" size="xs" @click="confirmDelete(row)">
                {{ t('usersTab.actions.delete') }}
              </AppButton>
            </template>
          </template>
        </DataTable>

        <div v-if="hasEnvironmentUsers" class="dd-text-card-description" data-testid="users-env-hint">
          {{ t('usersTab.environmentHint') }}
        </div>
      </div>
    </div>
  </div>
</template>
