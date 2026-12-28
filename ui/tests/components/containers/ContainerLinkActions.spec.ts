import type { Component } from 'vue';
import { defineComponent } from 'vue';
import { expectContainerQuickLinks, quickLinkTestIds } from '../../helpers/containerQuickLinks';
import { mountWithPlugins } from '../../helpers/mount';

const containerLinkActionsModulePath =
  '../../../src/components/containers/ContainerLinkActions.vue';
let ContainerLinkActions: Component;

beforeAll(async () => {
  ContainerLinkActions = (await import(containerLinkActionsModulePath)).default as Component;
});

function mountActions(props: Record<string, unknown>) {
  return mountWithPlugins(ContainerLinkActions, {
    props,
    global: { stubs: { Teleport: true } },
  });
}

describe('ContainerLinkActions', () => {
  it('keeps source, release notes, and registry in a stable order with 44px targets', () => {
    const wrapper = mountActions({
      sourceRepo: 'github.com/example/project',
      releaseLink: 'https://example.test/releases/2.0.0',
      registry: 'custom',
      registryName: 'registry.example.com',
      registryUrl: 'https://registry.example.com/v2',
    });

    expectContainerQuickLinks(
      wrapper.get('[data-test="container-quick-links"]'),
      'registry.example.com',
    );
  });

  it('omits unavailable actions independently', () => {
    const sourceOnly = mountActions({ sourceRepo: 'github.com/example/project' });
    const releaseOnly = mountActions({ releaseLink: 'https://example.test/releases/2.0.0' });
    const registryOnly = mountActions({ registry: 'ghcr' });

    expect(quickLinkTestIds(sourceOnly.get('[data-test="container-quick-links"]'))).toEqual([
      'project-link',
    ]);
    expect(quickLinkTestIds(releaseOnly.get('[data-test="container-quick-links"]'))).toEqual([
      'release-link',
    ]);
    expect(quickLinkTestIds(registryOnly.get('[data-test="container-quick-links"]'))).toEqual([
      'registry-link',
    ]);
  });

  it('places the doc, changelog and upstream label links between release notes and registry', () => {
    const wrapper = mountActions({
      sourceRepo: 'github.com/example/project',
      releaseLink: 'https://example.test/releases/2.0.0',
      links: {
        doc: 'https://docs.example.test',
        changelog: 'https://example.test/changes',
        upstream: 'https://github.com/upstream/project',
      },
      registry: 'custom',
      registryName: 'registry.example.com',
      registryUrl: 'https://registry.example.com/v2',
    });

    const ids = wrapper
      .get('[data-test="container-quick-links"]')
      .findAll(
        '[data-test="project-link"], [data-test="release-link"], [data-test="doc-link"], [data-test="changelog-link"], [data-test="upstream-link"], [data-test="registry-link"]',
      )
      .map((action) => action.attributes('data-test'));
    expect(ids).toEqual([
      'project-link',
      'release-link',
      'doc-link',
      'changelog-link',
      'upstream-link',
      'registry-link',
    ]);
  });

  it('shows the label links on their own, and not when none is http(s)', () => {
    const only = mountActions({ links: { upstream: 'https://github.com/upstream/project' } });
    expect(only.findAll('[data-test="upstream-link"]')).toHaveLength(1);
    expect(only.findAll('[data-test="doc-link"]')).toHaveLength(0);

    const none = mountActions({ links: { doc: 'javascript:alert(1)' } });
    expect(none.find('[data-test="container-quick-links"]').exists()).toBe(false);
  });

  it('forwards structured current and available notes to the release popover', async () => {
    const wrapper = mountActions({
      releaseNotes: {
        title: '2.0.0',
        body: 'Available release notes',
        url: 'https://example.test/releases/2.0.0',
      },
      currentReleaseNotes: {
        title: '1.0.0',
        body: 'Current release notes',
        url: 'https://example.test/releases/1.0.0',
      },
    });

    await wrapper.get('[data-test="release-notes-link"]').trigger('click');

    expect(wrapper.get('[data-test="release-notes-popover"]').attributes('role')).toBe('dialog');
    expect(wrapper.find('[data-test="current-release-notes-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="update-release-notes-panel"]').exists()).toBe(true);
  });

  it.each(['Enter', ' '])(
    'stops %s keydown events from activating the clickable parent row',
    async (key) => {
      const parentKeydown = vi.fn();
      const Host = defineComponent({
        components: { ContainerLinkActions },
        setup() {
          return { parentKeydown };
        },
        template: `
          <div data-test="clickable-row" @keydown="parentKeydown">
            <ContainerLinkActions source-repo="github.com/example/project" />
          </div>
        `,
      });
      const wrapper = mountWithPlugins(Host);

      await wrapper.get('[data-test="project-link"]').trigger('keydown', { key });

      expect(parentKeydown).not.toHaveBeenCalled();
    },
  );

  it('allows non-activation keys to reach containing keyboard handlers', async () => {
    const parentKeydown = vi.fn();
    const Host = defineComponent({
      components: { ContainerLinkActions },
      setup: () => ({ parentKeydown }),
      template: `
        <div @keydown="parentKeydown">
          <ContainerLinkActions source-repo="github.com/example/project" />
        </div>
      `,
    });
    const wrapper = mountWithPlugins(Host);

    await wrapper.get('[data-test="project-link"]').trigger('keydown', { key: 'Escape' });

    expect(parentKeydown).toHaveBeenCalledOnce();
  });
});
