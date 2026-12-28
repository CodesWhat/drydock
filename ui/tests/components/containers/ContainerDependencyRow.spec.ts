import ContainerDependencyRow from '@/components/containers/ContainerDependencyRow.vue';
import type { DependencyGraph, DependencyGraphNode } from '@/types/container';
import { buildDependencyAdjacency } from '@/utils/dependency-graph-view';
import { mountWithPlugins } from '../../helpers/mount';

function makeNode(id: string, displayName?: string): DependencyGraphNode {
  return { id, name: id, displayName: displayName ?? id };
}

function makeGraph(overrides: Partial<DependencyGraph> = {}): DependencyGraph {
  return {
    nodes: overrides.nodes ?? [],
    edges: overrides.edges ?? [],
    cycles: overrides.cycles ?? [],
    unresolved: overrides.unresolved ?? [],
    ambiguous: overrides.ambiguous,
    crossHostIgnored: overrides.crossHostIgnored ?? [],
  };
}

function mountRow(overrides: Partial<InstanceType<typeof ContainerDependencyRow>['$props']> = {}) {
  const graph = makeGraph({
    nodes: [makeNode('web'), makeNode('db', 'Database')],
    edges: [{ from: 'web', to: 'db', action: 'update', source: 'label' }],
  });
  const adjacency = buildDependencyAdjacency(graph);

  return mountWithPlugins(ContainerDependencyRow, {
    props: {
      container: { id: 'web', name: 'web', identityKey: 'agent-a/docker.local/web' },
      adjacency,
      cycle: false,
      groupSize: 1,
      containerActionsEnabled: true,
      ...overrides,
    },
  });
}

