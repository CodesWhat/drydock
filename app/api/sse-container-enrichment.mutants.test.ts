const { mockGetActiveOperationByContainerId, mockGetActiveOperationByContainerIdentity } =
  vi.hoisted(() => ({
    mockGetActiveOperationByContainerId: vi.fn(),
    mockGetActiveOperationByContainerIdentity: vi.fn(),
  }));

vi.mock('../registry/index.js', () => ({
  getState: vi.fn(() => ({ trigger: {}, watcher: {} })),
}));
vi.mock('../agent/manager.js', () => ({ getAgent: vi.fn() }));
vi.mock('../store/settings.js', () => ({ getUpdateMode: vi.fn(() => 'auto') }));
vi.mock('../store/update-operation.js', () => ({
  getActiveOperationByContainerId: mockGetActiveOperationByContainerId,
  getActiveOperationByContainerIdentity: mockGetActiveOperationByContainerIdentity,
}));

import type { Container } from '../model/container.js';
import { buildEligibilityContext } from './sse-container-enrichment.js';

const container = { id: 'c1', name: 'web', identityKey: 'docker::web' } as unknown as Container;

describe('buildEligibilityContext active operation', () => {
  beforeEach(() => {
    mockGetActiveOperationByContainerId.mockReset();
    mockGetActiveOperationByContainerIdentity.mockReset();
  });

  test('reports no operation when both lookups return null', () => {
    mockGetActiveOperationByContainerId.mockReturnValue(null);
    mockGetActiveOperationByContainerIdentity.mockReturnValue(null);

    const context = buildEligibilityContext(container);

    expect(context.getActiveOperation(container)).toBeUndefined();
  });

  test('falls back to the identity lookup and keeps only queued or in-progress operations', () => {
    mockGetActiveOperationByContainerId.mockReturnValue(undefined);
    mockGetActiveOperationByContainerIdentity.mockReturnValue({
      id: 'op-1',
      status: 'queued',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const context = buildEligibilityContext(container);

    expect(context.getActiveOperation(container)).toStrictEqual({
      id: 'op-1',
      status: 'queued',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    mockGetActiveOperationByContainerIdentity.mockReturnValue({ id: 'op-2', status: 'succeeded' });
    expect(context.getActiveOperation(container)).toBeUndefined();
  });
});
