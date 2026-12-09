/**
 * Shared harness for the useContainerActions mutation-testing specs.
 *
 * Each spec wires its `vi.mock` factories to the module mocks exported here, so the mock
 * functions are the same instances the spec asserts against.
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { getActivePinia } from 'pinia';
import { defineComponent, h, type Ref, ref } from 'vue';
import { i18n } from '@/boot/i18n';
import type { Container, ContainerUpdateOperation } from '@/types/container';
import { useContainerActions } from '@/views/containers/useContainerActions';
import { mocks } from './containerActionsMutantMocks';
import { seedOperation } from './operations';

export * from './containerActionsMutantMocks';

/** Translate through the real catalog, so assertions track the exact key and params. */
export function tt(key: string, params?: Record<string, unknown>): string {
  return params ? i18n.global.t(key, params) : i18n.global.t(key);
}

export type FixtureContainer = Container & { updateOperation?: ContainerUpdateOperation };

export function makeContainer(overrides: Partial<FixtureContainer> = {}): FixtureContainer {
  const defaultId = overrides.id ?? 'container-1';
  const defaultName = overrides.name ?? 'web';
  return {
    id: defaultId,
    identityKey: overrides.identityKey ?? `::local::${defaultName}`,
    name: defaultName,
    image: 'nginx',
    icon: 'docker',
    currentTag: '1.0.0',
    newTag: null,
    isDigestPinned: false,
    status: 'running',
    registry: 'dockerhub',
    updateKind: null,
    bouncer: 'safe',
    server: 'Local',
    details: { ports: [], volumes: [], env: [], labels: [] },
    ...overrides,
  };
}

/** Put an active operation for the container into the operations store. */
export function seedActiveOperation(
  container: Container,
  status: 'queued' | 'in-progress' = 'in-progress',
  extra: Parameters<typeof seedOperation>[2] = {},
) {
  return seedOperation(getActivePinia()!, container, {
    operationId: `op-${container.id}`,
    status,
    ...extra,
  });
}

const mountedWrappers: VueWrapper[] = [];

export function unmountAll() {
  for (const wrapper of mountedWrappers.splice(0)) {
    wrapper.unmount();
  }
}

export interface ActionsHarnessState {
  activeDetailTab: Ref<string>;
  closeFullPage: ReturnType<typeof vi.fn>;
  closePanel: ReturnType<typeof vi.fn>;
  containerIdMap: Ref<Record<string, string>>;
  containerMetaMap: Ref<Record<string, unknown>>;
  containers: Ref<Container[]>;
  error: Ref<string | null>;
  loadContainers: ReturnType<typeof vi.fn>;
  selectedContainer: Ref<Container | null>;
  selectedContainerId: Ref<string | undefined>;
  composable: ReturnType<typeof useContainerActions>;
  wrapper: VueWrapper;
}

export async function mountActionsHarness(
  options: {
    activeDetailTab?: string;
    containerIdMap?: Record<string, string>;
    containers?: Container[];
    selectedContainer?: Container | null;
    updateMode?: 'notify' | 'manual' | 'auto';
  } = {},
): Promise<ActionsHarnessState> {
  let state: Omit<ActionsHarnessState, 'wrapper'> | undefined;

  const Harness = defineComponent({
    setup() {
      const activeDetailTab = ref(options.activeDetailTab ?? 'overview');
      const closeFullPage = vi.fn();
      const closePanel = vi.fn();
      const containerIdMap = ref(options.containerIdMap ?? {});
      const containerMetaMap = ref({});
      const containers = ref(options.containers ?? []);
      const error = ref<string | null>(null);
      const loadContainers = vi.fn().mockResolvedValue(undefined);
      const selectedContainer = ref(options.selectedContainer ?? null);
      const selectedContainerId = ref<string | undefined>(
        options.selectedContainer?.id ?? undefined,
      );
      const updateMode = ref(options.updateMode ?? 'manual');
      const composable = useContainerActions({
        activeDetailTab,
        closeFullPage,
        closePanel,
        containerIdMap,
        containerMetaMap,
        containers,
        error,
        loadContainers,
        selectedContainer,
        selectedContainerId,
        updateMode,
      });
      state = {
        activeDetailTab,
        closeFullPage,
        closePanel,
        containerIdMap,
        containerMetaMap,
        containers,
        error,
        loadContainers,
        selectedContainer,
        selectedContainerId,
        composable,
      };
      return () => h('div');
    },
  });

  const wrapper = mount(Harness);
  mountedWrappers.push(wrapper);
  await flushPromises();

  if (!state) {
    throw new Error('Actions harness did not initialize');
  }
  return { ...state, wrapper };
}

/** The dialog options passed to the most recent `confirm.require` call. */
export function lastDialog() {
  return mocks.confirmRequire.mock.calls.at(-1)![0];
}
