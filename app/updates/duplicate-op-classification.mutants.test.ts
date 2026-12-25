import { describe, expect, test, vi } from 'vitest';

const mockGetRecentSuccess = vi.hoisted(() => vi.fn());

vi.mock('../store/update-operation.js', () => ({
  getRecentTerminalSucceededOperationByContainerIdentity: mockGetRecentSuccess,
  hasOtherActiveOperationByContainerIdentity: vi.fn(() => false),
}));

import {
  classifyDuplicateOpTerminalStatus,
  isActiveUpdateConflictError,
} from './duplicate-op-classification.js';

describe('duplicate operation classification', () => {
  test('looks back fifteen minutes for a recent success by default', () => {
    classifyDuplicateOpTerminalStatus({ statusCode: 404 }, 'identity');

    expect(mockGetRecentSuccess).toHaveBeenCalledWith('identity', 900_000);
  });

  test('treats a 409 with a null body as not an active-update conflict', () => {
    expect(isActiveUpdateConflictError({ response: { status: 409, data: null } })).toBe(false);
  });
});
