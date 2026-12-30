/**
 * The live view of one build: what is already kept, then what happens next, from
 * the build's single sequence counter so a reconnect loses and repeats nothing.
 */
import type { Request, Response } from 'express';
import type { BuildManager } from '../image-builds/manager.js';
import { ACTIVE_STATUSES, type JournalEvent, LIMITS } from '../image-builds/types.js';
import logger from '../log/index.js';
import * as store from '../store/image-build.js';
import { getSession } from '../store/session.js';
import { getErrorMessage } from '../util/error.js';
import { sendErrorResponse } from './error-response.js';
import { resolveHumanRole } from './principal-role.js';
import { SESSION_USER_KEY, validateSessionUser } from './session-principal.js';
import { trackSessionStream } from './session-streams.js';

const log = logger.child({ component: 'image-builds' });

export const RECHECK_INTERVAL_MS = 10_000;
/** How much live output one slow viewer may leave unread. */
export const MAX_PENDING_BYTES = 256 * 1024;

const viewers = new Map<string, number>();
let viewerCount = 0;

/** Is this session still signed in, and still an admin? */
function isLiveAdminSession(sessionId: string): boolean {
  try {
    const row = getSession(sessionId);
    if (row === undefined || row.expiresAt <= Date.now()) {
      return false;
    }
    const validation = validateSessionUser(JSON.parse(row.data)?.[SESSION_USER_KEY]?.user);
    if (validation.status !== 'valid') {
      return false;
    }
    const { username, identity } = validation.user;
    return resolveHumanRole({ kind: 'session', username, identity }) === 'admin';
  } catch (error: unknown) {
    log.warn(`Unable to re-check a build stream's session (${getErrorMessage(error)})`);
    return false;
  }
}

function frame(event: string, data: string, id?: number): string {
  return `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${data}\n\n`;
}

function readCursor(req: Request): number | undefined {
  const value = req.headers['last-event-id'] ?? req.query.cursor;
  if (value === undefined || value === '') {
    return undefined;
  }
  // Anything unreadable counts as a cursor nobody issued.
  return typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : -1;
}

/** The finished state a status event announces, if it announces one. */
function finished(data: string) {
  const { kind, id, status } = JSON.parse(data);
  return ACTIVE_STATUSES.includes(status) ? undefined : { kind, id, status };
}

class Viewer {
  private queue: { chunk: string; live: number }[] = [];

  private liveBytes = 0;

  private blocked = false;

  private ending = false;

  private done = false;

  private readonly cleanups: (() => void)[] = [];

  constructor(private readonly res: Response) {
    const onDrain = () => {
      this.blocked = false;
      this.pump();
    };
    res.on('drain', onDrain);
    res.on('close', () => this.dispose());
    res.on('error', () => this.dispose());
    this.onDispose(() => res.off('drain', onDrain));
  }

  onDispose(cleanup: () => void): void {
    this.cleanups.push(cleanup);
  }

  send(chunk: string, live = false): void {
    if (this.done || this.ending) {
      return;
    }
    const bytes = live ? Buffer.byteLength(chunk) : 0;
    this.queue.push({ chunk, live: bytes });
    this.liveBytes += bytes;
    if (this.liveBytes > MAX_PENDING_BYTES) {
      // The reconnect replays from the last event that did arrive.
      this.queue = [{ chunk: frame('gap', '{}'), live: 0 }];
      this.liveBytes = 0;
      this.ending = true;
    }
    this.pump();
  }

  /** Close once everything queued has gone out. */
  end(): void {
    this.ending = true;
    this.pump();
  }

  /** Close now and drop whatever has not been sent. */
  revoke(): void {
    this.dispose();
    this.res.destroy();
  }

  private pump(): void {
    while (!this.done && !this.blocked && this.queue.length > 0) {
      const { chunk, live } = this.queue.shift() as { chunk: string; live: number };
      this.liveBytes -= live;
      this.blocked = !this.res.write(chunk);
    }
    if (!this.done && this.ending && this.queue.length === 0) {
      this.dispose();
      this.res.end();
    }
  }

  private dispose(): void {
    if (this.done) {
      return;
    }
    this.done = true;
    this.queue = [];
    for (const cleanup of this.cleanups) {
      cleanup();
    }
  }
}

function eventFrame(event: JournalEvent): string {
  const data =
    event.kind === 'log' ? JSON.stringify(store.eventToLogLine(event)) : (event.data as string);
  return frame(event.kind, data, event.seq);
}

export function streamBuildLog(
  req: Request,
  res: Response,
  manager: BuildManager,
  buildId: string,
): void {
  const sessionId = req.sessionID as string;
  const build = store.getBuild(buildId);
  if (!build) {
    sendErrorResponse(res, 404, 'Build not found');
    return;
  }
  if (!isLiveAdminSession(sessionId)) {
    sendErrorResponse(res, 403, 'Image builds need a signed-in admin session');
    return;
  }
  const open = viewers.get(sessionId) ?? 0;
  if (open >= LIMITS.viewersPerSession || viewerCount >= LIMITS.viewersTotal) {
    sendErrorResponse(res, 429, 'Too many build logs are open');
    return;
  }
  viewers.set(sessionId, open + 1);
  viewerCount += 1;

  const viewer = openViewer(res, sessionId);

  // No await from here to the subscription, so nothing falls between them.
  const journal = manager.journal(buildId);
  const oldest = Math.max(build.trimmedSeq, journal?.trimmedSeq ?? 0);
  const latest = journal?.cursor ?? build.lastSeq;
  let cursor = readCursor(req);
  if (cursor !== undefined && (cursor < oldest || cursor > latest)) {
    viewer.send(frame('reset', JSON.stringify({ oldestSeq: oldest + 1, cursor: latest })));
    cursor = undefined;
  }
  const after = cursor ?? 0;
  for (const event of [
    ...store.listEvents(buildId, after),
    ...(journal?.pendingAfter(after) ?? []),
  ]) {
    viewer.send(eventFrame(event));
  }

  const finish = (operation: object) => {
    viewer.send(frame('end', JSON.stringify(operation)));
    viewer.end();
  };
  if (!journal) {
    const push = store.listPushes(buildId).at(-1);
    finish(
      push
        ? { kind: 'push', id: push.id, status: push.status }
        : { kind: 'build', id: buildId, status: build.status },
    );
    return;
  }
  viewer.onDispose(
    journal.subscribe(
      (event) => {
        viewer.send(eventFrame(event), true);
        const operation = event.kind === 'status' && finished(event.data as string);
        if (operation) {
          finish(operation);
        }
      },
      () => viewer.end(),
    ),
  );
}

function openViewer(res: Response, sessionId: string): Viewer {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const viewer = new Viewer(res);
  viewer.onDispose(() => {
    viewerCount -= 1;
    const left = (viewers.get(sessionId) as number) - 1;
    if (left === 0) {
      viewers.delete(sessionId);
    } else {
      viewers.set(sessionId, left);
    }
  });
  viewer.onDispose(trackSessionStream(sessionId, () => viewer.revoke()));
  const timer = setInterval(() => {
    if (isLiveAdminSession(sessionId)) {
      viewer.send(frame('dd:heartbeat', '{}'), true);
    } else {
      viewer.revoke();
    }
  }, RECHECK_INTERVAL_MS);
  viewer.onDispose(() => clearInterval(timer));

  return viewer;
}
