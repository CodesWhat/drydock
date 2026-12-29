import { type DOMWrapper, flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';
import EmptyState from '@/components/EmptyState.vue';
import NetworkTopology from '@/components/NetworkTopology.vue';
import { preferences } from '@/preferences/store';
import type { Container } from '@/types/container';
import { mountWithPlugins } from '../helpers/mount';

const windowWidth = vi.hoisted(() => ({ value: 1440 }));

vi.mock('@/composables/useBreakpoints', async () => {
  const { ref } = await import('vue');
  const width = ref(1440);
  Object.defineProperty(windowWidth, 'value', {
    get: () => width.value,
    set: (next: number) => {
      width.value = next;
    },
  });
  return { useBreakpoints: () => ({ windowWidth: width }) };
});

const getAgents = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock('@/services/agent', () => ({ getAgents }));

let resize: ((width: number) => void) | undefined;
let disconnected = 0;
class ObserverStub {
  constructor(callback: ResizeObserverCallback) {
    resize = (width) =>
      callback([{ contentRect: { width } } as ResizeObserverEntry], this as never);
  }
  observe() {}
  disconnect() {
    disconnected += 1;
  }
}

function container(name: string, overrides: Record<string, unknown> = {}): Container {
  const { stack, networks, networkParent, ports, ...rest } = overrides;
  return {
    id: name,
    identityKey: `::local::${name}`,
    name,
    dockerName: name,
    icon: 'docker',
    status: 'running',
    server: 'Local',
    watcher: 'local',
    newTag: null,
    updateKind: null,
    labels: stack ? { 'com.docker.compose.project': stack as string } : {},
    details: {
      networks: networks as string[] | undefined,
      networkParent: networkParent as string | undefined,
      ports: (ports as string[] | undefined) ?? [],
    },
    ...rest,
  } as unknown as Container;
}

const fleet = () => [
  container('web', { stack: 'shop', networks: ['proxy', 'shop_default'] }),
  container('db', {
    stack: 'shop',
    networks: ['shop_default'],
    status: 'stopped',
    newTag: '2',
    updateKind: 'major',
  }),
  container('grafana', { stack: 'metrics', networks: ['proxy'] }),
  container('lonely', { networks: [] }),
];

const mounted: { unmount: () => void }[] = [];

function render(containers: Container[] = fleet(), props: Record<string, unknown> = {}) {
  const wrapper = mountWithPlugins(NetworkTopology, {
    attachTo: document.body,
    global: { components: { EmptyState } },
    props: {
      containers,
      allContainers: containers,
      sharedOnly: false,
      indicatorsOf: () => [],
      loading: false,
      panelOpen: false,
      filtered: false,
      filterSignature: '',
      ...props,
    },
  });
  mounted.push(wrapper);
  return wrapper;
}

type Wrapper = ReturnType<typeof render>;
const texts = (wrapper: Wrapper, selector: string) =>
  wrapper.findAll(selector).map((node) => node.text());
const rows = (wrapper: Wrapper) => wrapper.findAll('[data-test="container-node"]');
const headers = (wrapper: Wrapper) => wrapper.findAll('[data-test="group-header"]');
const networks = (wrapper: Wrapper) => wrapper.findAll('[data-test="network-node"]');
const edges = (wrapper: Wrapper) => wrapper.findAll('[data-test="edge"]');
const row = (wrapper: Wrapper, name: string) =>
  rows(wrapper).find((node) => node.find('.topology-name').text() === name)!;
const network = (wrapper: Wrapper, name: string) =>
  networks(wrapper).find((node) => node.find('.topology-name').text() === name)!;
const header = (wrapper: Wrapper, name: string) =>
  headers(wrapper).find((node) => node.find('.topology-name').text() === name)!;
const faded = (node: DOMWrapper<Element>) => node.classes().includes('is-faded');

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ObserverStub);
  resize = undefined;
  disconnected = 0;
  windowWidth.value = 1440;
  preferences.containers.manualGroups = {};
  getAgents.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('NetworkTopology states', () => {
  it('leaves loading to the list above it', () => {
    const wrapper = render([], { loading: true });
    expect(wrapper.text()).toBe('');
  });

  it('keeps showing the graph while a reload runs', () => {
    expect(rows(render(fleet(), { loading: true }))).toHaveLength(4);
  });

  it('says when there are no containers, without a clear action', () => {
    const wrapper = render([]);
    expect(wrapper.text()).toContain('No containers available.');
    expect(wrapper.find('button').exists()).toBe(false);
  });

  it('offers to clear filters when nothing matches', async () => {
    const wrapper = render([], { allContainers: fleet(), filtered: true });
    expect(wrapper.text()).toContain('No containers match your filters');
    await wrapper.get('button').trigger('click');
    expect(wrapper.emitted('clear-filters')).toHaveLength(1);
  });

  it('keeps last-known rows and shows when a host was last seen', async () => {
    getAgents.mockResolvedValue([
      { name: 'attic', connected: false, lastSeen: '2026-12-28T09:00:00Z' },
    ]);
    const wrapper = render([
      container('db', { agent: 'attic', server: 'attic', networks: ['db'] }),
    ]);
    await flushPromises();
    expect(wrapper.get('[data-test="offline-scope"]').text()).toContain('Disconnected');
    expect(wrapper.get('[data-test="offline-scope"]').text()).toContain('Last seen:');
    expect(row(wrapper, 'db').exists()).toBe(true);
  });

  it('refreshes disconnected status after an agent reconnects', async () => {
    getAgents.mockResolvedValue([{ name: 'attic', connected: false }]);
    const wrapper = render([
      container('db', { agent: 'attic', server: 'attic', networks: ['db'] }),
    ]);
    await flushPromises();
    expect(wrapper.get('[data-test="offline-scope"]').text()).not.toContain('Last seen:');
    getAgents.mockResolvedValue([{ name: 'attic', connected: true }]);
    globalThis.dispatchEvent(new Event('dd:sse-agent-status-changed'));
    await flushPromises();
    expect(wrapper.find('[data-test="offline-scope"]').exists()).toBe(false);
  });

  it('says in plain words that an older agent does not report networks', () => {
    const wrapper = render([container('old', { agent: 'attic', server: 'attic', stack: 'media' })]);
    expect(wrapper.get('[data-test="not-reported"]').text()).toBe(
      "attic doesn't report networks. Update the agent to see them.",
    );
    expect(row(wrapper, 'old').text()).not.toContain('No network');
    expect(networks(wrapper)).toHaveLength(0);
  });

  it('words the notice differently without an agent', () => {
    const wrapper = render([container('old')]);
    expect(wrapper.get('[data-test="not-reported"]').text()).toBe(
      "Networks aren't reported for these containers.",
    );
  });
});

