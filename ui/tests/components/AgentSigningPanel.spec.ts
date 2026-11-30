import { flushPromises } from '@vue/test-utils';
import AgentSigningPanel from '@/components/agents/AgentSigningPanel.vue';
import { setCurrentAuthority } from '@/composables/useCan';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { canDirective } from '@/directives/can';
import { clearAgentAudiencePin } from '@/services/agent';
import { ApiError } from '@/utils/error';
import { mountWithPlugins } from '../helpers/mount';

vi.mock('@/services/agent', () => ({
  clearAgentAudiencePin: vi.fn(),
}));

const pinned = { agentId: 'agent-a-0123', source: 'pin' as const };
const refusal = {
  reason: 'signature-locked',
  message: 'signature-locked: this key already signed signature v3',
  at: '2026-11-29T10:00:00.000Z',
};

function mountPanel(props: Record<string, unknown>) {
  return mountWithPlugins(AgentSigningPanel, {
    props: { agentName: 'edge', ...props },
    global: { directives: { can: canDirective } },
  });
}

async function confirmClear(wrapper: ReturnType<typeof mountPanel>) {
  await wrapper.get('[data-testid="agent-signing-clear"]').trigger('click');
  await useConfirmDialog().accept();
  await flushPromises();
}

beforeEach(() => {
  setCurrentAuthority(undefined);
  useConfirmDialog().dismiss();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('AgentSigningPanel', () => {
  it('shows the pinned agent ID and where it came from', () => {
    const wrapper = mountPanel({ audiencePin: pinned });
    expect(wrapper.get('[data-testid="agent-signing-id"]').text()).toBe('agent-a-0123');
    expect(wrapper.get('[data-testid="agent-signing-source"]').text()).toBe('Pinned by Drydock');
    expect(wrapper.find('[data-testid="agent-signing-refused"]').exists()).toBe(false);
  });

  it('shows the agent refusal with its explanation', () => {
    const wrapper = mountPanel({ authFailure: refusal });
    expect(wrapper.get('[data-testid="agent-signing-refused"]').text()).toContain(
      'The agent refused the last request',
    );
    expect(wrapper.get('[data-testid="agent-signing-refused-message"]').text()).toBe(
      refusal.message,
    );
    expect(wrapper.find('[data-testid="agent-signing-clear"]').exists()).toBe(false);
  });

  it('offers no clear button for an ID set by configuration', () => {
    const wrapper = mountPanel({ audiencePin: { agentId: 'cfg-id', source: 'config' } });
    expect(wrapper.get('[data-testid="agent-signing-source"]').text()).toBe('Set by configuration');
    expect(wrapper.find('[data-testid="agent-signing-clear"]').exists()).toBe(false);
  });

  it('hides the clear button from a role without the admin scope', () => {
    setCurrentAuthority({ role: 'operator', scopes: ['read', 'containers:update'] });
    const wrapper = mountPanel({ audiencePin: pinned });
    const button = wrapper.get('[data-testid="agent-signing-clear"]');
    expect((button.element as HTMLElement).style.display).toBe('none');
  });

  it('asks for confirmation, clears the pin and tells the parent', async () => {
    vi.mocked(clearAgentAudiencePin).mockResolvedValue({ cleared: true, previous: 'agent-a-0123' });
    const wrapper = mountPanel({ audiencePin: pinned });
    await wrapper.get('[data-testid="agent-signing-clear"]').trigger('click');
    expect(clearAgentAudiencePin).not.toHaveBeenCalled();
    await useConfirmDialog().accept();
    await flushPromises();
    expect(clearAgentAudiencePin).toHaveBeenCalledWith('edge');
    expect(wrapper.emitted('cleared')).toHaveLength(1);
    expect(wrapper.get('[data-testid="agent-signing-notice"]').text()).toBe(
      'Pin cleared for edge.',
    );
  });

  it('declining the confirmation clears nothing', async () => {
    const wrapper = mountPanel({ audiencePin: pinned });
    await wrapper.get('[data-testid="agent-signing-clear"]').trigger('click');
    useConfirmDialog().dismiss();
    await flushPromises();
    expect(clearAgentAudiencePin).not.toHaveBeenCalled();
  });

  it('shows the server error and does not tell the parent when the clear fails', async () => {
    vi.mocked(clearAgentAudiencePin).mockRejectedValue(new ApiError('pin file is read only', 500));
    const wrapper = mountPanel({ audiencePin: pinned });
    await confirmClear(wrapper);
    expect(wrapper.get('[data-testid="agent-signing-error"]').text()).toBe('pin file is read only');
    expect(wrapper.emitted('cleared')).toBeUndefined();
    expect(wrapper.find('[data-testid="agent-signing-notice"]').exists()).toBe(false);
  });

  it('falls back to the localized message for a non-Error failure', async () => {
    vi.mocked(clearAgentAudiencePin).mockRejectedValue(42);
    const wrapper = mountPanel({ audiencePin: pinned });
    await confirmClear(wrapper);
    expect(wrapper.get('[data-testid="agent-signing-error"]').text()).toBe(
      'Could not clear the agent ID pin',
    );
  });
});
