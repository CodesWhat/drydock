import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { AxiosRequestConfig } from 'axios';
import { parseProxyConfiguration } from '../triggers/providers/ci-rebuild-shared.js';

const PROXY_ENV_KEYS = [
  'DD_HTTP_PROXY',
  'DD_HTTPS_PROXY',
  'DD_NO_PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'ALL_PROXY',
  'all_proxy',
];

/** How long a CONNECT handshake may take when the request names no timeout. */
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;

function isHttpProxyUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function readEnv(env: NodeJS.ProcessEnv, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) {
      return value;
    }
  }
  return undefined;
}

/**
 * Validate a configured proxy URL. Throws without echoing the value, so a
 * password embedded in a malformed URL never reaches an error message or log.
 */
export function assertValidProxyUrl(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label}: proxy must be a non-empty http(s) URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label}: proxy is not a valid URL`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error(`${label}: proxy must be an http:// or https:// URL`);
  }
  return value;
}

/** True when `host` is an IP literal inside the `address/prefix` CIDR; malformed CIDRs never match. */
function matchesCidr(host: string, cidr: string): boolean {
  const [address, prefixText, ...extra] = cidr.split('/');
  const hostFamily = net.isIP(host);
  const family = net.isIP(address);
  if (!family || hostFamily !== family) return false;
  if (extra.length > 0 || !/^\d+$/.test(prefixText)) {
    return false;
  }
  const prefix = Number(prefixText);
  if (prefix > (family === 4 ? 32 : 128)) {
    return false;
  }
  const list = new net.BlockList();
  list.addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6');
  return list.check(host, family === 4 ? 'ipv4' : 'ipv6');
}

function matchesHostEntry(entry: string, targetHost: string, targetPort: string): boolean {
  const portMatch = /^(.*):(\d+)$/.exec(entry);
  const hostPattern = (portMatch ? portMatch[1] : entry)
    .replace(/^\*?\./, '')
    .replace(/^\[|\]$/g, '');
  if (portMatch && portMatch[2] !== targetPort) return false;
  return targetHost === hostPattern || targetHost.endsWith(`.${hostPattern}`);
}

/**
 * NO_PROXY matching: comma separated hosts. `*` matches everything, `example.com`
 * and `.example.com` match the domain and its subdomains, `host:port` pins a port,
 * and an IPv6 address or an IPv4/IPv6 CIDR (`10.0.0.0/8`, `fd00::/8`) matches
 * IP-literal targets. An IPv6 address with a port needs brackets.
 */
export function shouldBypassProxy(target: URL, noProxy: string | undefined): boolean {
  if (!noProxy) {
    return false;
  }
  const targetHost = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const targetPort = target.port || (target.protocol === 'https:' ? '443' : '80');
  for (const rawEntry of noProxy.split(/[,\s]+/)) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) {
      continue;
    }
    if (entry === '*') {
      return true;
    }
    // A bare IPv6 address has colons of its own, so it can't carry a port.
    const range = net.isIPv6(entry) ? `${entry}/128` : entry;
    if (range.includes('/')) {
      if (matchesCidr(targetHost, range)) {
        return true;
      }
      continue;
    }
    if (matchesHostEntry(entry, targetHost, targetPort)) return true;
  }
  return false;
}

export function hasProxyEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return PROXY_ENV_KEYS.some((key) => Boolean(env[key]?.trim()));
}

/**
 * Pick the proxy for a target URL: the per-registry `proxy` wins, then the
 * DD_* variables, then the standard HTTP(S)_PROXY variables, then ALL_PROXY,
 * which is where axios' own environment handling ends too. An ALL_PROXY that
 * is not http(s) (a SOCKS proxy) is not one this module can speak, so it is
 * skipped. NO_PROXY is honoured for every source.
 */
export function resolveProxyForUrl(
  targetUrl: string | undefined,
  configuredProxy?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!targetUrl) {
    return undefined;
  }
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return undefined;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return undefined;
  }
  if (shouldBypassProxy(target, readEnv(env, 'DD_NO_PROXY', 'NO_PROXY', 'no_proxy'))) {
    return undefined;
  }
  if (configuredProxy) {
    return configuredProxy;
  }
  const protocolProxy =
    target.protocol === 'https:'
      ? readEnv(env, 'DD_HTTPS_PROXY', 'HTTPS_PROXY', 'https_proxy')
      : readEnv(env, 'DD_HTTP_PROXY', 'HTTP_PROXY', 'http_proxy');
  if (protocolProxy) {
    return protocolProxy;
  }
  const allProxy = readEnv(env, 'ALL_PROXY', 'all_proxy');
  return allProxy && isHttpProxyUrl(allProxy) ? allProxy : undefined;
}

