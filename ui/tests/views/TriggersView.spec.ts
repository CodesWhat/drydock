import { flushPromises } from '@vue/test-utils';
import { defineComponent, nextTick } from 'vue';
import { i18n, setI18nLocale } from '@/boot/i18n';
import { preferences, resetPreferences } from '@/preferences/store';
import { getAllTriggers, getTrigger, getTriggerTestScope, runTrigger } from '@/services/trigger';
import TriggersView from '@/views/TriggersView.vue';
import { dataViewStubs } from '../helpers/data-view-stubs';
import { mountWithPlugins } from '../helpers/mount';
import { actAs, actWithScopes, resetAuthority } from '../helpers/role-authority';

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

vi.mock('@/services/trigger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/trigger')>()),
  getAllTriggers: vi.fn(),
  getTrigger: vi.fn(),
  runTrigger: vi.fn(),
}));

const mockGetAllTriggers = getAllTriggers as ReturnType<typeof vi.fn>;
const mockGetTrigger = getTrigger as ReturnType<typeof vi.fn>;
const mockRunTrigger = runTrigger as ReturnType<typeof vi.fn>;

function makeTrigger(overrides: Record<string, any> = {}) {
  return {
    id: 'trigger:slack-alerts',
    name: 'Slack Alerts',
    type: 'slack',
    configuration: { channel: '#alerts' },
    ...overrides,
  };
}

async function mountTriggersView() {
  const wrapper = mountWithPlugins(TriggersView, {
    global: { stubs: dataViewStubs },
  });
  await flushPromises();
  return wrapper;
}

function findButtonByText(wrapper: any, label: string) {
  return wrapper.findAll('button').find((button: any) => button.text().includes(label));
}

const triggerCardFilterBarStub = defineComponent({
  props: [
    'modelValue',
    'viewModes',
    'showFilters',
    'filteredCount',
    'totalCount',
    'activeFilterCount',
    'hideViewToggle',
  ],
  emits: ['update:modelValue', 'update:showFilters'],
  template: `
    <div
      class="data-filter-bar trigger-card-filter"
      :data-mode="modelValue"
      :data-hide-view-toggle="String(hideViewToggle)">
      <button
        v-for="mode in (viewModes || [{ id: 'table' }, { id: 'cards' }])"
        :key="mode.id"
        :class="'mode-' + mode.id"
        :data-active="String(modelValue === mode.id)"
        @click="$emit('update:modelValue', mode.id)">
        {{ mode.id }}
      </button>
      <slot name="filters" />
    </div>
  `,
});

const triggerCardDataTableStub = defineComponent({
  props: [
    'columns',
    'rows',
    'rowKey',
    'selectedKey',
    'sortKey',
    'sortAsc',
    'preferCards',
    'showActions',
  ],
  emits: ['row-click', 'update:cardReflowForced'],
  template: `
    <div
      class="data-table trigger-card-table"
      :data-row-count="rows?.length ?? 0"
      :data-prefer-cards="String(preferCards)"
      :data-selected-key="selectedKey || ''">
      <button class="force-card-reflow" @click="$emit('update:cardReflowForced', true)">
        Force cards
      </button>
      <button class="clear-card-reflow" @click="$emit('update:cardReflowForced', false)">
        Clear cards
      </button>
      <article
        v-for="row in rows || []"
        :key="row[rowKey || 'id']"
        class="trigger-card"
        :data-card-id="row[rowKey || 'id']">
        <slot name="card" :row="row" />
      </article>
      <slot name="empty" v-if="!rows || rows.length === 0" />
    </div>
  `,
});

const appIconButtonStub = defineComponent({
  props: ['icon', 'size', 'variant', 'ariaLabel', 'disabled'],
  emits: ['click'],
  template:
    '<button class="app-icon-button-stub" :data-icon="icon" :data-size="size" :aria-label="ariaLabel" :disabled="disabled" @click="$emit(\'click\', $event)"><slot /></button>',
});

