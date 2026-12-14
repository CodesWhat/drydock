import { flushPromises, mount } from '@vue/test-utils';
import { i18n } from '@/boot/i18n';
import ActionPolicyEditor from '@/components/ActionPolicyEditor.vue';
import { ActionEditorHttpError, getActionEditor, saveActionEdits } from '@/services/action-editor';
import { actionOutcome, actionSnapshot } from '../helpers/action-editor';

vi.mock('@/services/action-editor', async (original) => ({
  ...(await original<typeof import('@/services/action-editor')>()),
  getActionEditor: vi.fn(),
  saveActionEdits: vi.fn(),
}));

const mockGet = vi.mocked(getActionEditor);
const mockSave = vi.mocked(saveActionEdits);
const t = (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {});

const action = { id: 'docker.policy', type: 'docker', name: 'policy' };

function mountEditor(props: Record<string, unknown> = {}) {
  return mount(ActionPolicyEditor, {
    global: { plugins: [i18n] },
    props: { action, ...props },
  });
}

async function openEditor(wrapper: ReturnType<typeof mountEditor>) {
  await wrapper.get('[data-testid="edit-action-policy"]').trigger('click');
  await flushPromises();
}

function field(wrapper: ReturnType<typeof mountEditor>, name: string) {
  return wrapper.get(`[data-field="${name}"]`);
}

