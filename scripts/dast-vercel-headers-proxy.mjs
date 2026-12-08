// Loopback reverse proxy that adds the response headers apps/web/vercel.json
// sets on the deployed site. `next start` does not read vercel.json, so a
// scanner pointed at it would report headers the real site sends. The DAST
// workflow scans localhost only, and this keeps those responses comparable.
//
// Usage: node scripts/dast-vercel-headers-proxy.mjs <vercel.json> <listen-port> <upstream-port>
import { readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { pathToFileURL } from 'node:url';

// Vercel sources are path-to-regexp patterns. The ones in use are literal
// paths, "(.*)", ":name*", regex groups such as "(jpg|png)", and
// non-capturing or lookahead groups such as "(?:png|jpg)" and "(?!api/)".
export function sourceToRegExp(source) {
  // "/:name*" is zero or more segments, so the slash is optional too.
  const pattern = source
    .replace(/\/:\w+\*/gu, '(?:/.*)?')
    .replace(/(?<!\?):\w+\*/gu, '.*')
    .replace(/(?<!\?):\w+/gu, '[^/]+');
  return new RegExp(`^${pattern}$`, 'u');
}

export function compileHeaderRules(config) {
  return (config.headers ?? []).map((rule) => ({
    matcher: sourceToRegExp(rule.source),
    headers: rule.headers,
  }));
}

export function headersFor(rules, pathname) {
  const result = {};
  for (const rule of rules) {
    if (rule.matcher.test(pathname)) {
      for (const { key, value } of rule.headers) {
        result[key.toLowerCase()] = value;
      }
    }
  }
  return result;
}

function main() {
  const [configPath, listenPort, upstreamPort] = process.argv.slice(2);
  if (!configPath || !listenPort || !upstreamPort) {
    console.error(
      'usage: dast-vercel-headers-proxy.mjs <vercel.json> <listen-port> <upstream-port>',
    );
    process.exit(2);
  }
  const rules = compileHeaderRules(JSON.parse(readFileSync(configPath, 'utf8')));

  createServer((incoming, outgoing) => {
    let pathname;
    try {
      ({ pathname } = new URL(incoming.url ?? '/', 'http://127.0.0.1'));
    } catch {
      outgoing.writeHead(400).end();
      return;
    }
    const upstream = request(
      {
        host: '127.0.0.1',
        port: Number(upstreamPort),
        method: incoming.method,
        path: incoming.url,
        headers: incoming.headers,
      },
      (response) => {
        const headers = { ...response.headers, ...headersFor(rules, pathname) };
        outgoing.writeHead(response.statusCode ?? 502, headers);
        response.pipe(outgoing);
      },
    );
    upstream.on('error', () => {
      outgoing.writeHead(502).end();
    });
    incoming.pipe(upstream);
  }).listen(Number(listenPort), '127.0.0.1', () => {
    console.log(`Proxying 127.0.0.1:${listenPort} to 127.0.0.1:${upstreamPort}`);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
