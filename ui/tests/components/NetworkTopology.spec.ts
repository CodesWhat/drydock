import { mount } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import NetworkTopology from '@/components/NetworkTopology.vue';

type Container = {
  id: string;
  name: string;
  networks?: readonly string[];
  agent?: string;
  watcher?: string;
  labels?: Readonly<Record<string, string>>;
  compose_project?: string;
};

function render(containers: readonly Container[] = []) {
  return mount(NetworkTopology, {
    props: { containers },
  });
}
const fixtures: readonly Container[] = [
  {
    id: 'web',
    name: 'Web',
    networks: ['front', 'back', 'front', ''],
    agent: 'edge',
    watcher: 'docker',
    compose_project: 'shop',
    labels: { role: 'web', empty: '' },
  },
  {
    id: 'db',
    name: 'Database',
    networks: ['back'],
    agent: 'edge',
    watcher: 'docker',
    labels: { 'com.docker.compose.project': 'shop', role: 'db' },
  },
  {
    id: 'web',
    name: 'Remote web',
    networks: ['front'],
    agent: 'other',
    watcher: 'docker',
    compose_project: 'shop',
    labels: { role: 'web' },
  },
  { id: 'isolated', name: 'Isolated' },
];
function optionValue(wrapper: ReturnType<typeof render>, selector: string, label: string) {
  const option = wrapper
    .get(selector)
    .findAll('option')
    .find((entry) => entry.text() === label);
  expect(option, label).toBeDefined();
  return option!.attributes('value');
}
const connections = (wrapper: ReturnType<typeof render>) =>
  wrapper.findAll('[data-test="connection"]').map((node) => node.text());

