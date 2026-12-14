import express from 'express';
import nocache from 'nocache';
import { getCurlHealthcheckOverrideCompatibility } from '../compatibility/curl-healthcheck.js';
import { getServerConfiguration, getWebhookConfiguration } from '../configuration/index.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import { getLegacyInputSummary } from '../prometheus/compatibility.js';
import { getScannerAssetManager, getSecurityRuntimeStatus } from '../security/runtime.js';
import { getErrorMessage } from '../util/error.js';
import { sendErrorResponse } from './error-response.js';
import { scoped } from './route-scopes.js';

const router = express.Router();
const log = logger.child({ component: 'server' });

// Read-scoped clients can call GET /api/v1/server, so the response is built from
// this allowlist instead of the internal configuration object. A field added to
// the server schema stays private until it is listed here on purpose.
const PUBLIC_SERVER_SETTING_KEYS = [
  'enabled',
  'port',
  'cors',
  'compression',
  'ui',
  'feature',
  'cookie',
  'trustproxy',
  'session',
  'ratelimit',
] as const;

function pickPublicServerSettings(serverConfig: Record<string, any>) {
  const settings: Record<string, unknown> = {};
  for (const key of PUBLIC_SERVER_SETTING_KEYS) {
    if (serverConfig[key] !== undefined) {
      settings[key] = serverConfig[key];
    }
  }
  const { tls, metrics } = serverConfig;
  if (tls !== undefined) {
    // Key and cert are filesystem paths or PEM material: never returned.
    settings.tls =
      tls && typeof tls === 'object'
        ? (({ key, cert, ...safeTlsConfig }) => safeTlsConfig)(tls)
        : tls;
  }
  if (metrics !== undefined) {
    // The dedicated scrape bearer is reusable at /metrics, so only report that one is set.
    settings.metrics = {
      auth: metrics?.auth,
      tokenConfigured: typeof metrics?.token === 'string' && metrics.token.length > 0,
    };
  }
  return settings;
}

/**
 * Get store infos.
 * @param req
 * @param res
 */
async function getServer(req, res) {
  const serverConfig = getServerConfiguration();
  const webhookConfig = getWebhookConfiguration();
  const curlHealthcheckOverride = await getCurlHealthcheckOverrideCompatibility();

  res.status(200).json({
    configuration: {
      ...pickPublicServerSettings(serverConfig),
      webhook: {
        enabled: webhookConfig.enabled,
      },
    },
    compatibility: {
      legacyInputs: getLegacyInputSummary(),
      curlHealthcheckOverride,
    },
  });
}

async function getSecurityRuntime(req, res) {
  try {
    const runtimeStatus = await getSecurityRuntimeStatus();
    res.status(200).json(runtimeStatus);
  } catch (e: unknown) {
    log.warn(`Error loading security runtime status (${sanitizeLogParam(getErrorMessage(e))})`);
    sendErrorResponse(res, 500, 'Error loading security runtime status');
  }
}

async function manageSecurityAsset(req, res) {
  const provider = `${req.params?.provider || ''}`;
  const operation = `${req.params?.operation || ''}`;
  if (
    !['trivy', 'grype', 'syft', 'cosign'].includes(provider) ||
    !['pull', 'warm'].includes(operation)
  ) {
    sendErrorResponse(res, 400, 'Unsupported scanner asset operation');
    return;
  }
  try {
    const manager = getScannerAssetManager();
    const requestAuth = req.body && typeof req.body === 'object' ? req.body : {};
    const auth = Object.fromEntries(
      ['username', 'password']
        .filter((key) => typeof requestAuth[key] === 'string')
        .map((key) => [key, requestAuth[key]]),
    );
    const status =
      operation === 'pull'
        ? await manager.pull(
            provider as 'trivy' | 'grype' | 'syft' | 'cosign',
            Object.keys(auth).length > 0 ? auth : undefined,
          )
        : await manager.warm(provider as 'trivy' | 'grype' | 'syft' | 'cosign');
    res.status(200).json(status);
  } catch (error: unknown) {
    const details = sanitizeLogParam(getErrorMessage(error));
    log.warn(`Scanner asset ${operation} failed (${details})`);
    sendErrorResponse(res, 503, 'Scanner asset operation failed');
  }
}

/**
 * Init Router.
 * @returns {*}
 */
export function init() {
  router.use(nocache());
  router.get('/', scoped('read', getServer));
  router.get('/security/runtime', scoped('read', getSecurityRuntime));
  router.post('/security/assets/:provider/:operation', scoped('admin', manageSecurityAsset));
  return router;
}