function decodeUserinfo(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

type CreateConnectionCallback = (error: Error | null, socket?: net.Socket) => void;

/**
 * https.Agent that reaches the origin through an HTTP CONNECT tunnel, then
 * runs TLS (with the registry's CA / mTLS / insecure settings) over it. axios'
 * built-in proxy option sends `GET https://...` to the proxy instead of
 * CONNECT, which authenticating forward proxies reject.
 */
export class ConnectProxyAgent extends https.Agent {
  private readonly proxyUrl: URL;

  /**
   * How long the proxy has to answer CONNECT. axios arms its own timeout only
   * once a socket is assigned, which for this agent is after the tunnel is up,
   * so a proxy that accepts TCP and never answers would otherwise hang forever.
   */
  readonly connectTimeoutMs: number;

  constructor(
    proxyUrl: string,
    options: https.AgentOptions = {},
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  ) {
    super({ keepAlive: true, ...options });
    this.proxyUrl = new URL(proxyUrl);
    this.connectTimeoutMs = connectTimeoutMs;
  }

  // Node calls createConnection(options, callback) on the agent when opening a socket.
  createConnection(options: any, callback: CreateConnectionCallback): any {
    const host = String(options.host ?? 'localhost');
    const port = options.port ?? 443;
    const authority = `${host.includes(':') ? `[${host}]` : host}:${port}`;
    const headers: Record<string, string> = { Host: authority };
    if (this.proxyUrl.username || this.proxyUrl.password) {
      const credentials = `${decodeUserinfo(this.proxyUrl.username)}:${decodeUserinfo(this.proxyUrl.password)}`;
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`;
    }
    const isHttpsProxy = this.proxyUrl.protocol === 'https:';
    // Never include userinfo in anything that can be logged.
    const proxyLabel = `${this.proxyUrl.protocol}//${this.proxyUrl.host}`;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish: CreateConnectionCallback = (error, socket) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      callback(error, socket);
    };

    const request = (isHttpsProxy ? https : http).request({
      host: this.proxyUrl.hostname.replace(/^\[|\]$/g, ''),
      port: this.proxyUrl.port || (isHttpsProxy ? 443 : 80),
      method: 'CONNECT',
      path: authority,
      headers,
    });
    request.once('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        finish(
          new Error(
            `Proxy ${proxyLabel} refused CONNECT to ${authority} (status ${response.statusCode})`,
          ),
        );
        return;
      }
      // The agent already sets servername for hostnames, so SNI survives the tunnel.
      finish(null, tls.connect({ ...options, socket }));
    });
    request.once('error', (error) => {
      finish(new Error(`Proxy ${proxyLabel} connection failed: ${error.message}`));
    });
    timer = setTimeout(() => {
      finish(
        new Error(
          `Proxy ${proxyLabel} did not answer CONNECT to ${authority} within ${this.connectTimeoutMs}ms`,
        ),
      );
      request.destroy();
    }, this.connectTimeoutMs);
    request.end();
    return undefined;
  }
}

const agentCache = new WeakMap<object, Map<string, ConnectProxyAgent>>();
const NO_BASE_AGENT = {};

function getConnectAgent(
  proxyUrl: string,
  baseAgent: unknown,
  timeoutMs: number | undefined,
): ConnectProxyAgent {
  const connectTimeoutMs = timeoutMs && timeoutMs > 0 ? timeoutMs : DEFAULT_CONNECT_TIMEOUT_MS;
  const agentKey = `${connectTimeoutMs}|${proxyUrl}`;
  const cacheKey = baseAgent && typeof baseAgent === 'object' ? baseAgent : NO_BASE_AGENT;
  let byProxy = agentCache.get(cacheKey);
  if (!byProxy) {
    byProxy = new Map();
    agentCache.set(cacheKey, byProxy);
  }
  let agent = byProxy.get(agentKey);
  if (!agent) {
    // Carry the registry's TLS settings (CA, client cert, insecure) over the tunnel.
    const baseOptions =
      baseAgent instanceof https.Agent
        ? (baseAgent as unknown as { options?: https.AgentOptions }).options
        : undefined;
    agent = new ConnectProxyAgent(proxyUrl, baseOptions, connectTimeoutMs);
    byProxy.set(agentKey, agent);
  }
  return agent;
}

/**
 * Route one axios request through the resolved proxy. https targets tunnel via
 * CONNECT; http targets use axios' forward-proxy mode. Axios' own env-proxy
 * handling is switched off whenever any proxy variable is present, so there is
 * a single code path and NO_PROXY decisions made here are not undone.
 */
export function withOutboundProxy(
  requestOptions: AxiosRequestConfig,
  configuredProxy?: string,
  env: NodeJS.ProcessEnv = process.env,
): AxiosRequestConfig {
  const proxyUrl = resolveProxyForUrl(requestOptions.url, configuredProxy, env);
  if (!proxyUrl) {
    return configuredProxy || hasProxyEnvironment(env)
      ? { ...requestOptions, proxy: false }
      : requestOptions;
  }
  if (new URL(requestOptions.url as string).protocol === 'https:') {
    return {
      ...requestOptions,
      proxy: false,
      httpsAgent: getConnectAgent(proxyUrl, requestOptions.httpsAgent, requestOptions.timeout),
    };
  }
  return { ...requestOptions, proxy: parseProxyConfiguration(proxyUrl, 'registry') };
}

/**
 * Proxy a request that names its URL separately (`axios.get(url, options)`):
 * resolve the proxy for `url` and return the options without a `url` field.
 */
export function withOutboundProxyFor(
  url: string,
  requestOptions: AxiosRequestConfig,
  env: NodeJS.ProcessEnv = process.env,
): AxiosRequestConfig {
  const { url: _url, ...proxied } = withOutboundProxy({ ...requestOptions, url }, undefined, env);
  return proxied;
}
