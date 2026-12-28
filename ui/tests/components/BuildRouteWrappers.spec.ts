import { enableAutoUnmount, flushPromises } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import BuildComposer from '@/components/builds/BuildComposer.vue';
import BuildDetail from '@/components/builds/BuildDetail.vue';
import BuildList from '@/components/builds/BuildList.vue';
import { ROUTES } from '@/router/routes';
import type { BuildCapabilities } from '@/services/builds';
import BuildDetailView from '@/views/BuildDetailView.vue';
import BuildNewView from '@/views/BuildNewView.vue';
import BuildsView from '@/views/BuildsView.vue';
import { mountWithPlugins } from '../helpers/mount';

enableAutoUnmount(afterEach);

const capabilities: BuildCapabilities = { enabled: true, reason: null, hosts: [], registries: [] };
const layout = defineComponent({
  name: 'DataViewLayout',
  emits: ['content-width'],
  setup(_, { slots }) {
    return () => h('main', slots.default?.());
  },
});
const access = defineComponent({
  name: 'BuildAccess',
  setup(_, { slots }) {
    return () => slots.default?.({ capabilities });
  },
});

async function at(path: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: ROUTES.BUILDS, name: 'builds', component: BuildsView },
      { path: ROUTES.BUILD_NEW, name: 'build-new', component: BuildNewView },
      { path: ROUTES.BUILD_DETAIL, name: 'build-detail', component: BuildDetailView },
    ],
  });
  await router.push(path);
  const wrapper = mountWithPlugins(RouterView, {
    global: {
      plugins: [router],
      stubs: {
        DataViewLayout: layout,
        BuildAccess: access,
        BuildList: true,
        BuildComposer: true,
        BuildDetail: true,
      },
    },
  });
  return { router, wrapper };
}

describe('build route wrappers', () => {
  it('gives the list and composer the access capabilities and links back to history', async () => {
    const { wrapper, router } = await at(ROUTES.BUILDS);
    expect(wrapper.getComponent(BuildList).props('capabilities')).toBe(capabilities);

    await router.push(ROUTES.BUILD_NEW);
    await flushPromises();
    expect(wrapper.getComponent(BuildComposer).props('capabilities')).toBe(capabilities);
    const link = wrapper.get(`a[href="${ROUTES.BUILDS}"]`);
    expect(link.text()).toBe('Builds');
    await link.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('builds');
  });

  it('uses compact detail only for measured narrow content and remounts when the ID changes', async () => {
    const { wrapper, router } = await at('/images/builds/b1');
    const first = wrapper.getComponent(BuildDetail);
    expect(first.props()).toMatchObject({ id: 'b1', compact: false });
    const layoutWrapper = wrapper.getComponent(layout);
    layoutWrapper.vm.$emit('content-width', 699);
    await flushPromises();
    expect(first.props('compact')).toBe(true);
    layoutWrapper.vm.$emit('content-width', 700);
    await flushPromises();
    expect(first.props('compact')).toBe(false);

    await router.push('/images/builds/b2');
    await flushPromises();
    const second = wrapper.getComponent(BuildDetail);
    expect(second.props('id')).toBe('b2');
    expect(second.vm).not.toBe(first.vm);
  });
});