async function mountTriggersCardView() {
  const wrapper = mountWithPlugins(TriggersView, {
    global: {
      stubs: {
        ...dataViewStubs,
        DataFilterBar: triggerCardFilterBarStub,
        DataTable: triggerCardDataTableStub,
        AppIconButton: appIconButtonStub,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

describe('TriggersView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPreferences();
    mockRoute.query = {};

    mockGetAllTriggers.mockResolvedValue([
      makeTrigger(),
      makeTrigger({
        id: 'trigger:smtp-reports',
        name: 'SMTP Reports',
        type: 'smtp',
        configuration: { from: 'drydock@example.com' },
      }),
    ]);

    mockRunTrigger.mockResolvedValue({ ok: true });
    mockGetTrigger.mockResolvedValue(makeTrigger());
  });

  it.each([
    ['ar', 'حاوية اختبار'],
    ['de', 'Testcontainer'],
    ['es', 'Contenedor de prueba'],
    ['fr', 'Conteneur de test'],
    ['it', 'Container di prova'],
    ['ja', 'テスト用コンテナ'],
    ['ko', '테스트 컨테이너'],
    ['nl', 'Testcontainer'],
    ['pl', 'Kontener testowy'],
    ['pt-BR', 'Contêiner de teste'],
    ['ru', 'Тестовый контейнер'],
    ['tr', 'Test konteyneri'],
    ['uk', 'Тестовий контейнер'],
    ['vi', 'Container thử nghiệm'],
    ['zh-CN', '测试容器'],
    ['zh-TW', '測試容器'],
  ] as const)(
    'localizes only the synthetic test container name in %s on explicit submission',
    async (locale, name) => {
      setI18nLocale('en');
      const trigger = makeTrigger({ name: 'Test Container', agent: 'remote-agent' });
      mockGetAllTriggers.mockResolvedValue([trigger]);
      mockGetTrigger.mockResolvedValue(trigger);
      const wrapper = await mountTriggersView();
      try {
        await wrapper.get('.row-click-first').trigger('click');
        await flushPromises();
        const reads = mockGetTrigger.mock.calls.length;
        setI18nLocale(locale);
        await nextTick();
        expect(mockRunTrigger).not.toHaveBeenCalled();
        expect(mockGetTrigger).toHaveBeenCalledTimes(reads);
        expect(wrapper.text()).toContain('Test Container');
        const button = findButtonByText(wrapper, i18n.global.t('triggersView.test.testTrigger'));
        expect(button).toBeDefined();
        await button!.trigger('click');
        await flushPromises();
        expect(mockRunTrigger).toHaveBeenCalledExactlyOnceWith({
          triggerType: 'slack',
          triggerName: 'Test Container',
          triggerAgent: 'remote-agent',
          container: {
            id: 'test',
            name,
            image: { name: 'test/image', tag: { value: 'latest' } },
            result: { tag: 'latest' },
            updateKind: { kind: 'unknown', semverDiff: 'unknown' },
          },
        });
      } finally {
        wrapper.unmount();
        setI18nLocale('en');
      }
    },
  );

  it('successful load renders trigger rows', async () => {
    const wrapper = await mountTriggersView();

    expect(mockGetAllTriggers).toHaveBeenCalledTimes(1);
    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('2');
  });

  it('route query q filters rows', async () => {
    mockRoute.query = { q: 'slack' };

    const wrapper = await mountTriggersView();

    expect((wrapper.find('input[type="text"]').element as HTMLInputElement).value).toBe('slack');
    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');
  });

  it('clicking "Test Trigger" in detail panel calls runTrigger with expected payload', async () => {
    const wrapper = await mountTriggersView();

    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();

    const testButton = findButtonByText(wrapper, 'Test Trigger');
    expect(testButton).toBeDefined();

    await testButton?.trigger('click');
    await flushPromises();

    expect(mockRunTrigger).toHaveBeenCalledTimes(1);
    expect(mockRunTrigger).toHaveBeenCalledWith({
      triggerType: 'slack',
      triggerName: 'Slack Alerts',
      container: {
        id: 'test',
        name: 'Test Container',
        image: { name: 'test/image', tag: { value: 'latest' } },
        result: { tag: 'latest' },
        updateKind: { kind: 'unknown', semverDiff: 'unknown' },
      },
    });
  });

  it('API load failure shows "Failed to load triggers"', async () => {
    mockGetAllTriggers.mockRejectedValue(new Error('boom'));

    const wrapper = await mountTriggersView();

    expect(wrapper.text()).toContain('Failed to load triggers');
  });

  it('shows parsed trigger failure reason in the detail panel', async () => {
    mockRunTrigger.mockRejectedValueOnce(
      new Error(
        'Error when running trigger http.local (Unable to authenticate HTTP trigger http.local: bearer token is missing)',
      ),
    );

    const wrapper = await mountTriggersView();
    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();

    const testButton = findButtonByText(wrapper, 'Test Trigger');
    expect(testButton).toBeDefined();

    await testButton?.trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain(
      'Unable to authenticate HTTP trigger http.local: bearer token is missing',
    );
  });

  it('shows fallback trigger failure message when error has no text', async () => {
    mockRunTrigger.mockRejectedValueOnce({});

    const wrapper = await mountTriggersView();
    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();

    const testButton = findButtonByText(wrapper, 'Test Trigger');
    expect(testButton).toBeDefined();

    await testButton?.trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('Trigger test failed');
  });

  it('clicking a row fetches trigger details from per-component endpoint', async () => {
    mockGetAllTriggers.mockResolvedValue([
      makeTrigger({
        id: 'trigger:slack-alerts',
        name: 'Slack Alerts',
        type: 'slack',
        configuration: { channel: '#alerts' },
      }),
    ]);
    mockGetTrigger.mockResolvedValue(
      makeTrigger({
        id: 'trigger:slack-alerts',
        name: 'Slack Alerts',
        type: 'slack',
        configuration: { channel: '#detail-alerts', retries: '3' },
      }),
    );

    const wrapper = await mountTriggersView();
    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();

    expect(mockGetTrigger).toHaveBeenCalledWith({
      type: 'slack',
      name: 'Slack Alerts',
      agent: undefined,
    });
    expect(wrapper.text()).toContain('#detail-alerts');
    expect(wrapper.text()).toContain('3');
    expect(wrapper.find('.data-table').attributes('data-selected-key')).toBe(
      'trigger:slack-alerts',
    );
  });

  it('status badges render translated text not raw data values', async () => {
    const wrapper = await mountTriggersView();

    // table view: DataTable stub exposes #cell-status slot in data-cell="status"
    expect(wrapper.find('[data-cell="status"]').text()).toContain('Active');
    expect(wrapper.find('[data-cell="status"]').text()).not.toContain('active');

    // detail panel subtitle slot — contains the status AppBadge for selectedTrigger
    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();
    expect(wrapper.find('.detail-subtitle').text()).toBe('Active');
  });

  it('test button in DataTable actions column fires runTrigger', async () => {
    mockGetAllTriggers.mockResolvedValue([makeTrigger()]);

    const wrapper = mountWithPlugins(TriggersView, {
      global: {
        stubs: {
          ...dataViewStubs,
          DataTable: defineComponent({
            props: [
              'columns',
              'rows',
              'rowKey',
              'selectedKey',
              'sortKey',
              'sortAsc',
              'showActions',
            ],
            emits: ['row-click', 'update:sort-key', 'update:sort-asc'],
            template: `
              <div class="data-table"
                   :data-row-count="rows?.length ?? 0"
                   :data-selected-key="selectedKey || ''"
                   :data-show-actions="showActions">
                <button v-if="rows?.[0]" class="row-click-first" @click="$emit('row-click', rows[0])">Open 1</button>
                <div v-if="rows?.[0]" class="actions-cell"><slot name="actions" :row="rows[0]" /></div>
                <slot name="empty" v-if="!rows || rows.length === 0" />
              </div>
            `,
          }),
          AppIconButton: defineComponent({
            props: ['icon', 'size', 'variant', 'ariaLabel', 'disabled'],
            emits: ['click'],
            template:
              '<button class="app-icon-button-stub" :data-icon="icon" :aria-label="ariaLabel" :disabled="disabled" @click="$emit(\'click\', $event)"><slot /></button>',
          }),
        },
      },
    });
    await flushPromises();

    const actionsCell = wrapper.find('.actions-cell');
    expect(actionsCell.exists()).toBe(true);

    const testButton = actionsCell.find('.app-icon-button-stub');
    expect(testButton.exists()).toBe(true);
    expect(testButton.attributes('data-icon')).toBe('play');

    await testButton.trigger('click');
    await flushPromises();

    expect(mockRunTrigger).toHaveBeenCalledTimes(1);
    expect(mockRunTrigger).toHaveBeenCalledWith(
      expect.objectContaining({
        triggerType: 'slack',
        triggerName: 'Slack Alerts',
      }),
    );
  });

  it('shows provider labels and keeps tints on the type badge', async () => {
    mockGetAllTriggers.mockResolvedValue([
      makeTrigger({ id: 'trigger:pd', name: 'Pager', type: 'pagerduty' }),
      makeTrigger({ id: 'trigger:gc', name: 'Chat', type: 'googlechat' }),
      makeTrigger(),
    ]);
    preferences.views.triggers.mode = 'cards';
    const wrapper = await mountTriggersCardView();
    expect(wrapper.text()).toContain('PagerDuty');
    expect(wrapper.text()).toContain('Google Chat');
    expect(wrapper.text()).not.toContain('googlechat');
    const html = wrapper.html();
    expect(html).toContain('var(--dd-info-muted)');
  });

  it('renders trigger cards and wires the card-mode reflow controls', async () => {
    preferences.views.triggers.mode = 'cards';
    mockGetAllTriggers.mockResolvedValue([
      makeTrigger({
        id: 'trigger:slack-alerts',
        name: 'Slack Alerts',
        type: 'slack',
        agent: 'edge-1',
      }),
      makeTrigger({
        id: 'trigger:http-alerts',
        name: 'HTTP Alerts',
        type: 'http',
      }),
    ]);

    const wrapper = await mountTriggersCardView();

    expect(wrapper.get('.trigger-card-table').attributes('data-prefer-cards')).toBe('true');
    expect(wrapper.get('.trigger-card-filter').attributes('data-mode')).toBe('cards');
    expect(wrapper.get('.trigger-card-filter').attributes('data-hide-view-toggle')).toBe('false');

    const slackCard = wrapper.get('[data-card-id="trigger:slack-alerts"]');
    expect(slackCard.text()).toContain('Slack Alerts');
    expect(slackCard.text()).toContain('edge-1');
    expect(slackCard.text()).toContain('Active');
    expect(slackCard.text()).toContain('Slack');
    expect(slackCard.get('.app-icon-button-stub').attributes('data-icon')).toBe('play');
    expect(slackCard.get('.app-icon-button-stub').attributes('data-size')).toBe('sm');

    await wrapper.get('.force-card-reflow').trigger('click');
    await nextTick();
    expect(wrapper.get('.trigger-card-filter').attributes('data-hide-view-toggle')).toBe('true');

    await wrapper.get('.clear-card-reflow').trigger('click');
    await nextTick();
    expect(wrapper.get('.trigger-card-filter').attributes('data-hide-view-toggle')).toBe('false');

    (wrapper.vm as any).triggersData = [
      {
        id: 'trigger:http-alerts',
        name: 'HTTP Alerts',
        type: 'http',
        status: 'inactive',
        config: {},
      },
    ];
    await nextTick();

    const inactiveCard = wrapper.get('[data-card-id="trigger:http-alerts"]');
    expect(inactiveCard.text()).toContain('HTTP Alerts');
    expect(inactiveCard.text()).toContain('Inactive');
    expect(inactiveCard.text()).toContain('HTTP');

    await inactiveCard.get('.app-icon-button-stub').trigger('click');
    await flushPromises();

    expect(mockRunTrigger).toHaveBeenCalledWith(
      expect.objectContaining({
        triggerType: 'http',
        triggerName: 'HTTP Alerts',
      }),
    );
  });

  it('renders array configurations without treating them as dry-run settings', async () => {
    const trigger = makeTrigger({ type: 'docker', configuration: ['first entry', 'second entry'] });
    mockGetAllTriggers.mockResolvedValue([trigger]);
    mockGetTrigger.mockResolvedValue(trigger);

    const wrapper = await mountTriggersView();
    await wrapper.find('.row-click-first').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('first entry');
    expect(wrapper.text()).toContain('second entry');
    expect(wrapper.find('[data-test="trigger-detail-dry-run-warning"]').exists()).toBe(false);
  });

  it('surfaces dry-run mode on portainer trigger cards', async () => {
    preferences.views.triggers.mode = 'cards';
    const dryRunTrigger = makeTrigger({
      id: 'portainer.prod',
      name: 'prod',
      type: 'portainer',
      configuration: { dryrun: true },
    });
    mockGetAllTriggers.mockResolvedValue([dryRunTrigger]);
    mockGetTrigger.mockResolvedValue(dryRunTrigger);

    const wrapper = await mountTriggersCardView();
    expect(
      wrapper
        .get('[data-card-id="portainer.prod"]')
        .find('[data-test="trigger-dry-run-badge"]')
        .exists(),
    ).toBe(true);
  });

  it('surfaces dry-run mode on action trigger cards and details', async () => {
    preferences.views.triggers.mode = 'cards';
    const dryRunTrigger = makeTrigger({
      id: 'docker.local',
      name: 'local',
      type: 'docker',
      configuration: { dryrun: true, prune: true },
    });
    mockGetAllTriggers.mockResolvedValue([dryRunTrigger]);
    mockGetTrigger.mockResolvedValue(dryRunTrigger);

    const wrapper = await mountTriggersCardView();
    const card = wrapper.get('[data-card-id="docker.local"]');
    const badge = card.get('[data-test="trigger-dry-run-badge"]');
    expect(badge.text()).toBe('Dry-run mode');
    expect(badge.attributes('title')).toContain('containers will not be replaced');

    await (wrapper.vm as any).openDetail((wrapper.vm as any).triggersData[0]);
    await flushPromises();
    expect(wrapper.get('[data-test="trigger-detail-dry-run-warning"]').text()).toContain(
      'Updates are previewed only',
    );
  });
});

describe('TriggersView role gating', () => {
  const notificationTrigger = makeTrigger({
    id: 'slack.alerts',
    name: 'Slack Alerts',
    type: 'slack',
  });
  const actionTrigger = makeTrigger({ id: 'docker.local', name: 'Local', type: 'docker' });
  const ciTrigger = makeTrigger({ id: 'githubdispatch.ci', name: 'CI', type: 'githubdispatch' });

  const rowsTableStub = defineComponent({
    props: ['columns', 'rows', 'rowKey', 'selectedKey', 'sortKey', 'sortAsc', 'showActions'],
    emits: ['row-click', 'update:sort-key', 'update:sort-asc'],
    template: `
      <div class="data-table">
        <template v-for="(row, index) in rows" :key="row.id">
          <button :class="'open-' + row.type" @click="$emit('row-click', row)">Open</button>
          <div :class="'actions-' + row.type"><slot name="actions" :row="row" /></div>
        </template>
      </div>
    `,
  });
  const iconButtonStub = defineComponent({
    props: ['icon', 'ariaLabel', 'disabled'],
    emits: ['click'],
    template:
      '<button class="test-run" :data-icon="icon" :disabled="disabled" @click="$emit(\'click\', $event)" />',
  });
  const editorStub = (name: string) =>
    defineComponent({ name, template: `<div class="${name}" />` });

  async function mountRoles(detailOf?: string) {
    mockGetAllTriggers.mockResolvedValue([notificationTrigger, actionTrigger, ciTrigger]);
    const wrapper = mountWithPlugins(TriggersView, {
      global: {
        stubs: {
          ...dataViewStubs,
          DataTable: rowsTableStub,
          AppIconButton: iconButtonStub,
          NotificationPolicyEditor: editorStub('notification-editor'),
          ActionPolicyEditor: editorStub('action-editor'),
        },
      },
    });
    await flushPromises();
    if (detailOf) {
      await wrapper.find(`.open-${detailOf}`).trigger('click');
      await flushPromises();
    }
    return wrapper;
  }

  const testButtons = (wrapper: any) =>
    ['slack', 'docker', 'githubdispatch'].map((type) =>
      wrapper.find(`.actions-${type} .test-run`).exists(),
    );

  beforeEach(() => {
    vi.clearAllMocks();
    resetPreferences();
    mockRoute.query = {};
  });
  afterEach(() => resetAuthority());

  it('maps trigger types to the scope the server requires', () => {
    for (const type of [
      'docker',
      'dockercompose',
      'portainer',
      'command',
      'githubdispatch',
      'gitlabpipeline',
      'DOCKER',
    ]) {
      expect(getTriggerTestScope(type)).toBe('containers:update');
    }
    for (const type of ['slack', 'smtp', 'discord', 'http', 'ntfy']) {
      expect(getTriggerTestScope(type)).toBe('triggers:test');
    }
  });

  describe('as a viewer', () => {
    it('shows no test button and requests no policy editor', async () => {
      actAs('viewer');
      mockGetTrigger.mockResolvedValue(notificationTrigger);
      const wrapper = await mountRoles('slack');

      expect(testButtons(wrapper)).toStrictEqual([false, false, false]);
      expect(wrapper.find('.detail-content').text()).not.toContain('Test');
      expect(wrapper.find('.notification-editor').exists()).toBe(false);
    });

    it('does not render the action policy editor', async () => {
      actAs('viewer');
      mockGetTrigger.mockResolvedValue(actionTrigger);
      const wrapper = await mountRoles('docker');

      expect(wrapper.find('.action-editor').exists()).toBe(false);
    });
  });

  describe('as an operator', () => {
    it('shows the test button for notification, action and CI dispatch triggers', async () => {
      actAs('operator');
      const wrapper = await mountRoles();

      expect(testButtons(wrapper)).toStrictEqual([true, true, true]);
    });

    it('keeps the policy editors away', async () => {
      actAs('operator');
      mockGetTrigger.mockResolvedValue(notificationTrigger);
      const notification = await mountRoles('slack');
      expect(notification.find('.notification-editor').exists()).toBe(false);

      mockGetTrigger.mockResolvedValue(actionTrigger);
      const action = await mountRoles('docker');
      expect(action.find('.action-editor').exists()).toBe(false);
    });
  });

  describe('with triggers:test but not containers:update', () => {
    it('shows only the notification test button', async () => {
      actWithScopes(['read', 'triggers:test']);
      const wrapper = await mountRoles();

      expect(testButtons(wrapper)).toStrictEqual([true, false, false]);
    });
  });

  describe('as an admin', () => {
    it('shows every test button and both policy editors', async () => {
      actAs('admin');
      mockGetTrigger.mockResolvedValue(notificationTrigger);
      const notification = await mountRoles('slack');
      expect(testButtons(notification)).toStrictEqual([true, true, true]);
      expect(notification.find('.notification-editor').exists()).toBe(true);

      mockGetTrigger.mockResolvedValue(actionTrigger);
      const action = await mountRoles('docker');
      expect(action.find('.action-editor').exists()).toBe(true);
    });
  });
});
