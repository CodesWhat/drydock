import ContainerSavedSearches from '@/components/containers/ContainerSavedSearches.vue';
import type { ContainerSearchFilters } from '@/composables/useContainerSavedSearches';
import { mountWithPlugins } from '../../helpers/mount';

const key = 'dd-containers-saved-searches-v1';
const filters: ContainerSearchFilters = {
  search: 'nginx',
  status: 'running',
  registry: 'all',
  bouncer: 'all',
  server: 'all',
  stack: 'media',
  network: 'frontend',
  networkScope: '["remote","primary"]',
  kinds: ['minor', 'patch'],
  hidePinned: true,
  agent: '["agent","remote"]',
  registryEndpoint: 'all',
  tagType: 'all',
  label: '"com.example=team"=ops',
};

function mountSearches(canSave = true) {
  return mountWithPlugins(ContainerSavedSearches, {
    attachTo: document.body,
    props: { canSave, readSearch: () => filters },
  });
}

type Wrapper = ReturnType<typeof mountSearches>;
const open = (wrapper: Wrapper) =>
  wrapper.get('[data-test="saved-container-searches"]').trigger('click');
const submit = async (wrapper: Wrapper, name: string) => {
  await wrapper.get('[data-test="container-search-name"]').setValue(name);
  await wrapper.get('form').trigger('submit.prevent');
};

describe('ContainerSavedSearches', () => {
  let wrapper: Wrapper;
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    wrapper?.unmount();
    localStorage.clear();
  });

  it('saves, applies and deletes a search across remounts', async () => {
    wrapper = mountSearches();
    await open(wrapper);
    expect(wrapper.text()).toContain('No saved searches yet.');
    await submit(wrapper, '  Media updates ');
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ name: 'Media updates', filters }]);
    wrapper.unmount();

    wrapper = mountSearches(false);
    await open(wrapper);
    expect(wrapper.find('form').exists()).toBe(false);
    const apply = wrapper.get('[data-test="apply-container-search"]');
    expect(apply.text()).toBe('Media updates');
    await apply.trigger('click');
    expect(wrapper.emitted('apply')).toEqual([[filters]]);
    expect(wrapper.find('section').exists()).toBe(false);

    await open(wrapper);
    await wrapper.get('[aria-label="Delete saved search: Media updates"]').trigger('click');
    expect(wrapper.find('[data-test="apply-container-search"]').exists()).toBe(false);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([]);
    expect(document.activeElement).toBe(
      wrapper.get('[data-test="saved-container-searches"]').element,
    );
  });

  it('reports duplicate and invalid names, then clears the error when editing', async () => {
    wrapper = mountSearches();
    await open(wrapper);
    expect(wrapper.get('[data-test="save-container-search"]').attributes('disabled')).toBeDefined();
    await submit(wrapper, 'Lab');
    await submit(wrapper, ' lab ');
    expect(wrapper.get('[role="alert"]').text()).toBe('A saved search already uses that name.');
    await submit(wrapper, 'x'.repeat(81));
    expect(wrapper.get('[role="alert"]').text()).toBe('Enter a name of up to 80 characters.');
    await submit(wrapper, 'Other');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="apply-container-search"]')).toHaveLength(2);
  });

  it.each([
    'invalid JSON',
    '{}',
    '[null]',
    '[{"name":"Existing","filters":{}}]',
    JSON.stringify([{ name: 'Invalid', filters: { ...filters, kinds: false } }]),
    JSON.stringify([{ name: 'Invalid', filters: { ...filters, tagType: 'unsupported' } }]),
  ])('ignores invalid stored searches %s', async (value) => {
    localStorage.setItem(key, value);
    wrapper = mountSearches();
    await open(wrapper);
    expect(wrapper.find('[data-test="apply-container-search"]').exists()).toBe(false);
    await submit(wrapper, 'Lab');
    expect(wrapper.get('[data-test="apply-container-search"]').text()).toBe('Lab');
  });

  it('keeps independent sets of saved searches for different base paths', async () => {
    localStorage.setItem(key, JSON.stringify([{ name: 'Main host', filters }]));
    const basePath = document.createElement('meta');
    basePath.name = 'dd-base-path';
    basePath.content = '/remote';
    document.head.append(basePath);
    try {
      wrapper = mountSearches();
      await open(wrapper);
      expect(wrapper.find('[data-test="apply-container-search"]').exists()).toBe(false);
      await submit(wrapper, 'Remote host');
      expect(JSON.parse(localStorage.getItem(key)!)[0].name).toBe('Main host');
      expect(JSON.parse(localStorage.getItem(`${key}/remote`)!)[0].name).toBe('Remote host');
    } finally {
      basePath.remove();
    }
  });

  it('moves focus to the name field after deleting a search while filtering', async () => {
    localStorage.setItem(key, JSON.stringify([{ name: 'Lab', filters }]));
    wrapper = mountSearches();
    await open(wrapper);
    await wrapper.get('[data-test="delete-container-search"]').trigger('click');
    expect(document.activeElement).toBe(wrapper.get('[data-test="container-search-name"]').element);
  });

  it('closes on Escape and returns focus to the trigger', async () => {
    wrapper = mountSearches();
    await open(wrapper);
    await wrapper.get('input').trigger('keydown', { key: 'Escape' });
    expect(wrapper.find('section').exists()).toBe(false);
    expect(document.activeElement).toBe(
      wrapper.get('[data-test="saved-container-searches"]').element,
    );
  });
});
