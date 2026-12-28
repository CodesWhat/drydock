import type { Container } from '../types/container';
import type { TranslateFn } from '../types/i18n';
import { getPrimaryHardBlocker } from './update-eligibility';

/** The list's policy marks, so an update that can't be applied doesn't look ready. */
export interface TopologyIndicator {
  id: 'snoozed' | 'skipped' | 'waiting' | 'blocked' | 'pinned';
  icon: string;
  color: string;
  label: string;
  detail: string;
}

export interface TopologyPolicy {
  state: (container: Container) => {
    snoozed: boolean;
    skipped: boolean;
    maturityBlocked: boolean;
  };
  tooltip: (container: Container, kind: 'snoozed' | 'skipped' | 'maturity') => string;
}

const view = (key: string) => `containerComponents.groupedViews.${key}`;

function blockedIndicator(container: Container, t: TranslateFn): TopologyIndicator | undefined {
  if (!container.newTag) return undefined;
  const blocker = getPrimaryHardBlocker(container.updateEligibility);
  // An update already running is progress, not a block.
  const hard = blocker?.reason === 'active-operation' ? undefined : blocker;
  const securityHold = container.bouncer === 'blocked';
  if (!hard && !securityHold) return undefined;
  const label = t(view(securityHold ? 'blockedByBouncer' : 'blockedButton'));
  return {
    id: 'blocked',
    icon: 'lock',
    color: 'var(--dd-danger)',
    label,
    detail: hard?.message ?? label,
  };
}

export function getTopologyIndicators(
  container: Container,
  policy: TopologyPolicy,
  t: TranslateFn,
): TopologyIndicator[] {
  const state = policy.state(container);
  const indicators: (TopologyIndicator | undefined)[] = [
    state.snoozed
      ? {
          id: 'snoozed',
          icon: 'pause',
          color: 'var(--dd-info)',
          label: t(view('ariaSnoozedUpdates')),
          detail: policy.tooltip(container, 'snoozed'),
        }
      : undefined,
    state.skipped
      ? {
          id: 'skipped',
          icon: 'skip-forward',
          color: 'var(--dd-warning)',
          label: t(view('ariaSkippedUpdates')),
          detail: policy.tooltip(container, 'skipped'),
        }
      : undefined,
    state.maturityBlocked
      ? {
          id: 'waiting',
          icon: 'clock',
          color: 'var(--dd-primary)',
          label: t(view('ariaMaturityBlocked')),
          detail: policy.tooltip(container, 'maturity'),
        }
      : undefined,
    blockedIndicator(container, t),
    container.tagPinGated
      ? {
          id: 'pinned',
          icon: 'pin',
          color: 'var(--dd-text-muted)',
          label: t(view('ariaPinnedTag')),
          detail: t(view('pinnedTagTooltip')),
        }
      : undefined,
  ];
  return indicators.filter((indicator) => indicator !== undefined);
}
