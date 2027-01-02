import { pipeline } from 'node:stream/promises';
import express, { type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import nocache from 'nocache';
import { getServerConfiguration } from '../configuration/index.js';
import logger from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import * as registry from '../registry/index.js';
import { getErrorMessage } from '../util/error.js';
import {
  getMaxDownloadBytes,
  getMaxUploadBytes,
  listVolumeFiles,
  openVolumeDownload,
  uploadVolumeFile,
  type VolumeDownload,
} from '../volumes/browser.js';
import { VolumeBrowserError } from '../volumes/errors.js';
import { assertControllerOnDaemon, type HelperDockerApi } from '../volumes/helper.js';
import { normalizeVolumePath } from '../volumes/path.js';
import { assertUploadFilename } from '../volumes/tar.js';
import { recordAuditEvent } from './audit-events.js';
import { sendErrorResponse, sendRateLimitResponse } from './error-response.js';
import {
  createAuthenticatedRouteRateLimitKeyGenerator,
  isIdentityAwareRateLimitKeyingEnabled,
} from './rate-limit-key.js';
import { scoped } from './route-scopes.js';

const log = logger.child({ component: 'volumes' });

const VOLUME_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/;
const DOWNLOAD_FORMATS = ['tar', 'raw'];

interface LocalHost {
  name: string;
  dockerApi: HelperDockerApi;
}

interface DockerWatcherEntry {
  id: string;
  name: string;
  agent?: string;
  /** Connected over TCP or SSH (`host`), so the daemon may not be the one Drydock runs on. */
  remote: boolean;
  dockerApi?: unknown;
}

function badRequest(message: string, reason: string): VolumeBrowserError {
  return new VolumeBrowserError(400, message, reason);
}

function singleQueryValue(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw badRequest(`${field} must be given at most once`, 'invalid-query');
  }
  return value;
}

function readVolumeName(value: unknown): string {
  if (typeof value !== 'string' || !VOLUME_NAME_PATTERN.test(value)) {
    throw badRequest('The volume name is not valid', 'invalid-volume-name');
  }
  return value;
}

function listDockerWatchers(): DockerWatcherEntry[] {
  const watchers = registry.getState().watcher as unknown as Record<
    string,
    Record<string, unknown>
  >;
  return Object.entries(watchers)
    .filter(([, watcher]) => watcher.type === 'docker')
    .map(([id, watcher]) => ({
      id,
      name: String(watcher.name),
      remote: Boolean((watcher.configuration as { host?: unknown } | undefined)?.host),
      ...(typeof watcher.agent === 'string' && watcher.agent !== ''
        ? { agent: watcher.agent }
        : {}),
      dockerApi: watcher.dockerApi,
    }));
}

/**
 * The Docker client of the watcher to browse through. Only watchers that run
 * in this process qualify: an agent hosts its watchers remotely and this
 * slice has no way to reach into them, so an agent-hosted watcher answers 501.
 * A watcher connected over TCP or SSH (a remote host, or a socket proxy) is
 * only accepted once its daemon proves it holds Drydock's own container: the
 * helper runs Drydock's image as root with a volume mounted, so it must never
 * be started on a daemon whose workloads could pose as Drydock.
 * @param requested - `?watcher=`: a watcher name or its registry id
 */
async function resolveLocalHost(requested: string | undefined): Promise<LocalHost> {
  const docker = listDockerWatchers();
  const locals = docker.filter((watcher) => !watcher.agent);
  const agentHosted = docker.filter((watcher) => watcher.agent);
  const matches = (watcher: DockerWatcherEntry) =>
    watcher.id === requested || watcher.name === requested;

  if (requested === undefined && locals.length > 1) {
    const names = locals.map((watcher) => watcher.name).sort();
    throw badRequest(
      `Several local Docker watchers are registered; pass ?watcher= with one of: ${names.join(', ')}`,
      'watcher-required',
    );
  }
  const chosen = requested === undefined ? locals[0] : locals.find(matches);
  if (!chosen) {
    const hostedByAgent =
      requested === undefined ? agentHosted.length > 0 : agentHosted.some(matches);
    throw hostedByAgent
      ? new VolumeBrowserError(
          501,
          'Volume browsing is not supported for agent-hosted watchers yet',
          'agent-watcher-unsupported',
        )
      : new VolumeBrowserError(404, 'Docker watcher not found', 'watcher-not-found');
  }
  if (typeof chosen.dockerApi !== 'object' || chosen.dockerApi === null) {
    throw new VolumeBrowserError(
      501,
      'The watcher has no Docker connection yet',
      'watcher-not-ready',
    );
  }
  const dockerApi = chosen.dockerApi as HelperDockerApi;
  if (chosen.remote) {
    await assertControllerOnDaemon(dockerApi);
  }
  return { name: chosen.name, dockerApi };
}

