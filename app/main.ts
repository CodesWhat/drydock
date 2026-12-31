import dns from 'node:dns';
import * as agentServer from './agent/api/index.js';
import * as agentManager from './agent/index.js';
import * as api from './api/index.js';
import * as approvalReconciler from './approvals/reconcile.js';
import * as autohealExecutor from './autoheal/executor.js';
import { renderBanner } from './banner/index.js';
import * as cleanupScheduler from './cleanup/scheduler.js';
import { startConfigFileWatch } from './configuration/file/watch.js';
import { getDnsMode, validateStartupConfiguration } from './configuration/index.js';
import { runConfigMigrateCommandIfRequested } from './configuration/migrate-cli.js';
import { initGpuMonitoring } from './gpu/service.js';
import log from './log/index.js';
import * as maturityScheduler from './maturity/scheduler.js';
import type { NotificationOutboxEntry } from './model/notification-outbox.js';
import { startOutboxWorker } from './notifications/outbox-worker.js';
import * as prometheus from './prometheus/index.js';
import * as registry from './registry/index.js';
import { initKevFeed } from './security/kev-feed.js';
import { warmTrivyDatabase } from './security/scan.js';
import { reapStaleScanInputs } from './security/scan-input-reaper.js';
import * as securityScheduler from './security/scheduler.js';
import { StoreSchemaTooNewError } from './store/db/migrations.js';
import { StoreSnapshotError } from './store/db/pre-migration.js';
import * as store from './store/index.js';
import {
  recoverInProgressOperationsOnStartup,
  recoverQueuedOperationsOnStartup,
} from './updates/recovery.js';
import { getErrorMessage } from './util/error.js';
import { exitAfterLog } from './util/exit-after-log.js';

// Configure DNS result ordering (DD_DNS_MODE, default: ipv4first).
// Defaults to IPv4-first to work around musl libc (Alpine) resolver issues
// that cause getaddrinfo EAI_AGAIN errors (#161).
dns.setDefaultResultOrder(getDnsMode());

const commandExitCode = runConfigMigrateCommandIfRequested(process.argv.slice(2));

