import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import ConfigUsersTab from '@/components/config/ConfigUsersTab.vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { createUser, deleteUser, listUsers, UsersHttpError, updateUser } from '@/services/users';

vi.mock('@/services/users', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/users')>();
  return {
    ...actual,
    listUsers: vi.fn(),
    createUser: vi.fn(),
    updateUser: vi.fn(),
    deleteUser: vi.fn(),
  };
});

const AppButtonStub = defineComponent({
  props: ['disabled'],
  emits: ['click'],
  template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
});

function user(overrides: Record<string, unknown> = {}) {
  return {
    id: 'u1',
    username: 'alice',
    role: 'viewer',
    disabled: false,
    source: 'database',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    twoFactor: false,
    ...overrides,
  };
}

const envUser = () =>
  user({ id: 'basic-admin', username: 'root', role: 'admin', source: 'environment' });

async function mountTab() {
  const wrapper = mount(ConfigUsersTab, {
    global: { stubs: { AppIcon: { template: '<span />' }, AppButton: AppButtonStub } },
  });
  await flushPromises();
  return wrapper;
}

type Wrapper = Awaited<ReturnType<typeof mountTab>>;

function rowAt(wrapper: Wrapper, index = 0) {
  return wrapper.findAll('tbody tr')[index];
}

function buttonByText(scope: { findAll: Wrapper['findAll'] }, text: string) {
  const button = scope.findAll('button').find((entry) => entry.text().trim() === text);
  if (!button) {
    throw new Error(`No button labelled "${text}"`);
  }
  return button;
}

beforeEach(() => {
  vi.mocked(listUsers).mockResolvedValue([]);
  vi.mocked(createUser).mockReset();
  vi.mocked(updateUser).mockReset();
  vi.mocked(deleteUser).mockReset();
  useConfirmDialog().dismiss();
});

afterEach(() => {
  vi.mocked(listUsers).mockReset();
});

describe('ConfigUsersTab listing', () => {
  it('lists environment and database users with source, status and 2FA', async () => {
    vi.mocked(listUsers).mockResolvedValue([
      envUser(),
      user({ twoFactor: true }),
      user({ id: 'u2', username: 'bob', disabled: true }),
    ] as never);

    const wrapper = await mountTab();

    expect(rowAt(wrapper, 0).text()).toContain('root');
    expect(rowAt(wrapper, 0).text()).toContain('Environment');
    expect(rowAt(wrapper, 1).text()).toContain('Database');
    expect(rowAt(wrapper, 1).text()).toContain('On');
    expect(rowAt(wrapper, 2).text()).toContain('Disabled');
    expect(wrapper.text()).toContain('DD_AUTH_BASIC_*');
  });

  it('gives environment rows no mutate controls', async () => {
    vi.mocked(listUsers).mockResolvedValue([envUser()] as never);

    const wrapper = await mountTab();

    expect(rowAt(wrapper).findAll('button')).toHaveLength(0);
    expect(rowAt(wrapper).find('select').exists()).toBe(false);
  });

  it('marks a shadowed database user', async () => {
    vi.mocked(listUsers).mockResolvedValue([user({ shadowed: true })] as never);

    const wrapper = await mountTab();

    expect(wrapper.find('[data-testid="user-shadowed"]').exists()).toBe(true);
  });

  it('shows the empty state', async () => {
    const wrapper = await mountTab();

    expect(wrapper.text()).toContain('No users yet');
    expect(wrapper.find('table').exists()).toBe(false);
  });

  it('shows a load error and no table', async () => {
    vi.mocked(listUsers).mockRejectedValue(new Error('nope'));

    const wrapper = await mountTab();

    expect(wrapper.text()).toContain('nope');
    expect(wrapper.find('table').exists()).toBe(false);
  });
});

