import { effectScope, ref } from 'vue';
import { isBooleanPolicyField, useNotificationEditor } from '@/composables/useNotificationEditor';
import {
  getNotificationEditor,
  type NotificationIdentity,
  saveNotificationEdits,
} from '@/services/notification-editor';
import { notificationOutcome, notificationSnapshot } from '../helpers/notification-editor';

vi.mock('@/services/notification-editor', async (original) => ({
  ...(await original<typeof import('@/services/notification-editor')>()),
  getNotificationEditor: vi.fn(),
  saveNotificationEdits: vi.fn(),
}));

const templatePath = (name: string) => ['Notification', 'Discord', 'Policy', name];

describe('notification editor mutants', () => {
  const scopes: ReturnType<typeof effectScope>[] = [];
  beforeEach(() => {
    vi.mocked(getNotificationEditor).mockReset().mockResolvedValue(notificationSnapshot());
    vi.mocked(saveNotificationEdits).mockReset().mockResolvedValue(notificationOutcome());
  });
  afterEach(() => {
    for (const scope of scopes.splice(0)) scope.stop();
  });
  function setup() {
    const identity = ref<NotificationIdentity>({
      id: 'discord.policy',
      type: 'discord',
      name: 'policy',
    });
    const scope = effectScope();
    scopes.push(scope);
    const editor = scope.run(() => useNotificationEditor(() => identity.value));
    if (!editor) throw new Error('Missing active scope');
    return { editor, identity };
  }
  function withTemplates() {
    const snapshot = notificationSnapshot();
    snapshot.triggers[0].fields.securitydigesttitle = {
      present: true,
      source: 'file',
      path: templatePath('securitydigesttitle'),
      value: 'Title',
      effectiveValue: 'Title',
    };
    snapshot.triggers[0].fields.securitydigestbody = {
      present: true,
      source: 'file',
      path: templatePath('securitydigestbody'),
      value: 'Body',
      effectiveValue: 'Body',
    };
    return snapshot;
  }
  function expectReset(editor: ReturnType<typeof setup>['editor']) {
    expect(editor.active.value).toBe(false);
    expect(editor.loading.value).toBe(false);
    expect(editor.saving.value).toBe(false);
    expect(editor.row.value).toBeUndefined();
    expect(editor.drafts.value).toEqual({});
    expect(editor.errorKey.value).toBe('');
    expect(editor.result.value).toBeUndefined();
    expect(editor.conflict.value).toBe(false);
    expect(editor.needsReload.value).toBe(false);
    expect(editor.canSave.value).toBe(false);
  }

  it('starts empty and inactive', () => {
    const { editor } = setup();
    expectReset(editor);
  });

  it('classifies only once and resolvenotifications as boolean fields', () => {
    expect(isBooleanPolicyField('once')).toBe(true);
    expect(isBooleanPolicyField('resolvenotifications')).toBe(true);
    for (const field of ['threshold', 'mode', 'securitymode', 'digestcron'] as const) {
      expect(isBooleanPolicyField(field)).toBe(false);
    }
  });

  it('cancel clears every piece of state after a conflicted save', async () => {
    vi.mocked(saveNotificationEdits).mockResolvedValueOnce(
      notificationOutcome({ status: 409, saved: false, applied: false }),
    );
    const { editor } = setup();
    await editor.open();
    editor.setValue('once', false);
    await editor.save();
    expect(editor.conflict.value).toBe(true);
    expect(editor.needsReload.value).toBe(true);
    expect(editor.result.value).toBeDefined();
    editor.cancel();
    expectReset(editor);
  });

  it('cancel clears a load error and an in-flight load', async () => {
    vi.mocked(getNotificationEditor).mockRejectedValueOnce(new Error('down'));
    const { editor } = setup();
    await editor.open();
    expect(editor.errorKey.value).toBe('loadFailed');
    editor.cancel();
    expectReset(editor);

    const pending = Promise.withResolvers<ReturnType<typeof notificationSnapshot>>();
    vi.mocked(getNotificationEditor).mockReturnValueOnce(pending.promise);
    const opening = editor.open();
    expect(editor.loading.value).toBe(true);
    expect(editor.active.value).toBe(true);
    editor.cancel();
    expectReset(editor);
    pending.resolve(notificationSnapshot());
    await opening;
    expectReset(editor);
  });

  it('cancel clears an in-flight save and drops its outcome', async () => {
    const pending = Promise.withResolvers<ReturnType<typeof notificationOutcome>>();
    vi.mocked(saveNotificationEdits).mockReturnValueOnce(pending.promise);
    const { editor } = setup();
    await editor.open();
    editor.setValue('once', false);
    const saving = editor.save();
    expect(editor.saving.value).toBe(true);
    editor.cancel();
    expectReset(editor);
    pending.resolve(notificationOutcome());
    await saving;
    expectReset(editor);
  });

  it('clears a stale error and result when a new save starts', async () => {
    vi.mocked(saveNotificationEdits).mockRejectedValueOnce(new Error('network'));
    const { editor } = setup();
    await editor.open();
    editor.setValue('once', false);
    await editor.save();
    expect(editor.errorKey.value).toBe('saveUncertain');
    editor.needsReload.value = false;
    const pending = Promise.withResolvers<ReturnType<typeof notificationOutcome>>();
    vi.mocked(saveNotificationEdits).mockReturnValueOnce(pending.promise);
    const saving = editor.save();
    expect(editor.errorKey.value).toBe('');
    expect(editor.result.value).toBeUndefined();
    expect(editor.saving.value).toBe(true);
    pending.resolve(notificationOutcome());
    await saving;
    expect(editor.saving.value).toBe(false);
    expect(editor.conflict.value).toBe(false);
    expect(editor.result.value?.saved).toBe(true);
  });

  it('normalizes each field kind when seeding drafts', async () => {
    const snapshot = withTemplates();
    const fields = snapshot.triggers[0].fields;
    fields.threshold.value = 'MAJOR';
    fields.digestcron.value = '0 8 * * MON';
    fields.once.value = 'False';
    fields.securitydigesttitle!.value = 'MiXed Title';
    fields.securitydigestbody!.value = 'MiXed Body';
    fields.resolvenotifications.present = true;
    fields.resolvenotifications.value = 'TRUE';
    vi.mocked(getNotificationEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    expect(editor.drafts.value.threshold?.value).toBe('major');
    expect(editor.drafts.value.digestcron?.value).toBe('0 8 * * MON');
    expect(editor.drafts.value.once?.value).toBe(false);
    expect(editor.drafts.value.resolvenotifications?.value).toBe(true);
    expect(editor.drafts.value.securitydigesttitle?.value).toBe('MiXed Title');
    expect(editor.drafts.value.securitydigestbody?.value).toBe('MiXed Body');
  });

  it('leaves template drafts absent when the server omits those fields', async () => {
    const { editor } = setup();
    await editor.open();
    expect(editor.errorKey.value).toBe('');
    expect(editor.drafts.value.securitydigesttitle).toBeUndefined();
    expect(editor.drafts.value.securitydigestbody).toBeUndefined();
    expect(editor.editable('securitydigesttitle')).toBe(false);
    editor.setValue('securitydigesttitle', 'x');
    editor.remove('securitydigesttitle');
    expect(editor.drafts.value.securitydigesttitle).toBeUndefined();
    expect(editor.changes.value).toEqual([]);
  });

  it('seeds an effective value for forced fields and the stored value otherwise', async () => {
    const snapshot = notificationSnapshot();
    snapshot.triggers[0].fields.threshold = {
      present: true,
      source: 'file',
      path: templatePath('threshold'),
      value: 'major',
      effectiveValue: 'minor',
      readOnlyReason: 'provider-forced',
    };
    snapshot.triggers[0].fields.mode = {
      present: false,
      source: 'default',
      path: templatePath('mode'),
      effectiveValue: 'BATCH',
    };
    vi.mocked(getNotificationEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    expect(editor.drafts.value.threshold?.value).toBe('minor');
    expect(editor.drafts.value.mode?.value).toBe('batch');
    expect(editor.drafts.value.digestcron?.value).toBe('0 8 * * *');
  });

  it('reads a reference field as blank without blanking its neighbours', async () => {
    const snapshot = notificationSnapshot();
    snapshot.triggers[0].fields.threshold = {
      present: true,
      source: 'reference',
      path: templatePath('threshold'),
      value: 'major',
    };
    vi.mocked(getNotificationEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    expect(editor.drafts.value.threshold?.value).toBeUndefined();
    expect(editor.drafts.value.mode?.value).toBe('simple');
  });

  it('rejects wrongly typed values for boolean and string fields', async () => {
    const { editor } = setup();
    await editor.open();
    editor.setValue('once', 'true');
    editor.setValue('mode', true);
    expect(editor.drafts.value.once?.operation).toBe('keep');
    expect(editor.drafts.value.mode?.operation).toBe('keep');
    editor.setValue('once', false);
    editor.setValue('mode', 'batch');
    expect(editor.drafts.value.once).toEqual({ operation: 'set', value: false });
    expect(editor.drafts.value.mode).toEqual({ operation: 'set', value: 'batch' });
  });

  it('removes only fields that are present and editable', async () => {
    const { editor } = setup();
    await editor.open();
    editor.remove('securitymode');
    expect(editor.drafts.value.securitymode?.operation).toBe('keep');
    editor.remove('threshold');
    expect(editor.drafts.value.threshold).toEqual({ operation: 'remove', value: undefined });
    expect(editor.changes.value).toEqual([
      { path: templatePath('threshold'), operation: 'remove' },
    ]);
  });

  it('ignores a draft whose field has no path and an unseeded draft with a path', async () => {
    const snapshot = notificationSnapshot();
    snapshot.triggers[0].fields.securitymode = { present: false, source: 'default' };
    vi.mocked(getNotificationEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    editor.drafts.value.securitymode = { operation: 'set', value: 'batch' };
    expect(editor.changes.value).toEqual([]);
    editor.drafts.value = {};
    expect(editor.changes.value).toEqual([]);
    expect(editor.canSave.value).toBe(false);
  });

  it('skips a set that matches the stored value but keeps one on an absent field', async () => {
    const { editor } = setup();
    await editor.open();
    editor.setValue('threshold', 'all');
    expect(editor.changes.value).toEqual([]);
    editor.setValue('securitymode', 'simple');
    expect(editor.changes.value).toEqual([
      { path: templatePath('securitymode'), operation: 'set', value: 'simple' },
    ]);
  });

  it('blocks saving an emptied template and recovers once it has text', async () => {
    vi.mocked(getNotificationEditor).mockResolvedValue(withTemplates());
    const { editor } = setup();
    await editor.open();
    expect(editor.invalidTemplate.value).toBe(false);
    editor.setValue('securitydigesttitle', '');
    expect(editor.invalidTemplate.value).toBe(true);
    expect(editor.canSave.value).toBe(false);
    editor.setValue('securitydigesttitle', 'ok');
    expect(editor.invalidTemplate.value).toBe(false);
    expect(editor.canSave.value).toBe(true);
    editor.setValue('securitydigesttitle', 'Title');
    editor.setValue('digestcron', '');
    expect(editor.invalidTemplate.value).toBe(false);
    expect(editor.canSave.value).toBe(true);
    editor.setValue('securitydigestbody', '');
    expect(editor.invalidTemplate.value).toBe(true);
  });

  it('refuses to save unless every precondition holds', async () => {
    const { editor } = setup();
    await editor.open();
    editor.setValue('once', false);
    expect(editor.canSave.value).toBe(true);
    editor.active.value = false;
    expect(editor.canSave.value).toBe(false);
    editor.active.value = true;
    editor.loading.value = true;
    expect(editor.canSave.value).toBe(false);
    editor.loading.value = false;
    editor.saving.value = true;
    expect(editor.canSave.value).toBe(false);
    editor.saving.value = false;
    editor.needsReload.value = true;
    expect(editor.canSave.value).toBe(false);
    editor.needsReload.value = false;
    expect(editor.canSave.value).toBe(true);
  });

  it('refuses to save without a revision even with drafted changes', async () => {
    const snapshot = notificationSnapshot();
    snapshot.available = false;
    vi.mocked(getNotificationEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    expect(editor.active.value).toBe(true);
    expect(editor.loading.value).toBe(false);
    editor.drafts.value.once = { operation: 'set', value: false };
    expect(editor.changes.value).toHaveLength(1);
    expect(editor.canSave.value).toBe(false);
    await editor.save();
    expect(saveNotificationEdits).not.toHaveBeenCalled();
  });

  it('keeps every field read-only while loading, saving or awaiting reload', async () => {
    const { editor } = setup();
    await editor.open();
    expect(editor.editable('once')).toBe(true);
    editor.loading.value = true;
    expect(editor.editable('once')).toBe(false);
    editor.loading.value = false;
    editor.saving.value = true;
    expect(editor.editable('once')).toBe(false);
    editor.saving.value = false;
    editor.needsReload.value = true;
    expect(editor.editable('once')).toBe(false);
  });

  it('only counts a reported reconcile error, not a missing reconcile block', async () => {
    vi.mocked(saveNotificationEdits).mockResolvedValueOnce(
      notificationOutcome({ reload: { applied: true, errors: [] } }),
    );
    const { editor } = setup();
    await editor.open();
    editor.setValue('once', false);
    await editor.save();
    expect(editor.result.value?.reload).toBeDefined();
    expect(editor.hasProblems.value).toBe(false);
  });

  it('resets on an identity change before the next tick', async () => {
    const { editor, identity } = setup();
    await editor.open();
    editor.setValue('once', false);
    identity.value = { ...identity.value, name: 'other' };
    expectReset(editor);
  });

  it('has no revision before the first load', () => {
    const { editor } = setup();
    editor.active.value = true;
    editor.row.value = notificationSnapshot().triggers[0];
    editor.drafts.value.once = { operation: 'set', value: false };
    expect(editor.changes.value).toHaveLength(1);
    expect(editor.canSave.value).toBe(false);
  });

  it('drops the revision when a load fails after it was read', async () => {
    const snapshot = notificationSnapshot();
    delete (snapshot.triggers[0].fields as Partial<(typeof snapshot.triggers)[0]['fields']>).once;
    vi.mocked(getNotificationEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    expect(editor.errorKey.value).toBe('loadFailed');
    editor.row.value = notificationSnapshot().triggers[0];
    editor.drafts.value.once = { operation: 'set', value: false };
    expect(editor.changes.value).toHaveLength(1);
    expect(editor.active.value).toBe(true);
    expect(editor.canSave.value).toBe(false);
  });

  it('lets a stale load finish without clearing the newer load', async () => {
    const first = Promise.withResolvers<ReturnType<typeof notificationSnapshot>>();
    const second = Promise.withResolvers<ReturnType<typeof notificationSnapshot>>();
    vi.mocked(getNotificationEditor)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { editor, identity } = setup();
    const stale = editor.open();
    identity.value = { ...identity.value, name: 'other' };
    identity.value = { ...identity.value, name: 'policy' };
    const fresh = editor.open();
    expect(editor.loading.value).toBe(true);
    first.resolve(notificationSnapshot());
    await stale;
    expect(editor.loading.value).toBe(true);
    second.resolve(notificationSnapshot());
    await fresh;
    expect(editor.loading.value).toBe(false);
  });

  it('lets a stale save finish without unlocking the newer save', async () => {
    const first = Promise.withResolvers<ReturnType<typeof notificationOutcome>>();
    const second = Promise.withResolvers<ReturnType<typeof notificationOutcome>>();
    vi.mocked(saveNotificationEdits)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { editor } = setup();
    await editor.open();
    editor.setValue('once', false);
    const stale = editor.save();
    editor.cancel();
    await editor.open();
    editor.setValue('once', false);
    const fresh = editor.save();
    expect(editor.saving.value).toBe(true);
    first.resolve(notificationOutcome());
    await stale;
    expect(editor.saving.value).toBe(true);
    second.resolve(notificationOutcome());
    await fresh;
    expect(editor.saving.value).toBe(false);
  });

  it('does not demand a reload for a rejected save that changed nothing', async () => {
    vi.mocked(saveNotificationEdits).mockResolvedValueOnce(
      notificationOutcome({ status: 422, saved: false, applied: false }),
    );
    const { editor } = setup();
    await editor.open();
    editor.setValue('once', false);
    await editor.save();
    expect(editor.conflict.value).toBe(false);
    expect(editor.needsReload.value).toBe(false);
    expect(editor.hasProblems.value).toBe(true);
    expect(editor.canSave.value).toBe(true);
  });

  it('does not flag a blank template that was only loaded, not edited', async () => {
    const snapshot = withTemplates();
    snapshot.triggers[0].fields.securitydigesttitle!.value = '';
    vi.mocked(getNotificationEditor).mockResolvedValue(snapshot);
    const { editor } = setup();
    await editor.open();
    expect(editor.drafts.value.securitydigesttitle).toEqual({ operation: 'keep', value: '' });
    expect(editor.invalidTemplate.value).toBe(false);
    editor.remove('securitydigesttitle');
    expect(editor.invalidTemplate.value).toBe(false);
  });

  it('is clean when there is no result at all', () => {
    const { editor } = setup();
    expect(editor.hasProblems.value).toBe(false);
  });
});
