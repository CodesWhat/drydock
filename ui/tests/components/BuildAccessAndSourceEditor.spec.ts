import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import BuildAccess from '@/components/builds/BuildAccess.vue';
import BuildSourceEditor from '@/components/builds/BuildSourceEditor.vue';
import { writeToClipboard } from '@/composables/useClipboard';
import { getBuildCapabilities } from '@/services/builds';

vi.mock('@/services/builds', () => ({ getBuildCapabilities: vi.fn() }));
vi.mock('@/composables/useClipboard', () => ({ writeToClipboard: vi.fn() }));
enableAutoUnmount(afterEach);

beforeEach(() => vi.clearAllMocks());

describe('BuildAccess', () => {
  it('keeps its slot closed while loading or on failure and exposes capabilities after retry', async () => {
    vi.mocked(getBuildCapabilities)
      .mockRejectedValueOnce(new Error('Build service unavailable'))
      .mockResolvedValueOnce({
        enabled: true,
        reason: null,
        hosts: [],
        registries: [{ id: 'test', name: 'Private registry', host: 'example.com' }],
      });
    const wrapper = mount(BuildAccess, {
      slots: { default: '<p>{{ params.capabilities.registries[0].name }}</p>' },
    });
    expect(wrapper.get('[role="status"]').text()).toBe('Loading builds');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('Build service unavailable');
    expect(wrapper.text()).not.toContain('Private registry');
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Private registry');
  });

  it('keeps the setting available when copying fails and confirms a successful retry', async () => {
    vi.mocked(getBuildCapabilities).mockResolvedValue({
      enabled: false,
      reason: 'Disabled',
      hosts: [],
      registries: [],
    });
    vi.mocked(writeToClipboard).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const wrapper = mount(BuildAccess);
    await flushPromises();
    expect(wrapper.get('code').text()).toBe('DD_SERVER_FEATURE_IMAGEBUILDS=true');
    expect(wrapper.get('a').attributes('href')).toBe('https://getdrydock.com/docs/api/builds');

    await wrapper.get('button').trigger('click');
    expect(wrapper.get('button').text()).toBe('Copy setting');
    await wrapper.get('button').trigger('click');
    expect(wrapper.get('button').text()).toBe('Copied');
    expect(writeToClipboard).toHaveBeenLastCalledWith('DD_SERVER_FEATURE_IMAGEBUILDS=true');
  });
});

describe('BuildSourceEditor', () => {
  it('highlights Dockerfile instructions and synchronizes both scroll axes', async () => {
    const wrapper = mount(BuildSourceEditor, {
      props: {
        id: 'dockerfile',
        label: 'Dockerfile',
        dockerfile: true,
        modelValue: 'FROM scratch\n# note\nRUN true',
      },
    });

    const editor = wrapper.get('textarea#dockerfile');
    expect(editor.attributes('aria-label')).toBe('Dockerfile');
    expect(editor.attributes('maxlength')).toBe(String(128 * 1024));
    expect(wrapper.findAll('.code-keyword').map((part) => part.text())).toEqual(['FROM', 'RUN']);
    expect(wrapper.get('.code-comment').text()).toBe('# note');
    expect(wrapper.get('pre').attributes('aria-hidden')).toBe('true');

    editor.element.scrollTop = 55;
    editor.element.scrollLeft = 170;
    await editor.trigger('scroll');
    const backdrop = wrapper.get('pre').element;
    expect(backdrop.scrollTop).toBe(55);
    expect(backdrop.scrollLeft).toBe(170);
  });

  it('ignores a late scroll when the editor has been removed', async () => {
    const wrapper = mount(BuildSourceEditor, {
      props: { label: 'Dockerfile', dockerfile: true, modelValue: 'FROM scratch' },
    });
    const editor = wrapper.get('textarea');
    const backdrop = wrapper.get('pre').element;
    wrapper.unmount();
    editor.element.scrollTop = 80;
    await editor.trigger('scroll');
    expect(backdrop.scrollTop).toBe(0);
  });

  it('shows plain files without highlighting and emits source changes', async () => {
    const wrapper = mount(BuildSourceEditor, {
      props: {
        label: 'Script',
        modelValue: Array.from({ length: 12 }, (_, index) => `RUN ${index}`).join('\n'),
      },
    });
    expect(wrapper.findAll('.code-keyword')).toHaveLength(0);
    expect(wrapper.get('pre').text()).toContain('12RUN 11');
    expect(wrapper.attributes('style')).toContain('--line-gutter: 4ch');
    const editor = wrapper.get('textarea');
    expect(editor.attributes('maxlength')).toBe(String(200 * 1024));

    await editor.setValue('echo edited');
    expect(wrapper.emitted('update:modelValue')).toEqual([['echo edited']]);
    expect(wrapper.emitted('input')).toHaveLength(1);
  });
});
