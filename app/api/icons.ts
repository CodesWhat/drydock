import axios from 'axios';
import express, { type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getServerConfiguration } from '../configuration/index.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import * as settingsStore from '../store/settings.js';
import { getErrorMessage } from '../util/error.js';
import { sendErrorResponse, sendRateLimitResponse } from './error-response.js';
import { sanitizeApiError } from './helpers.js';
import { fetchAndCacheIconOnce } from './icons/fetch.js';
import { normalizeSlug, providers } from './icons/providers.js';
import {
  sendCachedIcon,
  sendMissingIconResponse,
  shouldServeImageFallback,
} from './icons/response.js';
import { ICON_PROXY_ROUTE_PATH } from './icons/route.js';
import {
  getIconProxyRateLimitMax,
  getIconProxyRateLimitWindowMs,
  MISSING_UPSTREAM_STATUS_CODES,
} from './icons/settings.js';
import {
  clearIconCache,
  findBundledIconPath,
  getIconCachePath,
  isCachedIconUsable,
} from './icons/storage.js';
import { iconRequestSchema } from './icons/validation.js';
import {
  createAuthenticatedRouteRateLimitKeyGenerator,
  isIdentityAwareRateLimitKeyingEnabled,
} from './rate-limit-key.js';
import { scoped } from './route-scopes.js';

const router = express.Router();
const log = logger.child({ component: 'icons' });

/**
 * Get icon from cache, bundled assets, or jsDelivr.
 */
async function getIcon(req: Request, res: Response) {
  const iconRequest = iconRequestSchema.validate(req.params || {}, { stripUnknown: true });
  if (iconRequest.error) {
    sendErrorResponse(res, 400, sanitizeApiError(iconRequest.error));
    return;
  }

  const provider = iconRequest.value.provider;
  const providerConfig = providers[provider];
  const slug = normalizeSlug(iconRequest.value.slug, providerConfig.extension);
  const cachePath = getIconCachePath(provider, slug, providerConfig.extension);

  if (await isCachedIconUsable(cachePath)) {
    sendCachedIcon(res, cachePath, providerConfig.contentType);
    return;
  }

  const bundledIconPath = await findBundledIconPath(provider, slug, providerConfig.extension);
  if (bundledIconPath) {
    sendCachedIcon(res, bundledIconPath, providerConfig.contentType);
    return;
  }

  if (settingsStore.isInternetlessModeEnabled()) {
    await sendMissingIconResponse({
      req,
      res,
      errorMessage: `Icon ${provider}/${slug} is not cached`,
    });
    return;
  }

  try {
    await fetchAndCacheIconOnce({
      provider,
      slug,
      cachePath,
    });
    sendCachedIcon(res, cachePath, providerConfig.contentType);
  } catch (e) {
    const statusCode = axios.isAxiosError(e) ? e.response?.status : undefined;
    if (statusCode && MISSING_UPSTREAM_STATUS_CODES.has(statusCode)) {
      await sendMissingIconResponse({
        req,
        res,
        errorMessage: `Icon ${provider}/${slug} was not found`,
      });
      return;
    }
    const errorMessage = getErrorMessage(e);
    log.warn(
      `Unable to fetch icon provider=${sanitizeLogParam(provider)} slug=${sanitizeLogParam(slug)} (${sanitizeLogParam(errorMessage)})`,
    );
    if (shouldServeImageFallback(req)) {
      await sendMissingIconResponse({
        req,
        res,
        errorMessage: `Unable to fetch icon ${provider}/${slug}`,
      });
      return;
    }
    sendErrorResponse(res, 502, `Unable to fetch icon ${provider}/${slug}`);
  }
}

/**
 * Clear icon cache.
 * Removes all cached icons from disk.
 */
async function clearCache(_req: Request, res: Response) {
  try {
    const cleared = await clearIconCache();
    log.info(`Cleared ${cleared} cached icons`);
    res.status(200).json({ cleared });
  } catch (e) {
    const errorMessage = getErrorMessage(e);
    log.warn(`Failed to clear icon cache: ${sanitizeLogParam(errorMessage)}`);
    sendErrorResponse(res, 500, 'Failed to clear icon cache');
  }
}

/**
 * Init router.
 * @returns {*}
 */
export function init() {
  const serverConfiguration = getServerConfiguration() as Record<string, unknown>;
  const identityAwareRateLimitKeyGenerator = createAuthenticatedRouteRateLimitKeyGenerator(
    isIdentityAwareRateLimitKeyingEnabled(serverConfiguration),
  );

  const iconProxyRateLimiter = rateLimit({
    windowMs: getIconProxyRateLimitWindowMs(),
    max: getIconProxyRateLimitMax(),
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    handler: sendRateLimitResponse,
    ...(identityAwareRateLimitKeyGenerator
      ? { keyGenerator: identityAwareRateLimitKeyGenerator }
      : {}),
  });
  router.get(ICON_PROXY_ROUTE_PATH, iconProxyRateLimiter, scoped('read', getIcon));
  router.delete('/cache', scoped('admin', clearCache));
  return router;
}