describe('ContainerDependencyRow', () => {
  it('renders the depends-on list resolved from the adjacency', () => {
    const wrapper = mountRow();

    const parents = wrapper.find('[data-test="container-dependency-parents"]');
    expect(parents.exists()).toBe(true);
    expect(parents.text()).toContain('Depends on');
    expect(parents.text()).toContain('Database');
  });

  it('renders the required-by list for a parent container', () => {
    const graph = makeGraph({
      nodes: [makeNode('web'), makeNode('db', 'Database')],
      edges: [{ from: 'web', to: 'db', action: 'update', source: 'label' }],
    });
    const adjacency = buildDependencyAdjacency(graph);
    const wrapper = mountRow({ container: { id: 'db', name: 'db', identityKey: 'db' }, adjacency });

    const children = wrapper.find('[data-test="container-dependency-children"]');
    expect(children.exists()).toBe(true);
    expect(children.text()).toContain('Required by');
    expect(children.text()).toContain('web');
  });

  it('falls back to the node name when displayName is empty', () => {
    const graph = makeGraph({
      nodes: [makeNode('web'), { id: 'db', name: 'db', displayName: '' }],
      edges: [{ from: 'web', to: 'db', action: 'update', source: 'label' }],
    });
    const adjacency = buildDependencyAdjacency(graph);
    const wrapper = mountRow({ adjacency });

    expect(wrapper.find('[data-test="container-dependency-parents"]').text()).toContain('db');
  });

  it('does not render a parents or children list when there are none', () => {
    const adjacency = buildDependencyAdjacency(makeGraph());
    const wrapper = mountRow({
      container: { id: 'lonely', name: 'lonely', identityKey: 'lonely' },
      adjacency,
    });

    expect(wrapper.find('[data-test="container-dependency-parents"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="container-dependency-children"]').exists()).toBe(false);
  });

  describe('cross-host edges', () => {
    const agentNode = (id: string, agent?: string): DependencyGraphNode => ({
      id,
      name: id,
      displayName: id,
      ...(agent ? { agent } : {}),
    });

    it('labels a parent on another agent with that agent', () => {
      const adjacency = buildDependencyAdjacency(
        makeGraph({
          nodes: [agentNode('web', 'agent-1'), agentNode('api', 'agent-2')],
          edges: [{ from: 'web', to: 'api', action: 'update', source: 'label', crossHost: true }],
        }),
      );
      const wrapper = mountRow({ adjacency });

      expect(wrapper.find('[data-test="container-dependency-parents"]').text()).toContain(
        'api @ agent-2',
      );
    });

    it('labels a child on another agent and a controller-local one as controller', () => {
      const adjacency = buildDependencyAdjacency(
        makeGraph({
          nodes: [agentNode('web', 'agent-1'), agentNode('db'), agentNode('job', 'agent-3')],
          edges: [
            { from: 'web', to: 'db', action: 'update', source: 'label', crossHost: true },
            { from: 'job', to: 'db', action: 'update', source: 'label', crossHost: true },
          ],
        }),
      );
      const parents = mountRow({ adjacency })
        .find('[data-test="container-dependency-parents"]')
        .text();
      expect(parents).toContain('db @ controller');

      const children = mountRow({
        container: { id: 'db', name: 'db', identityKey: 'db' },
        adjacency,
      })
        .find('[data-test="container-dependency-children"]')
        .text();
      expect(children).toContain('web @ agent-1');
      expect(children).toContain('job @ agent-3');
    });

    it('adds no agent label to a same-host edge', () => {
      const adjacency = buildDependencyAdjacency(
        makeGraph({
          nodes: [agentNode('web', 'agent-1'), agentNode('db', 'agent-1')],
          edges: [{ from: 'web', to: 'db', action: 'update', source: 'label', crossHost: false }],
        }),
      );
      const wrapper = mountRow({ adjacency });

      expect(wrapper.find('[data-test="container-dependency-parents"]').text()).not.toContain('@');
    });

    it('shows an ambiguous-reference warning with the reference as written', () => {
      const adjacency = buildDependencyAdjacency(
        makeGraph({
          nodes: [agentNode('web')],
          ambiguous: [{ nodeId: 'web', target: 'agent-2:db', candidateIds: ['a', 'b'] }],
        }),
      );
      const wrapper = mountRow({ adjacency });

      const warning = wrapper.find('[data-test="container-dependency-ambiguous"]');
      expect(warning.exists()).toBe(true);
      expect(warning.text()).toContain('agent-2:db');
      expect(warning.text()).toContain('distinct names');
    });

    it('hides the ambiguous warning when there is none', () => {
      const wrapper = mountRow();

      expect(wrapper.find('[data-test="container-dependency-ambiguous"]').exists()).toBe(false);
    });
  });

  it('shows a cycle chip when the cycle prop is true', () => {
    const wrapper = mountRow({ cycle: true });

    const chip = wrapper.find('[data-test="container-dependency-cycle"]');
    expect(chip.exists()).toBe(true);
    expect(chip.text()).toContain('Part of a dependency cycle');
    expect(chip.attributes('style')).toContain('var(--dd-warning-muted)');
  });

  it('hides the cycle chip when the cycle prop is false', () => {
    const wrapper = mountRow({ cycle: false });

    expect(wrapper.find('[data-test="container-dependency-cycle"]').exists()).toBe(false);
  });

  it('shows the update-group button when the group has 2+ members and actions are enabled', () => {
    const wrapper = mountRow({ groupSize: 2, containerActionsEnabled: true });

    const button = wrapper.find('[data-test="container-dependency-update-group"]');
    expect(button.exists()).toBe(true);
    expect(button.text()).toContain('Update dependency group (2)');
  });

  it('hides the update-group button when the group has fewer than 2 members', () => {
    const wrapper = mountRow({ groupSize: 1, containerActionsEnabled: true });

    expect(wrapper.find('[data-test="container-dependency-update-group"]').exists()).toBe(false);
  });

  it('hides the update-group button when container actions are disabled', () => {
    const wrapper = mountRow({ groupSize: 3, containerActionsEnabled: false });

    expect(wrapper.find('[data-test="container-dependency-update-group"]').exists()).toBe(false);
  });

  it('emits update-group with the container when the button is clicked', async () => {
    const wrapper = mountRow({ groupSize: 2, containerActionsEnabled: true });

    await wrapper.find('[data-test="container-dependency-update-group"]').trigger('click');

    expect(wrapper.emitted('update-group')).toBeTruthy();
    expect(wrapper.emitted('update-group')?.[0]).toEqual([
      { id: 'web', name: 'web', identityKey: 'agent-a/docker.local/web' },
    ]);
  });
});
