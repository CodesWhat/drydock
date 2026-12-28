const mockGetSecurityConfiguration = vi.hoisted(() => vi.fn());
const mockResolveProviderExecution = vi.hoisted(() => vi.fn());
const mockReapStaleInputs = vi.hoisted(() => vi.fn());
const mockLogInfo = vi.hoisted(() => vi.fn());
const mockLogWarn = vi.hoisted(() => vi.fn());

vi.mock('../configuration/index.js', () => ({
  getSecurityConfiguration: (...args: unknown[]) => mockGetSecurityConfiguration(...args),
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({
      info: (...args: unknown[]) => mockLogInfo(...args),
      warn: (...args: unknown[]) => mockLogWarn(...args),
    }),
  },
}));

vi.mock('./backend-resolution.js', () => ({
  resolveProviderExecution: (...args: unknown[]) => mockResolveProviderExecution(...args),
}));

vi.mock('./scanner-runtime.js', () => ({
  getDefaultScannerRuntime: () => ({ reapStaleInputs: mockReapStaleInputs }),
}));

import { reapStaleScanInputs } from './scan-input-reaper.js';

beforeEach(() => {
  vi.resetAllMocks();
  mockGetSecurityConfiguration.mockReturnValue({ enabled: true });
  mockResolveProviderExecution.mockReturnValue('worker');
  mockReapStaleInputs.mockResolvedValue({ containers: 0, volumes: 0 });
});

describe('reapStaleScanInputs', () => {
  test('asks the scanner runtime to remove leftovers and logs what it removed', async () => {
    mockReapStaleInputs.mockResolvedValue({ containers: 2, volumes: 1 });

    await reapStaleScanInputs();

    expect(mockReapStaleInputs).toHaveBeenCalledOnce();
    expect(mockLogInfo).toHaveBeenCalledWith(
      'Removed 1 leftover scan-input volume(s) and 2 leftover scan-input container(s)',
    );
  });

  test('reports equal numbers of removed containers and volumes', async () => {
    mockReapStaleInputs.mockResolvedValue({ containers: 1, volumes: 1 });

    await reapStaleScanInputs();

    expect(mockLogInfo).toHaveBeenCalledWith(
      'Removed 1 leftover scan-input volume(s) and 1 leftover scan-input container(s)',
    );
  });

  test('says nothing when there was nothing to remove', async () => {
    await reapStaleScanInputs();

    expect(mockReapStaleInputs).toHaveBeenCalledOnce();
    expect(mockLogInfo).not.toHaveBeenCalled();
  });

  test('does nothing when the scanner is disabled', async () => {
    mockGetSecurityConfiguration.mockReturnValue({ enabled: false });

    await reapStaleScanInputs();

    expect(mockReapStaleInputs).not.toHaveBeenCalled();
  });

  test('does nothing when every provider runs as a local command', async () => {
    mockResolveProviderExecution.mockReturnValue('command');

    await reapStaleScanInputs();

    expect(mockReapStaleInputs).not.toHaveBeenCalled();
  });

  test('runs when only one provider uses a worker', async () => {
    mockResolveProviderExecution.mockImplementation((provider: string) =>
      provider === 'syft' ? 'worker' : 'command',
    );

    await reapStaleScanInputs();

    expect(mockReapStaleInputs).toHaveBeenCalledOnce();
  });

  test('logs a Docker failure instead of throwing', async () => {
    mockReapStaleInputs.mockRejectedValue(new Error('connect ENOENT /var/run/docker.sock'));

    await expect(reapStaleScanInputs()).resolves.toBeUndefined();

    expect(mockLogWarn).toHaveBeenCalledWith(
      'Could not clean up leftover scan-input volumes (connect ENOENT /var/run/docker.sock)',
    );
  });

  test('logs a configuration failure instead of throwing', async () => {
    mockGetSecurityConfiguration.mockImplementation(() => {
      throw new Error('bad configuration');
    });

    await expect(reapStaleScanInputs()).resolves.toBeUndefined();

    expect(mockLogWarn).toHaveBeenCalledWith(
      'Could not clean up leftover scan-input volumes (bad configuration)',
    );
  });
});
