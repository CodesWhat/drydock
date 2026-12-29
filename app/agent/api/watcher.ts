import type { Request, Response } from 'express';
import pLimit from 'p-limit';
import { mapComponentsToList, mapComponentToItem } from '../../api/component.js';
import { sendErrorResponse } from '../../api/error-response.js';
import logger from '../../log/index.js';
import { sanitizeLogParam } from '../../log/sanitize.js';
import type { Container, ContainerReport } from '../../model/container.js';
import * as registry from '../../registry/index.js';
import * as storeContainer from '../../store/container.js';
import { triggerManualWatch } from '../../watchers/manual-watch.js';
import { getRetainedContainers, isScanPartial } from '../../watchers/watch-outcome.js';

const log = logger.child({ component: 'agent-api-watcher' });
const INTERNAL_SERVER_ERROR_MESSAGE = 'Internal server error';

interface ErrorWithMessage {
  message: string;
}

function hasStringMessage(value: unknown): value is ErrorWithMessage {
  if (typeof value !== 'object' || value === null || !('message' in value)) {
    return false;
  }
  const candidate = value as { message?: unknown };
  return typeof candidate.message === 'string';
}

function normalizeErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (hasStringMessage(error)) {
    return error.message;
  }
  return String(error);
}

/**
 * The controller prunes what a watch response leaves out, so records this agent holds but did not
 * check go back as `superseded`: kept in the prune list, never ingested. After a scan that did not
 * see everything that is every record, which also covers controllers that ignore the header.
 */
function getUncheckedReports(
  reports: ContainerReport[],
  watcherName: string,
  isShort: boolean,
): ContainerReport[] {
  const kept = isShort
    ? storeContainer.getContainers({ watcher: watcherName })
    : getRetainedContainers(reports);
  const reported = new Set(reports.map((report) => report.container.id));
  return kept
    .filter((container) => !reported.has(container.id))
    .map((container) => ({ container, changed: false, superseded: true }));
}

/**
 * Whether the primary and every update candidate already carries release evidence. The
 * controller counts releases for a candidate picked in the primary's place, so a report whose
 * primary has evidence but whose candidates don't still needs the collecting re-watch, which
 * enriches the primary and every candidate from the same tag list.
 */
function hasReleaseMaturityEvidence(container: Container): boolean {
  return (
    container.result?.releaseMaturity !== undefined &&
    Object.values(container.result.updateCandidates ?? {}).every(
      (candidate) => candidate.releaseMaturity !== undefined,
    )
  );
}

/**
 * Get Watchers.
 */
export function getWatchers(req: Request, res: Response) {
  const localWatchers = registry.getState().watcher;
  const items = mapComponentsToList(localWatchers);
  res.json(items);
}

/**
 * Get a specific watcher.
 */
export function getWatcher(req: Request, res: Response) {
  const type = req.params.type as string;
  const name = req.params.name as string;
  const watcherId = `${type.toLowerCase()}.${name.toLowerCase()}`;
  const watcher = registry.getState().watcher[watcherId];

  if (!watcher) {
    sendErrorResponse(res, 404, `Watcher ${name} not found`);
    return;
  }

  res.status(200).json(mapComponentToItem(watcherId, watcher, 'watcher'));
}

/**
 * Watch a specific watcher.
 */
export async function watchWatcher(req: Request, res: Response) {
  const type = req.params.type as string;
  const name = req.params.name as string;
  const watcherId = `${type.toLowerCase()}.${name.toLowerCase()}`;
  const watcher = registry.getState().watcher[watcherId];

  if (!watcher) {
    sendErrorResponse(res, 404, `Watcher ${name} not found`);
    return;
  }

  try {
    // DR-60: route through the same single-flight cron-scan orchestration the
    // watcher's own schedule uses, rather than calling watch() directly, so a
    // controller poll landing mid-scan coalesces into that scan's follow-up
    // instead of running a second, independent handleContainerReports pass.
    // The response body stays a bare ContainerReport[] (the wire contract
    // AgentClient.watch() depends on, and a controller may be a different
    // version than this agent); coalescing is surfaced as a header instead
    // so an older or newer AgentClient on either side of that skew keeps
    // working unchanged.
    const { reports, coalesced, incomplete } = await triggerManualWatch(watcher, 'agent-poll');
    const requested = new Set(
      Array.isArray(req.body?.collectReleaseMaturityFor) ? req.body.collectReleaseMaturityFor : [],
    );
    const limit = pLimit(10);
    const enrichedReports = await Promise.all(
      reports.map((report) => {
        const container = report.container;
        if (
          report.superseded ||
          !requested.has(container.id) ||
          hasReleaseMaturityEvidence(container)
        ) {
          return report;
        }
        return limit(async () => {
          const completedReport = structuredClone(report);
          try {
            return await watcher.watchContainer(container, {
              collectReleaseMaturity: true,
              emitBatchEvent: false,
            });
          } catch (error: unknown) {
            log.error(
              `Error collecting release maturity for ${sanitizeLogParam(container.id)}: ${sanitizeLogParam(normalizeErrorMessage(error))}`,
            );
            return completedReport;
          }
        });
      }),
    );
    res.set('X-Drydock-Watch-Coalesced', String(coalesced));
    const isShort = incomplete === true || isScanPartial(reports);
    if (isShort) {
      res.set('X-Drydock-Watch-Incomplete', 'true');
    }
    res.json([...enrichedReports, ...getUncheckedReports(reports, watcher.name, isShort)]);
  } catch (error: unknown) {
    const message = normalizeErrorMessage(error);
    log.error(`Error watching watcher ${sanitizeLogParam(name)}: ${sanitizeLogParam(message)}`);
    sendErrorResponse(res, 500, INTERNAL_SERVER_ERROR_MESSAGE);
  }
}

/**
 * Watch a specific container.
 */
export async function watchContainer(req: Request, res: Response) {
  const type = req.params.type as string;
  const name = req.params.name as string;
  const id = req.params.id as string;
  const watcherId = `${type.toLowerCase()}.${name.toLowerCase()}`;
  const watcher = registry.getState().watcher[watcherId];

  if (!watcher) {
    sendErrorResponse(res, 404, `Watcher ${name} not found`);
    return;
  }

  const container = storeContainer.getContainer(id);
  if (!container) {
    sendErrorResponse(res, 404, `Container ${id} not found in agent store`);
    return;
  }

  try {
    const result =
      req.body?.collectReleaseMaturity === true
        ? await watcher.watchContainer(container, { collectReleaseMaturity: true })
        : await watcher.watchContainer(container);
    res.json(result);
  } catch (error: unknown) {
    const message = normalizeErrorMessage(error);
    log.error(`Error watching container ${sanitizeLogParam(id)}: ${sanitizeLogParam(message)}`);
    sendErrorResponse(res, 500, INTERNAL_SERVER_ERROR_MESSAGE);
  }
}
