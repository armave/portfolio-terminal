import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const APP_SCOPE_PATH = '/portfolio-terminal/';
const READINESS_QUERY = 'PORTFOLIO_TERMINAL_QUERY_UPDATE_READINESS';
const READINESS_RESULT = 'PORTFOLIO_TERMINAL_UPDATE_READINESS_RESULT';
const READINESS_REQUEST = 'PORTFOLIO_TERMINAL_CAN_RELOAD';
const READINESS_RESPONSE = 'PORTFOLIO_TERMINAL_RELOAD_READINESS';

const v2WorkerPath = path.resolve('dist/sw.js');
const versionBWorker = await readFile(v2WorkerPath);
const versionAWorker = Buffer.from(`
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
`, 'utf8');

let serveVersionB = false;
const harnessHtml = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>PWA update lifecycle harness</title></head>
<body>
  <main id="status">Starting service worker</main>
  <script>
    const QUERY = ${JSON.stringify(READINESS_REQUEST)};
    const RESPONSE = ${JSON.stringify(READINESS_RESPONSE)};
    let canReload = true;
    window.__controllerChanges = 0;
    window.__registration = null;
    window.__ready = false;
    window.__error = null;

    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type !== QUERY) return;
      const port = event.ports[0];
      if (!port) return;
      port.postMessage({ type: RESPONSE, safeToReload: canReload });
      port.close();
    });
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      window.__controllerChanges += 1;
    });

    window.setPwaCanReload = (value) => { canReload = value; };
    window.waitingWorker = () => window.__registration?.waiting ?? null;
    window.requestWaitingActivation = () => {
      const waiting = window.waitingWorker();
      if (!waiting) throw new Error('No waiting version-B service worker.');
      waiting.postMessage({ type: 'SKIP_WAITING' });
    };
    window.probeWaitingWorker = () => {
      const waiting = window.waitingWorker();
      if (!waiting) throw new Error('No waiting version-B service worker.');
      return window.probeWorker(waiting);
    };
    window.probeActiveWorker = () => {
      const active = navigator.serviceWorker.controller;
      if (!active) throw new Error('No active service-worker controller.');
      return window.probeWorker(active);
    };
    window.probeWorker = (worker) => new Promise((resolve) => {
      const channel = new MessageChannel();
      const timeout = setTimeout(() => {
        channel.port1.close();
        channel.port2.close();
        resolve({ safeToReload: false, timedOut: true });
      }, 4_000);
      channel.port1.onmessage = (event) => {
        clearTimeout(timeout);
        const response = event.data;
        channel.port1.close();
        channel.port2.close();
        resolve(response);
      };
      worker.postMessage({ type: ${JSON.stringify(READINESS_QUERY)} }, [channel.port2]);
    });

    (async () => {
      try {
        const registration = await navigator.serviceWorker.register(
          '/portfolio-terminal/sw.js',
          { scope: '/portfolio-terminal/', updateViaCache: 'none' }
        );
        window.__registration = registration;
        await navigator.serviceWorker.ready;
        if (!navigator.serviceWorker.controller) {
          await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Version-A did not control the test page.')), 8_000);
            navigator.serviceWorker.addEventListener('controllerchange', () => {
              clearTimeout(timeout);
              resolve();
            }, { once: true });
          });
        }
        window.__ready = true;
        document.querySelector('#status').textContent = 'Version A controls this page';
      } catch (error) {
        window.__error = String(error?.message || error);
      }
    })();
  </script>
</body>
</html>`;

function contentType(filePath) {
  if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
  if (filePath.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
  if (filePath.endsWith('.json') || filePath.endsWith('.webmanifest')) return 'application/json; charset=utf-8';
  if (filePath.endsWith('.svg')) return 'image/svg+xml';
  if (filePath.endsWith('.png')) return 'image/png';
  if (filePath.endsWith('.ico')) return 'image/x-icon';
  return 'application/octet-stream';
}

export async function runPwaUpdateSmoke() {
  const distRoot = path.resolve('dist');
  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
      if (pathname === APP_SCOPE_PATH + 'update-harness.html') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        response.end(harnessHtml);
        return;
      }
      if (pathname === APP_SCOPE_PATH + 'sw.js') {
        response.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-store, no-cache, must-revalidate'
        });
        response.end(serveVersionB ? versionBWorker : versionAWorker);
        return;
      }

      if (!pathname.startsWith(APP_SCOPE_PATH)) {
        response.writeHead(404);
        response.end('Not found');
        return;
      }
      const relativePath = decodeURIComponent(pathname.slice(APP_SCOPE_PATH.length));
      const filePath = path.resolve(distRoot, relativePath || 'index.html');
      if (!filePath.startsWith(distRoot + path.sep) && filePath !== path.join(distRoot, 'index.html')) {
        response.writeHead(403);
        response.end('Forbidden');
        return;
      }
      const bytes = await readFile(filePath);
      response.writeHead(200, {
        'content-type': contentType(filePath),
        'cache-control': 'no-cache'
      });
      response.end(bytes);
    } catch {
      response.writeHead(404);
      response.end('Not found');
    }
  });

  let browser;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const appUrl = `http://127.0.0.1:${address.port}${APP_SCOPE_PATH}update-harness.html`;

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ serviceWorkers: 'allow' });
    const first = await context.newPage();
    const second = await context.newPage();
    await Promise.all([
      first.goto(appUrl, { waitUntil: 'domcontentloaded' }),
      second.goto(appUrl, { waitUntil: 'domcontentloaded' })
    ]);
    await Promise.all([first, second].map((page) =>
      page.waitForFunction(() => window.__ready === true, undefined, { timeout: 10_000 })
    ));

    // Publish version B while both pages are still controlled by version A.
    serveVersionB = true;
    await first.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration('/portfolio-terminal/');
      if (!registration) throw new Error('App service-worker registration disappeared.');
      await registration.update();
    });
    await first.waitForFunction(
      () => Boolean(window.waitingWorker()),
      undefined,
      { timeout: 30_000 }
    );

    // The other tab must be allowed to finish an edit before both tabs reload.
    await second.evaluate(() => window.setPwaCanReload(false));
    const blocked = await first.evaluate(() => window.probeWaitingWorker());
    assert.equal(blocked?.safeToReload, false, 'a busy peer tab must hold the waiting update');

    await second.evaluate(() => window.setPwaCanReload(true));
    const safe = await first.evaluate(() => window.probeWaitingWorker());
    assert.equal(safe?.type, READINESS_RESULT);
    assert.equal(safe?.safeToReload, true, 'all idle peer tabs must authorize the coordinated update');
    assert.equal(safe?.clientCount, 2);

    const controllerChangesBeforeActivation = await Promise.all([first, second].map((page) =>
      page.evaluate(() => window.__controllerChanges)
    ));
    await first.evaluate(() => window.requestWaitingActivation());
    await Promise.all([first, second].map((page, index) =>
      page.waitForFunction(
        (previousChanges) => window.__controllerChanges > previousChanges,
        controllerChangesBeforeActivation[index],
        { timeout: 10_000 }
      )
    ));

    // Version A does not implement this readiness protocol. A successful
    // response from the active controller therefore proves version B took over.
    const activeResult = await first.evaluate(() => window.probeActiveWorker());
    assert.equal(activeResult?.type, READINESS_RESULT);
    assert.equal(activeResult?.safeToReload, true);
    assert.equal(activeResult?.clientCount, 2);

    await context.close();
    console.log('[PWA update smoke] Version A → version B installed, coordinated across two tabs, and activated.');
  } finally {
    await browser?.close();
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
  }
}