describe('NetworkTopology diagram', () => {
  it('draws stacks with headers, no stack last, and networks with counts', () => {
    const wrapper = render();
    expect(texts(wrapper, '[data-test="group-header"] .topology-name')).toEqual([
      'metrics',
      'shop',
      'No stack',
    ]);
    expect(header(wrapper, 'shop').text()).toContain('2 containers');
    expect(header(wrapper, 'shop').text()).toContain('1 stopped');
    expect(header(wrapper, 'shop').text()).not.toContain('All running');
    expect(header(wrapper, 'metrics').text()).toContain('All running');
    expect(network(wrapper, 'proxy').text()).toContain('2 containers');
    expect(network(wrapper, 'proxy').text()).toContain('shared by 2 stacks');
    expect(network(wrapper, 'shop_default').text()).not.toContain('shared by');
    expect(edges(wrapper)).toHaveLength(4);
    expect(wrapper.find('[data-test="scope-heading"]').exists()).toBe(false);
  });

  it('shows state, update kind and missing network in words', () => {
    const wrapper = render();
    expect(row(wrapper, 'db').text()).toContain('Major');
    expect(row(wrapper, 'db').text()).toContain('stopped');
    expect(row(wrapper, 'web').text()).toContain('running');
    expect(row(wrapper, 'web').text()).not.toContain('Major');
    expect(row(wrapper, 'lonely').text()).toContain('No network');
    expect(row(wrapper, 'web').attributes('aria-label')).toBe(
      'web, running, Networks: proxy, shop_default',
    );
    expect(row(wrapper, 'db').attributes('aria-label')).toBe(
      'db, stopped, Major, Networks: shop_default',
    );
    expect(row(wrapper, 'lonely').attributes('aria-label')).toBe('lonely, running, No network');
  });

  it('badges an update of an unknown kind on the row and its stack', async () => {
    const wrapper = render([
      container('odd', { stack: 'shop', newTag: '2', updateKind: 'future', networks: [] }),
    ]);
    expect(row(wrapper, 'odd').find('.badge').text()).toBe('Unknown');
    expect(header(wrapper, 'shop').find('.badge').text()).toBe('1 update');
    await header(wrapper, 'shop').trigger('click');
    expect(header(wrapper, 'shop').find('.badge').text()).toBe('1 update');
  });

  it('says which row has no report when the rest of the scope reports', () => {
    const wrapper = render([container('a', { networks: ['x'] }), container('b')]);
    expect(row(wrapper, 'b').text()).toContain('Networks not reported');
  });

  it('never cuts names in script', () => {
    const name = 'a-very-long-container-name-that-css-has-to-truncate';
    const wrapper = render([container(name, { networks: [name] })]);
    expect(row(wrapper, name).find('.topology-name').classes()).toContain('truncate');
    expect(network(wrapper, name).find('.topology-name').classes()).toContain('truncate');
  });

  it('labels each scope only when there is more than one', () => {
    const wrapper = render([
      container('a', { networks: ['bridge'] }),
      container('b', { networks: ['bridge'], agent: 'nas', server: 'nas', watcher: 'remote' }),
      container('c', { networks: ['bridge'], agent: 'nas', server: 'nas', watcher: 'second' }),
      container('d', { networks: ['bridge'], watcher: 'other', server: 'Other' }),
    ]);
    expect(texts(wrapper, '[data-test="scope-heading"] h2')).toEqual([
      'Local',
      'nas / remote',
      'nas / second',
      'Other',
    ]);
  });

  it('groups by a manual group when one is set', () => {
    preferences.containers.manualGroups = { '::local::web': 'mine' };
    const wrapper = render();
    expect(texts(wrapper, '[data-test="group-header"] .topology-name')).toContain('mine');
  });
});

