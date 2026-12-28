import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const size = Number(process.argv[2] ?? 500);
if (!Number.isInteger(size) || size < 200 || size > 2000)
  throw new RangeError('Expected 200 to 2000 containers');
const root = fileURLToPath(new URL('../apps/demo/', import.meta.url));
const { preview } = await import(createRequire(`${root}package.json`).resolve('vite'));
const server = await preview({
  root,
  configFile: false,
  preview: { host: '127.0.0.1', port: 4178 },
});
try {
  const browser = await chromium.launch({ channel: 'chromium' });
  try {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
    );
    await page.addInitScript((size) => {
      // Ignore the demo's empty 30s heartbeat, which otherwise reloads the entire inventory.
      window.addEventListener(
        'dd:sse-container-updated',
        (event) => {
          if (!event.detail?.id) event.stopImmediatePropagation();
        },
        true,
      );
      const original = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await original(...args);
        const url = new URL(response.url, location.href);
        if (url.pathname !== '/api/v1/containers') return response;
        const { data } = await response.json();
        if (!data.length) throw Error('Missing demo container');
        const start = Number(url.searchParams.get('offset'));
        const count = Math.max(
          0,
          Math.min(size - start, Number(url.searchParams.get('limit')) || size),
        );
        const rows = Array.from({ length: count }, (_, i) => {
          const name = `fleet-${String(i + start).padStart(5, '0')}`;
          return {
            ...data[0],
            id: name,
            name,
            displayName: name,
            displayIcon: '',
            status: 'running',
          };
        });
        window.fleet ??= [];
        window.fleet.splice(start, count, ...rows);
        return Response.json({ data: rows });
      };
    }, size);
    const started = Date.now();
    await page.goto(`${server.resolvedUrls.local[0]}containers`);
    await page.waitForFunction(
      (size) =>
        document.querySelectorAll('tbody tr').length === size && window.fleet?.length === size,
      size,
      { timeout: 90000 },
    );
    const loadedMs = Date.now() - started;
    const metrics = await page.evaluate(async () => {
      const scroller = document.querySelector('tbody').closest('.dd-scroll-stable');
      const frame = () =>
        new Promise((resolve) => requestAnimationFrame(() => resolve(performance.now())));
      const scroll = async () => {
        const times = [];
        let last = await frame();
        const distance = scroller.scrollHeight - scroller.clientHeight;
        if (distance < 10000) throw Error('Missing scroll range');
        for (let n = 1; n <= 120; n++) {
          scroller.scrollTop = distance * (1 - Math.abs(1 - n / 60));
          const now = await frame();
          times.push(now - last);
          last = now;
        }
        times.sort((a, b) => a - b);
        return {
          median: times[59],
          p95: times[113],
          max: times.at(-1),
          over50: times.filter((t) => t > 50).length,
        };
      };
      const burst = async (status) => {
        const start = await frame();
        for (const item of window.fleet)
          window.dispatchEvent(
            new CustomEvent('dd:sse-container-updated', { detail: { ...item, status } }),
          );
        const dispatch = performance.now() - start;
        await frame();
        const elapsed = (await frame()) - start;
        const rows = document.querySelectorAll('tbody tr');
        if (
          rows.length !== window.fleet.length ||
          ![...rows].every(
            (row, index) =>
              row.textContent.includes(window.fleet[index].name) &&
              row.textContent.toLowerCase().includes(status),
          )
        )
          throw Error(`Incorrect inventory after ${status} burst`);
        return { dispatch, elapsed };
      };
      return {
        scroll: await scroll(),
        warm: await scroll(),
        stop: await burst('stopped'),
        start: await burst('running'),
      };
    });
    if (errors.length) throw Error(errors.join('\n'));
    console.log(JSON.stringify({ chrome: browser.version(), size, loadedMs, ...metrics }, null, 2));
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
