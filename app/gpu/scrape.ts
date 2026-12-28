/**
 * One scrape of one GPU exporter. The exporter is chosen by the admin but what it
 * sends is untrusted: the response is bounded in time and size, redirects are not
 * followed (so credentials stay with the configured origin), and a failure is
 * described from a fixed list, never from the error that carried the request.
 */
import fs from 'node:fs';
import https from 'node:https';
import axios from 'axios';
import { withOutboundProxyFor } from '../registries/proxy.js';
import { resolveConfiguredPath } from '../runtime/paths.js';
import { type GpuReading, isGpuMetricName, readGpus } from './adapters.js';
import type { GpuSourceConfiguration } from './config.js';
import { ExpositionLimitError, parseExposition } from './exposition.js';

const GPU_SCRAPE_TIMEOUT_MS = 5_000;
export const GPU_SCRAPE_MAX_BYTES = 5 * 1024 * 1024;

const FAILURES = {
  timeout: 'The exporter did not answer in time. Check the host and its load.',
  refused: 'Connection refused. Check that the exporter is running and the port is right.',
  dns: 'Host name not found. Check the host in the URL.',
  unreachable: 'The connection failed. Check the network between Drydock and the exporter.',
  tls: 'The TLS certificate was not accepted. Check the certificate and the CAFILE setting.',
  unauthorized: 'The exporter refused the credentials.',
  redirect: 'The exporter answered with a redirect, which is not followed. Check the URL.',
  'http-status': 'The exporter answered with an error. Check the URL path.',
  'too-large': 'The response is over the size limit. Check that the URL is a GPU exporter.',
  'no-gpu-metrics': 'The response has no GPU metrics. Check that the URL is a GPU exporter.',
  failed: 'The request failed. Check the URL and the proxy settings.',
} as const;

export type GpuScrapeErrorCode = keyof typeof FAILURES;

export class GpuScrapeError extends Error {
  readonly code: GpuScrapeErrorCode;

  constructor(code: GpuScrapeErrorCode, status?: number) {
    super(status === undefined ? FAILURES[code] : `${FAILURES[code]} (HTTP ${status})`);
    this.name = 'GpuScrapeError';
    this.code = code;
  }
}

const NETWORK_CODES: Record<string, GpuScrapeErrorCode> = {
  ECONNABORTED: 'timeout',
  ETIMEDOUT: 'timeout',
  ERR_CANCELED: 'timeout',
  ECONNREFUSED: 'refused',
  ENOTFOUND: 'dns',
  EAI_AGAIN: 'dns',
  ECONNRESET: 'unreachable',
  EHOSTUNREACH: 'unreachable',
  ENETUNREACH: 'unreachable',
};

function statusFailure(status: number): GpuScrapeError {
  if (status === 401 || status === 403) {
    return new GpuScrapeError('unauthorized', status);
  }
  return new GpuScrapeError(status >= 300 && status < 400 ? 'redirect' : 'http-status', status);
}

export function describeScrapeFailure(error: unknown): GpuScrapeError {
  if (error instanceof GpuScrapeError) {
    return error;
  }
  if (error instanceof ExpositionLimitError) {
    return new GpuScrapeError('too-large');
  }
  const { code, message, response } = (error ?? {}) as {
    code?: unknown;
    message?: unknown;
    response?: { status?: unknown };
  };
  if (typeof response?.status === 'number' && response.status >= 300) {
    return statusFailure(response.status);
  }
  const name = typeof code === 'string' ? code : '';
  if (NETWORK_CODES[name]) {
    return new GpuScrapeError(NETWORK_CODES[name]);
  }
  if (/CERT|SELF_SIGNED|UNABLE_TO_|^ERR_TLS/.test(name)) {
    return new GpuScrapeError('tls');
  }
  // axios names its size cap only in the message.
  return new GpuScrapeError(String(message).includes('maxContentLength') ? 'too-large' : 'failed');
}

function buildHttpsAgent(source: GpuSourceConfiguration): https.Agent | undefined {
  if (!source.cafile) {
    return undefined;
  }
  const label = `DD_GPU_${source.name.toUpperCase()}_CAFILE`;
  try {
    return new https.Agent({
      ca: fs.readFileSync(resolveConfiguredPath(source.cafile, { label })),
    });
  } catch {
    throw new Error(`${label} could not be read`);
  }
}

function buildAuthentication(source: GpuSourceConfiguration) {
  const headers: Record<string, string> = {
    Accept: 'text/plain;version=0.0.4, application/openmetrics-text;q=0.9',
  };
  if (source.bearer) {
    headers.Authorization = `Bearer ${source.bearer}`;
  }
  return {
    headers,
    ...(source.user && source.password
      ? { auth: { username: source.user, password: source.password } }
      : {}),
  };
}

/** A metric family can still be declared when there are no devices to sample. */
function declaresGpuMetrics(text: string): boolean {
  const declaration = /^#[ \t]+(?:HELP|TYPE)[ \t]+([^ \t\r\n]+)/gm;
  for (const match of text.matchAll(declaration)) {
    if (isGpuMetricName(match[1])) return true;
  }
  return false;
}

function isExporterExposition(text: string, contentType: unknown): boolean {
  if (typeof contentType !== 'string') return false;
  const prometheus =
    contentType.startsWith('text/plain;') || contentType.startsWith('application/openmetrics-text');
  if (!prometheus) return false;
  const body = text.trim();
  const empty = body === '' || body === '# EOF';
  return empty || parseExposition(text).length > 0;
}

/**
 * @throws Error at creation when the CA file cannot be read
 * @returns the scrape, which rejects only with `GpuScrapeError`
 */
export function createGpuScraper(
  source: GpuSourceConfiguration,
  { timeoutMs = GPU_SCRAPE_TIMEOUT_MS }: { timeoutMs?: number } = {},
): () => Promise<GpuReading[]> {
  const httpsAgent = buildHttpsAgent(source);
  const authentication = buildAuthentication(source);
  let identified = false;
  return async () => {
    try {
      const response = await axios.get<string>(
        source.url,
        withOutboundProxyFor(source.url, {
          ...authentication,
          ...(httpsAgent ? { httpsAgent } : {}),
          // `timeout` only watches an idle socket; the signal bounds a slow body too.
          timeout: timeoutMs,
          signal: AbortSignal.timeout(timeoutMs),
          responseType: 'text',
          transformResponse: (data: unknown) => data,
          maxContentLength: GPU_SCRAPE_MAX_BYTES,
          maxRedirects: 0,
        }),
      );
      const text = String(response.data);
      const samples = parseExposition(text, isGpuMetricName);
      if (samples.length > 0 || declaresGpuMetrics(text)) {
        identified = true;
        return readGpus(samples);
      }
      if (identified && isExporterExposition(text, response.headers['content-type'])) {
        return [];
      }
      throw new GpuScrapeError('no-gpu-metrics');
    } catch (error: unknown) {
      throw describeScrapeFailure(error);
    }
  };
}
