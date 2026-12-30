/**
 * Image builds. Every route, reads and streams included, needs a signed-in admin
 * session: a build runs arbitrary commands on a Docker host and its log can show
 * anything those commands print.
 */
import express, { type Request, type Response } from 'express';
import nocache from 'nocache';
import { getServerConfiguration } from '../configuration/index.js';
import * as event from '../event/index.js';
import { BuildError, IMAGE_BUILDS_DISABLED_MESSAGE } from '../image-builds/errors.js';
import { BuildManager, type BuildSettings } from '../image-builds/manager.js';
import {
  BuildRequestError,
  readBuildRequest,
  readPushRequest,
  readRebuildRequest,
  readRecreateRequest,
  readTagRequest,
} from '../image-builds/request.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import * as registry from '../registry/index.js';
import { getErrorMessage } from '../util/error.js';
import { streamBuildLog } from './builds-stream.js';
import {
  areContainerActionsEnabled,
  CONTAINER_ACTIONS_DISABLED_MESSAGE,
} from './container-update-dispatch.js';
import { sendErrorResponse } from './error-response.js';
import { getPrincipal } from './principal.js';
import { SESSION_ONLY, scoped } from './route-scopes.js';
import { isJsonRequestBody } from './webhooks/distribution-content-type.js';

const log = logger.child({ component: 'image-builds' });

export const SESSION_REQUIRED_MESSAGE = 'Image builds need a signed-in admin session';

/** Side files and secrets need more room than the API's usual body. */
const BODY_LIMIT = '1mb';

function getSettings(): BuildSettings {
  const configuration = getServerConfiguration() as {
    feature: { imagebuilds?: boolean };
    imagebuilds: { timeout?: number; history?: number };
  };
  return {
    enabled: configuration.feature.imagebuilds === true,
    timeoutMinutes: configuration.imagebuilds.timeout ?? 60,
    history: configuration.imagebuilds.history ?? 100,
  };
}

function readEnabledBuildRequest<T>(body: unknown, read: (body: unknown) => T): T {
  if (!getSettings().enabled) {
    throw new BuildError(403, 'forbidden', IMAGE_BUILDS_DISABLED_MESSAGE);
  }
  return read(body);
}

let manager: BuildManager | undefined;
let forgetWatcherStop: (() => void) | undefined;

function getManager(): BuildManager {
  return manager as BuildManager;
}

function readPage(value: unknown, fallback: number, maximum: number): number {
  const parsed = typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : fallback;
  return Math.min(parsed, maximum);
}

function fail(res: Response, error: unknown, action: string): void {
  if (error instanceof BuildRequestError) {
    sendErrorResponse(res, 400, error.message);
    return;
  }
  if (error instanceof BuildError) {
    sendErrorResponse(res, error.status, {
      message: error.message,
      code: error.code,
      details: error.details,
    });
    return;
  }
  log.warn(`Unable to ${action} (${sanitizeLogParam(getErrorMessage(error))})`);
  sendErrorResponse(res, 500, `Unable to ${action}`);
}

type Handler = (req: Request, res: Response) => unknown;

/** Admin session only: no API key, Basic header, bearer token or anonymous access. */
function sessionOnly(action: string, handler: Handler) {
  return scoped(
    SESSION_ONLY,
    async (req: Request, res: Response) => {
      if (getPrincipal(req)?.kind !== 'session') {
        sendErrorResponse(res, 403, SESSION_REQUIRED_MESSAGE);
        return;
      }
      try {
        await handler(req, res);
      } catch (error: unknown) {
        fail(res, error, action);
      }
    },
    { role: 'admin' },
  );
}

const id = (req: Request) => req.params.id as string;
const actor = (req: Request) => getPrincipal(req)?.username as string;