describe('NetworkTopology collapse', () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      container(`c${index}`, { stack: `s${index % 4}`, networks: ['bridge'] }),
    );

  it('collapses a stack into one node with one edge per network', async () => {
    const wrapper = render();
    const shop = header(wrapper, 'shop');
    expect(shop.attributes('aria-expanded')).toBe('true');
    await shop.trigger('click');
    expect(shop.attributes('aria-expanded')).toBe('false');
    expect(row(wrapper, 'web')).toBeUndefined();
    expect(edges(wrapper)).toHaveLength(3);
    await shop.trigger('click');
    expect(edges(wrapper)).toHaveLength(4);
  });

  it('starts collapsed above 60 containers in a scope', () => {
    expect(rows(render(many(60)))).toHaveLength(60);
    const wrapper = render(many(61));
    expect(rows(wrapper)).toHaveLength(0);
    expect(edges(wrapper)).toHaveLength(4);
  });

  it('folds networks used by one stack on large hosts until the reader opens them', async () => {
    const containers = many(61);
    containers.push(container('solo', { stack: 'solo', networks: ['private'] }));
    const wrapper = render(containers);
    expect(network(wrapper, 'private')).toBeUndefined();
    const fold = wrapper.get('[data-test="fold-networks"]');
    expect(fold.text()).toBe('Show 1 more network used by one stack');
    await fold.trigger('click');
    expect(network(wrapper, 'private').exists()).toBe(true);
    expect(wrapper.find('[data-test="fold-networks"]').exists()).toBe(false);
  });

  it('keeps collapse state across live changes and resets defaults on a new filter', async () => {
    const containers = many(61);
    const wrapper = render(containers);
    await headers(wrapper)[0]!.trigger('click');
    expect(rows(wrapper).length).toBeGreaterThan(0);
    const open = rows(wrapper).length;

    const rest = containers.filter((item) => item.name !== 'c1');
    await wrapper.setProps({ containers: rest, allContainers: rest });
    expect(rows(wrapper)).toHaveLength(open);

    await wrapper.setProps({
      containers: containers.slice(0, 8),
      allContainers: containers.slice(0, 8),
      filtered: true,
      filterSignature: 'network',
    });
    // The stack the user opened stays as they left it, the rest follow the new count.
    expect(rows(wrapper)).toHaveLength(8);
  });

  it('expands and collapses every stack at once, only with two or more', async () => {
    expect(
      render([container('a', { networks: [] })])
        .find('[data-test="toggle-all"]')
        .exists(),
    ).toBe(false);

    const wrapper = render();
    const toggle = wrapper.get('[data-test="toggle-all"]');
    expect(toggle.text()).toBe('Collapse all');
    await toggle.trigger('click');
    expect(rows(wrapper)).toHaveLength(0);
    expect(toggle.text()).toBe('Expand all');
    await toggle.trigger('click');
    expect(rows(wrapper)).toHaveLength(4);
  });
});

