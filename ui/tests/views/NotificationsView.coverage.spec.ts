import { flushPromises } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { resetPreferences } from '@/preferences/store';
import {
  getAllNotificationRules,
  type NotificationRule,
  previewNotificationTemplates,
  updateNotificationRule,
} from '@/services/notification';
import { getAllTriggers } from '@/services/trigger';
import NotificationsView from '@/views/NotificationsView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';
import { mountWithPlugins } from '../helpers/mount';
import { actAs, resetAuthority } from '../helpers/role-authority';

const { mockRoute } = vi.hoisted(() => ({
  mockRoute: { query: {} as Record<string, unknown> },
}));

vi.mock('vue-router', () => ({
  useRoute: () => mockRoute,
}));

vi.mock('@/composables/useBreakpoints', () => ({
  useBreakpoints: () => ({
    isMobile: { value: false },
  }),
}));

vi.mock('@/services/notification', () => ({
  getAllNotificationRules: vi.fn(),
  previewNotificationTemplates: vi.fn(),
  updateNotificationRule: vi.fn(),
}));

vi.mock('@/services/trigger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/trigger')>()),
  getAllTriggers: vi.fn(),
}));

const mockGetAllNotificationRules = getAllNotificationRules as ReturnType<typeof vi.fn>;
const mockPreview = previewNotificationTemplates as ReturnType<typeof vi.fn>;
const mockUpdate = updateNotificationRule as ReturnType<typeof vi.fn>;
const mockGetAllTriggers = getAllTriggers as ReturnType<typeof vi.fn>;

const SLACK = { id: 'slack.alerts', name: 'alerts', type: 'slack' };
const DISCORD = { id: 'discord.team', name: 'team', type: 'discord' };

