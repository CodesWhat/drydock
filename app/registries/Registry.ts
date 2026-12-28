import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import axios, { type AxiosRequestConfig, type AxiosResponse, type Method } from 'axios';
import { getVersion } from '../configuration/index.js';
import type { ContainerImage } from '../model/container.js';
import { getSummaryTags } from '../prometheus/registry.js';
import Component, { type ComponentConfiguration } from '../registry/Component.js';
import { isImmutableDigest } from '../security/digest.js';
import { maskProxyUrl } from '../triggers/providers/ci-rebuild-shared.js';
import { getErrorMessage } from '../util/error.js';
import { LruCache } from '../util/lru-cache.js';
import { getRegistryRequestTimeoutMs, REGISTRY_MAX_RESPONSE_BYTES } from './configuration.js';
import { withRetry } from './http-retry.js';
import { buildImageReference } from './image-reference.js';
import { assertValidProxyUrl, withOutboundProxy } from './proxy.js';
import { fetchFromRegistryMirrors, getActiveRegistryMirrors } from './registry-mirrors.js';
import { assertTagListBody, TagListBodyError } from './tag-list-body.js';
import { acquireToken, getBucketForUrl } from './token-bucket.js';

type RegistryRequestOptions = AxiosRequestConfig;

/** The User-Agent Drydock identifies itself with on every registry request. */
export function getRegistryUserAgent(): string {
  return `Drydock/${getVersion()}`;
}

/** Add the Drydock User-Agent unless the request already names one. */
function withRegistryUserAgent(requestOptions: AxiosRequestConfig): AxiosRequestConfig {
  const headers = (requestOptions.headers || {}) as Record<string, unknown>;
  if (Object.keys(headers).some((name) => name.toLowerCase() === 'user-agent')) {
    return requestOptions;
  }
  return {
    ...requestOptions,
    headers: { ...headers, 'User-Agent': getRegistryUserAgent() } as AxiosRequestConfig['headers'],
  };
}

interface RegistryManifest {
  digest?: string;
  /**
   * Digest of the manifest list (image index) the platform manifest was picked from. A pull by
   * tag records this one locally, not the per-platform `digest`. Only set when the tag
   * resolved through a list and the registry returned a valid content digest for it.
   */
  indexDigest?: string;
  /**
   * Set when the platform manifest was reached through a manifest list but no verified list
   * digest could be recorded for it. Never set together with `indexDigest`.
   */
  indexUnverified?: true;
  /**
   * Set with `indexDigest` when the digest reported for the platform is not the entry the
   * verified list selects for it. The list digest is still what a pull records; the pair just
   * must not be used to bind a scan or an install.
   */
  platformBindingMismatch?: true;
  version?: number;
  created?: string;
  softwareVersion?: string;
}

/** The registry URL a pull credential is about to be sent to. */
interface RegistryPullTarget {
  registryUrl?: unknown;
}

export interface RegistryLookupOptions {
  usePollCycleCache?: boolean;
}

export interface RegistryTagsList {
  name: string;
  tags: string[];
}

interface ManifestEntry {
  digest: string;
  mediaType: string;
  platform?: {
    architecture: string;
    os: string;
    variant?: string;
  };
}

interface RegistryManifestResponse {
  schemaVersion: number;
  mediaType?: string;
  manifests?: ManifestEntry[];
  config?: {
    digest: string;
    mediaType: string;
  };
  history?: {
    v1Compatibility: string;
  }[];
}

interface RegistryManifestConfigResponse {
  created?: string;
  config?: { Labels?: Record<string, unknown> };
}

/** Media types representing a manifest list / OCI index (multi-platform). */
function isManifestList(mediaType: string | undefined): boolean {
  return (
    mediaType === 'application/vnd.docker.distribution.manifest.list.v2+json' ||
    mediaType === 'application/vnd.oci.image.index.v1+json'
  );
}

/** Media types representing a single-platform manifest. */
function isSingleManifest(mediaType: string | undefined): boolean {
  return (
    mediaType === 'application/vnd.docker.distribution.manifest.v2+json' ||
    mediaType === 'application/vnd.oci.image.manifest.v1+json'
  );
}

/** Media types representing a legacy / config-only image. */
function isLegacyImageConfig(mediaType: string | undefined): boolean {
  return (
    mediaType === 'application/vnd.docker.container.image.v1+json' ||
    mediaType === 'application/vnd.oci.image.config.v1+json'
  );
}

const MANIFEST_ACCEPT =
  'application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json';

/** Media type of a Content-Type header value, without parameters. */
function getContentTypeMediaType(headers: unknown): string | undefined {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }
  const key = Object.keys(headers).find((name) => name.toLowerCase() === 'content-type');
  if (!key) {
    return undefined;
  }
  const raw = (headers as Record<string, unknown>)[key];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.split(';')[0].trim().toLowerCase() : undefined;
}

/**
 * Some registries omit `mediaType` from the manifest body. Infer it from the response
 * Content-Type, then from the body shape (`manifests[]` is an index, `config` plus `layers`
 * is a single manifest). Approach adapted from WUD (MIT, Copyright (c) 2019 Manfred Martin).
 */
function inferManifestMediaType(
  body: RegistryManifestResponse,
  contentType: string | undefined,
): string | undefined {
  if (
    contentType &&
    (isManifestList(contentType) ||
      isSingleManifest(contentType) ||
      isLegacyImageConfig(contentType))
  ) {
    return contentType;
  }
  if (Array.isArray(body.manifests)) {
    return 'application/vnd.oci.image.index.v1+json';
  }
  if (body.config && Array.isArray((body as { layers?: unknown }).layers)) {
    const configMediaType: unknown = body.config.mediaType;
    return typeof configMediaType === 'string' &&
      configMediaType.startsWith('application/vnd.docker.')
      ? 'application/vnd.docker.distribution.manifest.v2+json'
      : 'application/vnd.oci.image.manifest.v1+json';
  }
  return undefined;
}

/**
 * Depth bound for following nested manifest indexes. Buildx with attestations
 * produces exactly one level of nesting; this leaves headroom without letting a
 * malformed or hostile registry response walk indefinitely.
 */
const MAX_MANIFEST_INDEX_DEPTH = 3;

/**
 * Page bound for tag listing. At the 1000-per-page default this allows 50k
 * tags, far past any real repository, and stops a registry that returns a
 * `Link` header on every response from looping forever and growing the tag
 * array without limit. Registries that list oldest first (GHCR) put the newest
 * tags on the final pages of a huge repository, so a truncated listing is
 * continued from the container's current tag (see `getTags`).
 */
const MAX_TAG_PAGES = 50;

/**
 * Tag bound for one listing. Registries do not all honour the requested page
 * size, so the page bound alone does not cap how many tags are held in memory.
 * Tags past this bound are dropped, even from a single response with no next
 * link, and the listing is handled like one that reached the page bound. The
 * tail listing that continues a truncated head has its own allowance of this
 * size, so a head that filled the bound can still be followed to the newest tags.
 */
const MAX_TAG_ITEMS = 250_000;

/**
 * After a listing is truncated on a creation-ordered registry, later checks
 * list only the tail from the current tag until this interval passes, then
 * read the head again.
 */
const TRUNCATED_LISTING_FULL_SCAN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_TRUNCATED_LISTING_ENTRIES = 1000;

/**
 * Split a `Link` header into its link-values.
 *
 * A plain `split(',')` is wrong: a comma is a sub-delimiter under RFC 3986, so
 * a registry may legitimately put one inside a cursor (`?last=a,b`) or inside a
 * quoted parameter, and splitting there destroys the entry. Commas only
 * separate link-values when they sit outside both the angle brackets and any
 * quoted string.
 */
