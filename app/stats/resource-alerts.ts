import type { ContainerResourceThresholdEventPayload } from '../event/index.js';
import logger from '../log/index.js';
import type { Container } from '../model/container.js';
import { getErrorMessage } from '../util/error.js';
import type { ContainerStatsSnapshot, DockerContainerStats } from './calculation.js';

const log = logger.child({ component: 'stats.resource-alerts' });
const DEFAULT_FOR_SECONDS = 60;
const DEFAULT_COOLDOWN_SECONDS = 300;
const MAX_DURATION_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
const MAX_SAMPLE_GAP_INTERVALS = 3;
const METRICS = ['cpu', 'memory'] as const;

type Metric = (typeof METRICS)[number];

export type ResourceAlertTarget = Pick<Container, 'id' | 'name' | 'watcher' | 'agent'> &
  Partial<Pick<Container, 'status' | 'labels'>> & {
    details?: Pick<NonNullable<Container['details']>, 'startedAt'>;
  };

export type ResourceAlertSample = {
  snapshot: ContainerStatsSnapshot;
  raw: DockerContainerStats;
  previous?: DockerContainerStats;
  verifiedRun?: string;
};

type Rule = {
  limit: number;
  forSeconds: number;
  cooldownSeconds: number;
};

type RuleState = {
  firing: boolean;
  lastFiredAt?: number;
  lastReadingAt?: number;
  transitionStarted?: number;
};

type MetricValues = Partial<Record<Metric, number>>;
type RuleEntry = { rule: Rule; state: RuleState };
type TargetRules = Partial<Record<Metric, RuleEntry>>;
type TargetState = { rules: TargetRules; startedAt?: string };
type AlertRun = { startedAt?: string; verifiedRun?: string };
type EvaluationClock = { nowMs: number; observedAtMs: number; maxGapMs: number };

export interface ContainerResourceAlerts {
  retainTargets(containers: readonly ResourceAlertTarget[]): void;
  evaluate(
    target: ResourceAlertTarget,
    sample: ResourceAlertSample | undefined,
    nowMs: number,
    intervalMs: number,
  ): void;
  clear(): void;
}

interface AlertDependencies {
  getContainer: (id: string) => Container | undefined;
  emit: (payload: ContainerResourceThresholdEventPayload) => Promise<void>;
}

function parseNumber(value: string | undefined): number | undefined {
  const text = value?.trim();
  if (!text || !/^\d+(?:\.\d+)?$/.test(text)) {
    return undefined;
  }
  const number = Number(text);
  return Number.isFinite(number) ? number : undefined;
}

function durationSeconds(value: string | undefined, fallback: number): number {
  const parsed = parseNumber(value);
  return parsed !== undefined && Number.isInteger(parsed) && parsed <= MAX_DURATION_SECONDS
    ? parsed
    : fallback;
}

function metricLimit(metric: Metric, labels: Container['labels']): number | undefined {
  const limit = parseNumber(labels?.[`dd.alert.${metric}`]);
  if (!limit || (metric === 'memory' && limit > 100)) {
    return undefined;
  }
  return limit;
}

function getLimits(labels: Container['labels']): MetricValues {
  return { cpu: metricLimit('cpu', labels), memory: metricLimit('memory', labels) };
}

export function hasResourceAlertRules(target: ResourceAlertTarget): boolean {
  if (target.status !== 'running' || !target.labels) {
    return false;
  }
  const { cpu, memory } = getLimits(target.labels);
  return cpu !== undefined || memory !== undefined;
}

function runMatches(
  { startedAt, verifiedRun }: AlertRun,
  liveStartedAt: string | undefined,
): boolean {
  if (!startedAt || !liveStartedAt || startedAt === liveStartedAt) {
    return true;
  }
  // Inventory may lag a Docker inspection. A newer store run always wins.
  return verifiedRun !== undefined && Date.parse(liveStartedAt) < Date.parse(verifiedRun);
}

