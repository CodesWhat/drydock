import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { API_ERROR_CODES } from '../../api/error-codes.js';
import { sendErrorResponse } from '../../api/error-response.js';
import { getServerConfiguration } from '../../configuration/index.js';
import { getEntries } from '../../log/buffer.js';
import { toDisplayLogEntry } from '../../log/display-timestamp.js';
import logger from '../../log/index.js';
import { sanitizeLogParam } from '../../log/sanitize.js';
import { getState } from '../../registry/index.js';
import { hashToken } from '../../util/crypto.js';
import { listenOrExit, listenWithErrors } from '../../util/listen.js';
import { parseLogQueryInteger } from '../../util/parse.js';
import * as containerApi from './container.js';
import * as eventApi from './event.js';
import * as operationApi from './operation.js';
import * as triggerApi from './trigger.js';
import * as watcherApi from './watcher.js';
import { refreshWatcherInventory } from './watcher-inventory.js';

const log = logger.child({ component: 'agent-server' });
const ALLOWED_LOG_LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
const SAFE_LOG_COMPONENT_PATTERN = /^[a-zA-Z0-9._-]+$/;

let cachedSecret: string | undefined;

function getErrorMessageValue(error: unknown): unknown {
  if (!error || typeof error !== 'object') {
    return undefined;
  }

  return (error as { message?: unknown }).message;
}

function stringifyErrorMessage(message: unknown): string {
  try {
    return `${message as string}`;
  } catch {
    return String(message);
  }
}

function getValidatedLogLevel(level: unknown): string | undefined | null {
  if (level == null) {
    return undefined;
  }
  if (typeof level !== 'string') {
    return null;
  }
  const normalizedLevel = level.toLowerCase();
  if (!ALLOWED_LOG_LEVELS.has(normalizedLevel)) {
    return null;
  }
  return normalizedLevel;
}

function getValidatedLogComponent(component: unknown): string | undefined | null {
  if (component == null) {
    return undefined;
  }
  if (typeof component !== 'string') {
    return null;
  }
  if (!SAFE_LOG_COMPONENT_PATTERN.test(component)) {
    return null;
  }
  return component;
}

/**
 * True when the request carries the agent secret and it matches. The compare
 * runs on fixed-length hashes with timingSafeEqual.
 */
function hasValidAgentSecret(req: Request): boolean {
  const requestSecretHeader = req.headers['x-dd-agent-secret'];
  const requestSecret = typeof requestSecretHeader === 'string' ? requestSecretHeader : undefined;
  if (!cachedSecret || !requestSecret) {
    return false;
  }
  const requestSecretHash = hashToken(requestSecret);
  const cachedSecretHash = hashToken(cachedSecret);
  return timingSafeEqual(requestSecretHash, cachedSecretHash);
}

/**
 * Authenticate Middleware.
 */
export function authenticate(req: Request, res: Response, next: NextFunction) {
  if (!hasValidAgentSecret(req)) {
    log.warn(`Unauthorized access attempt from ${req.ip}`);
    return res.status(401).send();
  }
  next();
}

/**
 * Init Agent Server.
 */
