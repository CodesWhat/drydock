import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import ConfigApiKeysTab from '@/components/config/ConfigApiKeysTab.vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { createApiKey, listApiKeys } from '@/services/api-key';

vi.mock('@/services/api-key', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api-key')>();
  return {
    ...actual,
    listApiKeys: vi.fn(),
    createApiKey: vi.fn(),
    revokeApiKey: vi.fn(),
  };
});

vi.mock('@/services/auth', () => ({ acknowledgeApiKeyReview: vi.fn() }));

const AppButtonStub = defineComponent({
  props: ['disabled'],
  emits: ['click'],
  template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
});

const key = {
  keyId: 'a1b2c3d4e5f6',
  name: 'ci',
  displayPrefix: 'ddk_a1b2c3d4e5f6…',
  scopes: ['read'],
  status: 'active',
  createdAt: '2026-09-01T00:00:00.000Z',
  createdBy: 'user:scott',
  parentKeyId: null,
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: null,
};

async function mountTab() {
  const wrapper = mount(ConfigApiKeysTab, {
    global: { stubs: { AppIcon: { template: '<span />' }, AppButton: AppButtonStub } },
  });
  await flushPromises();
  return wrapper;
}

function buttonByText(wrapper: Awaited<ReturnType<typeof mountTab>>, text: string) {
  const button = wrapper.findAll('button').find((entry) => entry.text().trim() === text);
  if (!button) {
    throw new Error(`No button labelled "${text}"`);
  }
  return button;
}

describe('ConfigApiKeysTab coverage', () => {
  beforeEach(() => {
    vi.mocked(listApiKeys).mockReset();
    vi.mocked(createApiKey).mockReset();
    useConfirmDialog().dismiss();
  });

  it('ignores a second Load more click while the first page request is in flight', async () => {
    vi.mocked(listApiKeys).mockResolvedValueOnce({
      data: [key],
      total: 2,
      nextCursor: 'c1',
    } as never);
    const wrapper = await mountTab();
    let resolvePage: (value: never) => void = () => {};
    vi.mocked(listApiKeys).mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePage = resolve as (value: never) => void;
      }),
    );

    const loadMore = buttonByText(wrapper, 'Load more');
    void loadMore.trigger('click');
    void loadMore.trigger('click');
    resolvePage({ data: [{ ...key, keyId: 'b2' }], total: 2 } as never);
    await flushPromises();

    expect(listApiKeys).toHaveBeenCalledTimes(2);
  });

  it('ignores a second Create click while the first create is in flight', async () => {
    vi.mocked(listApiKeys).mockResolvedValue({ data: [], total: 0 } as never);
    let resolveCreate: (value: never) => void = () => {};
    vi.mocked(createApiKey).mockReturnValue(
      new Promise((resolve) => {
        resolveCreate = resolve as (value: never) => void;
      }),
    );
    const wrapper = await mountTab();
    await buttonByText(wrapper, 'Create Key').trigger('click');
    await wrapper.get('input[type="text"]').setValue('ci');

    const create = buttonByText(wrapper, 'Create');
    void create.trigger('click');
    void create.trigger('click');
    resolveCreate({ ...key, apiKey: `ddk_a1b2c3d4e5f6_${'A'.repeat(43)}` } as never);
    await flushPromises();

    expect(createApiKey).toHaveBeenCalledTimes(1);
  });
});
