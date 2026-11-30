/**
 * The refusal an anonymous principal gets from the routes that create a
 * credential able to outlive anonymous access.
 *
 * Anonymous access is opt-in and carries no identity. An API key or an agent
 * key is a separate credential that keeps working after the operator turns
 * anonymous access off and requires sign-in, so whoever could reach the
 * dashboard while it was open could leave a standing way back in. Minting one
 * needs an identified issuer, which also gives the key a real `createdBy`.
 * Listing and revoking stay open so an operator can review and clear what is
 * already there.
 */
import type { Response } from 'express';
import { sendErrorResponse } from './error-response.js';
import type { PrincipalCarrier } from './principal.js';

/**
 * Answer 403 when the request comes from anonymous access. Call it before
 * anything in the request is read: the refusal is about who is asking.
 * @param action what the caller tried to do, completing "… cannot <action>."
 * @returns true when the request was refused and has been answered
 */
export function refuseAnonymousEnrollment(
  req: PrincipalCarrier,
  res: Response,
  action: string,
): boolean {
  if (req.principal?.kind !== 'anonymous') {
    return false;
  }
  sendErrorResponse(res, 403, {
    message: `Anonymous access cannot ${action}. Sign in as a named user and try again.`,
    details: { reason: 'anonymous-enrollment' },
  });
  return true;
}
