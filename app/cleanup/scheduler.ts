import cron from 'node-cron';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import { getErrorMessage } from '../util/error.js';
import { getCleanupPolicies } from './config.js';
import { executeCleanup } from './engine.js';
import {
  type ResolvedCleanupHost,
  reserveEstimate,
  resolvePolicyHosts,
  runCleanupOnHost,
} from './run.js';
import { CLEANUP_INVENTORY_TIMEOUT_MS, type CleanupPolicy } from './types.js';

const log = logger.child({ component: 'cleanup.scheduler' });

let policies: CleanupPolicy[] = [];
let tasks: Array<ReturnType<typeof cron.schedule>> = [];

async function runScheduled(policy: CleanupPolicy): Promise<void> {
  for (const resolved of resolvePolicyHosts(policy)) {
    await runCleanupOnHost(resolved, policy, 'schedule');
  }
}

let shutdownController = new AbortController();
const estimates = new Map<string, Map<string, Promise<void>>>();

async function estimateHost(
  resolved: ResolvedCleanupHost,
  policy: CleanupPolicy,
  shutdownSignal: AbortSignal,
): Promise<void> {
  const { host } = resolved;
  if (!host || shutdownSignal.aborted) return;
  const release = reserveEstimate(host);
  if (!release) return;
  const signal = AbortSignal.any([
    shutdownSignal,
    AbortSignal.timeout(CLEANUP_INVENTORY_TIMEOUT_MS),
  ]);
  let bytes: number;
  try {
    const estimate = await executeCleanup(host, policy, { dryRun: true, signal });
    bytes = estimate.totalReclaimedBytes;
  } finally {
    release();
  }
  if (!signal.aborted && bytes >= (policy.thresholdBytes as number)) {
    await runCleanupOnHost(resolved, policy, 'threshold');
  }
}

// Policies often share the default cron. Queue each policy once per host so
// a slow check neither multiplies requests nor starves the next policy.
async function queueEstimate(resolved: ResolvedCleanupHost, policy: CleanupPolicy): Promise<void> {
  const pending = estimates.get(resolved.id) ?? new Map<string, Promise<void>>();
  if (pending.has(policy.name)) return;
  const signal = shutdownController.signal;
  const previous = Array.from(pending.values()).at(-1);
  const next = () => estimateHost(resolved, policy, signal);
  const task = previous ? previous.then(next, next) : next();
  estimates.set(resolved.id, pending);
  pending.set(policy.name, task);
  try {
    await task;
  } finally {
    pending.delete(policy.name);
    if (pending.size === 0) estimates.delete(resolved.id);
  }
}

async function checkThreshold(policy: CleanupPolicy): Promise<void> {
  await Promise.all(resolvePolicyHosts(policy).map((host) => queueEstimate(host, policy)));
}

function schedule(
  expression: string,
  policy: CleanupPolicy,
  job: (p: CleanupPolicy) => Promise<void>,
) {
  tasks.push(
    cron.schedule(expression, () => {
      job(policy).catch((error: unknown) => {
        log.warn(
          `Cleanup policy ${sanitizeLogParam(policy.name)} run failed (${sanitizeLogParam(getErrorMessage(error))})`,
        );
      });
    }),
  );
}

export function init(): void {
  policies = getCleanupPolicies();
  for (const policy of policies) {
    if (policy.cron) {
      schedule(policy.cron, policy, runScheduled);
    }
    if (policy.thresholdBytes !== undefined) {
      schedule(policy.checkCron, policy, checkThreshold);
    }
    log.info(
      `Cleanup policy ${sanitizeLogParam(policy.name)} enabled (cron: ${policy.cron || 'none'}, threshold: ${policy.thresholdBytes ?? 'none'} bytes)`,
    );
  }
}

export function shutdown(): void {
  for (const task of tasks) {
    task.stop();
  }
  shutdownController.abort();
  shutdownController = new AbortController();
  tasks = [];
  policies = [];
}

export function getCleanupPolicyList(): CleanupPolicy[] {
  return policies;
}