describe('NetworkTopology', () => {
  test('renders an accessible empty state and labelled controls', () => {
    const wrapper = render();
    expect(wrapper.get('[data-test="empty"]').text()).toBe('No containers available.');
    expect(wrapper.get('[role="status"]').text()).toBe('Containers shown: 0');
    expect(wrapper.get('section').attributes('aria-labelledby')).toBe(
      wrapper.get('h2').attributes('id'),
    );
    for (const select of wrapper.findAll('select')) {
      expect(wrapper.find(`label[for="${select.attributes('id')}"]`).exists()).toBe(true);
    }
    wrapper.unmount();
  });
  test('draws deduplicated scoped edges and retains isolated containers', () => {
    const wrapper = render(fixtures);
    expect(wrapper.findAll('[data-test="scope"]')).toHaveLength(3);
    expect(wrapper.findAll('[data-test="container-node"]')).toHaveLength(4);
    expect(wrapper.findAll('[data-test="network-node"]')).toHaveLength(3);
    expect(wrapper.findAll('[data-test="edge"]')).toHaveLength(4);
    const scope = wrapper
      .findAll('[data-test="scope"]')
      .find((node) => node.get('h3').text() === 'edge / docker')!;
    expect(
      scope
        .findAll('[data-test="edge"]')
        .map((edge) => [edge.attributes('data-container'), edge.attributes('data-network')]),
    ).toEqual([
      ['db', 'back'],
      ['web', 'back'],
      ['web', 'front'],
    ]);
    expect(connections(wrapper)).toContain('Isolated: No networks');
    expect(wrapper.get('svg').attributes('aria-hidden')).toBe('true');
    expect(wrapper.get('summary').text()).toBe('Connection list');
    wrapper.unmount();
  });
  test('separates watcher/agent pairs even with delimiter-like names', () => {
    const wrapper = render([
      { id: 'same', name: 'One', agent: 'a/b', watcher: 'c', networks: ['shared'] },
      { id: 'same', name: 'Two', agent: 'a', watcher: 'b/c', networks: ['shared'] },
      { id: 'same', name: 'Three', agent: 'a', watcher: 'other', networks: ['shared'] },
    ]);
    expect(wrapper.findAll('[data-test="scope"]')).toHaveLength(3);
    expect(wrapper.findAll('[data-test="network-node"]')).toHaveLength(3);
    expect(wrapper.get('[data-test="network-filter"]').findAll('option')).toHaveLength(4);
    wrapper.unmount();
  });
  test('filters network membership by scope while showing all remaining connections', async () => {
    const wrapper = render(fixtures);
    const selector = '[data-test="network-filter"]';
    await wrapper.get(selector).setValue(optionValue(wrapper, selector, 'front (edge / docker)'));
    expect(connections(wrapper)).toEqual(['Web: back, front']);
    expect(wrapper.findAll('[data-test="edge"]')).toHaveLength(2);
    expect(wrapper.get('[role="status"]').text()).toBe('Containers shown: 1');
    wrapper.unmount();
  });
  test('falls back to compose labels and scopes stacks', async () => {
    const wrapper = render(fixtures);
    const selector = '[data-test="stack-filter"]';
    await wrapper.get(selector).setValue(optionValue(wrapper, selector, 'shop (edge / docker)'));
    expect(connections(wrapper)).toEqual(['Database: back', 'Web: back, front']);
    wrapper.unmount();
  });
  test('hides containers without labels until the label filter is cleared', async () => {
    const wrapper = render([
      { id: 'web', name: 'Web', networks: ['front'], labels: { role: 'web' } },
      { id: 'db', name: 'Database', networks: ['back'] },
    ]);
    const selector = '[data-test="label-filter"]';
    await wrapper.get(selector).setValue(optionValue(wrapper, selector, 'role=web'));
    expect(connections(wrapper)).toEqual(['Web: front']);
    expect(wrapper.findAll('[data-test="edge"]')).toHaveLength(1);

    await wrapper.get(selector).setValue('');
    expect(connections(wrapper)).toEqual(['Database: back', 'Web: front']);
    expect(wrapper.findAll('[data-test="edge"]')).toHaveLength(2);
    wrapper.unmount();
  });
  test('combines filters and clears all selections', async () => {
    const wrapper = render(fixtures);
    await wrapper
      .get('[data-test="stack-filter"]')
      .setValue(optionValue(wrapper, '[data-test="stack-filter"]', 'shop (edge / docker)'));
    await wrapper
      .get('[data-test="label-filter"]')
      .setValue(optionValue(wrapper, '[data-test="label-filter"]', 'role=web'));
    expect(connections(wrapper)).toEqual(['Web: back, front']);
    await wrapper
      .get('[data-test="network-filter"]')
      .setValue(optionValue(wrapper, '[data-test="network-filter"]', 'front (other / docker)'));
    expect(wrapper.get('[data-test="empty"]').text()).toBe('No containers match these filters.');
    await wrapper.get('button').trigger('click');
    expect(connections(wrapper)).toHaveLength(4);
    expect(
      wrapper.findAll('select').every((node) => (node.element as HTMLSelectElement).value === ''),
    ).toBe(true);
    wrapper.unmount();
  });
  test('handles empty label values and special characters with explicit stack precedence', async () => {
    const wrapper = render([
      {
        id: '1',
        name: '<script>oops</script>',
        networks: ['net<&'],
        compose_project: 'explicit',
        labels: { 'com.docker.compose.project': 'fallback', 'a=b': '' },
      },
      { id: '2', name: 'Other', labels: { a: 'b=' } },
    ]);
    expect(wrapper.get('[data-test="stack-filter"]').text()).toContain('explicit');
    expect(wrapper.get('[data-test="stack-filter"]').text()).not.toContain('fallback');
    await wrapper.get('[data-test="label-filter"]').setValue(JSON.stringify(['a=b', '']));
    expect(connections(wrapper)).toEqual(['<script>oops</script>: net<&']);
    expect(wrapper.find('script').exists()).toBe(false);
    wrapper.unmount();
  });
  test('updates props and resets options that disappear', async () => {
    const wrapper = render(fixtures);
    await wrapper
      .get('[data-test="network-filter"]')
      .setValue(optionValue(wrapper, '[data-test="network-filter"]', 'front (edge / docker)'));
    await wrapper
      .get('[data-test="stack-filter"]')
      .setValue(optionValue(wrapper, '[data-test="stack-filter"]', 'shop (edge / docker)'));
    await wrapper
      .get('[data-test="label-filter"]')
      .setValue(optionValue(wrapper, '[data-test="label-filter"]', 'role=web'));
    await wrapper.setProps({ containers: [{ id: 'new', name: 'New', networks: ['new'] }] });
    expect(connections(wrapper)).toEqual(['New: new']);
    expect(
      wrapper.findAll('select').every((node) => (node.element as HTMLSelectElement).value === ''),
    ).toBe(true);
    await wrapper.setProps({ containers: [] });
    expect(wrapper.findAll('[data-test="edge"]')).toHaveLength(0);
    expect(wrapper.get('[data-test="empty"]').text()).toBe('No containers available.');
    wrapper.unmount();
  });
  test('preserves frozen inputs, sorts deterministically and retains full names in titles', () => {
    const name = 'A very long container name that should be truncated';
    const network = 'A very long network name that should be truncated';
    const input: readonly Container[] = Object.freeze([
      Object.freeze({
        id: 'z',
        name,
        networks: Object.freeze([network, 'back', network]),
        labels: Object.freeze({ role: 'web' }),
      }),
      Object.freeze({ id: 'b', name: 'Same' }),
      Object.freeze({ id: 'a', name: 'Same' }),
    ]);
    const wrapper = render(input);
    expect(
      wrapper.findAll('[data-test="container-node"] title').map((node) => node.text()),
    ).toEqual([name, 'Same', 'Same']);
    expect(wrapper.get('[data-test="container-node"] text').text()).toBe(`${name.slice(0, 26)}…`);
    expect(wrapper.get('[data-test="network-node"] text').text()).toBe(`${network.slice(0, 26)}…`);
    expect(input[0]?.networks).toEqual([network, 'back', network]);
    wrapper.unmount();
  });
  test('gives multiple instances distinct control IDs', () => {
    const wrapper = mount(
      defineComponent({
        setup: () => () =>
          h('div', [
            h(NetworkTopology, { containers: [] }),
            h(NetworkTopology, { containers: [] }),
          ]),
      }),
    );
    const ids = wrapper.findAll('select').map((node) => node.attributes('id'));
    expect(new Set(ids).size).toBe(6);
    wrapper.unmount();
  });
});