export async function init() {
  cachedSecret = undefined;
  const agentSecret = process.env.DD_AGENT_SECRET;
  const agentSecretFile = process.env.DD_AGENT_SECRET_FILE;

  if (agentSecret) {
    cachedSecret = agentSecret;
  } else if (agentSecretFile) {
    try {
      cachedSecret = fs.readFileSync(agentSecretFile, 'utf-8').trim();
    } catch (e: unknown) {
      const errorMessage = getErrorMessageValue(e);
      log.error(`Error reading secret file: ${sanitizeLogParam(errorMessage)}`);
      throw new Error(`Error reading secret file: ${stringifyErrorMessage(errorMessage)}`);
    }
  }

  if (!cachedSecret) {
    log.error('Agent mode requires DD_AGENT_SECRET or DD_AGENT_SECRET_FILE to be defined.');
    throw new Error('Agent mode requires DD_AGENT_SECRET or DD_AGENT_SECRET_FILE');
  }

  const configuration = getServerConfiguration();
  const app = express();
  app.disable('x-powered-by');

  if (configuration.cors.enabled) {
    app.use(
      cors({
        origin: configuration.cors.origin,
        methods: configuration.cors.methods,
      }),
    );
  }

  // Init Event Listeners
  eventApi.initEvents();

  // Rate limiters. The first is registered before auth so unauthenticated floods
  // are throttled at the gate, but it only charges (and only ever refuses)
  // requests whose x-dd-agent-secret fails the timing-safe compare. A request
  // carrying the correct secret is skipped, so failed attempts from one address
  // (or from a shared proxy address) cannot lock the controller out of its own
  // agent. windowMs=60_000/max=300 permits ~5 failures/s sustained per address.
  // The SSE endpoint (/api/events) opens a single long-lived connection per controller
  // session; it only hits the limiter once on the initial GET that establishes the
  // stream — subsequent server-push writes are not HTTP requests and do not count.
  const agentFailureLimiter = rateLimit({
    windowMs: 60_000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req: Request) => hasValidAgentSecret(req),
  });

  // Generous overall cap for authenticated callers, registered after authenticate.
  // Well above normal agent↔controller polling cadence; it only bounds a runaway
  // client that holds the secret.
  const agentOverallLimiter = rateLimit({
    windowMs: 60_000,
    max: 6000,
    standardHeaders: true,
    legacyHeaders: false,
  });

  // Health endpoint (unauthenticated, before auth middleware).
  // Returns 503 when zero watchers are registered (e.g. Docker socket unreachable
  // at startup, TLS misconfiguration) so that orchestrators do not route traffic
  // to an agent that watches nothing.  Mirrors the main API's health gate pattern.
  app.get('/health', (_req, res) => {
    if (Object.keys(getState().watcher).length === 0) {
      res.status(503).json({
        status: 'unhealthy',
        code: API_ERROR_CODES.SERVICE_UNAVAILABLE,
        reason: 'no watchers registered',
      });
      return;
    }
    res.status(200).json({ uptime: process.uptime() });
  });

  // Rate limiter applied to every route registered after this point (the authenticated
  // routes). /health is registered above and intentionally stays unthrottled for probes.
  app.use(agentFailureLimiter);

  // Auth Middleware
  app.use(authenticate);
  app.use(agentOverallLimiter);

  // Parse after the limiters so a malformed body still spends the overall budget.
  app.use(express.json({ limit: '256kb' }));

  // Routes
  app.get('/api/log/entries', (req: Request, res: Response) => {
    const level = getValidatedLogLevel(req.query.level);
    if (level === null) {
      sendErrorResponse(res, 400, 'Invalid level query parameter');
      return;
    }

    const component = getValidatedLogComponent(req.query.component);
    if (component === null) {
      sendErrorResponse(res, 400, 'Invalid component query parameter');
      return;
    }

    const tail = parseLogQueryInteger(req.query.tail);
    if (tail === null) {
      sendErrorResponse(res, 400, 'Invalid tail query parameter');
      return;
    }

    const since = parseLogQueryInteger(req.query.since);
    if (since === null) {
      sendErrorResponse(res, 400, 'Invalid since query parameter');
      return;
    }

    res
      .status(200)
      .json(getEntries({ level, component, tail, since }).map((entry) => toDisplayLogEntry(entry)));
  });
  app.get('/api/containers', containerApi.getContainers);
  app.get('/api/containers/:id/logs', containerApi.getContainerLogs);
  app.get('/api/containers/:id/env', containerApi.getContainerEnv);
  app.delete('/api/containers/:id', containerApi.deleteContainer);
  app.get('/api/watchers', watcherApi.getWatchers);
  app.get('/api/watchers/:type/:name', watcherApi.getWatcher);
  app.get('/api/triggers', triggerApi.getTriggers);
  app.get('/api/operations/:id', operationApi.getOperation);
  app.get('/api/events', (req: Request, res: Response) => {
    if (!eventApi.subscribeEvents(req, res)) {
      sendErrorResponse(res, 429, 'Too many SSE connections');
    }
  });
  app.post('/api/triggers/:type/:name', triggerApi.runTrigger);
  app.post('/api/triggers/:type/:name/batch', triggerApi.runTriggerBatch);
  app.post('/api/watchers/:type/:name', watcherApi.watchWatcher);
  app.post('/api/watchers/:type/:name/inventory', refreshWatcherInventory);
  app.post('/api/watchers/:type/:name/container/:id', watcherApi.watchContainer);

  // Start Server
  if (configuration.tls.enabled) {
    const options = {
      key: fs.readFileSync(configuration.tls.key),
      cert: fs.readFileSync(configuration.tls.cert),
    };
    const server = https.createServer(options, app);
    await listenOrExit(
      { log, label: 'Agent Server', port: configuration.port, protocol: 'HTTPS' },
      (done) => listenWithErrors(server, configuration.port, done),
    ).listening;
  } else {
    await listenOrExit(
      { log, label: 'Agent Server', port: configuration.port, protocol: 'HTTP' },
      (done) => app.listen(configuration.port, done),
    ).listening;
  }
}