function splitLinkHeader(link: string): string[] {
  // Stryker disable next-line ArrayDeclaration: a junk first entry has no `<url>; rel` shape, so parseNextPageLink skips it
  const entries: string[] = [];
  // Stryker disable next-line StringLiteral: junk before a link-value is ignored, the link regex is unanchored and finds the first `<url>` itself
  let current = '';
  // Stryker disable next-line BooleanLiteral: starting inside angle brackets only defers a split before the first `<`, and that text never holds a link-value
  let inAngle = false;
  let inQuote = false;
  for (const char of link) {
    if (char === '"') {
      inQuote = !inQuote;
    } else if (char === '<' && !inQuote) {
      inAngle = true;
    } else if (char === '>' && !inQuote) {
      inAngle = false;
    } else if (char === ',' && !inAngle && !inQuote) {
      entries.push(current);
      // Stryker disable next-line StringLiteral: junk before a link-value is ignored, the link regex is unanchored and finds the first `<url>` itself
      current = '';
      continue;
    }
    current += char;
  }
  entries.push(current);
  return entries;
}

/**
 * Whether a link-value's parameters declare the `next` relation.
 *
 * `rel` carries a space-separated list of relation types, quoted or bare, so
 * the value has to be tokenised and matched exactly. A substring test accepts
 * `rel=next-page`, which is a different relation, and misses `rel="prev next"`,
 * which is the one we want.
 */
function hasNextRelation(parameters: string): boolean {
  const match = /(?:^|;)\s*rel\s*=\s*"?([^";,]*)"?/iu.exec(parameters);
  if (match === null) {
    return false;
  }
  // Stryker disable next-line Regex: splitting on single whitespace only adds empty tokens, which never equal `next`
  return match[1].split(/\s+/u).some((relation) => relation.toLowerCase() === 'next');
}

/**
 * Extract the `rel="next"` URL from an RFC 8288 `Link` header.
 *
 * Pagination cursors are opaque under the OCI distribution spec: a client is
 * meant to follow this URL as given rather than rebuild it. Registries differ
 * in what they put in it, and AWS ECR Public enforces the distinction — a
 * hand-built `last=<tag-name>` is rejected with 405 and
 * `Invalid parameter at 'NextToken'`, so every repository past the first page
 * was unreadable there.
 */
function parseNextPageLink(link: string | undefined): string | undefined {
  if (link === undefined) {
    return undefined;
  }
  for (const entry of splitLinkHeader(link)) {
    const match = /<([^>]+)>\s*;\s*(.+)/su.exec(entry);
    if (match === null) {
      continue;
    }
    if (hasNextRelation(match[2])) {
      // Stryker disable next-line MethodExpression: the only caller resolves this through new URL(), which strips surrounding whitespace itself
      return match[1].trim();
    }
  }
  return undefined;
}

/**
 * Resolve a `Link` header's next-page URL against the registry base.
 *
 * The base carries the API prefix (`https://host/v2`) and registries usually
 * answer with an absolute path that repeats it, which resolves correctly. The
 * trailing slash keeps a bare relative path resolving under the prefix rather
 * than replacing it.
 *
 * Returns undefined when the cursor points at a different origin. The request
 * carries registry credentials, so following one off-origin would hand them to
 * whatever host the registry named.
 */
function resolveNextPageUrl(registryUrl: string, link: string | undefined): string | undefined {
  const next = parseNextPageLink(link);
  if (next === undefined) {
    return undefined;
  }
  try {
    const base = new URL(registryUrl);
    const resolved = new URL(next, `${registryUrl}/`);
    // Stryker disable BlockStatement: an empty catch falls off the end and returns undefined, the same value
    return resolved.origin === base.origin ? resolved.toString() : undefined;
  } catch {
    // Stryker restore BlockStatement
    return undefined;
  }
}

/** The two lookups a registry mirror may serve: a tag list, or a manifest by tag or digest. */
const MIRRORABLE_PATH = /^\/v2\/[^?]+\/(?:tags\/list|manifests\/([^/?]+))(?:\?.*)?$/;

function isRedirectError(error: unknown): boolean {
  const status =
    error != null && typeof error === 'object'
      ? (error as { response?: { status?: unknown } }).response?.status
      : undefined;
  return (
    typeof status === 'number' &&
    ((status >= 301 && status <= 303) || status === 307 || status === 308)
  );
}

/** The largest delay a timer (and so AbortSignal.timeout) accepts; larger values throw or misfire. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function getRedirectDeadlineMs(): number {
  return Math.min(getRegistryRequestTimeoutMs(), MAX_TIMER_DELAY_MS);
}

const CONFIG_BLOB_ACCEPT =
  'application/vnd.oci.image.config.v1+json, application/vnd.docker.container.image.v1+json, application/json';

/** How many config blob digests each registry instance remembers across polls. */
export const CONFIG_BLOB_CACHE_MAX_ENTRIES = 500;

type ConfigBlobMetadata = Pick<RegistryManifest, 'created' | 'softwareVersion'>;

function getRedirectLocation(error: unknown): string | undefined {
  // Stryker disable next-line OptionalChaining: the only caller passes an error isRedirectError accepted, so error and response are always set
  const headers = (error as { response?: { headers?: Record<string, unknown> } })?.response
    ?.headers;
  const location = headers?.location ?? headers?.Location;
  return typeof location === 'string' && location.trim().length > 0
    ? // Stryker disable next-line MethodExpression: the target is resolved through new URL(), which strips surrounding whitespace itself
      location.trim()
    : undefined;
}

/**
 * Decide whether a config blob redirect is safe to follow once. The target is resolved against
 * the request URL. Only https is accepted, plus http on the registry's own origin (a plain-http
 * private registry redirecting within itself). A target naming userinfo is refused, since axios
 * would turn it into a basic auth header. `sameOrigin` tells the caller whether the registry
 * credentials may travel with the follow-up.
 */
function resolveConfigBlobRedirect(
  requestUrl: string,
  registryUrl: string,
  location: string | undefined,
): { url: string; sameOrigin: boolean } | undefined {
  if (location === undefined) {
    return undefined;
  }
  try {
    const target = new URL(location, requestUrl);
    if (target.username !== '' || target.password !== '') {
      return undefined;
    }
    const sameOrigin = target.origin === new URL(registryUrl).origin;
    if (target.protocol === 'https:' || (target.protocol === 'http:' && sameOrigin)) {
      return { url: target.toString(), sameOrigin };
    }
    // Stryker disable BlockStatement: an empty catch falls off the end and returns undefined, the same value
    return undefined;
  } catch {
    // Stryker restore BlockStatement
    return undefined;
  }
}

/**
 * Destinations a cross-origin config blob redirect must never reach: this-network, loopback,
 * private, CGNAT, link-local, unique-local, multicast and reserved ranges. An IPv4-mapped IPv6
 * address is checked against the IPv4 entries by net.BlockList itself.
 */
