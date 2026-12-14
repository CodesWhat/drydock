import ApiSchemaNode from '@/components/ApiSchemaNode.vue';
import { buildSchemaTree, type SchemaTreeNode } from '@/utils/openapi-explorer';
import { mountWithPlugins } from '../helpers/mount';
import { makeOpenApiFixture } from '../helpers/openapi-fixture';

function mountNode(node: SchemaTreeNode, defaultOpen = false) {
  return mountWithPlugins(ApiSchemaNode, {
    props: { node, defaultOpen },
  });
}

function leaf(overrides: Partial<SchemaTreeNode> = {}): SchemaTreeNode {
  return {
    key: 'name',
    label: 'string',
    required: false,
    circular: false,
    unresolved: false,
    children: [],
    ...overrides,
  };
}

describe('ApiSchemaNode', () => {
  const doc = makeOpenApiFixture();

  it('renders a leaf as plain text with its type, and no toggle', () => {
    const wrapper = mountNode(leaf({ format: 'date-time' }));

    expect(wrapper.find('button').exists()).toBe(false);
    expect(wrapper.text()).toContain('name');
    expect(wrapper.get('[data-testid="schema-type"]').text()).toBe('string (date-time)');
  });

  it('shows required, a description and enum values', () => {
    const wrapper = mountNode(
      leaf({ required: true, description: 'Line one\nline two', enumValues: ['a', 'b'] }),
    );

    expect(wrapper.text()).toContain('required');
    expect(wrapper.text()).toContain('Line one');
    expect(
      wrapper
        .get('[data-testid="schema-enum"]')
        .findAll('code')
        .map((c) => c.text()),
    ).toEqual(['a', 'b']);
  });

  it('shows nothing extra for an empty enum', () => {
    expect(
      mountNode(leaf({ enumValues: [] }))
        .find('[data-testid="schema-enum"]')
        .exists(),
    ).toBe(false);
  });

  it('names a node by its key, then its component, then its type', () => {
    expect(mountNode(leaf({ key: '', refName: 'AppInfo', label: 'object' })).text()).toContain(
      'AppInfo',
    );
    expect(mountNode(leaf({ key: '', label: 'array' })).text()).toContain('array');
  });

  it('shows the component and the type when they differ', () => {
    const wrapper = mountNode(leaf({ key: 'info', refName: 'AppInfo', label: 'object' }));

    expect(wrapper.get('[data-testid="schema-type"]').text()).toBe('AppInfo · object');
  });

  it('flags a recursive and an unresolved reference', () => {
    expect(
      mountNode(leaf({ circular: true, refName: 'Comment', label: 'Comment' }))
        .find('[data-testid="schema-circular"]')
        .exists(),
    ).toBe(true);
    expect(
      mountNode(leaf({ unresolved: true }))
        .find('[data-testid="schema-unresolved"]')
        .exists(),
    ).toBe(true);
  });

  it('collapses its children until the toggle is pressed', async () => {
    const tree = buildSchemaTree(doc, { $ref: '#/components/schemas/ErrorResponse' });
    const wrapper = mountNode(tree);

    const toggle = wrapper.get('button');
    expect(toggle.attributes('aria-expanded')).toBe('false');
    expect(wrapper.findAll('[data-testid="schema-node"]')).toHaveLength(1);

    await toggle.trigger('click');
    expect(toggle.attributes('aria-expanded')).toBe('true');
    expect(wrapper.findAll('[data-testid="schema-node"]')).toHaveLength(3);

    await toggle.trigger('click');
    expect(wrapper.findAll('[data-testid="schema-node"]')).toHaveLength(1);
  });

  it('starts open when asked to, showing the ErrorResponse code values', () => {
    const tree = buildSchemaTree(doc, { $ref: '#/components/schemas/ErrorResponse' });
    const wrapper = mountNode(tree, true);

    expect(wrapper.get('[data-testid="schema-enum"]').text()).toContain('not-found');
  });

  it('expands a nested object a level at a time and renders a cycle as a flagged leaf', async () => {
    const tree = buildSchemaTree(doc, { $ref: '#/components/schemas/Comment' });
    const wrapper = mountNode(tree, true);

    // Root is open: text and replies show, replies is collapsed.
    expect(wrapper.findAll('[data-testid="schema-node"]')).toHaveLength(3);
    const repliesToggle = wrapper.findAll('button').find((b) => b.text().includes('replies'));
    await repliesToggle?.trigger('click');

    expect(wrapper.findAll('[data-testid="schema-node"]')).toHaveLength(4);
    expect(wrapper.find('[data-testid="schema-circular"]').exists()).toBe(true);
  });
});