describe('NetworkTopology actions and highlighting', () => {
  it('opens a container and filters by a network', async () => {
    const containers = fleet();
    const wrapper = render(containers);
    await row(wrapper, 'db').trigger('click');
    expect(wrapper.emitted('select')?.[0]?.[0]).toEqual(containers[1]);
    await network(wrapper, 'proxy').trigger('click');
    expect(wrapper.emitted('filter-network')).toBeUndefined();
    expect(network(wrapper, 'proxy').attributes('aria-pressed')).toBe('true');
    await network(wrapper, 'proxy')
      .element.closest('li')!
      .querySelector<HTMLElement>('[data-test="filter-network"]')!
      .click();
    expect(wrapper.emitted('filter-network')).toEqual([['proxy', '["","local"]']]);
  });

  it.each([390, 1440])(
    'qualifies identically named networks by agent and watcher at %ipx',
    async (width) => {
      windowWidth.value = width;
      const wrapper = render([
        container('local-web', { networks: ['bridge'] }),
        container('nas-web', {
          agent: 'nas',
          watcher: 'docker2',
          server: 'NAS',
          networks: ['bridge'],
        }),
      ]);
      for (const scope of wrapper.findAll('[data-test="scope"]')) {
        await scope.get('[data-test="filter-network"]').trigger('click');
      }
      expect(wrapper.emitted('filter-network')).toEqual([
        ['bridge', '["","local"]'],
        ['bridge', '["nas","docker2"]'],
      ]);
    },
  );

  it('marks the container that is open in the panel', () => {
    const wrapper = render(fleet(), { selectedId: 'db', panelOpen: true });
    expect(row(wrapper, 'db').attributes('aria-current')).toBe('true');
    expect(row(wrapper, 'web').attributes('aria-current')).toBeUndefined();
  });

  it('fades everything a hovered node is not connected to', async () => {
    const wrapper = render();
    await row(wrapper, 'grafana').trigger('pointerover', { pointerType: 'mouse' });
    expect(faded(row(wrapper, 'grafana'))).toBe(false);
    expect(faded(header(wrapper, 'metrics'))).toBe(false);
    expect(faded(network(wrapper, 'proxy'))).toBe(false);
    expect(faded(row(wrapper, 'db'))).toBe(true);
    expect(faded(network(wrapper, 'shop_default'))).toBe(true);
    expect(edges(wrapper).filter((edge) => edge.classes('is-active'))).toHaveLength(1);
    expect(edges(wrapper).filter((edge) => edge.classes('is-peer'))).toHaveLength(1);
    expect(edges(wrapper).filter((edge) => edge.classes('is-faded'))).toHaveLength(2);

    await wrapper.get('.topology-body').trigger('pointerover', { pointerType: 'mouse' });
    expect(faded(row(wrapper, 'db'))).toBe(false);
  });

  it('clears the hover when the pointer leaves and ignores touch', async () => {
    const wrapper = render();
    await network(wrapper, 'proxy').trigger('pointerover', { pointerType: 'mouse' });
    expect(faded(row(wrapper, 'db'))).toBe(true);
    await wrapper.get('.topology-diagram').trigger('pointerleave');
    expect(faded(row(wrapper, 'db'))).toBe(false);
    await network(wrapper, 'proxy').trigger('pointerover', { pointerType: 'touch' });
    expect(faded(row(wrapper, 'db'))).toBe(false);
  });

  it('highlights for keyboard focus but not for a mouse click', async () => {
    const wrapper = render();
    const target = header(wrapper, 'metrics');
    const matches = vi.spyOn(target.element, 'matches').mockReturnValue(false);
    await target.trigger('focusin');
    expect(faded(row(wrapper, 'db'))).toBe(false);
    matches.mockReturnValue(true);
    await target.trigger('focusin');
    expect(faded(row(wrapper, 'db'))).toBe(true);
    await target.trigger('focusout');
    expect(faded(row(wrapper, 'db'))).toBe(false);
  });

  it('keeps one tab stop per diagram column and moves focus with arrow keys', async () => {
    const wrapper = render();
    const first = header(wrapper, 'metrics');
    expect(wrapper.findAll('[data-test="group-header"][tabindex="0"]')).toHaveLength(1);
    expect(wrapper.findAll('[data-test="network-node"][tabindex="0"]')).toHaveLength(1);
    (first.element as HTMLElement).focus();
    await first.trigger('keydown', { key: 'ArrowDown' });
    expect(document.activeElement).toBe(row(wrapper, 'grafana').element);
    expect(row(wrapper, 'grafana').attributes('tabindex')).toBe('0');
    await row(wrapper, 'grafana').trigger('keydown', { key: 'Home' });
    expect(document.activeElement).toBe(first.element);
  });

  it('lets keyboard readers reach and leave the network filter button', async () => {
    const wrapper = render();
    const target = network(wrapper, 'proxy');
    (target.element as HTMLElement).focus();
    const filter = target.element
      .closest('li')!
      .querySelector<HTMLElement>('[data-test="filter-network"]')!;
    await target.trigger('keydown', { key: 'ArrowRight' });
    expect(document.activeElement).toBe(filter);
    filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    expect(document.activeElement).toBe(target.element);
    await target.trigger('keydown', { key: 'End' });
    expect(document.activeElement?.getAttribute('data-test')).toBe('network-node');
    const focusedNetwork = document.activeElement!;
    focusedNetwork.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(document.activeElement?.getAttribute('data-test')).toBe('network-node');
  });

  it('treats focus as keyboard focus where :focus-visible is unsupported', async () => {
    const wrapper = render();
    const target = header(wrapper, 'metrics');
    vi.spyOn(target.element, 'matches').mockImplementation(() => {
      throw new SyntaxError('unsupported');
    });
    await target.trigger('focusin');
    expect(faded(row(wrapper, 'db'))).toBe(true);
  });

  it('ignores focus on anything that is not a node', async () => {
    const wrapper = render();
    await wrapper.get('.topology-diagram').trigger('focusin');
    expect(wrapper.findAll('.is-faded')).toHaveLength(0);
  });

  it('returns focus to the row once the panel closes', async () => {
    const wrapper = render();
    const target = row(wrapper, 'db').element as HTMLElement;
    target.focus();
    await row(wrapper, 'db').trigger('click');
    await wrapper.setProps({ panelOpen: true });
    target.blur();
    await wrapper.setProps({ panelOpen: false });
    await flushPromises();
    expect(document.activeElement).toBe(target);
  });

  it('keeps the opener focused when closing a sidebar that reduced the diagram width', async () => {
    const wrapper = render();
    resize!(900);
    await nextTick();
    const opener = row(wrapper, 'db').element as HTMLElement;
    opener.focus();
    await row(wrapper, 'db').trigger('click');
    await wrapper.setProps({ panelOpen: true });
    resize!(500);
    await nextTick();
    vi.spyOn(
      wrapper.get('[data-test="network-topology"]').element,
      'getBoundingClientRect',
    ).mockReturnValue(new DOMRect(0, 0, 900, 400));

    await wrapper.setProps({ panelOpen: false });
    await flushPromises();

    expect(wrapper.find('svg.topology-edges').exists()).toBe(true);
    expect(row(wrapper, 'db').element).toBe(opener);
    expect(document.activeElement).toBe(opener);
  });

  it.each([
    [900, 500],
    [500, 900],
  ])(
    'restores focus to the same container across a width change from %s to %s',
    async (start, end) => {
      const wrapper = render();
      resize!(start);
      await nextTick();
      const opener = row(wrapper, 'db').element as HTMLElement;
      opener.focus();
      await row(wrapper, 'db').trigger('click');
      await wrapper.setProps({ panelOpen: true });
      resize!(end);
      await nextTick();
      expect(row(wrapper, 'db').element).toBe(opener);
      vi.spyOn(
        wrapper.get('[data-test="network-topology"]').element,
        'getBoundingClientRect',
      ).mockReturnValue(new DOMRect(0, 0, end, 400));

      await wrapper.setProps({ panelOpen: false });
      await flushPromises();

      const replacement = row(wrapper, 'db').element;
      expect(replacement).not.toBe(opener);
      expect(document.activeElement).toBe(replacement);
    },
  );

  it('finds the row again when it was redrawn while the panel was open', async () => {
    const wrapper = render();
    await row(wrapper, 'db').trigger('click');
    await wrapper.setProps({ panelOpen: true });
    await header(wrapper, 'shop').trigger('click');
    await header(wrapper, 'shop').trigger('click');
    await wrapper.setProps({ panelOpen: false });
    await flushPromises();
    expect(document.activeElement).toBe(row(wrapper, 'db').element);
  });

  it('focuses the stack header when the new layout has the stack collapsed', async () => {
    const wrapper = render();
    resize!(900);
    await nextTick();
    await header(wrapper, 'shop').trigger('click');
    resize!(500);
    await nextTick();
    await row(wrapper, 'db').trigger('click');
    await wrapper.setProps({ panelOpen: true });
    vi.spyOn(
      wrapper.get('[data-test="network-topology"]').element,
      'getBoundingClientRect',
    ).mockReturnValue(new DOMRect(0, 0, 900, 400));

    await wrapper.setProps({ panelOpen: false });
    await flushPromises();

    expect(row(wrapper, 'db')).toBeUndefined();
    expect(document.activeElement).toBe(header(wrapper, 'shop').element);
  });

  it('gives up when the opened container is gone', async () => {
    const containers = fleet();
    const wrapper = render(containers);
    await row(wrapper, 'db').trigger('click');
    await wrapper.setProps({ panelOpen: true });
    await wrapper.setProps({ containers: containers.filter((item) => item.name !== 'db') });
    await wrapper.setProps({ panelOpen: false });
    await flushPromises();
    expect(document.activeElement).toBe(document.body);
  });

  it('leaves focus alone when it already moved elsewhere', async () => {
    const wrapper = render();
    await row(wrapper, 'db').trigger('click');
    await wrapper.setProps({ panelOpen: true });
    const elsewhere = header(wrapper, 'metrics').element as HTMLElement;
    elsewhere.focus();
    await wrapper.setProps({ panelOpen: false });
    await flushPromises();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('does nothing when a panel it did not open closes', async () => {
    const wrapper = render(fleet(), { panelOpen: true });
    await wrapper.setProps({ panelOpen: false });
    await flushPromises();
    expect(document.activeElement).toBe(document.body);
  });
});

describe('NetworkTopology live updates', () => {
  it('leaves focus outside the diagram during a live update', async () => {
    const wrapper = render();
    const outside = document.createElement('button');
    document.body.append(outside);
    try {
      outside.focus();
      await wrapper.setProps({ containers: fleet().slice(1) });
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it('gives focus back when the browser drops it during a move', async () => {
    const containers = fleet();
    const wrapper = render(containers);
    const target = row(wrapper, 'web').element as HTMLElement;
    target.focus();
    // A real browser blurs an element that is re-inserted; jsdom does not always.
    const insert = Node.prototype.insertBefore;
    vi.spyOn(Node.prototype, 'insertBefore').mockImplementation(function (
      this: Node,
      child: Node,
      before: Node | null,
    ) {
      if (child.contains(target)) target.blur();
      return insert.call(this, child, before) as never;
    });
    await wrapper.setProps({
      containers: [{ ...containers[0]!, name: 'aaa' }, ...containers.slice(1)],
    });
    expect(document.activeElement?.getAttribute('data-node')).toBe(
      target.getAttribute('data-node'),
    );
  });

  it('moves focus to the stack header when the focused container is removed', async () => {
    const containers = fleet();
    const wrapper = render(containers);
    (row(wrapper, 'db').element as HTMLElement).focus();
    await wrapper.setProps({ containers: containers.filter((item) => item.name !== 'db') });
    await nextTick();
    expect(document.activeElement).toBe(header(wrapper, 'shop').element);
  });

  it('gives up focus quietly when the whole stack is removed', async () => {
    const containers = fleet();
    const wrapper = render(containers);
    (row(wrapper, 'grafana').element as HTMLElement).focus();
    await wrapper.setProps({ containers: containers.filter((item) => item.name !== 'grafana') });
    await nextTick();
    expect(document.activeElement).toBe(document.body);
  });
});

describe('NetworkTopology offline agents', () => {
  const remote = (agent: string) =>
    container(`app-${agent}`, { agent, server: agent, networks: ['front'] });
  const notices = (wrapper: Wrapper) =>
    wrapper.findAll('[data-test="offline-scope"]').map((node) => node.text());

  it('says when an agent was last seen, and refreshes on agent events', async () => {
    getAgents.mockResolvedValue([
      { name: 'attic', connected: false, lastSeen: 'yesterday-ish' },
      { name: 'cellar', connected: false },
      { name: 'shed', connected: true },
    ]);
    const wrapper = render([remote('attic'), remote('cellar'), remote('shed')]);
    await flushPromises();
    expect(notices(wrapper)).toHaveLength(2);
    expect(notices(wrapper)[0]).toContain('yesterday-ish');

    getAgents.mockResolvedValue([]);
    globalThis.dispatchEvent(new Event('dd:sse-connected'));
    await flushPromises();
    expect(notices(wrapper)).toEqual([]);
  });

  it('keeps the last answer when the status request fails', async () => {
    getAgents.mockResolvedValue([
      { name: 'attic', connected: false, lastSeen: '2026-01-02T03:04:05Z' },
    ]);
    const wrapper = render([remote('attic')]);
    await flushPromises();
    getAgents.mockRejectedValue(new Error('down'));
    globalThis.dispatchEvent(new Event('dd:sse-resync-required'));
    await flushPromises();
    expect(notices(wrapper)).toHaveLength(1);
  });
});

describe('NetworkTopology unmounted while the panel closes', () => {
  it('leaves focus alone', async () => {
    const wrapper = render();
    await row(wrapper, 'db').trigger('click');
    await wrapper.setProps({ panelOpen: true });
    // Resolves after the watcher has run, before its own nextTick does.
    await wrapper.setProps({ panelOpen: false });
    wrapper.unmount();
    mounted.splice(mounted.indexOf(wrapper), 1);
    await flushPromises();
    expect(document.activeElement).toBe(document.body);
  });
});

describe('NetworkTopology small screens', () => {
  const sections = (wrapper: Wrapper) =>
    wrapper.findAll('[data-test="network-section"]').map((section) => ({
      name: section.get('h3 .topology-name').text(),
      containers: section
        .findAll('[data-test="container-node"] .topology-name')
        .map((n) => n.text()),
    }));

  it('lists containers under each of their networks instead of a diagram', () => {
    windowWidth.value = 390;
    const wrapper = render();
    expect(wrapper.find('svg.topology-edges').exists()).toBe(false);
    expect(wrapper.find('[data-test="toggle-all"]').exists()).toBe(false);
    expect(sections(wrapper)).toEqual([
      { name: 'proxy', containers: ['grafana', 'web'] },
      { name: 'shop_default', containers: ['db', 'web'] },
      { name: 'No network', containers: ['lonely'] },
    ]);
  });

  it('keeps the same actions', async () => {
    windowWidth.value = 390;
    const containers = fleet();
    const wrapper = render(containers, { selectedId: 'db', panelOpen: true });
    await network(wrapper, 'proxy').trigger('click');
    expect(network(wrapper, 'proxy').attributes('aria-pressed')).toBe('true');
    expect(faded(row(wrapper, 'db'))).toBe(true);
    const section = network(wrapper, 'proxy').element.closest('section')!;
    section.querySelector<HTMLElement>('[data-test="filter-network"]')!.click();
    expect(wrapper.emitted('filter-network')).toEqual([['proxy', '["","local"]']]);
    await row(wrapper, 'db').trigger('click');
    expect(wrapper.emitted('select')?.[0]?.[0]).toEqual(containers[1]);
    expect(row(wrapper, 'db').attributes('aria-current')).toBe('true');
  });

  it('keeps the phone trace until it is cleared or another container opens', async () => {
    windowWidth.value = 390;
    const wrapper = render(fleet(), { selectedId: 'grafana' });
    expect(faded(row(wrapper, 'db'))).toBe(true);
    const summary = wrapper.get('[data-test="trace-summary"]');
    expect(summary.text()).toContain('grafana shares a network with 1 container');
    globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(wrapper.find('[data-test="trace-summary"]').exists()).toBe(true);
    globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(wrapper.find('[data-test="trace-summary"]').exists()).toBe(false);
    await wrapper.setProps({ selectedId: 'db' });
    await wrapper.get('[data-test="trace-summary"] button').trigger('click');
    expect(wrapper.find('[data-test="trace-summary"]').exists()).toBe(false);
  });

  it('lists unreported containers under their own heading', () => {
    windowWidth.value = 390;
    const wrapper = render([container('a', { networks: [] }), container('b')]);
    expect(sections(wrapper)).toEqual([
      { name: 'No network', containers: ['a'] },
      { name: 'Networks not reported', containers: ['b'] },
    ]);
  });

  it('follows the measured width, not just the window', async () => {
    const wrapper = render();
    expect(wrapper.find('svg.topology-edges').exists()).toBe(true);
    resize!(500);
    await nextTick();
    expect(wrapper.find('svg.topology-edges').exists()).toBe(false);
    resize!(900);
    await nextTick();
    expect(wrapper.find('svg.topology-edges').exists()).toBe(true);
  });

  it('holds the layout while the detail panel is open', async () => {
    const wrapper = render();
    resize!(900);
    await wrapper.setProps({ panelOpen: true });
    resize!(400);
    await nextTick();
    expect(wrapper.find('svg.topology-edges').exists()).toBe(true);
    vi.spyOn(
      wrapper.get('[data-test="network-topology"]').element,
      'getBoundingClientRect',
    ).mockReturnValue(new DOMRect(0, 0, 400, 400));
    await wrapper.setProps({ panelOpen: false });
    expect(wrapper.find('svg.topology-edges').exists()).toBe(false);
  });

  it('stops observing when it goes away', () => {
    render();
    mounted.splice(0).forEach((wrapper) => wrapper.unmount());
    expect(disconnected).toBe(1);
  });

  it('works without ResizeObserver', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    expect(rows(render())).toHaveLength(4);
  });
});

describe('NetworkTopology health and counts', () => {
  const sick = () => [
    container('api', { stack: 'shop', networks: ['x'], health: 'unhealthy', newTag: '2' }),
    container('db', { stack: 'shop', networks: ['x'], status: 'stopped', health: 'unhealthy' }),
    container('web', { stack: 'blog', networks: ['x'], health: 'unhealthy' }),
    container('cache', { stack: 'blog', networks: ['x'], health: 'starting' }),
  ];
  const state = (node: DOMWrapper<Element>) => node.get('.topology-state');

  it('says when a running container is unhealthy, in place of running', () => {
    const wrapper = render(sick());
    expect(state(row(wrapper, 'api')).text()).toBe('unhealthy');
    expect(state(row(wrapper, 'api')).classes()).toContain('dd-text-danger');
    expect(row(wrapper, 'api').attributes('aria-label')).toContain('running, unhealthy');
    expect(state(row(wrapper, 'db')).text()).toBe('stopped');
    expect(state(row(wrapper, 'cache')).text()).toBe('running');
    expect(state(row(wrapper, 'cache')).classes()).toContain('dd-text-success');
  });

  it('counts unhealthy containers into the stack state', () => {
    const wrapper = render(sick());
    expect(header(wrapper, 'blog').text()).toContain('1 unhealthy');
    expect(header(wrapper, 'blog').text()).not.toContain('All running');
    expect(header(wrapper, 'shop').text()).toContain('1 stopped');
    expect(network(wrapper, 'x').text()).toContain('1 update');
  });

  it('shows host counts in the headings and leaves zero counts out', () => {
    const wrapper = render([
      ...sick(),
      container('idle', { agent: 'nas', server: 'nas', networks: ['x'] }),
    ]);
    const headings = wrapper
      .findAll('[data-test="scope-heading"] p')
      .map((node) => node.findAll('span').map((count) => count.text()));
    expect(headings).toEqual([
      ['4 containers', '1 update', '1 stopped', '2 unhealthy'],
      ['1 container'],
    ]);
  });
});

describe('NetworkTopology built-in networks and ports', () => {
  it('draws nothing for none and names the host and default bridge networks', () => {
    const wrapper = render([
      container('sealed', { networks: ['none'] }),
      container('agent', { networks: ['host'] }),
      container('old', { networks: ['bridge'] }),
    ]);
    expect(row(wrapper, 'sealed').text()).toContain('No network');
    expect(edges(wrapper)).toHaveLength(2);
    expect(networks(wrapper).map((node) => node.find('.topology-name').text())).toEqual(
      expect.arrayContaining(['Host network', 'Default bridge']),
    );
    expect(networks(wrapper)).toHaveLength(2);
    expect(network(wrapper, 'Default bridge').text()).toContain(
      'No name lookup between containers',
    );
    expect(network(wrapper, 'Default bridge').attributes('aria-label')).toBe(
      'Default bridge, No name lookup between containers, 1 container',
    );
  });

  it('filters by the real network name behind a plain label', async () => {
    const wrapper = render([container('agent', { networks: ['host'] })]);
    await wrapper.get('[data-test="filter-network"]').trigger('click');
    expect(wrapper.emitted('filter-network')).toEqual([['host', '["","local"]']]);
  });

  it('shows the first published port and how many more', () => {
    const wrapper = render([
      container('web', {
        networks: ['x'],
        ports: ['0.0.0.0:8080->80/tcp', ':::8080->80/tcp', '53->53/udp', '9000/tcp', 'junk'],
      }),
      container('dns', { networks: ['x'], ports: ['5353->53/udp'] }),
      container('quiet', { networks: ['x'], ports: ['80/tcp'] }),
    ]);
    expect(row(wrapper, 'web').get('.topology-ports').text()).toBe(':8080 +1');
    expect(row(wrapper, 'web').attributes('aria-label')).toContain(
      'Ports: 8080->80/tcp, 53->53/udp',
    );
    expect(row(wrapper, 'dns').get('.topology-ports').text()).toBe(':5353/udp');
    expect(row(wrapper, 'quiet').find('.topology-ports').exists()).toBe(false);
  });

  it('marks what holds an update back', () => {
    const wrapper = render(fleet(), {
      indicatorsOf: (item: Container) =>
        item.name === 'db'
          ? [
              {
                id: 'snoozed',
                icon: 'pause',
                color: 'var(--dd-info)',
                label: 'Snoozed updates',
                detail: 'Snoozed until Friday',
              },
            ]
          : [],
    });
    expect(row(wrapper, 'db').find('[data-indicator="snoozed"]').exists()).toBe(true);
    expect(row(wrapper, 'db').attributes('aria-label')).toContain('Major, Snoozed updates');
    expect(row(wrapper, 'web').find('[data-indicator]').exists()).toBe(false);
  });
});

describe('NetworkTopology shared networks only', () => {
  it('asks to toggle and says how many networks are hidden', async () => {
    const wrapper = render();
    const toggle = wrapper.get('[role="switch"]');
    expect(toggle.attributes('aria-label')).toBe('Shared networks only');
    expect(wrapper.get('[data-test="hidden-networks"]').text()).toBe('');
    await toggle.trigger('click');
    expect(wrapper.emitted('update:sharedOnly')).toEqual([[true]]);
    await wrapper.setProps({ sharedOnly: true });
    expect(wrapper.get('[data-test="hidden-networks"]').text()).toBe('1 network hidden');
    expect(networks(wrapper)).toHaveLength(1);
    expect(edges(wrapper)).toHaveLength(2);
    expect(row(wrapper, 'db').text()).not.toContain('No network');
  });

  it('applies to the small screen list too', () => {
    windowWidth.value = 390;
    const wrapper = render(fleet(), { sharedOnly: true });
    expect(
      wrapper.findAll('[data-test="network-section"] h3 .topology-name').map((n) => n.text()),
    ).toEqual(['proxy', 'No network']);
  });

  it.each([390, 1440])(
    'keeps a shared network when results narrow to one stack at %dpx',
    async (width) => {
      windowWidth.value = width;
      const allContainers = fleet();
      const wrapper = render(allContainers, { sharedOnly: true });
      await wrapper.setProps({
        containers: [allContainers[0]!],
        filterSignature: 'shop',
      });

      expect(network(wrapper, 'proxy').text()).toContain('1 of 2 containers shown');
      expect(row(wrapper, 'web').exists()).toBe(true);
      expect(wrapper.findAll('[data-test="network-node"]')).toHaveLength(1);
      expect(wrapper.get('[data-test="hidden-networks"]').text()).toBe('1 network hidden');
    },
  );

  it('has no switch without networks', () => {
    expect(
      render([container('a', { networks: [] })])
        .find('[role="switch"]')
        .exists(),
    ).toBe(false);
  });
});

describe('NetworkTopology shared network namespaces', () => {
  const vpnFleet = () => [
    container('vpn', { stack: 'vpn', networks: ['tunnel'] }),
    container('a-proxy', { stack: 'vpn', networks: [], networkParent: 'vpn' }),
    container('torrent', { stack: 'media', networks: [], networkParent: 'vpn' }),
    container('orphan', { stack: 'media', networks: [], networkParent: 'gone' }),
    container('player', { stack: 'media', networks: ['media'] }),
  ];
  const link = (wrapper: Wrapper) => wrapper.get('[data-test="owner-link"]');
  const node = (wrapper: Wrapper, name: string) => row(wrapper, name);

  it('indents a dependent in its owner stack and says whose network it uses', () => {
    const wrapper = render(vpnFleet());
    expect(node(wrapper, 'a-proxy').classes()).toContain('topology-dependent');
    expect(node(wrapper, 'a-proxy').text()).toContain("Uses vpn's network");
    expect(node(wrapper, 'orphan').text()).toContain('Network container not found');
    expect(node(wrapper, 'orphan').text()).not.toContain('No network');
    expect(node(wrapper, 'torrent').text()).not.toContain("Uses vpn's network");
    expect(node(wrapper, 'torrent').attributes('aria-label')).toContain("Uses vpn's network");
    expect(link(wrapper).text()).toBe("Uses vpn's network");
    expect(edges(wrapper)).toHaveLength(2);
  });

  it('traces the owner from a link, by tap or hover', async () => {
    const wrapper = render(vpnFleet());
    const scrolled = vi.fn();
    (node(wrapper, 'vpn').element as HTMLElement).scrollIntoView = scrolled;
    await link(wrapper).trigger('click');
    expect(scrolled).toHaveBeenCalledWith({ block: 'nearest' });
    expect(faded(network(wrapper, 'tunnel'))).toBe(false);
    expect(faded(network(wrapper, 'media'))).toBe(true);
    await node(wrapper, 'player').trigger('pointerover', { pointerType: 'mouse' });
    expect(faded(network(wrapper, 'media'))).toBe(false);
    await wrapper.get('.topology-diagram').trigger('pointerleave');
    await link(wrapper).trigger('pointerover', { pointerType: 'mouse' });
    expect(faded(node(wrapper, 'vpn'))).toBe(false);
    expect(faded(node(wrapper, 'player'))).toBe(true);
  });

  it('scrolls to the owner stack when it is collapsed', async () => {
    const wrapper = render(vpnFleet());
    await header(wrapper, 'vpn').trigger('click');
    const scrolled = vi.fn();
    (header(wrapper, 'vpn').element as HTMLElement).scrollIntoView = scrolled;
    await link(wrapper).trigger('click');
    expect(scrolled).toHaveBeenCalled();
    expect(faded(header(wrapper, 'vpn'))).toBe(false);
  });

  it('keeps the plain words when the owner is filtered out', () => {
    const all = vpnFleet();
    const wrapper = render([all[2]!], { allContainers: all });
    expect(wrapper.find('[data-test="owner-link"]').exists()).toBe(false);
    expect(node(wrapper, 'torrent').text()).toContain("Uses vpn's network");
  });

  it('says whose network a dependent from another stack uses on small screens', () => {
    windowWidth.value = 390;
    const wrapper = render(vpnFleet());
    expect(node(wrapper, 'torrent').get('.topology-note').text()).toBe("Uses vpn's network");
  });

  it('lists a dependent under its owner on small screens', () => {
    windowWidth.value = 390;
    const wrapper = render(vpnFleet());
    const tunnel = wrapper.findAll('[data-test="network-section"]')[1]!;
    expect(
      tunnel.findAll('[data-test="container-node"] .topology-name').map((n) => n.text()),
    ).toEqual(['vpn', 'a-proxy', 'torrent']);
    expect(node(wrapper, 'a-proxy').text()).toContain("Uses vpn's network");
    expect(node(wrapper, 'a-proxy').classes()).toContain('topology-dependent');
  });
});

describe('NetworkTopology trace on the open row', () => {
  const pressEscape = async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
  };

  it('stays while the panel is open, under hover, until Escape', async () => {
    const wrapper = render(fleet(), { selectedId: 'grafana', panelOpen: true });
    expect(faded(row(wrapper, 'db'))).toBe(true);
    expect(faded(network(wrapper, 'proxy'))).toBe(false);

    await row(wrapper, 'db').trigger('pointerover', { pointerType: 'mouse' });
    expect(faded(row(wrapper, 'db'))).toBe(false);
    expect(faded(row(wrapper, 'grafana'))).toBe(true);
    await wrapper.get('.topology-diagram').trigger('pointerleave');
    expect(faded(row(wrapper, 'db'))).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await nextTick();
    expect(faded(row(wrapper, 'db'))).toBe(true);
    await pressEscape();
    expect(wrapper.findAll('.is-faded')).toHaveLength(0);

    await wrapper.setProps({ selectedId: 'web' });
    expect(faded(row(wrapper, 'grafana'))).toBe(false);
    expect(faded(row(wrapper, 'lonely'))).toBe(true);
  });

  it('has nothing to trace for a row that is not in this view', () => {
    const wrapper = render(fleet(), { selectedId: 'elsewhere', panelOpen: true });
    expect(wrapper.findAll('.is-faded')).toHaveLength(0);
  });

  it('stops listening when it goes away', () => {
    const remove = vi.spyOn(window, 'removeEventListener');
    render();
    mounted.splice(0).forEach((wrapper) => wrapper.unmount());
    expect(remove).toHaveBeenCalledWith('keydown', expect.any(Function));
  });
});

describe('NetworkTopology by device and width', () => {
  it('names the port on a small screen row, in reading order', () => {
    windowWidth.value = 390;
    const wrapper = render([
      container('web', { networks: ['x'], ports: ['8080->80/tcp', '8443->443/tcp'] }),
    ]);
    expect(row(wrapper, 'web').get('.topology-ports').text()).toBe('Port \u20668080 +1\u2069');
  });

  it('uses 44px rows for a finger', () => {
    const original = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as never;
    try {
      const wrapper = render();
      expect(wrapper.get('.topology-diagram').attributes('style')).toContain(
        '--topology-row: 2.75',
      );
    } finally {
      window.matchMedia = original;
    }
  });

  it('keeps Collapse all when no container has a network', () => {
    const wrapper = render([
      container('a', { stack: 'one', networks: [] }),
      container('b', { stack: 'two', networks: [] }),
    ]);
    expect(wrapper.find('[data-test="toggle-all"]').exists()).toBe(true);
    expect(wrapper.find('[role="switch"]').exists()).toBe(false);
  });
});
