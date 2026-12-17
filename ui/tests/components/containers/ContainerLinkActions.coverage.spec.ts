import ContainerLinkActions from '@/components/containers/ContainerLinkActions.vue';
import { mountWithPlugins } from '../../helpers/mount';

describe('ContainerLinkActions coverage', () => {
  it('keeps clicks on the quick links from reaching the row', async () => {
    const rowClick = vi.fn();
    const wrapper = mountWithPlugins(ContainerLinkActions, {
      props: { sourceRepo: 'github.com/example/project' },
      global: { stubs: { Teleport: true } },
      attachTo: document.body,
    });
    document.body.addEventListener('click', rowClick);

    await wrapper.get('[data-test="container-quick-links"]').trigger('click');

    expect(rowClick).not.toHaveBeenCalled();
    document.body.removeEventListener('click', rowClick);
    wrapper.unmount();
  });
});
