import { flushPromises, mount } from '@vue/test-utils';
import LabelOverridesPanel from '@/components/LabelOverridesPanel.vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import {
  getLabelOverrides,
  type LabelOverrideFieldState,
  LabelOverrideHttpError,
  type LabelOverrideSnapshot,
  patchLabelOverrides,
} from '@/services/label-override';
import type { LabelOwnedField } from '@/types/container';

vi.mock('@/services/label-override', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/label-override')>()),
  getLabelOverrides: vi.fn(),
  patchLabelOverrides: vi.fn(),
  resetLabelOverrides: vi.fn(),
}));

const FIELDS: LabelOwnedField[] = [
  'displayName',
  'displayIcon',
  'dependsOn',
  'dependsOnAction',
  'notificationTriggerInclude',
  'notificationTriggerExclude',
  'actionTriggerInclude',
  'actionTriggerExclude',
  'actionTriggerAuto',
];

function fieldState(
  field: LabelOwnedField,
  overrides: Partial<LabelOverrideFieldState> = {},
): LabelOverrideFieldState {
  return {
    labelKey: `dd.${field}`,
    label: null,
    declared: { value: null, source: 'unset' },
    override: null,
    effective: { value: null, source: 'unset' },
    ...overrides,
  };
}

function snapshot(
  fields: Partial<Record<LabelOwnedField, Partial<LabelOverrideFieldState>>> = {},
  overrides: Partial<LabelOverrideSnapshot> = {},
): LabelOverrideSnapshot {
  return {
    containerId: 'c1',
    scope: { kind: 'container', agent: null, watcher: 'local', name: 'web', appliesTo: [] },
    overrideId: null,
    revision: 0,
    readOnlyReason: null,
    agentEnforcedActionRouting: false,
    fields: Object.fromEntries(
      FIELDS.map((field) => [field, fieldState(field, fields[field])]),
    ) as LabelOverrideSnapshot['fields'],
    warnings: [],
    ...overrides,
  };
}

const tid = (id: string) => `[data-testid="label-overrides-${id}"]`;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function mountPanel(containerId = 'c1') {
  const wrapper = mount(LabelOverridesPanel, { props: { containerId } });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.mocked(getLabelOverrides).mockReset().mockResolvedValue(snapshot());
  vi.mocked(patchLabelOverrides).mockReset();
  useConfirmDialog().dismiss();
});

describe('LabelOverridesPanel coverage', () => {
  it('names an empty agent in the agent note when routing is enforced without an agent', async () => {
    vi.mocked(getLabelOverrides).mockResolvedValue(
      snapshot({}, { agentEnforcedActionRouting: true }),
    );
    const wrapper = await mountPanel();
    expect(wrapper.find(tid('agent-note')).exists()).toBe(true);
  });

  it('says None for an empty list that does not come from an override', async () => {
    vi.mocked(getLabelOverrides).mockResolvedValue(
      snapshot({ dependsOn: { effective: { value: [], source: 'label' } } }),
    );
    const wrapper = await mountPanel();
    expect(wrapper.find(tid('none-dependsOn')).text()).toBe('None');
  });

  it('leaves read only mode when the selection moves to another container', async () => {
    vi.mocked(getLabelOverrides).mockResolvedValue(snapshot());
    const wrapper = await mountPanel('c1');
    await wrapper.find(tid('edit-displayName')).trigger('click');
    await wrapper.find(tid('name-input')).setValue('ok');
    vi.mocked(patchLabelOverrides).mockRejectedValue(new LabelOverrideHttpError(403, 'no'));
    await wrapper.find(tid('save')).trigger('click');
    await flushPromises();
    expect(wrapper.find(tid('read-only')).exists()).toBe(true);

    vi.mocked(getLabelOverrides).mockResolvedValue(snapshot({}, { containerId: 'c2' }));
    await wrapper.setProps({ containerId: 'c2' });
    await flushPromises();
    expect(wrapper.find(tid('read-only')).exists()).toBe(false);
    expect(wrapper.find(tid('edit-displayName')).exists()).toBe(true);
  });

  // The computeds below guard against a missing snapshot or editor that the template never
  // renders without. wrapper.vm reaches those defensive arms, as nothing in the DOM can.
  describe('defensive computeds before a snapshot loads', () => {
    it('falls back to empty values with no snapshot and no open editor', async () => {
      const pending = deferred<LabelOverrideSnapshot>();
      vi.mocked(getLabelOverrides).mockReturnValueOnce(pending.promise);
      const wrapper = mount(LabelOverridesPanel, { props: { containerId: 'c1' } });
      const vm = wrapper.vm as any;
      try {
        expect(vm.scopeText).toBe('');
        expect(vm.hasOverrides).toBe(false);
        expect(vm.editingKind).toBeNull();
        expect(vm.scopeNames).toEqual([]);
        expect(vm.listProblems).toEqual([]);
        expect(vm.listSuggestions).toEqual([]);
        expect(vm.listServerErrors).toEqual([]);

        vm.editing = 'dependsOn';
        await wrapper.vm.$nextTick();
        expect(vm.listSuggestions).toEqual([]);
        vm.editing = null;

        vm.confirmResetAll();
        expect(useConfirmDialog().current.value?.header).toBe('Reset all overrides');
        useConfirmDialog().dismiss();
      } finally {
        pending.resolve(snapshot());
        await flushPromises();
        wrapper.unmount();
      }
    });

    it('has no list problems or suggestions for a text field, and submit is a no-op', async () => {
      const wrapper = await mountPanel();
      const vm = wrapper.vm as any;
      try {
        await wrapper.find(tid('edit-displayName')).trigger('click');
        expect(vm.listProblems).toEqual([]);
        expect(vm.listSuggestions).toEqual([]);
        expect(vm.problemText({ code: 'no-such-code', entries: ['a'] })).toBe(
          'The server rejected this change.',
        );

        vm.editing = null;
        await vm.submit();
        expect(patchLabelOverrides).not.toHaveBeenCalled();
      } finally {
        wrapper.unmount();
      }
    });
  });
});
