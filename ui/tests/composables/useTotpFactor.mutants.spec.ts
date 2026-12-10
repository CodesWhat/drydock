import { useTotpFactor } from '@/composables/useTotpFactor';
import * as service from '@/services/totp-factor';
import { TotpRequestError } from '@/services/totp-factor';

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
const ACTIVE = {
  status: 'active',
  activatedAt: '2026-10-01T00:00:00.000Z',
  recoveryCodesRemaining: 10,
  managementAllowed: true,
} as const;
const REVEAL = {
  id: 'enr-1',
  secret: ['JBSWY3DP', 'EHPK3PXP'].join(''),
  otpauthUri: 'otpauth://totp/Drydock:eve',
  expiresAt: '2026-10-01T00:10:00.000Z',
  replacesFactor: false,
};
const CODES = { recoveryCodes: ['aaaa-bbbb', 'cccc-dddd'] };

function failure(status: number, reason?: string, retryAfter?: number) {
  return new TotpRequestError(`HTTP ${status}`, status, reason, retryAfter);
}

async function ready(status: service.TotpFactorStatus = UNENROLLED) {
  mocked.getTotpFactor.mockResolvedValue(status);
  const factor = useTotpFactor();
  await factor.load();
  return factor;
}

async function atScan() {
  const factor = await ready();
  mocked.startTotpEnrollment.mockResolvedValue(REVEAL);
  factor.begin('enable');
  factor.password.value = 'hunter2';
  await factor.submitReauth();
  return factor;
}

