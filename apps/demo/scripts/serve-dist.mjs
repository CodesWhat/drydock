// Serves apps/demo/dist on loopback the way Vercel does: the headers and the
// SPA rewrite come from vercel.json, so a scanner sees the same responses the
// deployed demo sends. Used by the DAST workflow, which scans localhost only.
import { readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const demoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const distRoot = join(demoRoot, 'dist');
const config = JSON.parse(readFileSync(join(demoRoot, 'vercel.json'), 'utf8'));
const port = Number(process.env.PORT ?? 3000);

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const headerRules = (config.headers ?? []).map((rule) => ({
  // Vercel sources are path-to-regexp patterns; the two used here are an exact
  // path and the catch-all "/(.*)".
  matcher: new RegExp(`^${rule.source.replace(/\.(?!\*)/gu, '\\.')}$`, 'u'),
  headers: rule.headers,
}));

function fileFor(pathname) {
  const target = normalize(join(distRoot, pathname));
  if (target !== distRoot && !target.startsWith(distRoot + sep)) {
    return null;
  }
  try {
    return statSync(target).isFile() ? target : null;
  } catch {
    return null;
  }
}

createServer((request, response) => {
  let decoded;
  try {
    const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1');
    decoded = decodeURIComponent(pathname);
  } catch {
    response.writeHead(400).end();
    return;
  }

  for (const rule of headerRules) {
    if (rule.matcher.test(decoded)) {
      for (const { key, value } of rule.headers) {
        response.setHeader(key, value);
      }
    }
  }

  const file = fileFor(decoded) ?? join(distRoot, 'index.html');
  response.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream');
  response.end(readFileSync(file));
}).listen(port, '127.0.0.1', () => {
  console.log(`Serving ${distRoot} on http://127.0.0.1:${port}`);
});
