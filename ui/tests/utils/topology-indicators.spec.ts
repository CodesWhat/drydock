import type { Container } from '@/types/container';
import { getTopologyIndicators } from '@/utils/topology-indicators';

const t = (key: string) => key.split('.').at(-1)!;
const idle = {
  state: () => ({ snoozed: false, skipped: false, maturityBlocked: false }),
  tooltip: (_target: Container, kind: string) => `${kind} detail`,
};
const container = (overrides: Record<string, unknown> = {}) =>
  ({ id: 'a', name: 'web', newTag: '2', bouncer: 'safe', ...overrides }) as unknown as Container;
const ids = (...args: Parameters<typeof getTopologyIndicators>) =>
  getTopologyIndicators(...args).map((indicator) => indicator.id);

describe('getTopologyIndicators', () => {
  it('is empty for an update that can be applied', () => {
    expect(getTopologyIndicators(container(), idle, t)).toEqual([]);
  });

  it('carries the list policy states with their tooltips', () => {
    const policy = {
      ...idle,
      state: () => ({ snoozed: true, skipped: true, maturityBlocked: true }),
    };
    expect(
      getTopologyIndicators(container(), policy, t).map(({ id, label, detail }) => [
        id,
        label,
        detail,
      ]),
    ).toEqual([
      ['snoozed', 'ariaSnoozedUpdates', 'snoozed detail'],
      ['skipped', 'ariaSkippedUpdates', 'skipped detail'],
      ['waiting', 'ariaMaturityBlocked', 'maturity detail'],
    ]);
  });

  it('marks an update held by the security gate, only when there is an update', () => {
    expect(ids(container({ bouncer: 'blocked' }), idle, t)).toEqual(['blocked']);
    expect(ids(container({ bouncer: 'blocked', newTag: null }), idle, t)).toEqual([]);
  });

  it('marks a hard eligibility blocker with its own message', () => {
    const blocked = container({
      updateEligibility: {
        eligible: false,
        blockers: [{ reason: 'rollback-container', message: 'No rollback target' }],
      },
    });
    expect(getTopologyIndicators(blocked, idle, t)).toMatchObject([
      { id: 'blocked', label: 'blockedButton', detail: 'No rollback target' },
    ]);
  });

  it('does not call an update in progress blocked', () => {
    const running = container({
      updateEligibility: {
        eligible: false,
        blockers: [{ reason: 'active-operation', message: 'Updating' }],
      },
    });
    expect(ids(running, idle, t)).toEqual([]);
  });

  it('marks a tag the pin gate holds back', () => {
    expect(getTopologyIndicators(container({ tagPinGated: true }), idle, t)).toMatchObject([
      { id: 'pinned', icon: 'pin', label: 'ariaPinnedTag', detail: 'pinnedTagTooltip' },
    ]);
  });
});
