import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import AgentEnrollmentCodesPanel from '@/components/agents/AgentEnrollmentCodesPanel.vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import {
  listPortwingEnrollmentCodes,
  mintPortwingEnrollmentCode,
  revokePortwingEnrollmentCode,
} from '@/services/portwing-enrollment';
import { ApiError } from '@/utils/error';

vi.mock('@/services/portwing-enrollment', () => ({
  listPortwingEnrollmentCodes: vi.fn(),
  mintPortwingEnrollmentCode: vi.fn(),
  revokePortwingEnrollmentCode: vi.fn(),
}));

const AppButtonStub = defineComponent({
  props: ['disabled'],
  emits: ['click'],
  template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
});

const CODE = 'dde_3f8a1c2e9b04_AAAAAAAAAAAAAAAAAAAAAA';
const pending = {
  codeId: '3f8a1c2e9b04',
  label: 'prod-agent',
  createdAt: '2026-05-01T09:00:00.000Z',
  createdBy: 'user:scott',
  expiresAt: '2026-05-02T09:00:00.000Z',
  status: 'pending' as const,
};
const consumed = {
  ...pending,
  codeId: 'aaaaaaaaaaaa',
  label: 'used-one',
  status: 'consumed' as const,
  consumedAt: '2026-05-01T10:00:00.000Z',
  consumedKeyId: '0123456789abcdef',
  consumedAgentName: 'edge-host-07',
};
const expired = { ...pending, codeId: 'bbbbbbbbbbbb', label: 'old', status: 'expired' as const };
const revoked = { ...pending, codeId: 'cccccccccccc', label: 'gone', status: 'revoked' as const };
const minted = { ...pending, code: CODE };

async function mountPanel() {
  const wrapper = mount(AgentEnrollmentCodesPanel, {
    global: { stubs: { AppIcon: { template: '<span />' }, AppButton: AppButtonStub } },
  });
  await flushPromises();
  return wrapper;
}

function button(wrapper: ReturnType<typeof mount>, text: string) {
  const match = wrapper.findAll('button').find((b) => b.text() === text);
  if (!match) throw new Error(`Missing button: ${text}`);
  return match;
}

async function mint(wrapper: ReturnType<typeof mount>, label = ' prod-agent ') {
  await button(wrapper, 'Mint code').trigger('click');
  await wrapper.get('[data-testid="enrollment-label"]').setValue(label);
  await button(wrapper, 'Mint').trigger('click');
  await flushPromises();
}

beforeEach(() => {
  vi.mocked(listPortwingEnrollmentCodes).mockResolvedValue([pending, consumed, expired, revoked]);
  useConfirmDialog().dismiss();
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  useConfirmDialog().dismiss();
});

