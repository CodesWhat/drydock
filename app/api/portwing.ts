/**
 * Portwing pubkey management REST API.
 *
 * Mounted at /api/v1/portwing (and compatibility aliases) AFTER requireAuthentication
 * + requireSameOriginForMutations in api.ts. Operators use these routes to
 * manage which Ed25519 public keys are authorized for edge agent connections.
 */
import express, { type Request, type Response } from 'express';
import { sanitizeLogParam } from '../log/sanitize.js';
import * as agentKeys from '../store/agent-keys.js';
import { refuseAnonymousEnrollment } from './anonymous-enrollment.js';
import { recordAuditEvent } from './audit-events.js';
import { sendErrorResponse } from './error-response.js';
import { sanitizeApiError } from './helpers.js';
import { disconnectByKeyId } from './portwing-ws.js';
import { refuseRecoveryAssuranceSession } from './recovery-assurance.js';
import { SESSION_ONLY, scoped } from './route-scopes.js';

// Key IDs are hex(SHA-256(raw32Bytes)[:8]) → exactly 16 lowercase hex chars.
const KEY_ID_PATTERN = /^[0-9a-f]{16}$/;

const router = express.Router();

/**
 * GET /portwing/keys
 * List all keys (active + revoked).
 */
router.get(
  '/keys',
  scoped(
    SESSION_ONLY,
    (_req: Request, res: Response) => {
      const keys = agentKeys.listKeys();
      res.json(keys);
    },
    { role: 'admin' },
  ),
);

/**
 * POST /portwing/keys
 * Add a new authorized key.
 * Body: { pubkeyBase64: string, label: string }
 * Returns 201 { keyId, label, createdAt }
 */
router.post(
  '/keys',
  scoped(
    SESSION_ONLY,
    (req: Request, res: Response) => {
      // An agent key keeps working after anonymous access is switched off, and
      // after a factor reset, so neither an anonymous caller nor a session that
      // signed in with a recovery code can register one.
      if (
        refuseAnonymousEnrollment(req, res, 'register agent keys') ||
        refuseRecoveryAssuranceSession(req, res, 'register agent keys')
      ) {
        return;
      }

      const { pubkeyBase64, label } = req.body as { pubkeyBase64?: unknown; label?: unknown };

      if (typeof pubkeyBase64 !== 'string' || !pubkeyBase64) {
        sendErrorResponse(res, 400, 'pubkeyBase64 must be a non-empty string');
        return;
      }

      if (typeof label !== 'string' || !label) {
        sendErrorResponse(res, 400, 'label must be a non-empty string');
        return;
      }

      let pubkeyBuffer: Buffer;
      try {
        pubkeyBuffer = Buffer.from(pubkeyBase64, 'base64');
        // Verify it actually decoded (empty base64 or non-base64)
        if (pubkeyBuffer.length === 0) {
          sendErrorResponse(res, 400, 'pubkeyBase64 does not decode to any bytes');
          return;
        }
        /* v8 ignore start */
      } catch {
        sendErrorResponse(res, 400, 'pubkeyBase64 is not valid base64');
        return;
      }
      /* v8 ignore stop */

      if (pubkeyBuffer.length !== 32) {
        sendErrorResponse(
          res,
          400,
          `Ed25519 public key must be exactly 32 bytes; got ${pubkeyBuffer.length}`,
        );
        return;
      }

      let record: agentKeys.AgentKeyRecord;
      try {
        record = agentKeys.addKey(pubkeyBuffer, label);
      } catch (error: unknown) {
        if (error instanceof agentKeys.AgentKeyConflictError) {
          sendErrorResponse(res, 409, error.message);
          return;
        }
        sendErrorResponse(res, 500, sanitizeApiError(error));
        return;
      }

      recordAuditEvent({
        action: 'agent-key-changed',
        status: 'success',
        containerName: 'agents',
        details: `added key=${record.keyId}; label=${sanitizeLogParam(record.label)}`,
      });
      res.status(201).json({
        keyId: record.keyId,
        label: record.label,
        createdAt: record.createdAt,
      });
    },
    { role: 'admin' },
  ),
);

/**
 * DELETE /portwing/keys/:keyId
 * Revoke a key. Returns 204 on success, 404 if not found.
 */
router.delete(
  '/keys/:keyId',
  scoped(
    SESSION_ONLY,
    (req: Request, res: Response) => {
      const { keyId } = req.params as { keyId: string };
      if (!KEY_ID_PATTERN.test(keyId)) {
        sendErrorResponse(res, 400, 'Invalid keyId format');
        return;
      }
      const revoked = agentKeys.revokeKey(keyId);
      if (!revoked) {
        sendErrorResponse(res, 404, `Key ${keyId} not found`);
        return;
      }
      disconnectByKeyId(keyId);
      recordAuditEvent({
        action: 'agent-key-changed',
        status: 'success',
        containerName: 'agents',
        details: `revoked key=${keyId}`,
      });
      res.status(204).send();
    },
    { role: 'admin' },
  ),
);

/**
 * Init the Portwing router.
 */
export function init(): express.Router {
  return router;
}