/** Records the loadState seen by every status read, so a loud reload shows up as 'loading'. */
function trackLoadState(
  factor: ReturnType<typeof useTotpFactor>,
  next: service.TotpFactorStatus = UNENROLLED,
) {
  const seen: string[] = [];
  mocked.getTotpFactor.mockImplementation(async () => {
    seen.push(factor.loadState.value);
    return next;
  });
  return seen;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('useTotpFactor mutation kills', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocked.cancelTotpEnrollment.mockResolvedValue(undefined);
  });

  describe('initial state', () => {
    it('starts with empty secrets and nothing saved', () => {
      const factor = useTotpFactor();

      expect(factor.password.value).toBe('');
      expect(factor.proof.value).toBe('');
      expect(factor.confirmCode.value).toBe('');
      expect(factor.recoveryCodes.value).toEqual([]);
      expect(factor.saved.value).toBe(false);
      expect(factor.enrollment.value).toBeUndefined();
      expect(factor.step.value).toBe('idle');
    });
  });

  describe('failure mapping', () => {
    async function failStart(error: TotpRequestError) {
      const factor = await ready();
      mocked.startTotpEnrollment.mockRejectedValue(error);
      factor.begin('enable');
      factor.password.value = 'pw';
      await factor.submitReauth();
      return factor;
    }

    it('only treats the https-required reason as unavailable on a 403', async () => {
      const factor = await failStart(failure(400, 'https-required'));

      expect(factor.unavailable.value).toBeUndefined();
      expect(factor.error.value).toEqual({ kind: 'invalid-request' });
    });

    it('only treats the recovery-assurance reason as unavailable on a 403', async () => {
      const factor = await failStart(failure(401, 'recovery-assurance'));

      expect(factor.unavailable.value).toBeUndefined();
      expect(factor.error.value).toEqual({ kind: 'session-ended' });
    });

    it('lets a 503 mean no key ring whatever reason comes with it', async () => {
      const https = await failStart(failure(503, 'https-required'));
      expect(https.unavailable.value).toBe('no-key-ring');

      const recovery = await failStart(failure(503, 'recovery-assurance'));
      expect(recovery.unavailable.value).toBe('no-key-ring');
    });

    it('maps a 403 with each reason to its own unavailable state', async () => {
      expect((await failStart(failure(403, 'https-required'))).unavailable.value).toBe(
        'https-required',
      );
      expect((await failStart(failure(403, 'recovery-assurance'))).unavailable.value).toBe(
        'recovery-session',
      );
      const plain = await failStart(failure(403));
      expect(plain.unavailable.value).toBeUndefined();
      expect(plain.error.value).toEqual({ kind: 'reauth-failed' });
    });

    it('leaves retryAfterSeconds off the error unless the server sent one', async () => {
      const without = await failStart(failure(423));
      expect(Object.keys(without.error.value ?? {})).toEqual(['kind']);

      const withDelay = await failStart(failure(423, undefined, 30));
      expect(withDelay.error.value).toEqual({ kind: 'locked', retryAfterSeconds: 30 });
    });
  });

  describe('submitReauth guards', () => {
    it('ignores a second submit while one is in flight and keeps what was typed', async () => {
      const factor = await ready();
      const reveal = deferred<typeof REVEAL>();
      mocked.startTotpEnrollment.mockReturnValue(reveal.promise);
      factor.begin('enable');
      factor.password.value = 'first';
      const first = factor.submitReauth();

      factor.password.value = 'second';
      await factor.submitReauth();

      expect(mocked.startTotpEnrollment).toHaveBeenCalledTimes(1);
      expect(factor.password.value).toBe('second');
      expect(factor.error.value).toBeUndefined();
      reveal.resolve(REVEAL);
      await first;
    });

    it('ignores a submit once the flow has moved past the reauth step', async () => {
      const factor = await atScan();
      factor.password.value = 'again';

      await factor.submitReauth();

      expect(mocked.startTotpEnrollment).toHaveBeenCalledTimes(1);
      expect(factor.password.value).toBe('again');
      expect(factor.step.value).toBe('scan');
    });

    it('ignores a submit when no intent was chosen', async () => {
      const factor = await ready(ACTIVE);
      factor.step.value = 'reauth';
      factor.password.value = 'pw';
      factor.proof.value = '123456';

      await factor.submitReauth();

      expect(mocked.removeTotpFactor).not.toHaveBeenCalled();
      expect(mocked.startTotpEnrollment).not.toHaveBeenCalled();
      expect(mocked.replaceTotpRecoveryCodes).not.toHaveBeenCalled();
      expect(factor.password.value).toBe('pw');
      expect(factor.busy.value).toBe(false);
    });
  });

  describe('confirm guards', () => {
    it('ignores a second confirm while one is in flight', async () => {
      const factor = await atScan();
      const codes = deferred<typeof CODES>();
      mocked.confirmTotpEnrollment.mockReturnValue(codes.promise);
      factor.confirmCode.value = '123456';
      const first = factor.confirm();

      factor.confirmCode.value = '654321';
      await factor.confirm();

      expect(mocked.confirmTotpEnrollment).toHaveBeenCalledTimes(1);
      expect(factor.confirmCode.value).toBe('654321');
      codes.resolve(CODES);
      await first;
    });

    it('ignores a confirm outside the scan step even when an enrollment is held', async () => {
      const factor = await ready();
      factor.begin('enable');
      factor.enrollment.value = REVEAL;
      factor.confirmCode.value = '123456';

      await factor.confirm();

      expect(mocked.confirmTotpEnrollment).not.toHaveBeenCalled();
      expect(factor.error.value).toBeUndefined();
      expect(factor.busy.value).toBe(false);
    });

    it('ignores a confirm on the scan step when there is no enrollment', async () => {
      const factor = await ready();
      factor.step.value = 'scan';
      factor.confirmCode.value = '123456';

      await factor.confirm();

      expect(mocked.confirmTotpEnrollment).not.toHaveBeenCalled();
      expect(factor.error.value).toBeUndefined();
      expect(factor.busy.value).toBe(false);
    });
  });

  describe('cancel guards', () => {
    it('does not cancel an enrollment that is held outside the scan step', async () => {
      const factor = await ready();
      factor.begin('enable');
      factor.enrollment.value = REVEAL;
      mocked.getTotpFactor.mockClear();

      await factor.cancel();

      expect(mocked.cancelTotpEnrollment).not.toHaveBeenCalled();
      expect(mocked.getTotpFactor).not.toHaveBeenCalled();
      expect(factor.step.value).toBe('idle');
      expect(factor.enrollment.value).toBeUndefined();
    });

    it('does not cancel anything on the scan step without an enrollment', async () => {
      const factor = await ready();
      factor.step.value = 'scan';
      mocked.getTotpFactor.mockClear();

      await expect(factor.cancel()).resolves.toBeUndefined();

      expect(mocked.cancelTotpEnrollment).not.toHaveBeenCalled();
      expect(mocked.getTotpFactor).not.toHaveBeenCalled();
      expect(factor.step.value).toBe('idle');
    });

    it('does not cancel or reload from the reauth step', async () => {
      const factor = await ready();
      factor.begin('enable');
      mocked.getTotpFactor.mockClear();

      await expect(factor.cancel()).resolves.toBeUndefined();

      expect(mocked.cancelTotpEnrollment).not.toHaveBeenCalled();
      expect(mocked.getTotpFactor).not.toHaveBeenCalled();
    });

    it('wipes the seed and the typed code when a scan is cancelled', async () => {
      const factor = await atScan();
      factor.confirmCode.value = '12';
      trackLoadState(factor);

      await factor.cancel();

      expect(mocked.cancelTotpEnrollment).toHaveBeenCalledWith('enr-1');
      expect(factor.enrollment.value).toBeUndefined();
      expect(factor.confirmCode.value).toBe('');
      expect(factor.password.value).toBe('');
    });
  });

  describe('cancelPending guards', () => {
    it('does nothing before the status has loaded', async () => {
      const factor = useTotpFactor();

      await expect(factor.cancelPending()).resolves.toBeUndefined();

      expect(mocked.cancelTotpEnrollment).not.toHaveBeenCalled();
      expect(factor.error.value).toBeUndefined();
      expect(factor.busy.value).toBe(false);
    });

    it('does nothing when the status reports no pending enrollment', async () => {
      const factor = await ready();

      await factor.cancelPending();

      expect(mocked.cancelTotpEnrollment).not.toHaveBeenCalled();
      expect(factor.error.value).toBeUndefined();
    });
  });

  describe('dispose', () => {
    it('does not cancel an enrollment held outside the scan step', async () => {
      const factor = await ready();
      factor.begin('enable');
      factor.enrollment.value = REVEAL;

      factor.dispose();

      expect(mocked.cancelTotpEnrollment).not.toHaveBeenCalled();
      expect(factor.enrollment.value).toBeUndefined();
    });
  });

  describe('reloads after a step are silent', () => {
    it('after a flow-ending failure', async () => {
      const factor = await ready();
      mocked.startTotpEnrollment.mockRejectedValue(failure(409));
      factor.begin('enable');
      factor.password.value = 'pw';
      const seen = trackLoadState(factor);

      await factor.submitReauth();

      expect(factor.error.value).toEqual({ kind: 'state-changed' });
      expect(seen).toEqual(['ready']);
    });

    it('after removing the factor', async () => {
      const factor = await ready(ACTIVE);
      mocked.removeTotpFactor.mockResolvedValue(undefined);
      factor.begin('remove');
      factor.password.value = 'pw';
      factor.proof.value = '123456';
      const seen = trackLoadState(factor);

      await factor.submitReauth();

      expect(factor.notice.value).toBe('removed');
      expect(seen).toEqual(['ready']);
    });

    it('after cancelling a scan', async () => {
      const factor = await atScan();
      const seen = trackLoadState(factor);

      await factor.cancel();

      expect(seen).toEqual(['ready']);
    });

    it('after cancelling a pending enrollment from the status', async () => {
      const factor = await ready({
        ...UNENROLLED,
        pendingEnrollment: {
          id: 'enr-9',
          expiresAt: '2026-10-01T00:10:00.000Z',
          replacesFactor: false,
        },
      });
      const seen = trackLoadState(factor);

      await factor.cancelPending();

      expect(mocked.cancelTotpEnrollment).toHaveBeenCalledWith('enr-9');
      expect(seen).toEqual(['ready']);
    });

    it('after leaving the recovery codes screen', async () => {
      const factor = await atScan();
      mocked.confirmTotpEnrollment.mockResolvedValue(CODES);
      factor.confirmCode.value = '123456';
      await factor.confirm();
      factor.saved.value = true;
      const seen = trackLoadState(factor, ACTIVE);

      await factor.finish();

      expect(factor.notice.value).toBe('enabled');
      expect(factor.recoveryCodes.value).toEqual([]);
      expect(seen).toEqual(['ready']);
    });
  });

  describe('busy flag after confirm', () => {
    it('clears busy after a wrong code and lets the next attempt through', async () => {
      const factor = await atScan();
      mocked.confirmTotpEnrollment.mockRejectedValueOnce(failure(422));
      factor.confirmCode.value = '123456';

      await factor.confirm();

      expect(factor.error.value).toEqual({ kind: 'code-wrong' });
      expect(factor.busy.value).toBe(false);
      expect(factor.enrollment.value).toEqual(REVEAL);

      mocked.confirmTotpEnrollment.mockResolvedValueOnce(CODES);
      factor.confirmCode.value = '654321';
      await factor.confirm();

      expect(mocked.confirmTotpEnrollment).toHaveBeenCalledTimes(2);
      expect(factor.step.value).toBe('codes');
    });

    it('clears busy after a confirmed enrollment and drops the seed', async () => {
      const factor = await atScan();
      mocked.confirmTotpEnrollment.mockResolvedValue(CODES);
      factor.confirmCode.value = '123 456';

      await factor.confirm();

      expect(mocked.confirmTotpEnrollment).toHaveBeenCalledWith('enr-1', '123456');
      expect(factor.busy.value).toBe(false);
      expect(factor.enrollment.value).toBeUndefined();
      expect(factor.confirmCode.value).toBe('');
      expect(factor.recoveryCodes.value).toEqual(CODES.recoveryCodes);
    });

    it('clears busy after a failure that ends the flow', async () => {
      const factor = await atScan();
      mocked.confirmTotpEnrollment.mockRejectedValue(failure(410));
      mocked.getTotpFactor.mockResolvedValue(UNENROLLED);
      factor.confirmCode.value = '123456';

      await factor.confirm();

      expect(factor.error.value).toEqual({ kind: 'enrollment-expired' });
      expect(factor.busy.value).toBe(false);
      expect(factor.enrollment.value).toBeUndefined();
      expect(factor.step.value).toBe('idle');
    });
  });
});
