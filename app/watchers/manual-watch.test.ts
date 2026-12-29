import { describe, expect, test, vi } from 'vitest';
import { triggerManualWatch } from './manual-watch.js';
import { getTagSuggestionGeneration } from './tag-suggestion-refresh.js';
import { markScanIncomplete } from './watch-outcome.js';

describe('triggerManualWatch', () => {
  test('calls watch() directly and reports coalesced=false for a watcher with no cron orchestration', async () => {
    const reports = [{ id: 'c1' }];
    const watch = vi.fn().mockResolvedValue(reports);
    const watcher = { watch };

    const result = await triggerManualWatch(watcher, 'webhook');

    expect(watch).toHaveBeenCalledTimes(1);
    expect(result).toStrictEqual({ reports, coalesced: false });
  });

  test('routes through watchFromCron with ignoreMaintenanceWindow and the given reason', async () => {
    const reports = [{ id: 'c1' }];
    const watchFromCron = vi.fn().mockResolvedValue(reports);
    const watcher = {
      watch: vi.fn(),
      watchFromCron,
      cronWatchInFlight: undefined,
    };

    const result = await triggerManualWatch(watcher, 'api');

    expect(watcher.watch).not.toHaveBeenCalled();
    expect(watchFromCron).toHaveBeenCalledWith({ ignoreMaintenanceWindow: true, reason: 'api' });
    expect(result).toStrictEqual({ reports, coalesced: false });
  });

  test('reports coalesced=true when a scan was already in flight before the call', async () => {
    const reports = [{ id: 'c1' }];
    const inFlight = Promise.resolve(reports);
    const watchFromCron = vi.fn().mockResolvedValue(reports);
    const watcher = {
      watch: vi.fn(),
      watchFromCron,
      cronWatchInFlight: inFlight,
    };

    const result = await triggerManualWatch(watcher, 'agent-poll');

    expect(result).toStrictEqual({ reports, coalesced: true });
  });
});

describe('triggerManualWatch tag suggestions', () => {
  test('asks for fresh tag suggestions before the scan starts', async () => {
    const before = getTagSuggestionGeneration();
    const watch = vi.fn(async () => getTagSuggestionGeneration());

    const result = await triggerManualWatch({ watch }, 'api');

    expect(result.reports).toBe(before + 1);
  });
});

describe('triggerManualWatch completeness', () => {
  test('reports a scan whose reports were marked incomplete', async () => {
    const reports = markScanIncomplete([]);

    const result = await triggerManualWatch({ watch: vi.fn().mockResolvedValue(reports) }, 'api');

    expect(result).toStrictEqual({ reports, coalesced: false, incomplete: true });
  });

  test('carries the mark through the cron orchestration', async () => {
    const reports = markScanIncomplete([]);
    const watcher = { watch: vi.fn(), watchFromCron: vi.fn().mockResolvedValue(reports) };

    const result = await triggerManualWatch(watcher, 'api');

    expect(result).toStrictEqual({ reports, coalesced: false, incomplete: true });
  });
});