function makeRule(overrides: Partial<NotificationRule> = {}): NotificationRule {
  return {
    id: 'security-alert',
    name: 'Security Alert',
    description: 'Critical vulnerabilities detected',
    enabled: true,
    triggers: [SLACK.id],
    bellEnabled: true,
    bellThreshold: 'all',
    templates: {},
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Row = Record<string, any>;

/** Rows the stub table renders instead of the view's own (null = use the view's). */
let overrideRows: Row[] | null = null;

const slotTableStub = defineComponent({
  props: ['columns', 'rows', 'rowKey', 'selectedKey'],
  emits: ['row-click', 'update:cardReflowForced'],
  computed: {
    shown(): Row[] {
      return overrideRows ?? this.rows ?? [];
    },
  },
  template: `
    <div class="data-table" :data-row-count="shown.length">
      <article v-for="row in shown" :key="row.id" class="row" :data-row-id="row.id">
        <button class="open" @click="$emit('row-click', row)">open</button>
        <div class="cell-enabled"><slot name="cell-enabled" :row="row" /></div>
        <div class="cell-name"><slot name="cell-name" :row="row" /></div>
        <div class="cell-triggers"><slot name="cell-triggers" :row="row" /></div>
        <div class="card"><slot name="card" :row="row" /></div>
      </article>
      <slot name="empty" v-if="shown.length === 0" />
    </div>
  `,
});

const filterBarStub = defineComponent({
  props: ['modelValue', 'showFilters'],
  emits: ['update:modelValue', 'update:showFilters'],
  template: `
    <div class="filter-bar" :data-mode="modelValue" :data-show="String(showFilters)">
      <button class="to-cards" @click="$emit('update:modelValue', 'cards')">cards</button>
      <button class="to-filters" @click="$emit('update:showFilters', true)">filters</button>
      <slot name="filters" />
    </div>
  `,
});

async function mountView() {
  const wrapper = mountWithPlugins(NotificationsView, {
    global: {
      stubs: {
        ...dataViewStubs,
        DataFilterBar: filterBarStub,
        DataTable: slotTableStub,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

type Wrapper = Awaited<ReturnType<typeof mountView>>;

async function openRule(wrapper: Wrapper, index = 0) {
  await wrapper.findAll('.open')[index].trigger('click');
  await flushPromises();
}

function detail(wrapper: Wrapper) {
  return wrapper.get('.detail-content');
}

function buttonByText(wrapper: Wrapper, text: string) {
  const buttons = wrapper.findAll('button');
  return (
    buttons.find((button) => button.text().trim() === text) ??
    buttons.find((button) => button.text().includes(text))
  );
}

describe('NotificationsView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreferences();
    actAs('admin');
    mockRoute.query = {};
    overrideRows = null;
    mockGetAllNotificationRules.mockResolvedValue([makeRule()]);
    mockGetAllTriggers.mockResolvedValue([SLACK, DISCORD]);
    mockPreview.mockResolvedValue({
      simpleTitle: 'Preview title',
      simpleBody: 'Preview body',
      batchTitle: 'Preview batch',
    });
    mockUpdate.mockImplementation(async (id: string) => makeRule({ id }));
  });

  afterEach(() => {
    resetAuthority();
  });

  describe('rendering', () => {
    it('renders translated and fallback rule names, trigger summaries and defaults for missing fields', async () => {
      mockGetAllNotificationRules.mockResolvedValue([
        makeRule({ id: 'update-available', triggers: [] }),
        makeRule({
          id: 'custom-rule',
          name: 'Custom Rule',
          description: 'Custom text',
          triggers: [],
        }),
        makeRule({
          id: 'with-trigger',
          name: 'With Trigger',
          enabled: false,
          triggers: [SLACK.id],
        }),
        {
          id: 'bare',
          name: 'Bare',
          description: '',
          enabled: true,
          triggers: ['ghost.trigger'],
        } as unknown as NotificationRule,
      ]);

      const wrapper = await mountView();

      const rows = wrapper.findAll('.row');
      expect(rows[0].find('.cell-name').text()).toContain('Update Available');
      expect(rows[0].find('.cell-triggers').text()).toContain('All notification triggers');
      expect(rows[1].find('.cell-name').text()).toContain('Custom Rule');
      expect(rows[1].find('.cell-triggers').text()).toContain('No triggers');
      expect(rows[2].find('.cell-triggers').text()).toContain('alerts');
      expect(rows[2].find('.card').text()).toContain('disabled');
      expect(rows[3].find('.cell-triggers').text()).toBe('No triggers');
      expect(rows[3].find('.card').text()).not.toContain('ghost.trigger');
    });

    it('falls back to the raw trigger id when a saved rule references an unknown trigger', async () => {
      mockUpdate.mockResolvedValue(makeRule({ triggers: [SLACK.id, 'ghost.trigger'] }));
      const wrapper = await mountView();

      await wrapper.get('.cell-enabled button').trigger('click');
      await flushPromises();

      expect(wrapper.get('.cell-triggers').text()).toContain('ghost.trigger');
    });

    it('ignores a saved rule that is not in the list', async () => {
      mockUpdate.mockResolvedValue(makeRule({ id: 'someone-else', enabled: false }));
      const wrapper = await mountView();

      await wrapper.get('.cell-enabled button').trigger('click');
      await flushPromises();

      expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');
      expect(wrapper.find('.card').text()).toContain('disabled');
    });

    it('switches view mode and filter visibility from the filter bar', async () => {
      const wrapper = await mountView();

      await wrapper.get('.to-cards').trigger('click');
      await wrapper.get('.to-filters').trigger('click');

      expect(wrapper.get('.filter-bar').attributes('data-mode')).toBe('cards');
      expect(wrapper.get('.filter-bar').attributes('data-show')).toBe('true');
    });
  });

  describe('search', () => {
    it('matches by trigger name, clears from the button and from the empty state', async () => {
      const wrapper = await mountView();

      await wrapper.get('input[type="text"]').setValue('alerts');
      expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');

      await wrapper.get('input[type="text"]').setValue('zzz-no-match');
      expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('0');
      await wrapper.get('.clear-empty').trigger('click');
      expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');

      await wrapper.get('input[type="text"]').setValue('security');
      await buttonByText(wrapper, 'Clear')?.trigger('click');
      expect((wrapper.get('input[type="text"]').element as HTMLInputElement).value).toBe('');
    });
  });

  describe('row toggle', () => {
    it('shows the save error and restores the switch when the update fails', async () => {
      mockUpdate.mockRejectedValue(new Error('server said no'));
      const wrapper = await mountView();

      await wrapper.get('.cell-enabled button').trigger('click');
      await flushPromises();

      expect(wrapper.text()).toContain('server said no');
      expect(wrapper.get('.cell-enabled button').attributes('aria-checked')).toBe('true');
    });

    it('restores the open detail switch when the update for the selected rule fails', async () => {
      mockUpdate.mockRejectedValue(new Error('nope'));
      const wrapper = await mountView();
      await openRule(wrapper);

      await wrapper.get('.cell-enabled button').trigger('click');
      await flushPromises();

      expect(
        detail(wrapper).get('button[aria-label="Rule status"]').attributes('aria-checked'),
      ).toBe('true');
    });

    it('ignores a second toggle while a save is in flight', async () => {
      mockGetAllNotificationRules.mockResolvedValue([
        makeRule({ id: 'one' }),
        makeRule({ id: 'two' }),
      ]);
      const pending = deferred<NotificationRule>();
      mockUpdate.mockReturnValueOnce(pending.promise);
      const wrapper = await mountView();

      const toggles = wrapper.findAll('.cell-enabled button');
      await toggles[0].trigger('click');
      (toggles[1].element as HTMLElement).click();
      await flushPromises();

      expect(mockUpdate).toHaveBeenCalledTimes(1);
      pending.resolve(makeRule({ id: 'one' }));
      await flushPromises();
    });

    it('ignores a toggle for a rule that is no longer in the list', async () => {
      overrideRows = [{ id: 'ghost', name: 'Ghost', description: '', enabled: true, triggers: [] }];
      const wrapper = await mountView();

      await wrapper.get('.cell-enabled button').trigger('click');
      await flushPromises();

      expect(mockUpdate).not.toHaveBeenCalled();
    });
  });

  describe('detail panel', () => {
    it('closes and reopens the panel from the panel open event', async () => {
      const wrapper = await mountView();
      await openRule(wrapper);
      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('true');

      await wrapper.get('.close-detail').trigger('click');
      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('false');
      expect(wrapper.get('.detail-content').text()).toBe('');

      wrapper.findComponent(dataViewStubs.DetailPanel).vm.$emit('update:open', true);
      await flushPromises();
      expect(wrapper.get('.detail-panel').attributes('data-open')).toBe('true');
    });

    it('shows a neutral state for a disabled rule and saves the flipped switch', async () => {
      mockGetAllNotificationRules.mockResolvedValue([makeRule({ enabled: false })]);
      const wrapper = await mountView();
      await openRule(wrapper);

      expect(wrapper.get('.detail-subtitle').text()).toContain('disabled');
      expect(detail(wrapper).text()).toContain('Disabled: notifications are suppressed');

      await detail(wrapper).get('button[aria-label="Rule status"]').trigger('click');
      expect(detail(wrapper).text()).toContain('Enabled: notifications can fire');
      await buttonByText(wrapper, 'Save changes')?.trigger('click');
      await flushPromises();

      expect(mockUpdate).toHaveBeenCalledWith('security-alert', { enabled: true });
    });

    it('adds an unselected trigger, saves a sorted list and resets an unsaved draft', async () => {
      const wrapper = await mountView();
      await openRule(wrapper);

      const boxes = detail(wrapper).findAll('input[type="checkbox"]');
      expect(boxes).toHaveLength(2);
      await boxes[1].trigger('change');
      expect(buttonByText(wrapper, 'Save changes')?.attributes('disabled')).toBeUndefined();

      await buttonByText(wrapper, 'Reset')?.trigger('click');
      expect(buttonByText(wrapper, 'Save changes')?.attributes('disabled')).toBeDefined();

      await boxes[1].trigger('change');
      await buttonByText(wrapper, 'Save changes')?.trigger('click');
      await flushPromises();

      expect(mockUpdate).toHaveBeenCalledWith('security-alert', {
        triggers: [DISCORD.id, SLACK.id],
      });
    });

    it('explains how to add triggers when none are configured', async () => {
      mockGetAllTriggers.mockResolvedValue([]);
      mockGetAllNotificationRules.mockResolvedValue([makeRule({ triggers: [] })]);
      const wrapper = await mountView();
      await openRule(wrapper);

      expect(detail(wrapper).text()).toContain('No triggers configured');
      expect(detail(wrapper).find('select[aria-label="Template trigger"]').exists()).toBe(false);
    });

    it('saves bell enablement and the severity threshold for update-available', async () => {
      mockGetAllNotificationRules.mockResolvedValue([
        makeRule({
          id: 'update-available',
          triggers: [],
          bellEnabled: false,
          bellThreshold: 'all',
        }),
      ]);
      const wrapper = await mountView();
      await openRule(wrapper);

      await detail(wrapper).get('button[aria-label="Notification bell"]').trigger('click');
      await detail(wrapper).get('select[aria-label="Bell severity threshold"]').setValue('major');
      await buttonByText(wrapper, 'Save changes')?.trigger('click');
      await flushPromises();

      expect(mockUpdate).toHaveBeenCalledWith('update-available', {
        bellEnabled: true,
        bellThreshold: 'major',
      });
    });

    it('does not offer a severity threshold for other bell rules', async () => {
      const wrapper = await mountView();
      await openRule(wrapper);

      expect(detail(wrapper).find('select[aria-label="Bell severity threshold"]').exists()).toBe(
        false,
      );
    });
  });

  describe('message templates', () => {
    it('edits, clears and saves per-trigger templates and normalizes the stored draft', async () => {
      mockGetAllNotificationRules.mockResolvedValue([
        makeRule({
          triggers: [SLACK.id, DISCORD.id],
          templates: {
            [SLACK.id]: { simpleTitle: 'slack title' },
            [DISCORD.id]: { batchTitle: 'discord batch' },
            'empty.one': {},
          },
        }),
      ]);
      const wrapper = await mountView();
      await openRule(wrapper);
      const title = detail(wrapper).get('textarea[aria-label="Simple notification title"]');
      const body = detail(wrapper).get('textarea[aria-label="Simple notification body"]');
      const batch = detail(wrapper).get('textarea[aria-label="Batch notification title"]');
      expect((title.element as HTMLTextAreaElement).value).toBe('');

      await title.setValue('custom title');
      await body.setValue('custom body');
      await batch.setValue('custom batch');
      await body.setValue('');
      await title.setValue('');
      await batch.setValue('');
      await title.setValue('final title');
      await buttonByText(wrapper, 'Save changes')?.trigger('click');
      await flushPromises();

      expect(mockUpdate).toHaveBeenCalledWith('security-alert', {
        templates: {
          [DISCORD.id]: { simpleTitle: 'final title' },
          [SLACK.id]: { simpleTitle: 'slack title' },
        },
      });
    });

    it('drops a template override with the reset button and previews the current text', async () => {
      mockGetAllNotificationRules.mockResolvedValue([
        makeRule({ templates: { [SLACK.id]: { simpleTitle: 'to drop' } } }),
      ]);
      const wrapper = await mountView();
      await openRule(wrapper);

      await buttonByText(wrapper, 'Reset template')?.trigger('click');
      await detail(wrapper)
        .get('button[aria-label="Preview notification template"]')
        .trigger('click');
      await flushPromises();

      expect(mockPreview).toHaveBeenCalledWith('security-alert', SLACK.id, {});
      expect(detail(wrapper).text()).toContain('Preview title');
    });

    it('shows a preview failure', async () => {
      mockPreview.mockRejectedValue(new Error('preview boom'));
      const wrapper = await mountView();
      await openRule(wrapper);

      await detail(wrapper)
        .get('button[aria-label="Preview notification template"]')
        .trigger('click');
      await flushPromises();

      expect(detail(wrapper).text()).toContain('preview boom');
    });

    it('drops a preview failure that arrives after the selected trigger changed', async () => {
      const pending = deferred<never>();
      mockPreview.mockReturnValueOnce(pending.promise);
      const wrapper = await mountView();
      await openRule(wrapper);

      await detail(wrapper)
        .get('button[aria-label="Preview notification template"]')
        .trigger('click');
      await detail(wrapper).get('select[aria-label="Template trigger"]').setValue(DISCORD.id);
      pending.reject(new Error('late failure'));
      await flushPromises();

      expect(detail(wrapper).text()).not.toContain('late failure');
    });
  });

  describe('guards with no selected rule', () => {
    it('returns neutral values from the draft helpers', async () => {
      const wrapper = await mountView();
      const vm = wrapper.vm as any;

      // wrapper.vm: these helpers are only reachable from template blocks gated on a selected rule.
      expect(vm.triggerAssignmentSummary(null)).toBe('');
      expect(vm.detailTriggerHelpText(null)).toBe('');
      expect(vm.hasTriggerChanges()).toBe(false);
      expect(vm.hasTemplateChanges()).toBe(false);
      expect(vm.detailHasChanges).toBe(false);
    });

    it('ignores template edits, resets, previews and saves', async () => {
      const wrapper = await mountView();
      const vm = wrapper.vm as any;

      // wrapper.vm: the template editor and its buttons only render for a selected rule.
      vm.setTemplateField('simpleTitle', 'x');
      vm.resetTemplate();
      await vm.previewSelectedTemplate();
      await vm.saveSelectedRule();

      expect(mockPreview).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('ignores a save with no draft changes', async () => {
      const wrapper = await mountView();
      await openRule(wrapper);

      // wrapper.vm: the Save button is disabled without changes, so no click reaches this guard.
      await (wrapper.vm as any).saveSelectedRule();

      expect(mockUpdate).not.toHaveBeenCalled();
    });
  });
});
