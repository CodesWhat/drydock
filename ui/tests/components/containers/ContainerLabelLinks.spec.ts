import { defineComponent } from 'vue';
import AppIconButton from '@/components/AppIconButton.vue';
import ContainerLabelLinks from '@/components/containers/ContainerLabelLinks.vue';
import { mountWithPlugins } from '../../helpers/mount';

function mountLinks(props: Record<string, unknown>) {
  return mountWithPlugins(ContainerLabelLinks, { props });
}

describe('ContainerLabelLinks', () => {
  it('renders doc, changelog and upstream in that order as new-tab links', () => {
    const wrapper = mountLinks({
      links: {
        upstream: 'https://github.com/org/repo',
        doc: 'https://docs.example.com',
        changelog: 'https://example.com/changes',
      },
    });

    const links = wrapper.findAll('a');
    expect(links.map((link) => link.attributes('data-test'))).toEqual([
      'doc-link',
      'changelog-link',
      'upstream-link',
    ]);
    expect(links.map((link) => link.attributes('href'))).toEqual([
      'https://docs.example.com',
      'https://example.com/changes',
      'https://github.com/org/repo',
    ]);
    for (const link of links) {
      expect(link.attributes('target')).toBe('_blank');
      expect(link.attributes('rel')).toBe('noopener noreferrer');
    }
  });

  it('labels each action', () => {
    const wrapper = mountLinks({
      links: {
        doc: 'https://docs.example.com',
        changelog: 'https://example.com/changes',
        upstream: 'https://github.com/org/repo',
      },
    });

    expect(wrapper.get('[data-test="doc-link"]').attributes('aria-label')).toBe(
      'Documentation (docs.example.com), container-provided link',
    );
    expect(wrapper.get('[data-test="changelog-link"]').attributes('aria-label')).toBe(
      'Changelog (example.com), container-provided link',
    );
    expect(wrapper.get('[data-test="upstream-link"]').attributes('aria-label')).toBe(
      'Upstream project (github.com), container-provided link',
    );
  });

  it('shows where each link goes in the tooltip as well as the accessible name', () => {
    const wrapper = mountLinks({
      links: {
        doc: 'https://example.com/docs',
        changelog: 'https://evil.example.net:8443/changes?x=1',
      },
    });

    const buttons = wrapper.findAllComponents(AppIconButton);
    expect(buttons.map((button) => button.props('tooltip'))).toEqual([
      'Documentation (example.com), container-provided link',
      'Changelog (evil.example.net), container-provided link',
    ]);
  });

  it('names the real host when the link carries userinfo that imitates another one', () => {
    const wrapper = mountLinks({
      links: { doc: 'https://docs.vendor.com@attacker.example/guide' },
    });

    expect(wrapper.get('[data-test="doc-link"]').attributes('aria-label')).toBe(
      'Documentation (attacker.example), container-provided link',
    );
  });

  it('renders only the links that are present', () => {
    const wrapper = mountLinks({ links: { changelog: 'https://example.com/changes' } });

    expect(wrapper.findAll('a').map((link) => link.attributes('data-test'))).toEqual([
      'changelog-link',
    ]);
  });

  it('never renders a link that is not http(s)', () => {
    const wrapper = mountLinks({
      links: {
        doc: 'javascript:alert(1)',
        changelog: 'data:text/html,hi',
        upstream: 'ftp://example.com/file',
      },
    });

    expect(wrapper.findAll('a')).toHaveLength(0);
  });

  it('keeps a click on a link from reaching the clickable row around it', async () => {
    const rowClick = vi.fn();
    const Host = defineComponent({
      components: { ContainerLabelLinks },
      setup: () => ({ rowClick }),
      template: `
        <div @click="rowClick">
          <ContainerLabelLinks :links="{ doc: 'https://docs.example.com' }" />
        </div>
      `,
    });
    const wrapper = mountWithPlugins(Host);
    const link = wrapper.get('[data-test="doc-link"]');
    link.element.addEventListener('click', (event) => event.preventDefault(), { once: true });

    await link.trigger('click');

    expect(rowClick).not.toHaveBeenCalled();
  });

  it('renders nothing without links', () => {
    expect(mountLinks({}).findAll('a')).toHaveLength(0);
  });
});