describe('ActionPolicyEditor coverage', () => {
  beforeEach(() => {
    mockGet.mockReset().mockResolvedValue(actionSnapshot());
    mockSave.mockReset().mockResolvedValue(actionOutcome());
  });

  it('shows a loading status while the snapshot is pending, then the editable fields', async () => {
    let resolveSnapshot: ((value: ReturnType<typeof actionSnapshot>) => void) | undefined;
    mockGet.mockReturnValue(
      new Promise((resolve) => {
        resolveSnapshot = resolve;
      }) as never,
    );
    const wrapper = mountEditor();
    await wrapper.get('[data-testid="edit-action-policy"]').trigger('click');
    expect(wrapper.get('[role="status"]').text()).toBe(t('common.loading'));
    expect(wrapper.find('[data-field="auto"]').exists()).toBe(false);
    resolveSnapshot?.(actionSnapshot());
    await flushPromises();
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    expect((field(wrapper, 'auto').element as HTMLSelectElement).value).toBe('all');
    expect(field(wrapper, 'concurrency').attributes('min')).toBe('1');
    expect(field(wrapper, 'order').attributes('step')).toBe('any');
    expect(field(wrapper, 'concurrency').attributes('step')).toBe('1');
    expect(wrapper.find('[data-field="auto"] option[value=""]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shows a placeholder option when the auto mode has no value and offers a pending removal reset', async () => {
    const snapshot = actionSnapshot();
    snapshot.actions[0].fields.auto = {
      present: false,
      source: 'default',
      path: ['Action', 'docker', 'Policy', 'auto'],
    };
    mockGet.mockResolvedValue(snapshot);
    const wrapper = mountEditor();
    await openEditor(wrapper);
    expect(wrapper.find('[data-field="auto"] option[value=""]').exists()).toBe(true);
    expect(wrapper.get('[data-reset="auto"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-reset="order"]').attributes('disabled')).toBeUndefined();
    await wrapper.get('[data-reset="order"]').trigger('click');
    expect(wrapper.text()).toContain(t('watcherEditor.pendingRemoval'));
    wrapper.unmount();
  });

  it('describes read-only reasons and effective values per source', async () => {
    const snapshot = actionSnapshot();
    const { fields } = snapshot.actions[0];
    fields.auto = { ...fields.auto, readOnlyReason: 'environment-owned', source: 'environment' };
    fields.order = {
      ...fields.order,
      readOnlyReason: 'referenced-field',
      source: 'reference',
    };
    fields.concurrency = { ...fields.concurrency, readOnlyReason: 'something-else' };
    mockGet.mockResolvedValue(snapshot);
    const wrapper = mountEditor();
    await openEditor(wrapper);
    const text = wrapper.text();
    expect(text).toContain(t('watcherEditor.readOnly.environment'));
    expect(text).toContain(t('watcherEditor.readOnly.reference'));
    expect(text).toContain(t('watcherEditor.readOnly.other'));
    expect(field(wrapper, 'auto').attributes('disabled')).toBeDefined();
    // Reference fields never display the effective value; the others do.
    expect(text).toContain(t('watcherEditor.current', { value: 3 }));
    expect(text).not.toContain(t('watcherEditor.current', { value: -2.5 }));
    wrapper.unmount();
  });

  it('hides the effective value when it is absent and for agent rows, and labels the agent reason', async () => {
    const snapshot = actionSnapshot('docker', 'edge-1');
    snapshot.actions[0].agent = 'edge-1';
    const { fields } = snapshot.actions[0];
    fields.auto = { ...fields.auto, readOnlyReason: 'agent-trigger' };
    mockGet.mockResolvedValue(snapshot);
    const agentAction = { ...action, agent: 'edge-1' };
    const wrapper = mountEditor({ action: agentAction });
    await openEditor(wrapper);
    expect(wrapper.text()).toContain(t('watcherEditor.readOnly.agent'));
    expect(wrapper.text()).not.toContain(t('watcherEditor.current', { value: 3 }));
    expect((field(wrapper, 'order').element as HTMLInputElement).value).toBe('');
    wrapper.unmount();

    const missing = actionSnapshot();
    missing.actions[0].fields.order = {
      present: false,
      source: 'default',
      path: ['Action', 'docker', 'Policy', 'order'],
    };
    mockGet.mockResolvedValue(missing);
    const other = mountEditor();
    await openEditor(other);
    expect(other.text()).not.toContain('Effective value: undefined');
    other.unmount();
  });

  it('flags invalid numbers and keeps Save disabled', async () => {
    const wrapper = mountEditor();
    await openEditor(wrapper);
    await field(wrapper, 'order').setValue('abc');
    await field(wrapper, 'concurrency').setValue('0');
    expect(field(wrapper, 'order').attributes('aria-invalid')).toBe('true');
    expect(field(wrapper, 'order').attributes('aria-describedby')).toContain('-error');
    expect(wrapper.text()).toContain(t('actionEditor.invalidNumber'));
    expect(wrapper.text()).toContain(t('actionEditor.invalidConcurrency'));
    expect(wrapper.get('[data-testid="save-action-policy"]').attributes('disabled')).toBeDefined();
    await field(wrapper, 'order').setValue('2');
    await field(wrapper, 'concurrency').setValue('2');
    expect(field(wrapper, 'order').attributes('aria-invalid')).toBeUndefined();
    expect(field(wrapper, 'order').attributes('aria-describedby')).not.toContain('-error');
    wrapper.unmount();
  });

  it('saves a change, emits saved and shows the success status', async () => {
    const wrapper = mountEditor();
    await openEditor(wrapper);
    await field(wrapper, 'auto').setValue('none');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(wrapper.emitted('saved')).toEqual([[action]]);
    const status = wrapper.get('[role="status"]');
    expect(status.text()).toContain(t('watcherEditor.saved'));
    expect(status.classes()).toContain('dd-text-success');
    expect(wrapper.find('[data-testid="reload-action-policy"]').exists()).toBe(true);
    expect(wrapper.find('.list-disc').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shows a saving label while the save is in flight', async () => {
    let resolveSave: ((value: ReturnType<typeof actionOutcome>) => void) | undefined;
    mockSave.mockReturnValue(
      new Promise((resolve) => {
        resolveSave = resolve;
      }) as never,
    );
    const wrapper = mountEditor();
    await openEditor(wrapper);
    await field(wrapper, 'auto').setValue('none');
    await wrapper.get('form').trigger('submit');
    expect(wrapper.get('[data-testid="save-action-policy"]').text()).toBe(t('common.loading'));
    resolveSave?.(actionOutcome({ saved: false, applied: false, status: 400 }));
    await flushPromises();
    expect(wrapper.get('[data-testid="save-action-policy"]').text()).toBe(t('common.save'));
    expect(wrapper.text()).toContain(t('watcherEditor.notSaved'));
    expect(wrapper.emitted('saved')).toBeUndefined();
    wrapper.unmount();
  });

  it('reports problems with errors, reload details, restart fields and orphaned rules', async () => {
    mockSave.mockResolvedValue(
      actionOutcome({
        applied: false,
        errors: [{ path: 'a.b', envKey: 'DD_A', message: 'bad a' }],
        restartRequired: ['order', 'auto'],
        reload: {
          applied: false,
          errors: [{ path: 'c.d', envKey: 'DD_C', message: 'bad c' }],
          reconcile: { added: 1, changed: 2, removed: 3, unchanged: 4, errors: 5 },
          orphanedRules: [{ ruleId: 'rule-1', triggerId: 'trigger-9' }],
        },
      }),
    );
    const wrapper = mountEditor();
    await openEditor(wrapper);
    await field(wrapper, 'auto').setValue('none');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    const alert = wrapper
      .findAll('[role="alert"]')
      .find((node) => node.classes().includes('space-y-1'));
    expect(alert?.classes()).toContain('dd-text-warning');
    const text = alert?.text() ?? '';
    expect(text).toContain(t('watcherEditor.notApplied'));
    expect(text).toContain('a.b: bad a');
    expect(text).toContain('c.d: bad c');
    expect(text).toContain(
      t('watcherEditor.reconciled', { added: 1, changed: 2, removed: 3, unchanged: 4, errors: 5 }),
    );
    expect(text).toContain(t('watcherEditor.restart', { fields: 'order, auto' }));
    expect(text).toContain(
      t('watcherEditor.orphaned', { ruleId: 'rule-1', triggerId: 'trigger-9' }),
    );
    wrapper.unmount();
  });

  it('lists reload-only errors when the save itself had none', async () => {
    mockSave.mockResolvedValue(
      actionOutcome({
        reload: {
          applied: true,
          errors: [{ path: 'x.y', envKey: 'DD_X', message: 'reload bad' }],
        },
      }),
    );
    const wrapper = mountEditor();
    await openEditor(wrapper);
    await field(wrapper, 'auto').setValue('none');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.text()).toContain('x.y: reload bad');
    wrapper.unmount();
  });

  it('lists save errors when the outcome has no reload section', async () => {
    mockSave.mockResolvedValue(
      actionOutcome({ errors: [{ path: 'p.q', envKey: 'DD_P', message: 'save bad' }] }),
    );
    const wrapper = mountEditor();
    await openEditor(wrapper);
    await field(wrapper, 'auto').setValue('none');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.findAll('.list-disc li')).toHaveLength(1);
    expect(wrapper.text()).toContain('p.q: save bad');
    wrapper.unmount();
  });

  it('shows the conflict notice, blocks edits and reloads from the warning button', async () => {
    mockSave.mockResolvedValue(actionOutcome({ saved: false, applied: false, status: 409 }));
    const wrapper = mountEditor();
    await openEditor(wrapper);
    await field(wrapper, 'auto').setValue('none');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.text()).toContain(t('watcherEditor.conflict'));
    expect(field(wrapper, 'auto').attributes('disabled')).toBeDefined();
    mockGet.mockClear();
    await wrapper.get('[data-testid="reload-action-policy"]').trigger('click');
    await flushPromises();
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).not.toContain(t('watcherEditor.conflict'));
    wrapper.unmount();
  });

  it('keeps a draft and flags an uncertain save when the request throws', async () => {
    mockSave.mockRejectedValue(new Error('network'));
    const wrapper = mountEditor();
    await openEditor(wrapper);
    await field(wrapper, 'auto').setValue('none');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe(t('watcherEditor.saveUncertain'));
    expect(wrapper.find('[data-testid="reload-action-policy"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it.each([
    ['actionEditor', 'apiUnavailable', new ActionEditorHttpError(404)],
    ['watcherEditor', 'accessDenied', new ActionEditorHttpError(401)],
    ['watcherEditor', 'loadFailed', new Error('boom')],
  ])('shows the %s load failure %s and offers a reload', async (namespace, key, error) => {
    mockGet.mockRejectedValue(error);
    const wrapper = mountEditor();
    await openEditor(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toBe(t(`${namespace}.${key}`));
    expect(wrapper.find('[data-field="auto"]').exists()).toBe(false);
    mockGet.mockResolvedValue(actionSnapshot());
    await wrapper.get('[data-testid="reload-action-policy"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.find('[data-field="auto"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('reports an unavailable action and an unavailable configuration file', async () => {
    mockGet.mockResolvedValue({ ...actionSnapshot(), actions: [] });
    const wrapper = mountEditor();
    await openEditor(wrapper);
    expect(wrapper.get('[role="alert"]').text()).toBe(t('actionEditor.actionUnavailable'));
    wrapper.unmount();

    mockGet.mockResolvedValue({ ...actionSnapshot(), available: false });
    const noFile = mountEditor();
    await openEditor(noFile);
    expect(noFile.get('[role="alert"]').text()).toBe(t('watcherEditor.fileUnavailable'));
    noFile.unmount();
  });

  it('closes the editor on cancel', async () => {
    const wrapper = mountEditor();
    await openEditor(wrapper);
    expect(wrapper.find('[data-testid="reload-action-policy"]').exists()).toBe(false);
    await wrapper.get('[data-testid="cancel-action-policy"]').trigger('click');
    expect(wrapper.find('[data-testid="edit-action-policy"]').exists()).toBe(true);
    expect(wrapper.find('form').exists()).toBe(false);
    wrapper.unmount();
  });
});
