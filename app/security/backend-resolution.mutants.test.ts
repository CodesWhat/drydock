import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const { mockWarn, mockRecordLegacyInput, childArguments } = vi.hoisted(() => ({
  mockWarn: vi.fn(),
  mockRecordLegacyInput: vi.fn(),
  childArguments: [] as unknown[],
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: (bindings: unknown) => {
      childArguments.push(bindings);
      return { info: vi.fn(), warn: mockWarn, error: vi.fn(), debug: vi.fn() };
    },
  },
}));

vi.mock('../prometheus/compatibility.js', () => ({
  recordLegacyInput: (...args: unknown[]) => mockRecordLegacyInput(...args),
}));

import {
  _resetBundledTrivyNoticeForTesting,
  buildTrivyWorkerDeniedError,
  isBundledTrivyMigration,
  isCommandOnPath,
  isDockerAccessDenied,
  noteBundledTrivyRemoval,
  resolveProviderExecution,
} from './backend-resolution.js';

let binDirectory: string;

function installExecutable(name: string) {
  const file = path.join(binDirectory, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

beforeEach(() => {
  binDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-backend-mutants-'));
  vi.stubEnv('PATH', binDirectory);
  mockWarn.mockReset();
  mockRecordLegacyInput.mockReset();
  _resetBundledTrivyNoticeForTesting();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(binDirectory, { recursive: true, force: true });
});

describe('module logger', () => {
  test('is a child logger named security.backend', () => {
    expect(childArguments).toContainEqual({ component: 'security.backend' });
  });
});

describe('default command names', () => {
  test.each([
    ['trivy', {}],
    ['grype', {}],
    ['syft', {}],
  ] as const)('%s resolves to its own binary on PATH when no command is configured', (provider) => {
    installExecutable(provider);
    expect(resolveProviderExecution(provider, { backend: 'auto' })).toBe('command');
  });

  test('cosign resolves to its own binary on PATH when no command is configured', () => {
    installExecutable('cosign');
    expect(resolveProviderExecution('cosign', { backend: 'auto', signature: { cosign: {} } })).toBe(
      'command',
    );
  });

  test('a provider whose own binary is missing does not borrow another one', () => {
    installExecutable('trivy');
    installExecutable('syft');
    expect(resolveProviderExecution('grype', { backend: 'auto' })).toBe('worker');
  });
});

describe('backend defaults and container backends', () => {
  test('no backend behaves as auto', () => {
    expect(resolveProviderExecution('grype', {})).toBe('worker');
    installExecutable('grype');
    expect(resolveProviderExecution('grype', {})).toBe('command');
  });

  test.each(['docker', 'remote'])(
    'the %s backend runs a worker even when the binary is on PATH',
    (backend) => {
      installExecutable('grype');
      installExecutable('syft');
      expect(resolveProviderExecution('grype', { backend })).toBe('worker');
      expect(resolveProviderExecution('syft', { backend })).toBe('worker');
    },
  );

  test('isBundledTrivyMigration treats a missing backend as auto', () => {
    expect(isBundledTrivyMigration({})).toBe(true);
    installExecutable('trivy');
    expect(isBundledTrivyMigration({})).toBe(false);
  });

  test('isBundledTrivyMigration is false for container backends', () => {
    expect(isBundledTrivyMigration({ backend: 'docker' })).toBe(false);
    expect(isBundledTrivyMigration({ backend: 'remote' })).toBe(false);
  });
});

describe('isCommandOnPath', () => {
  test.each(['has space', 'semi;colon', 'pi|pe', 'dollar$sign', 'tab\tname'])(
    'rejects %j even when an executable of that name exists',
    (name) => {
      installExecutable(name);
      expect(isCommandOnPath(name)).toBe(false);
    },
  );

  test('rejects an empty command', () => {
    expect(isCommandOnPath('')).toBe(false);
  });

  test('finds a command in a later PATH directory', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-backend-mutants-other-'));
    try {
      installExecutable('later');
      expect(isCommandOnPath('later', { PATH: [other, binDirectory].join(path.delimiter) })).toBe(
        true,
      );
      expect(isCommandOnPath('later', { PATH: other })).toBe(false);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  test('never probes a path relative to the working directory for empty PATH entries', () => {
    installExecutable('probe');
    const statSync = vi.spyOn(fs, 'statSync');
    expect(isCommandOnPath('probe', { PATH: `${path.delimiter}${binDirectory}` })).toBe(true);
    expect(statSync.mock.calls.map((call) => call[0])).toEqual([path.join(binDirectory, 'probe')]);
  });

  test('probes nothing when PATH is unset', () => {
    const statSync = vi.spyOn(fs, 'statSync');
    expect(isCommandOnPath('probe', {})).toBe(false);
    expect(statSync).not.toHaveBeenCalled();
  });
});

describe('noteBundledTrivyRemoval', () => {
  test('warns on the first call in a fresh module, once', async () => {
    vi.resetModules();
    const fresh = await import('./backend-resolution.js');
    fresh.noteBundledTrivyRemoval();
    fresh.noteBundledTrivyRemoval();
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockRecordLegacyInput).toHaveBeenCalledTimes(1);
  });

  test('the test reset lets it warn again', () => {
    noteBundledTrivyRemoval();
    noteBundledTrivyRemoval();
    expect(mockWarn).toHaveBeenCalledTimes(1);
    _resetBundledTrivyNoticeForTesting();
    noteBundledTrivyRemoval();
    expect(mockWarn).toHaveBeenCalledTimes(2);
  });
});

describe('isDockerAccessDenied', () => {
  test('is false for null and primitives without throwing', () => {
    expect(isDockerAccessDenied(null)).toBe(false);
    expect(isDockerAccessDenied(undefined)).toBe(false);
    expect(isDockerAccessDenied('permission denied')).toBe(false);
    expect(isDockerAccessDenied(403)).toBe(false);
  });

  test('a 403 status or EACCES code alone is a denial', () => {
    expect(isDockerAccessDenied({ statusCode: 403 })).toBe(true);
    expect(isDockerAccessDenied({ code: 'EACCES' })).toBe(true);
    expect(isDockerAccessDenied({ statusCode: 404, code: 'ENOENT' })).toBe(false);
  });
});

describe('buildTrivyWorkerDeniedError', () => {
  test('names the status code of a non-Error cause', () => {
    expect(buildTrivyWorkerDeniedError({ statusCode: 403 }).message).toContain('(HTTP 403)');
  });

  test('falls back to a generic label for a cause without a status', () => {
    expect(buildTrivyWorkerDeniedError({}).message).toContain('(HTTP error)');
    expect(buildTrivyWorkerDeniedError(null).message).toContain('(HTTP error)');
    expect(buildTrivyWorkerDeniedError(undefined).message).toContain('(HTTP error)');
  });

  test('uses the message of an Error cause and keeps it as the cause', () => {
    const cause = new Error('socket denied');
    const error = buildTrivyWorkerDeniedError(cause);
    expect(error.message).toContain('(socket denied)');
    expect(error.cause).toBe(cause);
  });
});
