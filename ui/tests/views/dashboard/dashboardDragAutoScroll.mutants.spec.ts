import {
  computeDashboardDragScrollDelta,
  DASHBOARD_DRAG_EDGE_THRESHOLD_PX,
  DASHBOARD_DRAG_MAX_SCROLL_STEP_PX,
} from '@/views/dashboard/dashboardDragAutoScroll';

const rect = { top: 100, bottom: 1100 };

describe('computeDashboardDragScrollDelta mutants', () => {
  it('scrolls up in proportion to how deep the pointer is in the top edge zone', () => {
    const topEdge = rect.top + DASHBOARD_DRAG_EDGE_THRESHOLD_PX;

    expect(computeDashboardDragScrollDelta(topEdge - 6, rect)).toBe(-2);
    expect(computeDashboardDragScrollDelta(topEdge - 36, rect)).toBe(-12);
    expect(computeDashboardDragScrollDelta(topEdge, rect)).toBe(-1);
    expect(computeDashboardDragScrollDelta(topEdge - 500, rect)).toBe(
      -DASHBOARD_DRAG_MAX_SCROLL_STEP_PX,
    );
  });

  it('scrolls down in proportion to how deep the pointer is in the bottom edge zone', () => {
    const bottomEdge = rect.bottom - DASHBOARD_DRAG_EDGE_THRESHOLD_PX;

    expect(computeDashboardDragScrollDelta(bottomEdge + 6, rect)).toBe(2);
    expect(computeDashboardDragScrollDelta(bottomEdge + 36, rect)).toBe(12);
    expect(computeDashboardDragScrollDelta(bottomEdge, rect)).toBe(1);
    expect(computeDashboardDragScrollDelta(bottomEdge + 500, rect)).toBe(
      DASHBOARD_DRAG_MAX_SCROLL_STEP_PX,
    );
  });

  it('does not scroll in the middle of the viewport', () => {
    expect(computeDashboardDragScrollDelta(600, rect)).toBe(0);
  });
});
