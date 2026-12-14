import type { Request, Response } from 'express';
import {
  getWatcherImagesSnapshot,
  type ImageEditOutcome,
  writeWatcherImages,
} from '../configuration/file/editor-images.js';
import { refuseAnonymousEnrollment } from './anonymous-enrollment.js';
import { recordAuditEvent } from './audit-events.js';
import { sendErrorResponse } from './error-response.js';
import type { PrincipalCarrier } from './principal.js';
import { refuseRecoveryAssuranceSession } from './recovery-assurance.js';

/**
 * `GET` and `PATCH /api/v1/config/editor/watchers/:name/images`: read and edit the YAML image
 * list behind a `file` watcher. The routes are registered in `config.ts` with the same
 * limiters and scopes as the other config editors. The engine is
 * `configuration/file/editor-images.ts`.
 */

const NO_SUCH_WATCHER = 'No file watcher has that name';

function listOrNone(items: string[]): string {
  return items.length > 0 ? items.join(', ') : 'none';
}

/** The audit line: the action, the watcher and the image references, never an entry's labels. */
function describeEdit(watcher: string, outcome: Omit<ImageEditOutcome, 'status'>): string {
  return (
    `Image list edit for file watcher ${watcher}: saved=${outcome.saved}, applied=${outcome.applied}; ` +
    `added: ${listOrNone(outcome.added)}; ` +
    `changed: ${listOrNone(outcome.changed.map(({ from, to }) => `${from} -> ${to}`))}; ` +
    `removed: ${listOrNone(outcome.removed)}`
  );
}

export async function readWatcherImages(req: Request<{ name: string }>, res: Response) {
  try {
    const snapshot = await getWatcherImagesSnapshot(req.params.name);
    if (!snapshot) {
      sendErrorResponse(res, 404, NO_SUCH_WATCHER);
      return;
    }
    recordAuditEvent({
      action: 'config-read',
      containerName: 'diagnostics',
      status: 'info',
      details: `Read the image list of file watcher ${snapshot.watcher}`,
    });
    res.status(200).json(snapshot);
  } catch {
    sendErrorResponse(res, 500, 'Unable to read the image list');
  }
}

export async function patchWatcherImages(req: Request<{ name: string }>, res: Response) {
  if (
    refuseAnonymousEnrollment(req as PrincipalCarrier, res, 'change the configuration file') ||
    refuseRecoveryAssuranceSession(req as PrincipalCarrier, res, 'change the configuration file')
  ) {
    return;
  }
  try {
    const result = await writeWatcherImages(req.params.name, req.body);
    if (!result) {
      sendErrorResponse(res, 404, NO_SUCH_WATCHER);
      return;
    }
    const { status, ...outcome } = result;
    try {
      recordAuditEvent({
        action: 'config-written',
        containerName: 'diagnostics',
        status: outcome.applied ? 'info' : 'error',
        details: describeEdit(req.params.name, outcome),
      });
    } catch {
      outcome.errors.push({ message: 'The image list outcome could not be audited' });
    }
    res.status(status).json(outcome);
  } catch {
    sendErrorResponse(res, 500, 'Unable to save the image list');
  }
}
