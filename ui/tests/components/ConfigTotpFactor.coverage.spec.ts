import { flushPromises } from '@vue/test-utils';
import ConfigTotpFactor from '@/components/config/ConfigTotpFactor.vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import * as service from '@/services/totp-factor';
import { mountWithPlugins } from '../helpers/mount';

vi.mock('@/services/totp-factor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/totp-factor')>();
  return {
    ...actual,
    getTotpFactor: vi.fn(),
    startTotpEnrollment: vi.fn(),
    confirmTotpEnrollment: vi.fn(),
    cancelTotpEnrollment: vi.fn(),
    replaceTotpRecoveryCodes: vi.fn(),
    removeTotpFactor: vi.fn(),
  };
});

const mocked = vi.mocked(service);

const UNENROLLED = {
  status: 'unenrolled',
  recoveryCodesRemaining: 0,
  managementAllowed: true,
} as const;
const REVEAL = {
  id: 'enr-1',
  secret: 'JBSWY3DPEHPK3PXP',
  otpauthUri: 'otpauth://totp/Drydock:eve?secret=JBSWY3DPEHPK3PXP',
  expiresAt: '2026-10-01T12:10:00.000Z',
  replacesFactor: false,
};
const CODES = { recoveryCodes: ['aaaa-bbbb', 'cccc-dddd', 'eeee-ffff'] };

const byId = (id: string) => `[data-testid="${id}"]`;

async function mountSection(status: Record<string, unknown> = UNENROLLED) {
  mocked.getTotpFactor.mockResolvedValue(status as unknown as service.TotpFactorStatus);
  const wrapper = mountWithPlugins(ConfigTotpFactor, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

async function toScan(wrapper: Awaited<ReturnType<typeof mountSection>>) {
  mocked.startTotpEnrollment.mockResolvedValue(REVEAL);
  await wrapper.get(byId('totp-enable')).trigger('click');
  await wrapper.get(byId('totp-password')).setValue('hunter2');
  await wrapper.get(byId('totp-reauth-form')).trigger('submit');
  await flushPromises();
}

describe('ConfigTotpFactor coverage', () => {
  const writeText = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    vi.resetAllMocks();
    writeText.mockResolvedValue(undefined);
    mocked.cancelTotpEnrollment.mockResolvedValue(undefined);
    useConfirmDialog().dismiss();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('copes with an active factor that reports no activation date or recovery count', async () => {
    const wrapper = await mountSection({ status: 'active', managementAllowed: true });
    const text = wrapper.get(byId('totp-status')).text();
    expect(text).toContain('On since');
    expect(text).toContain('0 recovery codes left');
    expect(wrapper.get(byId('totp-recovery-warning')).text()).toContain('No recovery codes left');
    wrapper.unmount();
  });

  it('confirms the copied setup key on the button', async () => {
    const wrapper = await mountSection();
    await toScan(wrapper);
    const before = wrapper.get(byId('totp-copy-secret')).text();
    await wrapper.get(byId('totp-copy-secret')).trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith('JBSWY3DPEHPK3PXP');
    expect(wrapper.get(byId('totp-copy-secret')).text()).not.toBe(before);
    wrapper.unmount();
  });

  it('confirms the copied recovery codes on the button', async () => {
    const wrapper = await mountSection();
    await toScan(wrapper);
    mocked.confirmTotpEnrollment.mockResolvedValue(CODES);
    await wrapper.get(byId('totp-confirm-code')).setValue('123456');
    await wrapper.get(byId('totp-confirm-form')).trigger('submit');
    await flushPromises();
    const before = wrapper.get(byId('totp-copy-codes')).text();
    await wrapper.get(byId('totp-copy-codes')).trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith('aaaa-bbbb\ncccc-dddd\neeee-ffff');
    expect(wrapper.get(byId('totp-copy-codes')).text()).not.toBe(before);
    wrapper.unmount();
  });
});
