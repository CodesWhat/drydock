import path from 'node:path';
import type { Request, Response } from 'express';
import { API_ERROR_CODES } from '../error-codes.js';
import { providers } from './providers.js';
import {
  CACHE_CONTROL_HEADER,
  FALLBACK_CACHE_CONTROL_HEADER,
  FALLBACK_ICON,
  FALLBACK_IMAGE_PROVIDER,
  FALLBACK_IMAGE_SLUG,
} from './settings.js';
import { findBundledIconPath } from './storage.js';

const SVG_CONTENT_SECURITY_POLICY =
  "sandbox; script-src 'none'; object-src 'none'; base-uri 'none'";

function sendCachedIcon(res: Response, iconPath: string, contentType: string) {
  res.set('Cache-Control', CACHE_CONTROL_HEADER);
  res.set('X-Content-Type-Options', 'nosniff');
  if (contentType.toLowerCase() === 'image/svg+xml') {
    res.set('Content-Security-Policy', SVG_CONTENT_SECURITY_POLICY);
  }
  res.type(contentType);
  res.sendFile(path.basename(iconPath), { root: path.dirname(iconPath) });
}

function shouldServeImageFallback(req: Request): boolean {
  const fetchDestination = req?.headers?.['sec-fetch-dest'];
  const fetchDestinationValue = Array.isArray(fetchDestination)
    ? fetchDestination.join(',')
    : fetchDestination;
  if (
    typeof fetchDestinationValue === 'string' &&
    fetchDestinationValue.toLowerCase() === 'image'
  ) {
    return true;
  }

  const acceptHeader = req?.headers?.accept;
  const acceptHeaderValue = Array.isArray(acceptHeader) ? acceptHeader.join(',') : acceptHeader;
  return (
    typeof acceptHeaderValue === 'string' && acceptHeaderValue.toLowerCase().includes('image/')
  );
}

async function sendMissingIconResponse({
  req,
  res,
  errorMessage,
}: {
  req: Request;
  res: Response;
  errorMessage: string;
}) {
  if (shouldServeImageFallback(req)) {
    const fallbackPath = await findBundledIconPath(
      FALLBACK_IMAGE_PROVIDER,
      FALLBACK_IMAGE_SLUG,
      providers[FALLBACK_IMAGE_PROVIDER].extension,
    );
    if (fallbackPath) {
      res.set('Cache-Control', FALLBACK_CACHE_CONTROL_HEADER);
      res.type(providers[FALLBACK_IMAGE_PROVIDER].contentType);
      res.sendFile(path.basename(fallbackPath), { root: path.dirname(fallbackPath) });
      return;
    }
  }

  res.status(404).json({
    error: errorMessage,
    code: API_ERROR_CODES.NOT_FOUND,
    fallbackIcon: FALLBACK_ICON,
  });
}

export { sendCachedIcon, sendMissingIconResponse, shouldServeImageFallback };