if (commandExitCode !== null) {
  if (commandExitCode !== 0) {
    process.exitCode = commandExitCode;
  }
} else {
  const isAgent = process.argv.includes('--agent');
  const runningAsRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const runAsRootEnabled = process.env.DD_RUN_AS_ROOT === 'true';
  const insecureRootAcknowledged = process.env.DD_ALLOW_INSECURE_ROOT === 'true';
  renderBanner({ mode: isAgent ? 'agent' : 'controller' });
  log.info('drydock is starting');

  if (runningAsRoot && runAsRootEnabled && !insecureRootAcknowledged) {
    throw new Error(
      'DD_RUN_AS_ROOT=true requires DD_ALLOW_INSECURE_ROOT=true (break-glass). Prefer socket-proxy mode for least privilege.',
    );
  }

  if (runningAsRoot && runAsRootEnabled && insecureRootAcknowledged) {
    log.warn(
      'Running in insecure root mode (DD_RUN_AS_ROOT=true + DD_ALLOW_INSECURE_ROOT=true); use socket-proxy mode when possible.',
    );
  }

  // Validate drydock.yml against every component schema before starting
  // anything (roadmap 7.1 slice 2). A no-op for an env-only deployment: see
  // validateStartupConfiguration's own gate on configFileSources.
  const configurationValidation = await validateStartupConfiguration();
  if (configurationValidation.errors.length > 0) {
    for (const error of configurationValidation.errors) {
      log.error(`Invalid configuration at ${error.path} (${error.envKey}): ${error.message}`);
    }
    await exitAfterLog(1);
  }

  // Auto-reload on file change, opt-in behind DD_CONFIG_WATCH (default
  // false, roadmap 7.1 slice 6, decision D2). POST /api/v1/config/reload is
  // always available regardless of this flag; this only wires an
  // `fs.watch` on top of it. The flag is read here, not inside
  // startConfigFileWatch itself, which stays a pure state machine with no
  // env read of its own.
  if (process.env.DD_CONFIG_WATCH === 'true') {
    await startConfigFileWatch();
  }

  // Init store
  // A database from a newer build, or a failed pre-migration snapshot, is an
  // operator problem with a stated fix: print it as one log line and exit
  // instead of letting a stack trace scroll past in a restart loop.
  try {
    await store.init(isAgent ? { memory: true, agentUpdates: true } : { memory: false });
  } catch (error: unknown) {
    if (error instanceof StoreSchemaTooNewError || error instanceof StoreSnapshotError) {
      log.error(error.message);
      await exitAfterLog(1);
    }
    throw error;
  }

  // Start local Trivy database warm-up early in both controller and agent mode.
  // The first scan shares and awaits this best-effort single-flight operation.
  void warmTrivyDatabase();

  if (!isAgent) {
    // Start Prometheus registry
    prometheus.init();
  }

  // Init registry
  await registry.init({ agent: isAgent });

  if (isAgent) {
    await recoverInProgressOperationsOnStartup({ agent: true });

    // Start Agent Server
    await agentServer.init();

    // Agents can also leave scanner workers and volumes on their Docker engine.
    void reapStaleScanInputs({ onceMoreWhenAged: true });
  } else {
    // Init Agent Manager (Controller mode)
    await agentManager.init();

    // Docker-mutating operations must be reconciled only after triggers,
    // watchers, and remote-agent identities are available.
    await recoverInProgressOperationsOnStartup();

    // Start scraping the configured GPU exporters (DD_GPU_*); nothing without one. A wrong
    // setting stops startup here with its name, never its value.
    try {
      initGpuMonitoring();
    } catch (error: unknown) {
      log.error(getErrorMessage(error));
      await exitAfterLog(1);
    }

    // Init api
    await api.init();

    // Init scheduled security scanning
    securityScheduler.init();

    // Start the opt-in CISA KEV feed (DD_SECURITY_KEV_ENABLED); a no-op, with no request, when
    // off. Not awaited: startup must not wait on the feed's network fetch.
    void initKevFeed();

    // Remove scanner workers and volumes an earlier crash left behind (never throws).
    void reapStaleScanInputs({ onceMoreWhenAged: true });

    // Init scheduled maturity gate sweep
    maturityScheduler.init();

    // Init scheduled and disk-threshold cleanup policies
    cleanupScheduler.init();

    // Reconcile the approval queue from watch results. Controller-only: the ledger is
    // never written by ingestion, so an enrolled agent can neither mint nor resolve a row.
    approvalReconciler.init();

    // Restart opted-in containers that stay unhealthy (dd.autoheal). Controller-only: it
    // restarts through the controller's own Docker access, agent containers included.
    autohealExecutor.init();

    // Drain the notification outbox in the background. The deliver callback
    // resolves the destination trigger by id and lets it handle the entry;
    // failures are retried with exponential backoff and eventually moved to
    // dead-letter by the worker.
    type DeliverableTrigger = {
      dispatchOutboxEntry?: (entry: NotificationOutboxEntry) => Promise<void>;
    };
    startOutboxWorker({
      deliver: async (entry: NotificationOutboxEntry) => {
        const triggers = registry.getState().trigger as
          | Record<string, DeliverableTrigger>
          | undefined;
        const trigger = triggers?.[entry.triggerId];
        if (!trigger?.dispatchOutboxEntry) {
          throw new Error(`Trigger ${entry.triggerId} not registered for outbox delivery`);
        }
        await trigger.dispatchOutboxEntry(entry);
      },
    });

    // Recover queued update operations from a previous process run.
    // Pulling operations were reset to queued during store init; dispatch all
    // queued operations through the standard fire-and-forget pipeline.
    recoverQueuedOperationsOnStartup();
  }
}