export function init(): express.Router {
  manager?.dispose();
  forgetWatcherStop?.();
  manager = new BuildManager(() => registry.getState() as never, getSettings);
  manager.recover();
  forgetWatcherStop = event.registerWatcherStop((watcher) => {
    // Not awaited: a slow registry must not hold the watcher's scan.
    void getManager().checkBases(watcher);
  });

  const router = express.Router();
  router.use(nocache());
  router.use(express.json({ limit: BODY_LIMIT, type: isJsonRequestBody }));

  router.get(
    '/capabilities',
    sessionOnly('read build capabilities', async (_req, res) => {
      res.status(200).json(await getManager().capabilities());
    }),
  );
  router.get(
    '/',
    sessionOnly('list builds', (req, res) => {
      const limit = Math.max(1, readPage(req.query.limit, 50, 200));
      const offset = readPage(req.query.offset, 0, Number.MAX_SAFE_INTEGER);
      res.status(200).json(getManager().list(limit, offset));
    }),
  );
  router.post(
    '/',
    sessionOnly('start the build', async (req, res) => {
      const build = await getManager().start(
        readEnabledBuildRequest(req.body, readBuildRequest),
        actor(req),
      );
      res.status(202).json({ data: await getManager().view(build.id) });
    }),
  );
  router.get(
    '/:id',
    sessionOnly('read the build', async (req, res) => {
      res.status(200).json({ data: await getManager().view(id(req)) });
    }),
  );
  router.get(
    '/:id/log',
    sessionOnly('read the build log', (req, res) => {
      res.status(200).json(getManager().log(id(req)));
    }),
  );
  router.get(
    '/:id/log.txt',
    sessionOnly('download the build log', (req, res) => {
      const text = getManager().logText(id(req));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.attachment(`build-${id(req).replace(/[^a-z0-9-]/gi, '')}.log`);
      res.type('text/plain; charset=utf-8');
      res.status(200).send(text);
    }),
  );
  router.get(
    '/:id/log/stream',
    sessionOnly('stream the build log', (req, res) => {
      streamBuildLog(req, res, getManager(), id(req));
    }),
  );
  router.post(
    '/:id/cancel',
    sessionOnly('cancel the build', async (req, res) => {
      getManager().cancel(id(req));
      res.status(202).json({ data: await getManager().view(id(req)) });
    }),
  );
  router.post(
    '/:id/push',
    sessionOnly('push the image', async (req, res) => {
      const push = await getManager().push(
        id(req),
        readEnabledBuildRequest(req.body, readPushRequest),
        actor(req),
      );
      res.status(202).json({ data: push });
    }),
  );
  router.post(
    '/:id/tag',
    sessionOnly('tag the image', async (req, res) => {
      await getManager().tag(
        id(req),
        readEnabledBuildRequest(req.body, readTagRequest).replaceImageId,
      );
      res.status(200).json({ data: await getManager().view(id(req)) });
    }),
  );
  router.post(
    '/:id/rebuild',
    sessionOnly('rebuild the image', async (req, res) => {
      const build = await getManager().rebuild(
        id(req),
        readEnabledBuildRequest(req.body, readRebuildRequest),
        actor(req),
      );
      res.status(202).json({ data: await getManager().view(build.id) });
    }),
  );
  router.post(
    '/:id/recreate',
    sessionOnly('recreate the containers', async (req, res) => {
      if (!areContainerActionsEnabled()) {
        sendErrorResponse(res, 403, CONTAINER_ACTIONS_DISABLED_MESSAGE);
        return;
      }
      const outcomes = await getManager().recreate(
        id(req),
        readEnabledBuildRequest(req.body, readRecreateRequest),
        actor(req),
      );
      // Nothing was accepted, so there is nothing to follow: answer with the first reason.
      if (outcomes.every((outcome) => 'error' in outcome)) {
        sendErrorResponse(res, 409, (outcomes[0] as { error: string }).error);
        return;
      }
      res.status(202).json({ data: outcomes });
    }),
  );
  router.delete(
    '/:id',
    sessionOnly('remove the build', (req, res) => {
      getManager().remove(id(req));
      res.status(204).end();
    }),
  );

  return router;
}