const BLOCKED_REDIRECT_ADDRESSES = (() => {
  const list = new net.BlockList();
  for (const [network, prefix] of [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.168.0.0', 16],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ] as const) {
    list.addSubnet(network, prefix, 'ipv4');
  }
  list.addAddress('::', 'ipv6');
  list.addAddress('::1', 'ipv6');
  list.addSubnet('fc00::', 7, 'ipv6');
  list.addSubnet('fe80::', 10, 'ipv6');
  list.addSubnet('ff00::', 8, 'ipv6');
  return list;
})();

const INTERNAL_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

function isBlockedRedirectAddress(address: string): boolean {
  return BLOCKED_REDIRECT_ADDRESSES.check(address, net.isIP(address) === 4 ? 'ipv4' : 'ipv6');
}

/**
 * True when a cross-origin redirect target must not be requested: an IP literal in a blocked
 * range, a name that can only be internal (localhost, single label, .local, .internal,
 * .home.arpa), or a name that resolves to a blocked address. A failed lookup refuses too.
 * No CDN allowlist: private registries redirect blobs to S3, GCS or CloudFront presigned URLs.
 */
async function isRefusedRedirectHost(hostname: string): Promise<boolean> {
  const host = hostname
    .replace(
      // Stryker disable next-line Regex: the hostname comes from new URL(), which only brackets a whole IPv6 literal, so a bracket never sits mid-name
      /^\[|\]$/g,
      '',
    )
    .replace(/\.$/, '')
    .toLowerCase();
  if (net.isIP(host) !== 0) {
    return isBlockedRedirectAddress(host);
  }
  if (!host.includes('.') || INTERNAL_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return true;
  }
  try {
    const records = await dnsLookup(host, { all: true });
    return (
      records.length === 0 || records.some((record) => isBlockedRedirectAddress(record.address))
    );
  } catch {
    return true;
  }
}

/**
 * Wait for `work`, but give up when `signal` aborts first. Resolves undefined at the deadline,
 * so only use it with work that never rejects and never resolves undefined itself.
 */
function settleBeforeDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve) => {
    const onAbort = () => resolve(undefined);
    // Stryker disable next-line ObjectLiteral,BooleanLiteral: an AbortSignal fires abort once and the finally below removes the listener, so `once` changes nothing observable
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

/**
 * Socket-level DNS for a cross-origin redirect target. The pre-check in isRefusedRedirectHost
 * resolves the name once; a second resolution at connect time could answer differently (DNS
 * rebinding), so the connection resolves here and refuses a blocked address itself. Hostname
 * stays on the request, so Host and SNI are untouched.
 */
export const checkedRedirectLookup: net.LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { all: true }).then(
    (records) => {
      if (
        records.length === 0 ||
        records.some((record) => isBlockedRedirectAddress(record.address))
      ) {
        callback(
          Object.assign(new Error(`${hostname} resolves to a blocked address`), {
            code: 'ERR_BLOCKED_ADDRESS',
          }) as NodeJS.ErrnoException,
          '',
          0,
        );
        return;
      }
      if (options.all) {
        (callback as unknown as (err: null, addresses: typeof records) => void)(null, records);
        return;
      }
      callback(null, records[0].address, records[0].family);
    },
    (error: NodeJS.ErrnoException) => callback(error, '', 0),
  );
};

function extractConfigBlobMetadata(
  configResponse: RegistryManifestConfigResponse | undefined,
): Pick<RegistryManifest, 'created' | 'softwareVersion'> {
  const metadata: Pick<RegistryManifest, 'created' | 'softwareVersion'> = {};
  if (typeof configResponse?.created === 'string') {
    // The store validates created as an ISO date, so a parseable value in any other format
    // (e.g. "December 1, 2026") is normalised rather than allowed to discard the watch result.
    const createdAt = new Date(configResponse.created);
    if (!Number.isNaN(createdAt.getTime())) {
      metadata.created = createdAt.toISOString();
    }
  }
  const version = configResponse?.config?.Labels?.['org.opencontainers.image.version'];
  if (typeof version === 'string') {
    const trimmedVersion = version.trim();
    if (trimmedVersion.length > 0 && trimmedVersion.length <= 256) {
      metadata.softwareVersion = trimmedVersion;
    }
  }
  return metadata;
}

/**
 * Filter a manifest list to find the best match for the requested platform.
 * Returns the matched manifest entry or undefined.
 */
function filterManifestByPlatform(
  manifests: ManifestEntry[],
  architecture: string,
  os: string,
  variant?: string,
): ManifestEntry | undefined {
  const matches = manifests.filter(
    (m) =>
      m?.platform?.architecture === architecture &&
      // Stryker disable next-line OptionalChaining: the architecture check above already proved platform exists
      m?.platform?.os === os,
  );

  // Start with first match (better than nothing); with no match this is undefined, which is the result
  let best = matches[0];

  // Refine using variant; with a single match the search can only return that same entry
  if (variant !== undefined) {
    // Stryker disable next-line OptionalChaining: every entry in `matches` passed the platform filter above, so platform exists
    const variantMatch = matches.find((m) => m.platform?.variant === variant);
    if (variantMatch) {
      best = variantMatch;
    }
  }

  return best;
}

/** Handle schemaVersion 1 manifests (legacy). */
function handleSchemaV1(response: RegistryManifestResponse): RegistryManifest {
  let v1Compat: { config?: { Image?: string }; created?: string };
  try {
    // Stryker disable next-line OptionalChaining: a missing history entry throws a TypeError that the catch below turns into the same error
    v1Compat = JSON.parse(response.history?.[0]?.v1Compatibility);
    if (!v1Compat || typeof v1Compat !== 'object') {
      // Stryker disable next-line StringLiteral: the catch below replaces this message
      throw new Error('v1Compatibility is not an object');
    }
  } catch {
    throw new Error('Failed to parse schemaVersion 1 manifest v1Compatibility');
  }
  return {
    digest: v1Compat.config ? v1Compat.config.Image : undefined,
    created: v1Compat.created,
    version: 1,
  };
}

// Shared keep-alive agents for default registry traffic.
const DEFAULT_HTTP_KEEP_ALIVE_AGENT = new http.Agent({ keepAlive: true });
const DEFAULT_HTTPS_KEEP_ALIVE_AGENT = new https.Agent({ keepAlive: true });
// Agents for cross-origin config blob redirects that go out directly: they re-check every
// address at connect time (see checkedRedirectLookup).
const REDIRECT_HTTP_AGENT = new http.Agent({ keepAlive: true, lookup: checkedRedirectLookup });
const REDIRECT_HTTPS_AGENT = new https.Agent({ keepAlive: true, lookup: checkedRedirectLookup });

/**
 * Docker Registry Abstract class.
 */
class Registry<
  TConfiguration extends ComponentConfiguration = ComponentConfiguration,