function respondWithError(res: Response, error: unknown): void {
  if (error instanceof VolumeBrowserError) {
    sendErrorResponse(res, error.status, {
      message: error.message,
      details: { reason: error.reason },
    });
    return;
  }
  log.warn(`Volume browser request failed (${sanitizeLogParam(getErrorMessage(error))})`);
  sendErrorResponse(res, 500, 'Volume browser request failed');
}

function encodeHeaderValue(value: string): string {
  return [...Buffer.from(value, 'utf8')]
    .map((byte) => {
      const character = String.fromCharCode(byte);
      return /[A-Za-z0-9!#$&+.^_`|~-]/.test(character)
        ? character
        : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    })
    .join('');
}

/**
 * An attachment header that cannot be broken out of: the plain `filename` is
 * printable ASCII with quotes, backslashes, percent signs and slashes
 * replaced, and the real name travels percent-encoded in `filename*`.
 * @param filename - the name of a file inside the volume, which is untrusted
 */
function buildContentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\%/]/g, '_');
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeHeaderValue(filename)}`;
}

async function listFiles(req: Request, res: Response): Promise<void> {
  try {
    const volume = readVolumeName(req.params.name);
    const volumePath = normalizeVolumePath(req.query.path);
    const host = await resolveLocalHost(
      singleQueryValue(req.query.watcher, 'watcher') || undefined,
    );

    const listing = await listVolumeFiles(host.dockerApi, volume, volumePath);

    // Audited before the response goes out so a failed write becomes the 500
    // below instead of an unrecorded listing. Path only, never contents.
    recordAuditEvent({
      action: 'volume-browse',
      containerName: volume,
      status: 'success',
      details: `Listed ${JSON.stringify(listing.path)} on watcher ${host.name}`,
    });
    res.status(200).json({ volume, watcher: host.name, ...listing });
  } catch (error) {
    respondWithError(res, error);
  }
}

async function downloadFiles(req: Request, res: Response): Promise<void> {
  let download: VolumeDownload | undefined;
  let streaming = false;
  try {
    const volume = readVolumeName(req.params.name);
    const volumePath = normalizeVolumePath(req.query.path);
    const format = singleQueryValue(req.query.format, 'format') ?? 'tar';
    if (!DOWNLOAD_FORMATS.includes(format)) {
      throw badRequest('format must be "tar" or "raw"', 'invalid-query');
    }
    const host = await resolveLocalHost(
      singleQueryValue(req.query.watcher, 'watcher') || undefined,
    );

    download = await openVolumeDownload(host.dockerApi, volume, volumePath, {
      raw: format === 'raw',
      maxBytes: getMaxDownloadBytes(),
    });

    recordAuditEvent({
      action: 'volume-download',
      containerName: volume,
      status: 'info',
      details: `Downloading ${JSON.stringify(volumePath.relative)} as ${format} from watcher ${host.name}`,
    });

    res.status(200);
    res.setHeader('Content-Type', download.contentType);
    res.setHeader('Content-Disposition', buildContentDisposition(download.filename));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (download.contentLength !== undefined) {
      res.setHeader('Content-Length', String(download.contentLength));
    }
    streaming = true;
    await pipeline([download.stream, ...download.transforms, res], {
      signal: download.lease.signal,
    });
  } catch (error) {
    if (streaming) {
      // The status line and headers are on the wire, so the only honest answer
      // to a size cap, a timeout or a dropped client is to cut the connection.
      log.debug(`Volume download ended early (${sanitizeLogParam(getErrorMessage(error))})`);
      res.destroy();
    } else {
      respondWithError(res, error);
    }
  } finally {
    download?.stream.destroy();
    await download?.lease.release();
  }
}

function readOverwrite(value: unknown): boolean {
  const text = singleQueryValue(value, 'overwrite');
  if (text !== undefined && text !== 'true' && text !== 'false') {
    throw badRequest('overwrite must be "true" or "false"', 'invalid-query');
  }
  return text === 'true';
}

function readContentType(req: Request): void {
  const mediaType = String(req.headers['content-type'] ?? '')
    .split(';')[0]
    ?.trim()
    .toLowerCase();
  if (mediaType !== 'application/octet-stream') {
    throw new VolumeBrowserError(
      415,
      'Content-Type must be application/octet-stream',
      'unsupported-media-type',
    );
  }
}

/** The body size from Content-Length; the tar entry needs it before the first byte is sent. */
function readContentLength(req: Request): number {
  const header = req.headers['content-length'];
  if (header === undefined) {
    throw new VolumeBrowserError(
      411,
      'Content-Length is required: the upload is streamed and its size must be known up front',
      'length-required',
    );
  }
  if (!/^\d{1,15}$/.test(header)) {
    throw badRequest('Content-Length is not valid', 'invalid-content-length');
  }
  return Number(header);
}

async function uploadFile(req: Request, res: Response): Promise<void> {
  try {
    const volume = readVolumeName(req.params.name);
    const volumePath = normalizeVolumePath(req.query.path);
    assertUploadFilename(volumePath.name);
    const overwrite = readOverwrite(req.query.overwrite);
    readContentType(req);
    const size = readContentLength(req);
    const maxBytes = getMaxUploadBytes();
    if (size > maxBytes) {
      throw new VolumeBrowserError(
        413,
        `The file is larger than the ${maxBytes} byte upload limit`,
        'too-large',
      );
    }
    const host = await resolveLocalHost(
      singleQueryValue(req.query.watcher, 'watcher') || undefined,
    );

    const { replaced, inUse } = await uploadVolumeFile(host.dockerApi, volume, volumePath, req, {
      overwrite,
      size,
    });

    // Audited before the response goes out so a failed write becomes the 500
    // below. Path and size only, never contents.
    recordAuditEvent({
      action: 'volume-upload',
      containerName: volume,
      status: 'success',
      details: `Uploaded ${JSON.stringify(volumePath.relative)} (${size} bytes) to watcher ${host.name}, overwrite ${overwrite}, ${replaced ? 'replaced an existing file' : 'new file'}`,
    });
    res.status(replaced ? 200 : 201).json({
      volume,
      watcher: host.name,
      path: volumePath.relative,
      size,
      overwrite,
      replaced,
      inUse,
    });
  } catch (error) {
    // Most failures answer before the body is read, so close the connection
    // rather than have the server read and drop what may be gigabytes.
    res.setHeader('Connection', 'close');
    respondWithError(res, error);
  }
}

/**
 * Init Router. Every route is admin-only: a volume holds whatever the
 * containers wrote, which is often credentials and database files.
 */
export function init() {
  const serverConfiguration = getServerConfiguration() as Record<string, unknown>;
  const identityAwareRateLimitKeyGenerator = createAuthenticatedRouteRateLimitKeyGenerator(
    isIdentityAwareRateLimitKeyingEnabled(serverConfiguration),
  );
  const identityAwareRateLimitOptions = identityAwareRateLimitKeyGenerator
    ? { keyGenerator: identityAwareRateLimitKeyGenerator }
    : {};
  const limiter = (max: number) =>
    rateLimit({
      windowMs: 60_000,
      max,
      standardHeaders: true,
      legacyHeaders: false,
      validate: { xForwardedForHeader: false },
      handler: sendRateLimitResponse,
      message: `Volume browser rate limit exceeded. Max ${max} per 60 seconds.`,
      ...identityAwareRateLimitOptions,
    });

  const router = express.Router();
  router.use(nocache());
  router.get('/:name/files', limiter(60), scoped('admin', listFiles));
  router.get('/:name/download', limiter(10), scoped('admin', downloadFiles));
  router.put('/:name/files', limiter(10), scoped('admin', uploadFile));
  return router;
}
