import type { BuildStep, StepState } from '../services/builds';
import { groupSteps, type StepGroup } from './build-display';

/** One line of the step list: a step, the merged setup steps or a folded run of cached ones. */
export interface StepRow {
  key: string;
  kind: 'setup' | 'save' | 'step';
  steps: BuildStep[];
  repository?: boolean;
  /** Set when the row's state is not its first step's. */
  state?: StepState;
}

export interface StepSection {
  key: string;
  /** Null for rows that sit outside any stage header. */
  title: string | null;
  state: StepState;
  count: number;
  cached: number;
  rows: StepRow[];
}

function rows(group: StepGroup, repository: boolean): StepRow[] {
  if (group.kind === 'setup' || group.kind === 'save') {
    return [
      { key: group.kind, kind: group.kind, steps: group.steps, repository, state: group.state },
    ];
  }
  return group.items.map((item) => ({ key: item.key, kind: 'step', steps: item.steps }));
}

export function buildSections(
  steps: readonly BuildStep[],
  repository: boolean,
  finalName: string,
): StepSection[] {
  return groupSteps(steps).map((group) => {
    let title = group.kind === 'stage' && group.stage ? group.stage : null;
    if (title?.startsWith('stage-')) {
      title = finalName;
    }
    return {
      key: group.key,
      title,
      state: group.state,
      count: group.steps.length,
      cached: group.cached,
      rows: rows(group, repository),
    };
  });
}

export const allRows = (sections: readonly StepSection[]) =>
  sections.flatMap((section) => section.rows);

/** The row to show when the user has not picked one: the failure, what is running, or the last. */
export function followedRow(sections: readonly StepSection[]): StepRow | undefined {
  const every = allRows(sections);
  const stateOf = (row: StepRow) => row.state ?? row.steps[0].state;
  return (
    every.find((row) => stateOf(row) === 'failed') ??
    every.findLast((row) => row.steps.some((step) => step.state === 'running')) ??
    every.findLast((row) => stateOf(row) !== 'pending') ??
    every[0]
  );
}

export const rowContaining = (sections: readonly StepSection[], stepId: string | null) =>
  allRows(sections).find((row) => row.steps.some((step) => step.id === stepId));
