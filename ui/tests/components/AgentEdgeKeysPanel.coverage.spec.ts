import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import AgentEdgeKeysPanel from '@/components/agents/AgentEdgeKeysPanel.vue';
import { listPortwingKeys, registerPortwingKey } from '@/services/portwing-key';

vi.mock('@/services/portwing-key', () => ({
  listPortwingKeys: vi.fn(),
  registerPortwingKey: vi.fn(),
  revokePortwingKey: vi.fn(),
}));

const AppButtonStub = defineComponent({
  props: ['disabled'],
  emits: ['click'],
  template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
});

describe('AgentEdgeKeysPanel coverage', () => {
  it('shows the raw timestamp when a key has an unparseable creation date', async () => {
    vi.mocked(listPortwingKeys).mockResolvedValue([
      {
        keyId: '3f8a1c2e9b047d56',
        pubkey: 'kPGd2xqT8vWzN4cRfYbLmJhQ5sUaE7nVwXyZ0AB1CdE=', // gitleaks:allow fake test public key
        label: 'prod-agent',
        createdAt: 'not-a-date',
        revokedAt: null,
      },
    ]);

    const wrapper = mount(AgentEdgeKeysPanel, {
      global: { stubs: { AppIcon: { template: '<span />' }, AppButton: AppButtonStub } },
    });
    await flushPromises();

    expect(wrapper.text()).toContain('not-a-date');
  });

  it('ignores a second Register click while the first registration is in flight', async () => {
    vi.mocked(listPortwingKeys).mockResolvedValue([]);
    let resolveRegister: (value: never) => void = () => {};
    vi.mocked(registerPortwingKey).mockReturnValue(
      new Promise((resolve) => {
        resolveRegister = resolve as (value: never) => void;
      }),
    );
    const wrapper = mount(AgentEdgeKeysPanel, {
      global: { stubs: { AppIcon: { template: '<span />' }, AppButton: AppButtonStub } },
    });
    await flushPromises();
    const byText = (text: string) => {
      const match = wrapper.findAll('button').find((b) => b.text() === text);
      if (!match) throw new Error(`Missing button: ${text}`);
      return match;
    };
    await byText('Register key').trigger('click');
    await wrapper.find('input[type="text"]').setValue('edge');
    await wrapper.find('textarea').setValue('kPGd2xqT8vWzN4cRfYbLmJhQ5sUaE7nVwXyZ0AB1CdE='); // gitleaks:allow fake test public key

    const register = byText('Register');
    void register.trigger('click');
    void register.trigger('click');
    resolveRegister({ keyId: 'k1', label: 'edge', createdAt: '2026-05-01T09:00:00.000Z' } as never);
    await flushPromises();

    expect(registerPortwingKey).toHaveBeenCalledTimes(1);
  });
});