describe('AgentEnrollmentCodesPanel', () => {
  it('lists codes with status, who used them, and only offers revoke on pending ones', async () => {
    const wrapper = await mountPanel();
    expect(wrapper.text()).toContain('prod-agent');
    expect(wrapper.find(`[data-testid="enrollment-code-${pending.codeId}"]`).text()).toBe(
      'Pending',
    );
    expect(wrapper.find(`[data-testid="enrollment-code-${consumed.codeId}"]`).text()).toBe('Used');
    expect(wrapper.find(`[data-testid="enrollment-code-${expired.codeId}"]`).text()).toBe(
      'Expired',
    );
    expect(wrapper.find(`[data-testid="enrollment-code-${revoked.codeId}"]`).text()).toBe(
      'Revoked',
    );
    expect(wrapper.text()).toContain('edge-host-07');
    expect(wrapper.text()).toContain('0123456789abcdef');
    expect(wrapper.findAll('button').filter((b) => b.text() === 'Revoke')).toHaveLength(1);
  });

  it('shows an unparseable expiry as it came', async () => {
    vi.mocked(listPortwingEnrollmentCodes).mockResolvedValue([{ ...pending, expiresAt: 'soon' }]);
    const wrapper = await mountPanel();
    expect(wrapper.text()).toContain('soon');
  });

  it('shows the empty state', async () => {
    vi.mocked(listPortwingEnrollmentCodes).mockResolvedValue([]);
    const wrapper = await mountPanel();
    expect(wrapper.text()).toContain('No enrollment codes');
  });

  it('shows a load error without the forbidden notice', async () => {
    vi.mocked(listPortwingEnrollmentCodes).mockRejectedValue(new Error('boom'));
    const wrapper = await mountPanel();
    expect(wrapper.find('[role="alert"]').text()).toBe('boom');
    expect(wrapper.find('[data-testid="enrollment-forbidden"]').exists()).toBe(false);
  });

  it('falls back to the localized load error', async () => {
    vi.mocked(listPortwingEnrollmentCodes).mockRejectedValue(undefined);
    const wrapper = await mountPanel();
    expect(wrapper.find('[role="alert"]').text()).toBe('Failed to load enrollment codes');
  });

  it('renders the non-admin view when the API refuses the session', async () => {
    vi.mocked(listPortwingEnrollmentCodes).mockRejectedValue(new ApiError('nope', 403));
    const wrapper = await mountPanel();
    expect(wrapper.find('[data-testid="enrollment-forbidden"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('Mint code');
    expect(wrapper.text()).not.toContain('No enrollment codes');
  });

  describe('minting', () => {
    it('mints with the chosen lifetime, reveals the code once and reloads the list', async () => {
      vi.mocked(mintPortwingEnrollmentCode).mockResolvedValue(minted);
      const wrapper = await mountPanel();
      await button(wrapper, 'Mint code').trigger('click');
      await wrapper.get('[data-testid="enrollment-label"]').setValue(' prod-agent ');
      await wrapper.get('[data-testid="enrollment-expiry"]').setValue('72');
      await button(wrapper, 'Mint').trigger('click');
      await flushPromises();

      expect(mintPortwingEnrollmentCode).toHaveBeenCalledWith({
        label: 'prod-agent',
        expiresInHours: 72,
      });
      expect(wrapper.get('[data-testid="enrollment-code"]').text()).toBe(CODE);
      expect(wrapper.find('[data-testid="enrollment-form"]').exists()).toBe(false);
      expect(listPortwingEnrollmentCodes).toHaveBeenCalledTimes(2);
    });

    it('defaults to 24 hours and offers the four lifetimes', async () => {
      vi.mocked(mintPortwingEnrollmentCode).mockResolvedValue(minted);
      const wrapper = await mountPanel();
      await button(wrapper, 'Mint code').trigger('click');
      const options = wrapper.findAll('[data-testid="enrollment-expiry"] option');
      expect(options.map((option) => option.text())).toEqual([
        '1 hour',
        '24 hours',
        '3 days',
        '7 days',
      ]);
      await wrapper.get('[data-testid="enrollment-label"]').setValue('x');
      await button(wrapper, 'Mint').trigger('click');
      await flushPromises();
      expect(mintPortwingEnrollmentCode).toHaveBeenCalledWith({ label: 'x', expiresInHours: 24 });
    });

    it('keeps Mint disabled until there is a label and Cancel closes the form', async () => {
      const wrapper = await mountPanel();
      await button(wrapper, 'Mint code').trigger('click');
      expect(button(wrapper, 'Mint').attributes('disabled')).toBeDefined();
      await button(wrapper, 'Mint').trigger('click');
      expect(mintPortwingEnrollmentCode).not.toHaveBeenCalled();
      await button(wrapper, 'Cancel').trigger('click');
      expect(wrapper.find('[data-testid="enrollment-form"]').exists()).toBe(false);
    });

    it('shows a mint error, keeps the form open and never reveals a code', async () => {
      vi.mocked(mintPortwingEnrollmentCode).mockRejectedValue(new Error('too many pending'));
      const wrapper = await mountPanel();
      await mint(wrapper);
      expect(wrapper.find('[role="alert"]').text()).toBe('too many pending');
      expect(wrapper.find('[data-testid="enrollment-form"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="enrollment-reveal"]').exists()).toBe(false);
    });

    it('falls back to the localized mint error', async () => {
      vi.mocked(mintPortwingEnrollmentCode).mockRejectedValue(undefined);
      const wrapper = await mountPanel();
      await mint(wrapper);
      expect(wrapper.text()).toContain('Failed to mint code');
    });

    it('switches to the non-admin view when minting is refused', async () => {
      vi.mocked(mintPortwingEnrollmentCode).mockRejectedValue(new ApiError('recovery', 403));
      const wrapper = await mountPanel();
      await mint(wrapper);
      expect(wrapper.find('[data-testid="enrollment-forbidden"]').exists()).toBe(true);
      expect(wrapper.text()).not.toContain('Mint code');
    });

    it('drops the code from the page when dismissed', async () => {
      vi.mocked(mintPortwingEnrollmentCode).mockResolvedValue(minted);
      const wrapper = await mountPanel();
      await mint(wrapper);
      expect(wrapper.text()).toContain(CODE);
      await wrapper.get('[data-testid="enrollment-dismiss"]').trigger('click');
      expect(wrapper.find('[data-testid="enrollment-reveal"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain(CODE);
    });
  });

  describe('agent snippets for the minted code', () => {
    async function revealed() {
      vi.mocked(mintPortwingEnrollmentCode).mockResolvedValue(minted);
      const wrapper = await mountPanel();
      await mint(wrapper);
      return wrapper;
    }

    it('use ENROLL_CODE instead of a pre-registered key, with the origin prefilled and editable', async () => {
      const wrapper = await revealed();
      const urlInput = wrapper.get('[data-testid="enrollment-controller-url"]');
      expect((urlInput.element as HTMLInputElement).value).toBe(globalThis.location.origin);
      const compose = wrapper.get('[data-testid="enrollment-snippet-compose"]').text();
      expect(compose).toContain(`ENROLL_CODE=${CODE}`);
      expect(compose).not.toContain('PRIVATE_KEY_FILE');

      await urlInput.setValue('https://dd.example.com/');
      await wrapper.get('[data-testid="enrollment-agent-name"]').setValue('nas-1');
      const dockerRun = wrapper.get('[data-testid="enrollment-snippet-docker-run"]').text();
      expect(dockerRun).toContain("-e DRYDOCK_URL='https://dd.example.com'");
      expect(dockerRun).toContain(`-e ENROLL_CODE='${CODE}'`);
      expect(dockerRun).toContain("-e AGENT_NAME='nas-1'");
      expect(wrapper.find('[data-testid="enrollment-plaintext-warning"]').exists()).toBe(false);
      expect(dockerRun).not.toContain('ALLOW_INSECURE');
    });

    it('warn about a plaintext controller URL and add the agent-side opt-ins', async () => {
      const wrapper = await revealed();
      await wrapper
        .get('[data-testid="enrollment-controller-url"]')
        .setValue('http://dd.local:3000');
      const warning = wrapper.get('[data-testid="enrollment-plaintext-warning"]').text();
      expect(warning).toContain('DD_PORTWING_ALLOW_INSECURE_ENROLLMENT');
      expect(warning).toContain('DD_PORTWING_ALLOW_INSECURE_EDGE_URL');
      const compose = wrapper.get('[data-testid="enrollment-snippet-compose"]').text();
      expect(compose).toContain('ALLOW_INSECURE_EDGE_URL=true');
      expect(compose).toContain('ALLOW_INSECURE_ENROLLMENT=true');
    });

    it('copy the code and both snippets', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', { clipboard: { writeText } });
      const wrapper = await revealed();

      await wrapper.get('[data-testid="copy-enrollment-code"]').trigger('click');
      expect(writeText).toHaveBeenLastCalledWith(CODE);
      expect(wrapper.get('[data-testid="copy-enrollment-code"]').text()).toBe('Copied');

      await wrapper.get('[data-testid="copy-enrollment-compose"]').trigger('click');
      expect(writeText.mock.calls.at(-1)?.[0]).toContain(`ENROLL_CODE=${CODE}`);
      expect(wrapper.get('[data-testid="copy-enrollment-compose"]').text()).toBe('Copied');

      await wrapper.get('[data-testid="copy-enrollment-docker-run"]').trigger('click');
      expect(writeText.mock.calls.at(-1)?.[0]).toContain('docker run');
      expect(wrapper.get('[data-testid="copy-enrollment-docker-run"]').text()).toBe('Copied');
    });

    it('do nothing on copy when there is no clipboard', async () => {
      vi.stubGlobal('navigator', {});
      const wrapper = await revealed();
      await wrapper.get('[data-testid="copy-enrollment-code"]').trigger('click');
      expect(wrapper.get('[data-testid="copy-enrollment-code"]').text()).toBe('Copy');
    });
  });

  describe('revoking', () => {
    it('revokes after confirmation and reloads', async () => {
      vi.mocked(revokePortwingEnrollmentCode).mockResolvedValue(undefined);
      const wrapper = await mountPanel();
      await button(wrapper, 'Revoke').trigger('click');
      expect(revokePortwingEnrollmentCode).not.toHaveBeenCalled();
      useConfirmDialog().current.value?.accept();
      await flushPromises();
      expect(revokePortwingEnrollmentCode).toHaveBeenCalledWith(pending.codeId);
      expect(listPortwingEnrollmentCodes).toHaveBeenCalledTimes(2);
    });

    it('shows the server error and falls back to the localized one', async () => {
      vi.mocked(revokePortwingEnrollmentCode).mockRejectedValue(new Error('already used'));
      const wrapper = await mountPanel();
      await button(wrapper, 'Revoke').trigger('click');
      useConfirmDialog().current.value?.accept();
      await flushPromises();
      expect(wrapper.find('[role="alert"]').text()).toBe('already used');

      vi.mocked(revokePortwingEnrollmentCode).mockRejectedValue(undefined);
      await button(wrapper, 'Revoke').trigger('click');
      useConfirmDialog().current.value?.accept();
      await flushPromises();
      expect(wrapper.find('[role="alert"]').text()).toBe('Failed to revoke code');
    });
  });
});
