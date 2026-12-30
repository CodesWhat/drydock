import type { Request, Response } from 'express';
import express from 'express';
import nocache from 'nocache';
import { API_ERROR_CODES } from './error-codes.js';

/**
 * Healthcheck router.
 * @type {Router}
 */
const router = express.Router();

type AuthReadyFn = () => boolean;

let isAuthReady: AuthReadyFn = () => true;

/**
 * Set the auth readiness check.
 * Called by api/index.ts before auth.init() so that /health will not report
 * healthy until the authenticator chain holds something that can authenticate
 * a caller and login requests will be accepted.
 */
export function setAuthReadyFn(fn: AuthReadyFn): void {
  isAuthReady = fn;
}

/**
 * Reset auth ready function (for tests only).
 */
export function resetAuthReadyFnForTests(): void {
  isAuthReady = () => true;
}

function healthHandler(_req: Request, res: Response): void {
  if (!isAuthReady()) {
    res.status(503).json({
      status: 'starting',
      code: API_ERROR_CODES.SERVICE_UNAVAILABLE,
      reason: 'auth strategies not yet registered',
    });
    return;
  }
  res.status(200).json({ uptime: process.uptime() });
}

/**
 * Init Router.
 * @returns {*}
 */
export function init() {
  router.use(nocache());
  // CodeQL flags the readiness gate (503 when auth not ready) as authorization,
  // but this is a Docker/K8s liveness probe — rate-limiting it would break
  // healthchecks. False positive; suppress with reasoning.
  router.get('/', healthHandler); // lgtm[js/missing-rate-limiting]
  return router;
}
