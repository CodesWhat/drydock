/**
 * Which log lines go when a build's log passes its cap. Each step keeps its first
 * and last lines, a failed step keeps everything it can, and every gap is marked.
 */
import { LIMITS, type StepState } from './types.js';

export interface TrimRow {
  seq: number;
  step: string | null;
  bytes: number;
  /** Lines this row stands for when it is a marker, 0 for a real line. */
  omitted: number;
}

export interface TrimMarker {
  seq: number;
  step: string | null;
  omitted: number;
}

export interface TrimPlan {
  remove: number[];
  /** Rows to rewrite as "N lines left out". */
  markers: TrimMarker[];
}

export interface TrimCaps {
  lines: number;
  bytes: number;
  head: number;
  tail: number;
}

export const LOG_CAPS: TrimCaps = {
  lines: LIMITS.logLines,
  bytes: LIMITS.logBytes,
  head: LIMITS.stepHeadLines,
  tail: LIMITS.stepTailLines,
};

// Trimming to below the cap keeps a noisy build from being trimmed on every flush.
const SLACK = 0.9;
// What even a squeezed step keeps at each end before a failed step loses its middle.
const MINIMUM_EDGE = 20;

export function markerText(omitted: number): string {
  return `${omitted} lines left out`;
}

/** Lower goes first. */
function rankLine(
  fromStart: number,
  fromEnd: number,
  state: StepState | undefined,
  caps: TrimCaps,
): number {
  const middle = fromStart >= caps.head && fromEnd >= caps.tail;
  const succeeded = state === 'done' || state === 'cached';
  const insideEdges = fromStart >= MINIMUM_EDGE && fromEnd >= MINIMUM_EDGE;
  if (state === 'failed') {
    return middle ? 3 : 4;
  }
  if (middle) {
    return succeeded ? 0 : 1;
  }
  return insideEdges ? 2 : 4;
}

function groupByStep(rows: readonly TrimRow[]): Map<string | null, TrimRow[]> {
  const steps = new Map<string | null, TrimRow[]>();
  for (const row of rows) {
    const group = steps.get(row.step);
    if (group) {
      group.push(row);
    } else {
      steps.set(row.step, [row]);
    }
  }
  return steps;
}

function markGaps(steps: Map<string | null, TrimRow[]>, dropped: ReadonlySet<number>): TrimPlan {
  const plan: TrimPlan = { remove: [], markers: [] };
  for (const [step, rows] of steps) {
    let run: TrimRow[] = [];
    const close = () => {
      if (run.some((row) => dropped.has(row.seq))) {
        const omitted = run.reduce((total, row) => total + (row.omitted || 1), 0);
        plan.markers.push({ seq: run[0].seq, step, omitted });
        plan.remove.push(...run.slice(1).map((row) => row.seq));
      }
      run = [];
    };
    for (const row of rows) {
      if (row.omitted > 0 || dropped.has(row.seq)) {
        run.push(row);
      } else {
        close();
      }
    }
    close();
  }
  return plan;
}

/**
 * @param rows log lines and markers, oldest first
 * @returns what to change, or `undefined` while the log fits
 */
export function planTrim(
  rows: readonly TrimRow[],
  states: ReadonlyMap<string, StepState>,
  caps: TrimCaps = LOG_CAPS,
): TrimPlan | undefined {
  let lines = rows.length;
  let bytes = rows.reduce((total, row) => total + row.bytes, 0);
  if (lines <= caps.lines && bytes <= caps.bytes) {
    return undefined;
  }
  const steps = groupByStep(rows);
  const candidates: { row: TrimRow; rank: number }[] = [];
  for (const [step, group] of steps) {
    const real = group.filter((row) => row.omitted === 0);
    const state = step === null ? undefined : states.get(step);
    for (const [at, row] of real.entries()) {
      candidates.push({ row, rank: rankLine(at, real.length - 1 - at, state, caps) });
    }
  }
  candidates.sort((first, second) => first.rank - second.rank || first.row.seq - second.row.seq);
  const dropped = new Set<number>();
  for (const { row } of candidates) {
    if (lines <= caps.lines * SLACK && bytes <= caps.bytes * SLACK) {
      break;
    }
    dropped.add(row.seq);
    lines -= 1;
    bytes -= row.bytes;
  }
  return markGaps(steps, dropped);
}
