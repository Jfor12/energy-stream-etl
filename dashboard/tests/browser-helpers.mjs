// Shared set-up for the browser tests: serves the page from this folder, opens it in Chromium (or Safari's engine, with
// TEST_BROWSER=webkit) at a phone and a computer size, and fails a test on any script error, missing file or sideways scrolling.
// Nothing leaves the computer: requests to other sites are blocked unless a test answers them itself.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const require = createRequire(import.meta.url);
const engine = require('playwright')[process.env.TEST_BROWSER || 'chromium'];

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
export const SIZES = {
  phone: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
  computer: { viewport: { width: 1440, height: 900 } },
};

export async function serve(root) {
  const server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url, 'http://x').pathname));
    try {
      const body = await readFile(join(root, path.endsWith('/') ? `${path}index.html` : path));
      response.writeHead(200, { 'content-type': TYPES[extname(path)] || (path.endsWith('/') ? 'text/html' : 'application/octet-stream') }).end(body);
    } catch { response.writeHead(404).end(); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const browser = await engine.launch();
  after(async () => { await browser.close(); server.close(); });
  return { browser, origin: `http://127.0.0.1:${server.address().port}` };
}

export async function noSidewaysScroll(page) {
  const [content, screen] = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  assert.ok(content <= screen, `the page is ${content}px wide on a ${screen}px screen`);
}

// Returns journey(name, run, options): runs the test at both sizes, or only at options.sizes. `prepare(page)` runs
// before each one. A test that expects an error lists it in `allow` (regular expressions).
export function journeys({ browser, origin, context: defaults = {}, prepare }) {
  return (name, run, { sizes = Object.keys(SIZES), allow = [], ...options } = {}) => {
    for (const size of sizes) {
      test(`${name} (${size})`, { timeout: 60_000 }, async () => {
        const context = await browser.newContext({ locale: 'en-GB', timezoneId: 'Europe/London', reducedMotion: 'reduce', ...defaults, ...SIZES[size], ...options });
        const problems = [];
        try {
          const page = await context.newPage();
          page.setDefaultTimeout(8000);
          const note = text => { if (!allow.some(pattern => pattern.test(text))) problems.push(text); };
          page.on('pageerror', error => note(`script error: ${error.message}`));
          page.on('console', message => { if (message.type() === 'error') note(`console: ${message.text()}`); });
          page.on('response', response => { if (response.status() >= 400 && response.url().startsWith(origin)) note(`${response.status()} ${response.url()}`); });
          await context.route(url => url.origin !== origin && url.protocol.startsWith('http'), route => route.abort());
          await prepare?.(page, context);
          await run({ page, context, size, origin });
          await noSidewaysScroll(page);
        } finally { await context.close(); }
        assert.deepEqual(problems, []);
      });
    }
  };
}