describe('ConfigUsersTab creation', () => {
  async function openForm() {
    const wrapper = await mountTab();
    await buttonByText(wrapper, 'Create User').trigger('click');
    return wrapper;
  }

  async function fill(wrapper: Wrapper, username: string, password: string) {
    await wrapper.get('[data-testid="user-form-username"]').setValue(username);
    await wrapper.get('[data-testid="user-form-password"]').setValue(password);
  }

  it.each([
    ['', 'correct horse 12'],
    ['bad name', 'correct horse 12'],
    ['a'.repeat(65), 'correct horse 12'],
    ['alice', 'short'],
  ])('refuses %j / %j without calling the API', async (username, password) => {
    const wrapper = await openForm();
    await fill(wrapper, username, password);

    await buttonByText(wrapper, 'Create').trigger('click');

    expect(createUser).not.toHaveBeenCalled();
    expect(wrapper.text()).toMatch(/must/);
  });

  it('does not tell the user a password cannot contain a colon', async () => {
    const wrapper = await openForm();

    expect(wrapper.text()).toContain('12 to 1024 characters');
    expect(wrapper.text()).not.toContain('no colon');
  });

  it('accepts a password containing colons', async () => {
    vi.mocked(createUser).mockResolvedValue(user() as never);
    const wrapper = await openForm();
    await fill(wrapper, 'alice', 'has:colon-12345');

    await buttonByText(wrapper, 'Create').trigger('click');
    await flushPromises();

    expect(createUser).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'alice', password: 'has:colon-12345' }),
    );
  });

  it('creates with the chosen role and refetches', async () => {
    vi.mocked(createUser).mockResolvedValue(user() as never);
    const wrapper = await openForm();
    await fill(wrapper, 'alice', 'correct horse 12');
    await wrapper.get('[data-testid="user-form-role"]').setValue('operator');

    await buttonByText(wrapper, 'Create').trigger('click');
    await flushPromises();

    expect(createUser).toHaveBeenCalledWith({
      username: 'alice',
      password: 'correct horse 12',
      role: 'operator',
    });
    expect(listUsers).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-testid="user-form-username"]').exists()).toBe(false);
  });

  it.each(['success', 'error'])(
    'keeps the refreshed list after a late initial %s',
    async (result) => {
      const initial = Promise.withResolvers<Awaited<ReturnType<typeof listUsers>>>();
      vi.mocked(listUsers)
        .mockReturnValueOnce(initial.promise)
        .mockResolvedValueOnce([user()] as never);
      vi.mocked(createUser).mockResolvedValueOnce(user() as never);
      const wrapper = await openForm();
      await fill(wrapper, 'alice', 'correct horse 12');
      await buttonByText(wrapper, 'Create').trigger('click');
      await flushPromises();
      expect(rowAt(wrapper).text()).toContain('alice');

      if (result === 'success') {
        initial.resolve([]);
      } else {
        initial.reject(new Error('stale load error'));
      }
      await flushPromises();
      expect(rowAt(wrapper).text()).toContain('alice');
      expect(wrapper.text()).not.toContain('stale load error');
    },
  );

  it('keeps the next draft when an earlier create request completes', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof createUser>>>();
    vi.mocked(createUser).mockReturnValueOnce(pending.promise);
    const wrapper = await openForm();
    await fill(wrapper, 'alice', 'correct horse 12');
    await buttonByText(wrapper, 'Create').trigger('click');
    await buttonByText(wrapper, 'Cancel').trigger('click');
    await buttonByText(wrapper, 'Create User').trigger('click');
    await fill(wrapper, 'bob', 'another password');

    pending.resolve(user() as never);
    await flushPromises();
    expect(wrapper.get<HTMLInputElement>('[data-testid="user-form-username"]').element.value).toBe(
      'bob',
    );
  });

  it('shows the name-taken message and keeps the form', async () => {
    vi.mocked(createUser).mockRejectedValue(new UsersHttpError(409, 'x', 'username-taken'));
    const wrapper = await openForm();
    await fill(wrapper, 'alice', 'correct horse 12');

    await buttonByText(wrapper, 'Create').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('already taken');
    expect(wrapper.find('[data-testid="user-form-username"]').exists()).toBe(true);
  });

  it('shows the server text for a plain failure', async () => {
    vi.mocked(createUser).mockRejectedValue(new UsersHttpError(400, 'bad things'));
    const wrapper = await openForm();
    await fill(wrapper, 'alice', 'correct horse 12');

    await buttonByText(wrapper, 'Create').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('bad things');
  });
});