function isReading(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function cpuCounters(stats?: DockerContainerStats) {
  const container = stats?.cpu_stats?.cpu_usage?.total_usage;
  const system = stats?.cpu_stats?.system_cpu_usage;
  return isReading(container) && isReading(system) ? { container, system } : undefined;
}

function countersAdvanced(sample: ResourceAlertSample): boolean {
  const current = cpuCounters(sample.raw);
  const previous = cpuCounters(sample.previous);
  if (!current || !previous) {
    return false;
  }
  return current.container >= previous.container && current.system > previous.system;
}

function getReadings(sample: ResourceAlertSample | undefined): MetricValues {
  if (!sample) {
    return {};
  }
  const readings: MetricValues = {};
  const memory = sample.raw.memory_stats;
  if (isReading(memory?.usage) && isReading(memory?.limit) && memory.limit > 0) {
    readings.memory = sample.snapshot.memoryPercent;
  }
  if (countersAdvanced(sample)) {
    readings.cpu = sample.snapshot.cpuPercent;
  }
  return readings;
}

function getRuleState(rule: Rule, previous: RuleEntry | undefined): RuleState {
  if (
    previous?.rule.limit === rule.limit &&
    previous.rule.forSeconds === rule.forSeconds &&
    previous.rule.cooldownSeconds === rule.cooldownSeconds
  ) {
    return previous.state;
  }
  return { firing: false };
}

function advanceRule(
  entry: RuleEntry,
  value: number | undefined,
  { nowMs, observedAtMs, maxGapMs }: EvaluationClock,
) {
  const { rule, state } = entry;
  if (!Number.isFinite(observedAtMs) || !isReading(value)) {
    state.transitionStarted = undefined;
    state.lastReadingAt = undefined;
    return undefined;
  }

  const elapsed = observedAtMs - (state.lastReadingAt ?? observedAtMs);
  state.lastReadingAt = observedAtMs;
  if (elapsed > maxGapMs || elapsed < 0) {
    state.transitionStarted = undefined;
  }

  const overLimit = value >= rule.limit;
  if (state.firing === overLimit) {
    state.transitionStarted = undefined;
    return undefined;
  }
  state.transitionStarted ??= observedAtMs;
  if (observedAtMs - state.transitionStarted < rule.forSeconds * 1000) {
    return undefined;
  }
  if (overLimit && nowMs - (state.lastFiredAt ?? -Infinity) < rule.cooldownSeconds * 1000) {
    return undefined;
  }
  const nextState = overLimit ? 'firing' : 'recovered';
  return { state: nextState, value } as const;
}

export function createContainerResourceAlerts(deps: AlertDependencies): ContainerResourceAlerts {
  return new ResourceAlertEvaluator(deps);
}

class ResourceAlertEvaluator implements ContainerResourceAlerts {
  private readonly targets = new Map<string, TargetState>();

  constructor(private readonly deps: AlertDependencies) {}

  clear(): void {
    this.targets.clear();
  }

  retainTargets(containers: readonly ResourceAlertTarget[]): void {
    const currentIds = new Set(containers.map((target) => target.id));
    for (const id of this.targets.keys()) {
      if (!currentIds.has(id)) {
        this.targets.delete(id);
      }
    }
  }

  evaluate(
    target: ResourceAlertTarget,
    sample: ResourceAlertSample | undefined,
    nowMs: number,
    intervalMs: number,
  ): void {
    if (target.status !== 'running' || !target.labels) {
      this.targets.delete(target.id);
      return;
    }
    const limits = getLimits(target.labels);
    if (limits.cpu === undefined && limits.memory === undefined) {
      this.targets.delete(target.id);
      return;
    }
    const next = this.evaluateContainer(target, limits, sample, {
      nowMs,
      observedAtMs: sample ? Date.parse(sample.snapshot.timestamp) : Number.NaN,
      maxGapMs: intervalMs * MAX_SAMPLE_GAP_INTERVALS,
    });
    this.targets.set(target.id, next);
  }

  private evaluateContainer(
    target: ResourceAlertTarget,
    limits: MetricValues,
    sample: ResourceAlertSample | undefined,
    clock: EvaluationClock,
  ): TargetState {
    const rules: TargetRules = {};
    const readings = getReadings(sample);
    const previous = this.targets.get(target.id);
    const lastKnownStart = previous?.startedAt;
    const verifiedRun = sample?.verifiedRun;
    // After a verified run, a missing sample can arrive while inventory still
    // describes the prior run.
    const inventoryStart = target.details?.startedAt;
    const startedAt =
      verifiedRun ??
      (lastKnownStart && inventoryStart && Date.parse(inventoryStart) < Date.parse(lastKnownStart)
        ? lastKnownStart
        : (inventoryStart ?? lastKnownStart));
    const priorRules = lastKnownStart && lastKnownStart !== startedAt ? undefined : previous?.rules;
    for (const metric of METRICS) {
      const limit = limits[metric];
      if (limit === undefined) {
        continue;
      }
      const rule: Rule = {
        limit,
        forSeconds: durationSeconds(target.labels?.['dd.alert.for'], DEFAULT_FOR_SECONDS),
        cooldownSeconds: durationSeconds(
          target.labels?.['dd.alert.cooldown'],
          DEFAULT_COOLDOWN_SECONDS,
        ),
      };
      const entry = { rule, state: getRuleState(rule, priorRules?.[metric]) };
      rules[metric] = entry;
      const transition = advanceRule(entry, readings[metric], clock);
      if (transition) {
        this.send(target.id, { metric, ...transition }, entry, clock.nowMs, {
          startedAt,
          verifiedRun,
        });
      }
    }
    return { rules, startedAt };
  }

  private send(
    containerId: string,
    transition: Pick<ContainerResourceThresholdEventPayload, 'metric' | 'state' | 'value'>,
    entry: RuleEntry,
    nowMs: number,
    run: AlertRun,
  ): void {
    const container = this.deps.getContainer(containerId);
    if (container?.status !== 'running' || !runMatches(run, container.details?.startedAt)) {
      return;
    }
    const { verifiedRun } = run;
    const { rule, state } = entry;
    state.firing = transition.state === 'firing';
    if (state.firing) {
      state.lastFiredAt = nowMs;
    }
    state.transitionStarted = undefined;
    this.deps
      .emit({
        ...transition,
        container:
          container.details && verifiedRun
            ? { ...container, details: { ...container.details, startedAt: verifiedRun } }
            : container,
        containerName: container.name,
        limit: rule.limit,
        forSeconds: rule.forSeconds,
        timestamp: new Date(nowMs).toISOString(),
      })
      .catch((error: unknown) => {
        log.warn(`Container resource alert could not be sent (${getErrorMessage(error)})`);
      });
  }
}