> extends Component<TConfiguration> {
  private readonly truncatedListings = new Map<string, { truncatedAt: number }>();

  /**
   * Parsed config blob metadata by blob URL. A config blob is addressed by its digest, so what
   * it holds never changes and a poll that sees the same digest can skip the blob request and
   * the CDN hop behind it. Only a blob that was read is stored; a failed fetch is retried.
   */
  private readonly configBlobMetadata = new LruCache<string, ConfigBlobMetadata>(
    CONFIG_BLOB_CACHE_MAX_ENTRIES,
  );

  /**
   * Accept the optional per-registry `proxy` URL on every provider without
   * touching each provider's schema: it is validated here and kept out of the
   * provider schema, then re-attached to the validated configuration.
   */
  validateConfiguration(configuration: TConfiguration): TConfiguration {
    if (
      configuration === null ||
      typeof configuration !== 'object' ||
      !Object.hasOwn(configuration, 'proxy')
    ) {
      return super.validateConfiguration(configuration);
    }
    const { proxy, ...rest } = configuration as Record<string, unknown>;
    const proxyUrl = assertValidProxyUrl(proxy, `registry ${this.getId()}`);
    const validated = super.validateConfiguration(rest as TConfiguration);
    return { ...validated, proxy: proxyUrl };
  }

  /** Mask proxy userinfo wherever a provider exposes its configuration. */
  maskFields(fields: string[]): TConfiguration {
    const masked = super.maskFields(fields) as Record<string, unknown>;
    if (typeof masked.proxy === 'string') {
      masked.proxy = maskProxyUrl(masked.proxy);
    }
    return masked as TConfiguration;
  }

  /**
   * Prepare a registry request for the wire: identify Drydock in the User-Agent and route it
   * through the configured or environment proxy. Every registry axios call goes through here.
   */
  protected applyOutboundProxy(requestOptions: AxiosRequestConfig): AxiosRequestConfig {
    return withOutboundProxy(
      withRegistryUserAgent(requestOptions),
      (this.configuration as { proxy?: string } | undefined)?.proxy,
    );
  }

  /**
   * Encode Bse64(login:password)
   * @param login
   * @param token
   * @returns {string}
   */
  static base64Encode(login: string, token: string) {
    return Buffer.from(`${login}:${token}`, 'utf-8').toString('base64');
  }

  /**
   * If this registry is responsible for the image (to be overridden).
   * @param image the image
   * @returns {boolean}
   */
  match(_image: ContainerImage): boolean {
    return false;
  }

  /**
   * Normalize image according to Registry Custom characteristics (to be overridden).
   * @param image
   * @returns {*}
   */
  normalizeImage(image: ContainerImage): ContainerImage {
    return image;
  }

  /**
   * Authenticate and set authentication value to requestOptions.
   * @param image
   * @param requestOptions
   * @returns {*}
   */
  async authenticate(
    _image: ContainerImage,
    requestOptions: AxiosRequestConfig,
  ): Promise<AxiosRequestConfig> {
    return requestOptions;
  }

  /**
   * Hook called by callRegistry when a 401 response carries a
   * `WWW-Authenticate: Bearer` challenge.  The default implementation is a
   * no-op that returns `undefined`, meaning no retry is attempted and the
   * original 401 is rethrown.
   *
   * BaseRegistry overrides this to perform the spec-compliant token exchange.
   *
   * @param _requestOptions  The axios options used for the original request.
   * @param _wwwAuthenticate The raw `WWW-Authenticate` header value.
   * @param _image           The container image being looked up.
   * @returns Augmented request options to use for the retry, or `undefined`
   *   to skip the retry and rethrow the original error.
   */
  protected async resolveBearerChallengeOptions(
    _requestOptions: RegistryRequestOptions,
    _wwwAuthenticate: string | undefined,
    _image: ContainerImage,
  ): Promise<RegistryRequestOptions | undefined> {
    return undefined;
  }

  /**
   * Get Tags.
   * @param image
   * @returns {*}
   */
  async getTags(image: ContainerImage, _options?: RegistryLookupOptions): Promise<string[]> {
    this.log.debug(`Get ${image.name} tags`);
    const currentTag = image.tag?.value;
    const truncatedEntry = this.truncatedListings.get(image.name);
    if (
      currentTag &&
      truncatedEntry &&
      this.listsTagsInCreationOrder() &&
      Date.now() - truncatedEntry.truncatedAt < TRUNCATED_LISTING_FULL_SCAN_INTERVAL_MS
    ) {
      this.log.debug(
        `Skipping the head listing of ${image.name} tags, it was truncated recently; listing from tag ${currentTag}`,
      );
      const tailTags: string[] = [];
      try {
        await this.appendTailTags(image, currentTag, tailTags, new Set(), undefined);
        if (tailTags.length > 0) {
          this.sortTagsDescending(tailTags);
          return tailTags;
        }
        this.log.debug(`No tags found after ${currentTag} for ${image.name}, listing in full`);
      } catch (e) {
        this.log.debug(
          `Tail-only listing of ${image.name} from tag ${currentTag} failed (${getErrorMessage(e)}), listing in full`,
        );
      }
    }
    const tags: string[] = [];
    let page: AxiosResponse<RegistryTagsList> | undefined = undefined;
    let hasNext = true;
    let link: string | undefined = undefined;
    let pageCount = 0;
    let truncated = false;
    while (hasNext) {
      const lastItem = page?.data?.tags?.at(-1);

      page = await this.getTagsPage(image, lastItem, link);
      assertTagListBody(page?.data);
      const pageTags = page?.data?.tags ?? [];
      link = page?.headers?.link;
      hasNext = page?.headers?.link !== undefined;
      // Push one by one: spreading a very large page into push() overflows the call stack.
      for (const tag of pageTags) {
        if (tags.length >= MAX_TAG_ITEMS) {
          truncated = true;
          // Stryker disable next-line BooleanLiteral: tags is at the bound here, so the check after the loop clears hasNext anyway
          hasNext = false;
          break;
        }
        tags.push(tag);
      }
      pageCount += 1;
      if (hasNext && (pageCount >= MAX_TAG_PAGES || tags.length >= MAX_TAG_ITEMS)) {
        truncated = true;
        hasNext = false;
      }
    }

    if (!truncated) {
      this.truncatedListings.delete(image.name);
      this.sortTagsDescending(tags);
      return tags;
    }
    this.recordTruncation(image.name);
    if (!currentTag) {
      this.log.warn(
        `Stopped listing ${image.name} tags after ${pageCount} pages; the registry is still reporting more`,
      );
      this.sortTagsDescending(tags);
      return tags;
    }

    this.log.warn(
      `Stopped listing ${image.name} tags after ${pageCount} pages; the registry is still reporting more, continuing from tag ${currentTag}`,
    );
    try {
      await this.appendTailTags(image, currentTag, tags, new Set(tags), tags[0]);
    } catch (e) {
      // The head of a creation-ordered listing holds the oldest tags, so without the tail it
      // cannot say there is no update. A 4xx other than 429 rejects the cursor itself, which
      // would repeat on every scan, so that keeps the partial list. An answer that is not a tag
      // list is a failed check on any registry.
      if (e instanceof TagListBodyError) {
        throw e;
      }
      const status = (e as { response?: { status?: number } } | undefined)?.response?.status;
      if (
        this.listsTagsInCreationOrder() &&
        (status === undefined || status === 429 || status >= 500)
      ) {
        throw e;
      }
      this.log.warn(
        `Unable to continue listing ${image.name} tags from tag ${currentTag} (${e instanceof Error ? e.message : e})`,
      );
    }

    this.sortTagsDescending(tags);
    return tags;
  }

  /**
   * Whether the registry lists tags oldest first and honours `last=<tag>` as a
   * cursor in that order (GHCR). Only then is a tail from the current tag
   * guaranteed to contain every newer tag.
   */
  protected listsTagsInCreationOrder(): boolean {
    return false;
  }

  private recordTruncation(imageName: string) {
    this.truncatedListings.delete(imageName);
    this.truncatedListings.set(imageName, { truncatedAt: Date.now() });
    while (this.truncatedListings.size > MAX_TRUNCATED_LISTING_ENTRIES) {
      const oldest = this.truncatedListings.keys().next().value as string;
      this.truncatedListings.delete(oldest);
    }
  }

  private async appendTailTags(
    image: ContainerImage,
    currentTag: string,
    tags: string[],
    seen: Set<string>,
    headFirstTag: string | undefined,
  ) {
    let tailPage: AxiosResponse<RegistryTagsList> | undefined = undefined;
    let tailLink: string | undefined = undefined;
    let tailHasNext = true;
    let tailPageCount = 0;
    let tailAdded = 0;
    while (tailHasNext) {
      const tailLastItem: string | undefined = tailPage ? tailPage.data?.tags?.at(-1) : currentTag;
      tailPage = await this.getTagsPage(image, tailLastItem, tailLink);
      assertTagListBody(tailPage.data);
      const tailTags = tailPage.data?.tags ?? [];
      tailLink = tailPage.headers?.link;
      tailHasNext = tailLink !== undefined;
      tailPageCount += 1;
      const pageResult = appendUniqueTailTags(tailTags, tags, seen, tailAdded);
      const { tailOverflow } = pageResult;
      tailAdded = pageResult.tailAdded;
      if (tailHasNext && tailTags[0] === headFirstTag) {
        // The registry ignored the cursor and restarted from the first page.
        tailHasNext = false;
      } else if (
        tailOverflow ||
        (tailHasNext && (tailPageCount >= MAX_TAG_PAGES || tailAdded >= MAX_TAG_ITEMS))
      ) {
        this.log.warn(
          `Stopped listing ${image.name} tags after ${tailPageCount} more pages from tag ${currentTag}; the registry is still reporting more`,
        );
        tailHasNext = false;
      }
    }
  }

  private sortTagsDescending(tags: string[]) {
    // Sort tags alphabetically, highest first
    tags.sort((left, right) => right.localeCompare(left));
  }

  /**
   * Get tags page
   * @param image
   * @param lastItem
   * @returns {Promise<*>}
   */
  getTagsPage(
    image: ContainerImage,
    lastItem: string | undefined = undefined,
    link: string | undefined = undefined,
  ) {
    // Follow the registry's own cursor when it gave us one. Rebuilding it from
    // the previous page's last tag only works on registries that happen to
    // accept a literal tag name as `last`, and silently truncates the tag list
    // on the ones that don't.
    const nextPageUrl = resolveNextPageUrl(image.registry.url, link);
    if (nextPageUrl !== undefined) {
      return this.callRegistry<RegistryTagsList>({
        image,
        url: nextPageUrl,
        resolveWithFullResponse: true,
      });
    }

    // Default items per page (not honoured by all registries)
    const itemsPerPage = 1000;
    const last = lastItem ? `&last=${encodeURIComponent(lastItem)}` : '';
    return this.callRegistry<RegistryTagsList>({
      image,
      url: `${image.registry.url}/${image.name}/tags/list?n=${itemsPerPage}${last}`,
      resolveWithFullResponse: true,
    });
  }

  /**
   * Get image manifest for a remote tag.
   * @param image
   * @param digest (optional)
   * @returns {Promise<undefined|*>}
   */
  async getImageManifestDigest(
    image: ContainerImage,
    digest?: string,
    _options?: RegistryLookupOptions,
  ): Promise<RegistryManifest> {
    const tagOrDigest = digest || image.tag.value;
    this.log.debug(`${this.getId()} - Get ${image.name}:${tagOrDigest} manifest`);
    const responseManifests = await this.fetchManifestBody(
      image,
      `${image.registry.url}/${image.name}/manifests/${tagOrDigest}`,
    );
    if (responseManifests) {
      this.log.debug(`${image.name} - Found manifests [${JSON.stringify(responseManifests)}]`);
      if (responseManifests.schemaVersion === 1) {
        this.log.debug(`${image.name} - Manifests found with schemaVersion = 1`);
        const result = handleSchemaV1(responseManifests);
        this.log.debug(
          `${image.name} - Manifest found with [digest=${result.digest}, created=${result.created}, version=${result.version}]`,
        );
        return result;
      }
      if (responseManifests.schemaVersion === 2) {
        return this.handleSchemaV2(image, responseManifests, tagOrDigest);
      }
    }
    // Empty result...
    throw new Error('Unexpected error; no manifest found');
  }

  /**
   * Fetch a manifest or index body and fill in `mediaType` when the registry left it out.
   */
  private async fetchManifestBody(
    image: ContainerImage,
    url: string,
  ): Promise<RegistryManifestResponse> {
    const raw = await this.callRegistry<RegistryManifestResponse>({
      image,
      url,
      headers: { Accept: MANIFEST_ACCEPT },
      resolveWithFullResponse: true,
    });
    // A full response carries the body under `data`; accept a bare body too.
    const isEnvelope = typeof raw?.status === 'number' && raw.data !== undefined;
    const body = (isEnvelope ? raw.data : raw) as RegistryManifestResponse;
    if (!body || typeof body !== 'object' || body.mediaType) {
      return body;
    }
    const mediaType = inferManifestMediaType(
      body,
      isEnvelope ? getContentTypeMediaType(raw.headers) : undefined,
    );
    return mediaType ? { ...body, mediaType } : body;
  }

  /**
   * Resolve published date for an image tag.
   * Registries with richer metadata endpoints can override this.
   */
  async getImagePublishedAt(
    image: ContainerImage,
    tag?: string,
    options?: RegistryLookupOptions,
  ): Promise<string | undefined> {
    const imageToInspect = structuredClone(image);
    // An empty tag is falsy below, so it ends up on the image's own tag either way.
    const tagToLookup = typeof tag === 'string' ? tag : imageToInspect.tag?.value;
    if (tagToLookup && imageToInspect.tag) {
      imageToInspect.tag.value = tagToLookup;
    } else if (tagToLookup) {
      imageToInspect.tag = { value: tagToLookup, semver: false };
    }
    const manifest = options
      ? await this.getImageManifestDigest(imageToInspect, undefined, options)
      : await this.getImageManifestDigest(imageToInspect);
    if (typeof manifest?.created !== 'string') {
      return undefined;
    }
    return Number.isNaN(Date.parse(manifest.created)) ? undefined : manifest.created;
  }

  /**
   * Handle schemaVersion 2 manifests (multi-platform list or single manifest).
   * @param depth How many nested manifest indexes have already been followed
   *   to reach `response`. Buildx with SBOM/provenance attestations emits a
   *   per-platform entry that is itself an index (real image manifest plus an
   *   attestation manifest), so a matched entry can require following one more
   *   level before a concrete manifest or legacy image config is reached.
   *   Bounded by `MAX_MANIFEST_INDEX_DEPTH` so a malformed or hostile registry
   *   response cannot recurse indefinitely.
   */
  private async handleSchemaV2(
    image: ContainerImage,
    response: RegistryManifestResponse,
    tagOrDigest: string,
    depth = 0,
    listRef?: string,
    listedChain: readonly string[] = [],
  ): Promise<RegistryManifest> {
    this.log.debug(`${image.name} - Manifests found with schemaVersion = 2`);

    let manifestDigest: string | undefined;
    let manifestMediaType: string | undefined;
    // The reference of the outermost manifest list this lookup went through, if any. Its
    // digest is read last, so it never changes the order of the requests that find the platform
    // manifest.
    let outerListRef = listRef;
    // The digests followed from the outermost list to the platform manifest: each entry is the
    // one its enclosing list names for this platform.
    let outerListedChain = listedChain;

    if (isManifestList(response.mediaType)) {
      outerListRef = depth === 0 ? tagOrDigest : listRef;
      this.log.debug(
        `${image.name} - Filter manifest for [arch=${image.architecture}, os=${image.os}, variant=${image.variant}]`,
      );
      const manifests = Array.isArray(response.manifests) ? response.manifests : [];
      const matched = filterManifestByPlatform(
        manifests,
        image.architecture,
        image.os,
        image.variant,
      );
      if (matched) {
        outerListedChain = [...listedChain, matched.digest];
        if (isManifestList(matched.mediaType)) {
          if (depth >= MAX_MANIFEST_INDEX_DEPTH) {
            throw new Error(
              `Unexpected error; manifest index nested past ${MAX_MANIFEST_INDEX_DEPTH} levels`,
            );
          }
          this.log.debug(
            `${image.name} - Matched entry [digest=${matched.digest}] is itself a manifest index, following [depth=${depth + 1}]`,
          );
          const nested = await this.fetchManifestBody(
            image,
            `${image.registry.url}/${image.name}/manifests/${matched.digest}`,
          );
          if (!nested) {
            throw new Error('Unexpected error; no manifest found');
          }
          return this.handleSchemaV2(
            image,
            nested,
            matched.digest,
            depth + 1,
            outerListRef,
            outerListedChain,
          );
        }
        this.log.debug(
          `${image.name} - Manifest found with [digest=${matched.digest}, mediaType=${matched.mediaType}]`,
        );
        manifestDigest = matched.digest;
        manifestMediaType = matched.mediaType;
      }
    } else if (isSingleManifest(response.mediaType)) {
      const manifestReference = tagOrDigest;
      this.log.debug(
        `${image.name} - Manifest found with [reference=${manifestReference}, mediaType=${response.mediaType}]`,
      );
      manifestDigest = manifestReference;
      manifestMediaType = response.mediaType;
    }

    if (manifestDigest && isSingleManifest(manifestMediaType)) {
      const manifest = await this.fetchManifestDigestFromHead(
        image,
        manifestDigest,
        manifestMediaType,
      );
      const binding = await this.resolveListBinding(
        image,
        outerListRef,
        outerListedChain,
        manifest.digest,
      );
      return { ...manifest, ...binding };
    }
    if (manifestDigest && isLegacyImageConfig(manifestMediaType)) {
      const metadata = await this.fetchImageMetadataFromBlob(image, manifestDigest);
      const binding = await this.resolveListBinding(
        image,
        outerListRef,
        outerListedChain,
        manifestDigest,
      );
      const result = {
        digest: manifestDigest,
        version: 1,
        ...binding,
        ...metadata,
      };
      this.log.debug(
        `${image.name} - Manifest found with [digest=${result.digest}, version=${result.version}]`,
      );
      return result;
    }
    throw new Error('Unexpected error; no manifest found');
  }

  /**
   * What ties the platform digest of this lookup to the manifest list it was picked from.
   * Nothing when the lookup never went through a list. Otherwise the verified list digest, which
   * is the one a pull by tag records and what digest watch matches the local image against.
   * When the digest the lookup ends up reporting is not the entry that list selects for this
   * platform (a registry answering the platform request with another digest), the list digest is
   * still returned but the result is marked `platformBindingMismatch`, so the pairing is not
   * trusted by a caller that binds a scan or an install to it. When the list digest can't be
   * verified at all the result is marked `indexUnverified`, so a caller that must not mistake a
   * multi-arch image for a single-arch one can tell the difference.
   */
  private async resolveListBinding(
    image: ContainerImage,
    listRef: string | undefined,
    listedChain: readonly string[],
    platformDigest: string | undefined,
  ): Promise<
    Pick<RegistryManifest, 'indexDigest' | 'indexUnverified' | 'platformBindingMismatch'>
  > {
    if (listRef === undefined) {
      return {};
    }
    const indexDigest = await this.resolveOuterListDigest(image, listRef, listedChain);
    if (!indexDigest) {
      return { indexUnverified: true };
    }
    const agrees = platformDigest !== undefined && listedChain.at(-1) === platformDigest;
    return agrees ? { indexDigest } : { indexDigest, platformBindingMismatch: true };
  }

  /**
   * The content digest of the manifest list a tag resolves to. A digest reference is its own
   * answer; a tag needs the Docker-Content-Digest header of the list itself. Best effort: a
   * registry that does not return a valid one just leaves the index digest unknown.
   */
  private async resolveOuterListDigest(
    image: ContainerImage,
    listRef: string,
    listedChain: readonly string[],
  ): Promise<string | undefined> {
    const indexDigest = await this.resolveManifestListDigest(image, listRef);
    if (indexDigest === undefined || listedChain.length === 0) {
      return undefined;
    }
    // The digest above came from a second request (a header on the mutable tag) that an
    // approval later trusts as "the list the approved platform digest belongs to". Fetch the
    // list by that digest and require its bytes to hash to it and to name the platform entry
    // this lookup picked, so a moved tag or a header the registry made up cannot bind an
    // approval to an index that never listed the approved content. A nested index sits between
    // the outer list and the platform manifest, and the lookup read its body unverified, so
    // every hop is held to the same bar: the list under each digest on the way hashes to it and
    // selects the next digest for this platform.
    let currentList = indexDigest;
    for (const entryDigest of listedChain) {
      if (!(await this.indexByDigestListsEntry(image, currentList, entryDigest))) {
        return undefined;
      }
      currentList = entryDigest;
    }
    return indexDigest;
  }

  private async indexByDigestListsEntry(
    image: ContainerImage,
    indexDigest: string,
    entryDigest: string,
  ): Promise<boolean> {
    try {
      const response = await this.callRegistry<unknown>({
        image,
        url: `${image.registry.url}/${image.name}/manifests/${indexDigest}`,
        headers: {
          Accept:
            'application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.index.v1+json',
        },
        responseType: 'arraybuffer',
        resolveWithFullResponse: true,
      });
      const body: unknown = response.data;
      let bytes: Buffer;
      if (ArrayBuffer.isView(body)) {
        bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
      } else if (body instanceof ArrayBuffer) {
        // Stryker disable BlockStatement: an empty else leaves bytes unset, hashing it throws and the catch below returns the same false
        bytes = Buffer.from(body);
      } else {
        // Stryker restore BlockStatement
        return false;
      }
      if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== indexDigest) {
        this.log.debug(
          `${image.name} - Manifest list ${indexDigest} does not hash to its own digest`,
        );
        return false;
      }
      const list = JSON.parse(bytes.toString('utf8')) as RegistryManifestResponse;
      // The daemon installs the entry for its own platform, so the list has to select the
      // entry digest for this container's platform, not merely mention it.
      const selected = filterManifestByPlatform(
        list.manifests ?? [],
        image.architecture,
        image.os,
        image.variant,
      );
      return selected?.digest === entryDigest;
    } catch (error: unknown) {
      this.log.debug(
        `${image.name} - Unable to verify the manifest list ${indexDigest} (${getErrorMessage(error)})`,
      );
      return false;
    }
  }

  private async resolveManifestListDigest(
    image: ContainerImage,
    tagOrDigest: string,
  ): Promise<string | undefined> {
    if (isImmutableDigest(tagOrDigest)) {
      return tagOrDigest;
    }
    try {
      const response = await this.callRegistry<RegistryManifestResponse>({
        image,
        method: 'head',
        url: `${image.registry.url}/${image.name}/manifests/${tagOrDigest}`,
        headers: {
          Accept:
            'application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.index.v1+json',
        },
        resolveWithFullResponse: true,
      });
      const digest = response.headers?.['docker-content-digest'];
      return isImmutableDigest(digest) ? digest : undefined;
    } catch (error: unknown) {
      this.log.debug(
        `${image.name} - Unable to read the manifest list digest (${getErrorMessage(error)})`,
      );
      return undefined;
    }
  }

  /**
   * Fetch the docker-content-digest via a HEAD request.
   */
  private async fetchManifestDigestFromHead(
    image: ContainerImage,
    manifestDigest: string,
    mediaType: string,
  ): Promise<RegistryManifest> {
    this.log.debug(`${image.name} - Calling registry to get docker-content-digest header`);
    const responseManifest = await this.callRegistry<RegistryManifestResponse>({
      image,
      method: 'head',
      url: `${image.registry.url}/${image.name}/manifests/${manifestDigest}`,
      headers: {
        Accept: mediaType,
      },
      resolveWithFullResponse: true,
    });
    const resolvedManifestDigest =
      responseManifest.headers['docker-content-digest'] || manifestDigest;
    const metadata = await this.fetchImageMetadataFromManifestConfig(
      image,
      resolvedManifestDigest,
      mediaType,
    );
    const result = {
      digest: resolvedManifestDigest,
      version: 2,
      ...metadata,
    };
    this.log.debug(
      `${image.name} - Manifest found with [digest=${result.digest}, version=${result.version}]`,
    );
    return result;
  }

  private async fetchImageMetadataFromManifestConfig(
    image: ContainerImage,
    manifestDigest: string,
    mediaType: string,
  ): Promise<Pick<RegistryManifest, 'created' | 'softwareVersion'> | undefined> {
    let manifestResponse: RegistryManifestResponse;
    try {
      manifestResponse = await this.callRegistry<RegistryManifestResponse>({
        image,
        method: 'get',
        url: `${image.registry.url}/${image.name}/manifests/${manifestDigest}`,
        headers: {
          Accept: mediaType,
        },
      });
    } catch (error: unknown) {
      this.log.debug(
        `Unable to fetch manifest config created date for ${this.getImageFullName(
          image,
          manifestDigest,
        )} (${getErrorMessage(error)})`,
      );
      if (isRedirectError(error)) {
        return undefined;
      }
      throw error;
    }
    const configDigest = manifestResponse?.config?.digest;
    if (!configDigest) {
      return undefined;
    }
    return this.fetchImageMetadataFromBlob(image, configDigest);
  }

  private async fetchImageMetadataFromBlob(
    image: ContainerImage,
    digest: string,
  ): Promise<Pick<RegistryManifest, 'created' | 'softwareVersion'> | undefined> {
    const blobUrl = `${image.registry.url}/${image.name}/blobs/${digest}`;
    const cached = this.configBlobMetadata.get(blobUrl);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const configResponse = await this.callRegistry<RegistryManifestConfigResponse>({
        image,
        method: 'get',
        url: blobUrl,
        headers: { Accept: CONFIG_BLOB_ACCEPT },
      });
      return this.rememberConfigBlobMetadata(blobUrl, extractConfigBlobMetadata(configResponse));
    } catch (error: unknown) {
      if (isRedirectError(error)) {
        return this.rememberConfigBlobMetadata(
          blobUrl,
          await this.followConfigBlobRedirect(image, digest, blobUrl, error),
        );
      }
      this.log.debug(
        `Unable to fetch image config blob created date for ${this.getImageFullName(
          image,
          digest,
        )} (${getErrorMessage(error)})`,
      );
      throw error;
    }
  }

  /** Remember the metadata of a blob that was read; an undefined result is a skipped fetch. */
  private rememberConfigBlobMetadata(
    blobUrl: string,
    metadata: ConfigBlobMetadata | undefined,
  ): ConfigBlobMetadata | undefined {
    if (metadata !== undefined) {
      this.configBlobMetadata.set(blobUrl, metadata);
    }
    return metadata;
  }

  /**
   * Registries such as GHCR and Docker Hub answer a config blob GET with a redirect to a signed
   * CDN URL. The metadata is optional, so this follows that redirect exactly once and never
   * throws: a missing or unsafe Location, a second redirect or a failed request all leave the
   * metadata unknown. A same-origin target goes through the normal authenticated registry call.
   * A cross-origin target is requested directly, with no registry credentials, no registry TLS
   * settings and no further redirects; the signed URL carries its own access. It is refused when
   * it points at an internal, private, loopback or link-local destination, and bounded by one
   * deadline covering the headers, the body and any retries.
   */
  private async followConfigBlobRedirect(
    image: ContainerImage,
    digest: string,
    blobUrl: string,
    redirectError: unknown,
  ): Promise<Pick<RegistryManifest, 'created' | 'softwareVersion'> | undefined> {
    const status = (redirectError as { response: { status: number } }).response.status;
    const skip = (reason: string) => {
      this.log.debug(
        `Skipping optional created date for ${this.getImageFullName(
          image,
          digest,
        )}: registry redirected the config blob request (status ${status}) and redirects are not followed (${reason})`,
      );
      return undefined;
    };

    const target = resolveConfigBlobRedirect(
      blobUrl,
      image.registry.url,
      getRedirectLocation(redirectError),
    );
    if (target === undefined) {
      return skip('missing, invalid or unsafe Location');
    }
    // The signed URL is never logged, so only its origin and path appear below.
    const parsed = new URL(target.url);
    // One deadline covers the DNS pre-check, the request and its retries.
    const deadline = target.sameOrigin ? undefined : AbortSignal.timeout(getRedirectDeadlineMs());
    if (deadline) {
      const refused = await settleBeforeDeadline(isRefusedRedirectHost(parsed.hostname), deadline);
      if (refused === undefined) {
        return skip('timed out resolving the redirect target');
      }
      if (refused) {
        return skip(
          `the redirect target ${parsed.origin}${parsed.pathname} is an internal, private, loopback or link-local destination`,
        );
      }
    }
    try {
      const configResponse =
        deadline === undefined
          ? await this.callRegistry<RegistryManifestConfigResponse>({
              image,
              method: 'get',
              url: target.url,
              headers: { Accept: CONFIG_BLOB_ACCEPT },
            })
          : await this.fetchConfigBlobWithoutCredentials(target.url, deadline);
      return extractConfigBlobMetadata(configResponse);
    } catch (error: unknown) {
      return skip(
        `the single redirect to ${parsed.origin}${parsed.pathname} failed: ${getErrorMessage(error)}`,
      );
    }
  }

  /**
   * GET a cross-origin redirect target without anything that belongs to the registry: it is
   * built directly instead of through authenticate(), so no Authorization header, basic auth or
   * registry TLS agent is attached. The outbound proxy still applies (honouring NO_PROXY),
   * because the host is reached from the same network as the registry.
   *
   * A direct request uses agents that re-check the resolved addresses at connect time, so the
   * name cannot rebind to an internal address after the caller's pre-check. When a proxy
   * applies, the proxy resolves the name instead, and that pre-check is the only enforcement.
   * `deadline` is the one signal for the whole redirect hop; it is not recreated per retry.
   * The rate bucket, retry and request envelope come from the same core callRegistry uses.
   */
  private async fetchConfigBlobWithoutCredentials(
    url: string,
    deadline: AbortSignal,
  ): Promise<RegistryManifestConfigResponse> {
    const proxied = this.applyOutboundProxy({
      url,
      method: 'get',
      headers: { Accept: CONFIG_BLOB_ACCEPT },
      responseType: 'json',
      timeout: getRedirectDeadlineMs(),
      // axios' timeout only covers the response headers; this signal also ends a body that
      // drips forever, and it is shared with the DNS pre-check and retries.
      signal: deadline,
      httpAgent: DEFAULT_HTTP_KEEP_ALIVE_AGENT,
      httpsAgent: DEFAULT_HTTPS_KEEP_ALIVE_AGENT,
    });
    // The proxy helper swaps in its own agent (https) or sets `proxy` (http); neither means the
    // request goes out directly. The pinned agents stay off proxied requests: their lookup would
    // also run for the connection to the proxy, which is commonly on a private address.
    const direct = !proxied.proxy && proxied.httpsAgent === DEFAULT_HTTPS_KEEP_ALIVE_AGENT;
    const requestOptions: AxiosRequestConfig = direct
      ? { ...proxied, httpAgent: REDIRECT_HTTP_AGENT, httpsAgent: REDIRECT_HTTPS_AGENT }
      : proxied;
    const envelope = await this.sendRegistryRequest<RegistryManifestConfigResponse>(
      url,
      'get',
      requestOptions,
      deadline,
    );
    return envelope.data;
  }

  /**
   * The request core every registry call goes through, authenticated or not: take a rate-limit
   * slot for the URL's host bucket, pin the redirect and response-size limits, and send it with
   * retries. `signal`, when given, is the one deadline the retries share.
   */
  private async sendRegistryRequest<T>(
    url: string,
    method: Method,
    requestOptions: RegistryRequestOptions,
    signal?: AbortSignal,
  ) {
    // A rejection here (the deadline passing mid-wait) lands in the caller's skip(), so the
    // lookup still returns the digest without the optional metadata.
    await (signal
      ? acquireToken(getBucketForUrl(url), signal)
      : acquireToken(getBucketForUrl(url)));
    const redirectSafeRequestOptions = {
      ...requestOptions,
      maxRedirects: 0,
      maxContentLength: REGISTRY_MAX_RESPONSE_BYTES,
    };
    return withRetry<T>(
      () =>
        axios<T>(redirectSafeRequestOptions).then((r) => ({
          status: r.status,
          headers: r.headers as Record<string, string | undefined>,
          data: r.data,
        })),
      {
        logger: this.log,
        requestLabel: this.buildRequestLabel(url, method),
        ...(signal ? { signal } : {}),
      },
    );
  }

  /**
   * The upstream origin whose tag and manifest lookups the Docker daemon's registry mirrors
   * may serve. Only Docker Hub opts in; every other registry returns undefined.
   */
  protected getDaemonMirrorUpstream(): string | undefined {
    return undefined;
  }

  /**
   * Serve a tag list or manifest lookup from the daemon's registry mirrors, or return
   * undefined so the caller goes upstream. Nothing here uses this registry's credentials:
   * the request is built without authenticate().
   */
  private async tryDaemonRegistryMirrors<T>(
    url: string,
    method: Method,
    headers: AxiosRequestConfig['headers'],
  ): Promise<AxiosResponse<T> | undefined> {
    const upstream = this.getDaemonMirrorUpstream();
    if (!upstream || !url.startsWith(`${upstream}/v2/`)) {
      return undefined;
    }
    const mirrors = getActiveRegistryMirrors();
    const lowerMethod = method.toLowerCase();
    if (mirrors.length === 0 || (lowerMethod !== 'get' && lowerMethod !== 'head')) {
      return undefined;
    }
    const pathAndQuery = url.slice(upstream.length);
    const reference = MIRRORABLE_PATH.exec(pathAndQuery);
    if (!reference) {
      return undefined;
    }
    const manifestReference = reference[1] ? decodeURIComponent(reference[1]) : undefined;
    const accept = (headers as Record<string, unknown> | undefined)?.Accept;
    const response = await fetchFromRegistryMirrors({
      mirrors,
      pathAndQuery,
      method: lowerMethod,
      accept: typeof accept === 'string' ? accept : 'application/json',
      responseType: 'json',
      expectedDigest:
        manifestReference && isImmutableDigest(manifestReference) ? manifestReference : undefined,
      decorate: (options) => this.applyOutboundProxy(options),
      log: this.log,
    });
    return response as AxiosResponse<T> | undefined;
  }

  async callRegistry<T = unknown>(options: {
    image: ContainerImage;
    url: string;
    method?: Method;
    headers?: AxiosRequestConfig['headers'];
    responseType?: AxiosRequestConfig['responseType'];
    resolveWithFullResponse: true;
  }): Promise<AxiosResponse<T>>;

  async callRegistry<T = unknown>(options: {
    image: ContainerImage;
    url: string;
    method?: Method;
    headers?: AxiosRequestConfig['headers'];
    responseType?: AxiosRequestConfig['responseType'];
    resolveWithFullResponse?: false;
  }): Promise<T>;

  async callRegistry<T = unknown>({
    image,
    url,
    method = 'get',
    headers = {
      Accept: 'application/json',
    },
    responseType = 'json',
    resolveWithFullResponse = false,
  }: {
    image: ContainerImage;
    url: string;
    method?: Method;
    headers?: AxiosRequestConfig['headers'];
    responseType?: AxiosRequestConfig['responseType'];
    resolveWithFullResponse?: boolean;
  }): Promise<T | AxiosResponse<T>> {
    const mirrored = await this.tryDaemonRegistryMirrors<T>(url, method, headers);
    if (mirrored) {
      return resolveWithFullResponse ? mirrored : mirrored.data;
    }

    const start = Date.now();

    // Request options
    const axiosOptions: AxiosRequestConfig = {
      url,
      method,
      headers,
      responseType,
      timeout: getRegistryRequestTimeoutMs(),
      maxRedirects: 0,
      maxContentLength: REGISTRY_MAX_RESPONSE_BYTES,
    };

    const axiosOptionsWithAuth = await this.authenticate(image, axiosOptions);
    const axiosOptionsWithConnectionReuse: AxiosRequestConfig = this.applyOutboundProxy({
      ...axiosOptionsWithAuth,
      httpAgent: axiosOptionsWithAuth.httpAgent ?? DEFAULT_HTTP_KEEP_ALIVE_AGENT,
      httpsAgent: axiosOptionsWithAuth.httpsAgent ?? DEFAULT_HTTPS_KEEP_ALIVE_AGENT,
    });

    /** Execute a single registry request and return the envelope. */
    const executeRequest = (requestOptions: RegistryRequestOptions) =>
      this.sendRegistryRequest<T>(url, method, requestOptions);

    try {
      const envelope = await executeRequest(axiosOptionsWithConnectionReuse);

      const end = Date.now();
      getSummaryTags()?.observe({ type: this.type, name: this.name }, (end - start) / 1000);
      return resolveWithFullResponse
        ? ({
            status: envelope.status,
            headers: envelope.headers,
            data: envelope.data,
          } as unknown as AxiosResponse<T>)
        : envelope.data;
    } catch (error) {
      // On a 401 with a Bearer challenge, attempt a token exchange and retry once.
      // The retry is structurally bounded: it runs inside this catch with no
      // enclosing loop, so a retry that also fails propagates without looping.
      if (
        error != null &&
        typeof error === 'object' &&
        (error as { response?: { status?: number } }).response?.status === 401
      ) {
        // Stryker disable next-line OptionalChaining: this branch only runs when error.response.status is 401, so response is always set
        const responseHeaders = (
          error as { response?: { headers?: Record<string, string | undefined> } }
        ).response?.headers;
        const wwwAuth: string | undefined = responseHeaders?.['www-authenticate'];

        const retryOptions = await this.resolveBearerChallengeOptions(
          axiosOptionsWithConnectionReuse,
          wwwAuth,
          image,
        );

        if (retryOptions !== undefined) {
          try {
            const retryEnvelope = await executeRequest(retryOptions);
            const end = Date.now();
            getSummaryTags()?.observe({ type: this.type, name: this.name }, (end - start) / 1000);
            return resolveWithFullResponse
              ? ({
                  status: retryEnvelope.status,
                  headers: retryEnvelope.headers,
                  data: retryEnvelope.data,
                } as unknown as AxiosResponse<T>)
              : retryEnvelope.data;
          } catch (retryError) {
            const end = Date.now();
            getSummaryTags()?.observe({ type: this.type, name: this.name }, (end - start) / 1000);
            throw retryError;
          }
        }
      }

      const end = Date.now();
      getSummaryTags()?.observe({ type: this.type, name: this.name }, (end - start) / 1000);
      throw error;
    }
  }

  getImageFullName(image: ContainerImage, tagOrDigest: string) {
    return buildImageReference(image.registry.url, image.name, tagOrDigest);
  }

  /**
   * Return {username, pass } or undefined.
   * @returns {}
   */

  async getAuthPull(
    _target?: RegistryPullTarget,
  ): Promise<{ username?: string; password?: string } | undefined> {
    return undefined;
  }

  /**
   * Build a human-readable label for retry log messages.
   * Strips query parameters so secrets in query strings are not logged.
   */
  private buildRequestLabel(url: string, method: string): string {
    try {
      const parsed = new URL(url);
      return `${this.getId()} ${method} ${parsed.origin}${parsed.pathname}`;
    } catch {
      return `${this.getId()} ${method} ${url}`;
    }
  }
}

export default Registry;

function appendUniqueTailTags(
  tailTags: string[],
  tags: string[],
  seen: Set<string>,
  tailAdded: number,
) {
  let tailOverflow = false;
  for (const tag of tailTags) {
    if (seen.has(tag)) {
      continue;
    }
    if (tailAdded >= MAX_TAG_ITEMS) {
      tailOverflow = true;
      break;
    }
    seen.add(tag);
    tags.push(tag);
    tailAdded += 1;
  }
  return { tailOverflow, tailAdded };
}