describe('ConfigUsersTab changes', () => {
  beforeEach(() => {
    vi.mocked(listUsers).mockResolvedValue([user()] as never);
    vi.mocked(updateUser).mockResolvedValue(user() as never);
  });

  it('keeps the current role without sending an update', async () => {
    const wrapper = await mountTab();
    await rowAt(wrapper).get('select').setValue('viewer');
    expect(updateUser).not.toHaveBeenCalled();
    expect(listUsers).toHaveBeenCalledTimes(1);
  });

  it('changes a role and refetches', async () => {
    const wrapper = await mountTab();

    await rowAt(wrapper).get('select').setValue('admin');
    await flushPromises();

    expect(updateUser).toHaveBeenCalledWith('u1', { role: 'admin' });
    expect(listUsers).toHaveBeenCalledTimes(2);
  });

  it('keeps the newest list when an older refetch resolves last', async () => {
    const wrapper = await mountTab();
    let resolveStale: (value: never) => void = () => {};
    vi.mocked(listUsers)
      .mockImplementationOnce(() => new Promise((resolve) => (resolveStale = resolve as never)))
      .mockResolvedValueOnce([user({ username: 'fresh' })] as never);

    await buttonByText(rowAt(wrapper), 'Disable').trigger('click');
    await buttonByText(rowAt(wrapper), 'Disable').trigger('click');
    await flushPromises();
    resolveStale([user({ username: 'stale' })] as never);
    await flushPromises();

    expect(wrapper.text()).toContain('fresh');
    expect(wrapper.text()).not.toContain('stale');
  });

  it('disables the role select while that user role update is pending', async () => {
    const wrapper = await mountTab();
    let resolveUpdate: (value: never) => void = () => {};
    vi.mocked(updateUser).mockImplementationOnce(
      () => new Promise((resolve) => (resolveUpdate = resolve as never)),
    );

    await rowAt(wrapper).get('select').setValue('admin');
    expect(rowAt(wrapper).get('select').attributes('disabled')).toBeDefined();

    resolveUpdate(user() as never);
    await flushPromises();
    expect(rowAt(wrapper).get('select').attributes('disabled')).toBeUndefined();
  });

  it.each([0, 1])(
    'keeps a reopened reset form for row %i while a reset is pending',
    async (row) => {
      vi.mocked(listUsers).mockResolvedValue([
        user(),
        user({ id: 'u2', username: 'bob' }),
      ] as never);
      const wrapper = await mountTab();
      let resolveUpdate: (value: never) => void = () => {};
      vi.mocked(updateUser).mockImplementationOnce(
        () => new Promise((resolve) => (resolveUpdate = resolve as never)),
      );

      await buttonByText(rowAt(wrapper, 0), 'Reset password').trigger('click');
      await wrapper.get('[data-testid="user-reset-password"]').setValue('a brand new password');
      await buttonByText(wrapper, 'Set password').trigger('click');
      await buttonByText(rowAt(wrapper, row), 'Reset password').trigger('click');
      await wrapper.get('[data-testid="user-reset-password"]').setValue('new reset draft');

      resolveUpdate(user() as never);
      await flushPromises();

      const input = wrapper.find('[data-testid="user-reset-password"]');
      expect(input.exists()).toBe(true);
      expect((input.element as HTMLInputElement).value).toBe('new reset draft');
    },
  );

  it('disables an active user and enables a disabled one', async () => {
    const wrapper = await mountTab();
    await buttonByText(rowAt(wrapper), 'Disable').trigger('click');
    await flushPromises();
    expect(updateUser).toHaveBeenLastCalledWith('u1', { disabled: true });

    vi.mocked(listUsers).mockResolvedValue([user({ disabled: true })] as never);
    const other = await mountTab();
    await buttonByText(rowAt(other), 'Enable').trigger('click');
    await flushPromises();
    expect(updateUser).toHaveBeenLastCalledWith('u1', { disabled: false });
  });

  it('keeps the password form open and shows a conflict without a reason code', async () => {
    vi.mocked(updateUser).mockRejectedValue(new UsersHttpError(409, 'Account has changed'));
    const wrapper = await mountTab();
    await buttonByText(rowAt(wrapper), 'Reset password').trigger('click');
    await wrapper.get('[data-testid="user-reset-password"]').setValue('a brand new password');
    await buttonByText(wrapper, 'Set password').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('Account has changed');
    expect(wrapper.find('[data-testid="user-reset-password"]').exists()).toBe(true);
  });

  it('resets a password after validating it', async () => {
    const wrapper = await mountTab();
    await buttonByText(rowAt(wrapper), 'Reset password').trigger('click');
    const input = wrapper.get('[data-testid="user-reset-password"]');

    await input.setValue('short');
    await buttonByText(wrapper, 'Set password').trigger('click');
    expect(updateUser).not.toHaveBeenCalled();

    await input.setValue('a brand new password');
    await buttonByText(wrapper, 'Set password').trigger('click');
    await flushPromises();

    expect(updateUser).toHaveBeenCalledWith('u1', { password: 'a brand new password' });
    expect(wrapper.find('[data-testid="user-reset-password"]').exists()).toBe(false);
  });

  it('deletes only after the confirm dialog is accepted', async () => {
    vi.mocked(deleteUser).mockResolvedValue();
    const wrapper = await mountTab();

    await buttonByText(rowAt(wrapper), 'Delete').trigger('click');
    expect(deleteUser).not.toHaveBeenCalled();

    await useConfirmDialog().accept();
    await flushPromises();

    expect(deleteUser).toHaveBeenCalledWith('u1');
    expect(listUsers).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['last-admin', 'nothing that grants the admin role'],
    ['self-modification', 'your own account'],
    ['managed-by-environment', 'managed by the environment'],
  ] as const)('maps a %s conflict to its own message', async (reason, text) => {
    vi.mocked(updateUser).mockRejectedValue(new UsersHttpError(409, 'raw', reason));
    const wrapper = await mountTab();

    await buttonByText(rowAt(wrapper), 'Disable').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain(text);
    expect(wrapper.text()).not.toContain('raw');
  });

  it('maps a 404 on delete and refetches', async () => {
    vi.mocked(deleteUser).mockRejectedValue(new UsersHttpError(404, 'User not found'));
    const wrapper = await mountTab();

    await buttonByText(rowAt(wrapper), 'Delete').trigger('click');
    await useConfirmDialog().accept();
    await flushPromises();

    expect(wrapper.text()).toContain('no longer exists');
    expect(listUsers).toHaveBeenCalledTimes(2);
  });
});

describe('ConfigUsersTab row action layout', () => {
  it('wraps the row actions inside a sized actions column instead of clipping', async () => {
    vi.mocked(listUsers).mockResolvedValue([user()] as never);
    const wrapper = await mountTab();

    const group = rowAt(wrapper).find('[data-testid="user-row-actions"]');
    expect(group.exists()).toBe(true);
    expect(group.classes()).toEqual(
      expect.arrayContaining(['flex', 'flex-wrap', 'justify-end', 'gap-1']),
    );
    expect(group.classes()).not.toContain('whitespace-nowrap');
    // The actions cell is whitespace-nowrap; the group resets it so a label longer than the
    // column (e.g. French "Réinitialiser le mot de passe" at a larger browser font) wraps
    // inside its button instead of spilling past the table edge.
    expect(group.classes()).toContain('whitespace-normal');
    expect(group.findAll('button')).toHaveLength(3);

    const actionsCol = wrapper.find('colgroup col:last-child');
    expect(actionsCol.attributes('style')).toContain('width: 240px');
  });
});
