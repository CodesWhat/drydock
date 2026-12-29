import { mount } from '@vue/test-utils';
import ContainerFilterSearch from '@/components/containers/ContainerFilterSearch.vue';

const fields = [
  {
    key: 'kind',
    label: 'Update kind',
    options: [
      { value: 'any', label: 'Has update' },
      { value: 'patch', label: 'Patch' },
    ],
  },
  { key: 'server', label: 'Host', options: [{ value: 'edge us', label: 'Edge US' }] },
];

function mountSearch(modelValue = '') {
  const wrapper = mount(ContainerFilterSearch, {
    props: {
      modelValue,
      fields,
      placeholder: 'Search containers',
      'onUpdate:modelValue': (value) => void wrapper.setProps({ modelValue: value }),
    },
  });
  const input = wrapper.get<HTMLInputElement>('input');
  const labels = () => wrapper.findAll('[role="option"]').map((option) => option.text());
  return { wrapper, input, labels };
}

describe('ContainerFilterSearch', () => {
  it('shows fields on focus and accepts a value with keyboard navigation', async () => {
    const { wrapper, input, labels } = mountSearch();
    await input.trigger('focus');
    await input.trigger('click');
    const press = new MouseEvent('mousedown', { cancelable: true });
    wrapper.get('[role="option"]').element.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
    expect(labels()).toEqual(['Update kindkind:', 'Hostserver:']);
    await input.trigger('keydown', { key: 'ArrowUp' });
    expect(input.attributes('aria-activedescendant')).toBe(
      wrapper.findAll('[role="option"]')[1].attributes('id'),
    );
    await input.trigger('keydown', { key: 'ArrowDown' });
    await input.trigger('keydown', { key: 'ArrowRight' });
    expect(input.element.value).toBe('kind:');
    await input.setValue('kind:up');
    expect(labels()).toEqual(['Has update']);
    await input.trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('select')).toEqual([['kind', 'any']]);
    expect(input.element.value).toBe('');
    expect(input.attributes('aria-expanded')).toBe('false');
  });

  it('keeps free text while choosing a server containing spaces', async () => {
    const { wrapper, input, labels } = mountSearch('nginx');
    await input.setValue('nginx server:Edge U');
    expect(labels()).toEqual(['Edge US']);
    expect(wrapper.props('modelValue')).toBe('nginx');
    await wrapper.get('[role="option"]').trigger('click');
    expect(wrapper.emitted('select')).toEqual([['server', 'edge us']]);
    expect(input.element.value).toBe('nginx');
  });

  it('accepts a registry endpoint after an image tag without parsing either colon as a field', async () => {
    const { wrapper, input } = mountSearch();
    const endpoint = 'https://registry.local:5000';
    await wrapper.setProps({
      fields: [
        {
          key: 'endpoint',
          label: 'Registry endpoint',
          options: [{ value: 'id', label: endpoint }],
        },
      ],
    });
    await input.setValue(`nginx:alpine endpoint:${endpoint}`);
    expect(wrapper.get('[role="option"]').text()).toBe(endpoint);
    await input.trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('select')).toEqual([['endpoint', 'id']]);
    expect(input.element.value).toBe('nginx:alpine');
  });

  it('keeps uncommitted typed address text on Escape and blur and reflects URL changes', async () => {
    const { wrapper, input } = mountSearch('nginx');
    await input.setValue('registry:5000');
    expect(wrapper.props('modelValue')).toBe('registry:5000');
    await input.trigger('keydown', { key: 'Escape' });
    expect(input.element.value).toBe('registry:5000');
    expect(wrapper.props('modelValue')).toBe('registry:5000');
    expect(input.attributes('aria-expanded')).toBe('false');
    await input.setValue('nginx server:edge');
    await input.trigger('blur');
    expect(input.element.value).toBe('nginx server:edge');
    expect(wrapper.props('modelValue')).toBe('nginx server:edge');
    await input.setValue('nginx server:edge');
    await wrapper.setProps({ modelValue: 'redis' });
    expect(input.element.value).toBe('redis');
    expect(wrapper.emitted('select')).toBeUndefined();
  });

  it('keeps ordinary colon text and ignores key shortcuts while composing', async () => {
    const { wrapper, input } = mountSearch();
    await input.setValue('image:latest');
    expect(wrapper.props('modelValue')).toBe('image:latest');
    await input.setValue('kind:');
    await input.trigger('keydown', { key: 'ArrowDown', isComposing: true });
    await input.trigger('keydown', { key: 'Enter', keyCode: 229 });
    expect(input.attributes('aria-activedescendant')).toBeUndefined();
    expect(wrapper.emitted('select')).toBeUndefined();
    input.element.value = '図';
    await input.trigger('input', { isComposing: true });
    expect(wrapper.props('modelValue')).toBe('');
    await input.trigger('compositionend');
    expect(wrapper.props('modelValue')).toBe('図');
  });

  it('restores focus from a removed chip without opening suggestions', async () => {
    const wrapper = mount(ContainerFilterSearch, {
      attachTo: document.body,
      props: { modelValue: '', fields, placeholder: 'Search containers' },
    });
    try {
      wrapper.vm.focus();
      await wrapper.vm.$nextTick();
      const input = wrapper.get('input');
      expect(document.activeElement).toBe(input.element);
      expect(input.attributes('aria-expanded')).toBe('false');
      await input.trigger('keydown', { key: 'ArrowDown' });
      expect(input.attributes('aria-expanded')).toBe('true');
    } finally {
      wrapper.unmount();
    }
  });

  it('drills into a filtered field on click', async () => {
    const { wrapper, input, labels } = mountSearch();
    await input.setValue('nginx ');
    expect(labels()).toEqual(['Update kindkind:', 'Hostserver:']);
    await wrapper.findAll('[role="option"]')[1].trigger('click');
    expect(input.element.value).toBe('nginx server:');
    expect(labels()).toEqual(['Edge US']);
    await input.trigger('keydown', { key: 'Escape' });
    expect(input.element.value).toBe('nginx');
  });

  it('caps a long list of values until typing narrows it', async () => {
    const options = Array.from({ length: 120 }, (_, index) => ({
      value: `key${index}`,
      label: `key${index}`,
    }));
    const wrapper = mount(ContainerFilterSearch, {
      props: {
        modelValue: '',
        fields: [{ key: 'label', label: 'Label', options }],
        placeholder: 'Search containers',
      },
    });
    const input = wrapper.get('input');
    await input.trigger('focus');
    await input.setValue('label:');
    expect(wrapper.findAll('[role="option"]')).toHaveLength(50);
    await input.setValue('label:key119');
    expect(wrapper.findAll('[role="option"]').map((option) => option.text())).toEqual(['key119']);
    const matches = Array.from({ length: 60 }, (_, index) => ({
      value: `app${index}-proxy`,
      label: `app${index}-proxy`,
    }));
    await wrapper.setProps({
      fields: [
        {
          key: 'network',
          label: 'Network',
          options: [...matches, { value: 'proxy', label: 'proxy' }],
        },
      ],
    });
    await input.setValue('network:proxy');
    const results = wrapper.findAll('[role="option"]');
    expect(results).toHaveLength(50);
    expect(results[0]?.text()).toBe('proxy');
    await input.trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('select')).toEqual([['network', 'proxy']]);
  });
});
