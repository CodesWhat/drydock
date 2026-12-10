import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mockFinalize = vi.hoisted(() => vi.fn());

vi.mock('./self-update-finalize-client.js', () => ({
  finalizeSelfUpdateOperation: (...args: unknown[]) => mockFinalize(...args),
}));

const ENV_KEYS = [
  'DD_SELF_UPDATE_FINALIZE_URL',
  'DD_SELF_UPDATE_FINALIZE_SECRET',
  'DD_SELF_UPDATE_OPERATION_ID',
  'DD_SELF_UPDATE_STATUS',
  'DD_SELF_UPDATE_PHASE',
  'DD_SELF_UPDATE_LAST_ERROR',
  'DD_SELF_UPDATE_FINALIZE_TIMEOUT_MS',
  'DD_SELF_UPDATE_FINALIZE_RETRY_INTERVAL_MS',
] as const;

function setRequiredEnv() {
  process.env.DD_SELF_UPDATE_FINALIZE_URL = 'http://127.0.0.1:3000/finalize';
  process.env.DD_SELF_UPDATE_FINALIZE_SECRET = 'a-secret';
  process.env.DD_SELF_UPDATE_OPERATION_ID = 'op-1';
  process.env.DD_SELF_UPDATE_STATUS = 'succeeded';
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('self-update finalize entrypoint mutants', () => {
  const savedEnv = new Map<string, string | undefined>();
  const savedExitCode = process.exitCode;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    mockFinalize.mockReset();
    mockFinalize.mockResolvedValue(undefined);
    for (const key of ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    errorSpy = vi.spyOn(globalThis.console, 'error').mockImplementation(() => undefined);
    process.exitCode = undefined;
  });

  afterEach(() => {
    errorSpy.mockRestore();
    process.exitCode = savedExitCode;
    for (const [key, value] of savedEnv.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  async function load() {
    const module = await import('./self-update-finalize-entrypoint.js');
    await settle();
    return module;
  }

  test('passes the trimmed optional values and numeric settings to the client', async () => {
    setRequiredEnv();
    process.env.DD_SELF_UPDATE_PHASE = '  health-gate  ';
    process.env.DD_SELF_UPDATE_LAST_ERROR = '  boom  ';
    process.env.DD_SELF_UPDATE_FINALIZE_TIMEOUT_MS = '2500';
    process.env.DD_SELF_UPDATE_FINALIZE_RETRY_INTERVAL_MS = '40';
    await load();
    expect(mockFinalize).toHaveBeenCalledTimes(1);
    expect(mockFinalize).toHaveBeenCalledWith({
      finalizeUrl: 'http://127.0.0.1:3000/finalize',
      finalizeSecret: 'a-secret',
      operationId: 'op-1',
      status: 'succeeded',
      phase: 'health-gate',
      lastError: 'boom',
      timeoutMs: 2500,
      retryIntervalMs: 40,
    });
    expect(process.exitCode).toBeUndefined();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('uses defaults and leaves optional values undefined when unset or blank', async () => {
    setRequiredEnv();
    process.env.DD_SELF_UPDATE_PHASE = '   ';
    process.env.DD_SELF_UPDATE_LAST_ERROR = '';
    await load();
    expect(mockFinalize).toHaveBeenCalledWith({
      finalizeUrl: 'http://127.0.0.1:3000/finalize',
      finalizeSecret: 'a-secret',
      operationId: 'op-1',
      status: 'succeeded',
      phase: undefined,
      lastError: undefined,
      timeoutMs: 30_000,
      retryIntervalMs: 500,
    });
  });

  test('falls back to defaults for non-positive or malformed numeric settings', async () => {
    setRequiredEnv();
    process.env.DD_SELF_UPDATE_FINALIZE_TIMEOUT_MS = '0';
    process.env.DD_SELF_UPDATE_FINALIZE_RETRY_INTERVAL_MS = 'soon';
    await load();
    expect(mockFinalize.mock.calls[0][0]).toMatchObject({
      timeoutMs: 30_000,
      retryIntervalMs: 500,
    });
  });

  test.each([
    'DD_SELF_UPDATE_FINALIZE_URL',
    'DD_SELF_UPDATE_FINALIZE_SECRET',
    'DD_SELF_UPDATE_OPERATION_ID',
    'DD_SELF_UPDATE_STATUS',
  ])('exits non-zero without calling the client when %s is missing', async (name) => {
    setRequiredEnv();
    delete process.env[name];
    await load();
    expect(mockFinalize).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      `[self-update-finalize] callback failed: Missing required environment variable: ${name}`,
    );
  });

  test.each(['', '   ', '\t\n'])('treats a blank required value %j as missing', async (blank) => {
    setRequiredEnv();
    process.env.DD_SELF_UPDATE_STATUS = blank;
    await load();
    expect(mockFinalize).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls[0][0]).toContain('DD_SELF_UPDATE_STATUS');
  });

  test('required values are passed through untrimmed', async () => {
    setRequiredEnv();
    process.env.DD_SELF_UPDATE_OPERATION_ID = ' op-1 ';
    await load();
    expect(mockFinalize.mock.calls[0][0].operationId).toBe(' op-1 ');
  });

  test('reports a client failure with its message and sets the exit code', async () => {
    setRequiredEnv();
    mockFinalize.mockRejectedValue(new Error('callback refused'));
    await load();
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '[self-update-finalize] callback failed: callback refused',
    );
  });

  test('reports a non-Error rejection by its string form', async () => {
    setRequiredEnv();
    mockFinalize.mockRejectedValue('plain failure');
    await load();
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith('[self-update-finalize] callback failed: plain failure');
  });

  test('the exported runner resolves when the client succeeds', async () => {
    setRequiredEnv();
    const { runSelfUpdateFinalizeEntrypoint } = await load();
    mockFinalize.mockClear();
    await expect(runSelfUpdateFinalizeEntrypoint()).resolves.toBeUndefined();
    expect(mockFinalize).toHaveBeenCalledTimes(1);
  });
});
