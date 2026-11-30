/**
 * Portwing enrollment code management REST API.
 *
 * Mounted at /api/v1/portwing/enrollment-codes AFTER requireAuthentication and
 * requireSameOriginForMutations, next to the agent key registry in portwing.ts.
 * An admin mints a single-use code here; the agent presents it on its first
 * Edge hello (portwing-enrollment.ts) and registers a key it generated.
 *
 * Gating matches the key registry: session-only, so an API key cannot reach it
 * whatever its scopes, and a session that signed in with a recovery code cannot
 * mint (an enrolled key outlives a factor reset). Every route carries the same
 * `admin` role floor as the key registry in portwing.ts.
 *
 * The plaintext code is returned once, by POST, with `Cache-Control: no-store`.
 * No later read can reproduce it: only a digest is stored.
 */
import express, { type Request, type Response } from 'express';
import {
  EnrollmentCodeLimitError,
  EnrollmentCodeValidationError,
  listEnrollmentCodes,
  mintEnrollmentCode,
  revokeEnrollmentCode,
} from '../store/agent-enrollment-codes.js';
import type { AuthRequest } from './auth-types.js';
import { sendErrorResponse } from './error-response.js';
import { sanitizeApiError } from './helpers.js';
import {
  auditExpiredEnrollmentCodes,
  recordEnrollmentCodeCreatedAuditEvent,
  recordEnrollmentCodeRevokedAuditEvent,
} from './portwing-enrollment.js';
import { refuseRecoveryAssuranceSession } from './recovery-assurance.js';
import { SESSION_ONLY, scoped } from './route-scopes.js';

const CODE_ID_PATTERN = /^[0-9a-f]{12}$/;

const router = express.Router();

function getActor(req: Request): string {
  return `user:${(req as AuthRequest).principal?.username ?? 'unknown'}`;
}

function getRequestBody(req: Request): Record<string, unknown> {
  const body = req.body;
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

/**
 * GET /portwing/enrollment-codes
 * Every code, newest first, with a derived status. Never includes a secret.
 */
router.get(
  '/',
  scoped(
    SESSION_ONLY,
    (_req: Request, res: Response) => {
      auditExpiredEnrollmentCodes();
      res.json(listEnrollmentCodes());
    },
    { role: 'admin' },
  ),
);

/**
 * POST /portwing/enrollment-codes
 * Body: { label: string, expiresInHours?: number } (default 24, at most 168)
 * Returns 201 with the record plus the plaintext `code`, shown this once.
 */
router.post(
  '/',
  scoped(
    SESSION_ONLY,
    (req: Request, res: Response) => {
      if (refuseRecoveryAssuranceSession(req, res, 'mint enrollment codes')) {
        return;
      }
      const { label, expiresInHours } = getRequestBody(req);
      const createdBy = getActor(req);

      let minted: ReturnType<typeof mintEnrollmentCode>;
      try {
        minted = mintEnrollmentCode({
          label: label as string,
          ttlHours: expiresInHours as number | undefined,
          createdBy,
        });
      } catch (error: unknown) {
        if (error instanceof EnrollmentCodeValidationError) {
          sendErrorResponse(res, 400, error.message);
          return;
        }
        if (error instanceof EnrollmentCodeLimitError) {
          sendErrorResponse(res, 409, error.message);
          return;
        }
        sendErrorResponse(res, 500, sanitizeApiError(error));
        return;
      }

      recordEnrollmentCodeCreatedAuditEvent(minted.record, createdBy);
      res.set('Cache-Control', 'no-store');
      res.status(201).json({ ...minted.record, code: minted.code });
    },
    { role: 'admin' },
  ),
);

/**
 * DELETE /portwing/enrollment-codes/:codeId
 * Revoke an unspent code. 204, 404 for an unknown id, 409 when the code was
 * already used or revoked.
 */
router.delete(
  '/:codeId',
  scoped(
    SESSION_ONLY,
    (req: Request, res: Response) => {
      const { codeId } = req.params as { codeId: string };
      if (!CODE_ID_PATTERN.test(codeId)) {
        sendErrorResponse(res, 400, 'Invalid codeId format');
        return;
      }
      const revokedBy = getActor(req);
      const result = revokeEnrollmentCode(codeId, revokedBy);
      if (result.status === 'not-found') {
        sendErrorResponse(res, 404, `Enrollment code ${codeId} not found`);
        return;
      }
      if (result.status === 'not-revocable') {
        sendErrorResponse(res, 409, `Enrollment code ${codeId} was already used or revoked`);
        return;
      }
      recordEnrollmentCodeRevokedAuditEvent(result.record, revokedBy);
      res.status(204).send();
    },
    { role: 'admin' },
  ),
);

/**
 * Init the enrollment code router.
 */
export function init(): express.Router {
  return router;
}
