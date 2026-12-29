import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { captureBrowserFailureDiagnostics } from './browser-failure-diagnostics.mjs';

const host = '127.0.0.1';
const port = Number(process.env.BROWSER_SMOKE_PORT || 4173);
const appUrl = `http://${host}:${port}/portfolio-terminal/`;
const isBeforeVisualSnapshot = (process.env.UX_SCREENSHOT_DIR ?? '').endsWith('/before');
const expectResponsiveShell = !isBeforeVisualSnapshot;
// Chart navigation was merged into both dev and main before this baseline; expect it in both captures.
const expectsPortfolioChartNavigation = true;
const workerOrigin = 'https://trading-proxy.armenavetisyan-sa.workers.dev';

const server = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', 'preview', '--host', host, '--port', String(port), '--strictPort'],
  { stdio: 'inherit', env: { ...process.env, CI: 'true' } }
);

let browser;
let page;
let tracing;
let traceStarted = false;

async function waitForPreview() {
  let lastError;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error(`Vite preview exited with code ${server.exitCode}.`);
    }
    try {
      const response = await fetch(appUrl);
      if (response.ok) return;
      lastError = new Error(`Vite preview returned HTTP ${response.status}.`);
    } catch (error) {
      lastError = error;
    }
    await delay(500);
  }
  throw new Error(`Vite preview did not become ready: ${lastError?.message || 'unknown error'}`);
}

function authUser(id, name, role) {
  return { id, name, role, language: 'en', createdAt: '2026-11-02T00:00:00.000Z' };
}

async function mockWorkerApi(page) {
  const adminUser = authUser('admin-smoke', 'Smoke Admin', 'admin');
  const guestUser = authUser('guest-smoke', 'Smoke Guest', 'guest');
  const calls = [];
  let bootstrapComplete = false;
  let currentUser = null;
  let currentToken = '';
  let stateRevision = 0;
  let stateExists = false;
  let stateCiphertext = '';
  let historyRevision = 0;
  let historyExists = false;
  let historyCiphertext = '';
  let failNextBrokerAccount = false;
  let includeSyntheticClosedSale = false;
  let failNextBrokerTrades = false;
  let failNextStateConflict = false;
  const nextActionDelayMs = new Map();
  let brokerAccountFailures = 0;
  let stateConflictCount = 0;
  let guestPublication = null;

  const accountPayload = {
    data: { result: { ps: {
      loaded: true,
      acc: [{ curr: 'USD', s: '10000', currval: '10000' }],
      pos: [{
        curr: 'USD', i: 'AAPL.US', name: 'Apple', q: '5',
        mkt_price: '11', market_value: '55', bal_price_a: '10',
        profit_close: '5', acc_pos_id: 7001
      }, {
        curr: 'USD', i: 'MSFT.US', name: 'Microsoft', q: '2',
        mkt_price: '21', market_value: '42', bal_price_a: '20',
        profit_close: '2', acc_pos_id: 7002
      }]
    } } }
  };
  const tradesPayload = {
    data: { trades: { trade: [{
      trade_id: 'smoke-buy-aapl-1',
      instr_nm: 'AAPL.US',
      type: '1',
      quantity: '5',
      p: '10',
      date: '2026-11-02T09:00:00.000Z',
      v: '50',
      curr_c: 'USD',
      commiss: '0.10',
      profit: '0'
    }, {
      trade_id: 'smoke-buy-msft-1',
      instr_nm: 'MSFT.US',
      type: '1',
      quantity: '2',
      p: '20',
      date: '2026-11-02T10:00:00.000Z',
      v: '40',
      curr_c: 'USD',
      commiss: '0.10',
      profit: '0'
    }] } }
  };
  const closedSalePayload = [{
    trade_id: 'smoke-buy-tsla-1',
    instr_nm: 'TSLA.US',
    type: '1',
    quantity: '5',
    p: '10',
    date: '2026-11-02T10:30:00.000Z',
    v: '50',
    curr_c: 'USD',
    commiss: '0.10',
    profit: '0'
  }, {
    trade_id: 'smoke-sell-tsla-1',
    instr_nm: 'TSLA.US',
    type: '2',
    quantity: '5',
    p: '11',
    date: '2026-11-02T11:00:00.000Z',
    v: '55',
    curr_c: 'USD',
    commiss: '0.10',
    profit: '5'
  }];
  const json = async (route, status, payload, extraHeaders = {}, call = null) => {
    if (call) {
      call.responseStatus = status;
      call.responsePayload = payload;
    }
    const origin = route.request().headers().origin || '*';
    await route.fulfill({
      status,
      headers: {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-App-Auth, If-Match',
        'Access-Control-Expose-Headers': 'ETag',
        ...extraHeaders
      },
      contentType: 'application/json',
      body: JSON.stringify(payload)
    });
  };
  const etag = (revision) => '"' + revision + '"';
  const parseRevision = (value) => {
    const revision = Number(String(value || '0').replace(/^W\//, '').replaceAll('"', ''));
    return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
  };

  await page.route(workerOrigin + '/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method().toUpperCase();
    const pathname = url.pathname;
    const headers = request.headers();
    const token = headers['x-app-auth'] || headers.authorization?.replace(/^Bearer\s+/i, '') || '';
    let body = {};
    try { body = request.postDataJSON() || {}; } catch { body = {}; }
    const call = { method, pathname, token, body, action: url.searchParams.get('action') || '' };
    calls.push(call);

    if (method === 'OPTIONS') {
      const origin = headers.origin || '*';
      await route.fulfill({
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-App-Auth, If-Match',
          'Access-Control-Expose-Headers': 'ETag'
        }
      });
      call.responseStatus = 204;
      return;
    }
    if (pathname === '/api/auth/status' && method === 'GET') {
      await json(route, 200, { setupRequired: !bootstrapComplete, userCount: bootstrapComplete ? 1 : 0 }, {}, call);
      return;
    }
    if (pathname === '/api/auth/bootstrap' && method === 'POST') {
      if (bootstrapComplete || body.bootstrapSecret !== 'smoke-bootstrap-secret') {
        await json(route, 401, { error: 'Invalid bootstrap credentials.' }, {}, call);
        return;
      }
      bootstrapComplete = true;
      currentUser = adminUser;
      currentToken = 'smoke-admin-session';
      await json(route, 200, { token: currentToken, user: adminUser, expiresAt: Date.now() + 3600000 }, {}, call);
      return;
    }
    if (pathname === '/api/auth/login' && method === 'POST') {
      if (body.name !== 'Smoke Guest' || body.password !== 'valid-smoke-password') {
        await json(route, 401, { error: 'Invalid account credentials.' }, {}, call);
        return;
      }
      currentUser = guestUser;
      currentToken = 'smoke-guest-session';
      await json(route, 200, { token: currentToken, user: guestUser, expiresAt: Date.now() + 3600000 }, {}, call);
      return;
    }
    if (pathname === '/api/auth/startup-bundle' && method === 'GET') {
      if (!currentUser || token !== currentToken) {
        await json(route, 401, { error: 'Not signed in.' }, { 'Cache-Control': 'no-store' }, call);
        return;
      }
      if (currentUser.role === 'admin') {
        await json(route, 200, {
          user: currentUser,
          cloudKey: 'smoke-workspace-encryption-key',
          state: stateExists ? { encryptedPayload: stateCiphertext } : null,
          stateRevision
        }, { 'Cache-Control': 'no-store' }, call);
        return;
      }
      const ownPublication = guestPublication?.snapshots?.find((item) => item.guestId === currentUser.id);
      await json(route, 200, {
        user: currentUser,
        guestPortfolio: {
          snapshot: ownPublication?.snapshot || { updatedAt: 1, tranches: [] },
          ledger: ownPublication?.ledgerUpserts || [],
          ledgerUpdatedAt: guestPublication ? Date.now() : 1,
          revision: 0
        }
      }, { 'Cache-Control': 'no-store' }, call);
      return;
    }
    if (pathname === '/api/auth/me' && method === 'GET') {
      if (!currentUser || token !== currentToken) {
        await json(route, 401, { error: 'Not signed in.' }, {}, call);
        return;
      }
      await json(route, 200, { user: currentUser }, {}, call);
      return;
    }
    if (pathname === '/api/auth/cloud-key' && method === 'GET') {
      if (!currentUser || token !== currentToken) {
        await json(route, 401, { error: 'Not signed in.' }, {}, call);
        return;
      }
      await json(route, 200, { key: 'smoke-workspace-encryption-key' }, {}, call);
      return;
    }
    if (pathname === '/api/auth/users' && method === 'GET') {
      if (currentUser?.role !== 'admin' || token !== currentToken) {
        await json(route, 403, { error: 'Administrator access required.' }, {}, call);
        return;
      }
      await json(route, 200, { users: [adminUser, guestUser] }, {}, call);
      return;
    }
    if (pathname === '/api/auth/logout' && method === 'POST') {
      if (token !== currentToken) {
        await json(route, 401, { error: 'Not signed in.' }, {}, call);
        return;
      }
      currentUser = null;
      currentToken = '';
      await json(route, 200, { success: true }, {}, call);
      return;
    }

    if (pathname === '/' && call.action) {
      if (!currentUser || token !== currentToken) {
        await json(route, 401, { error: 'Not signed in.' }, {}, call);
        return;
      }
      switch (call.action) {
        case 'freedom-positions':
          if (failNextBrokerAccount) {
            failNextBrokerAccount = false;
            brokerAccountFailures += 1;
            await json(route, 503, { error: 'Broker balance source unavailable in smoke test.' }, {}, call);
            return;
          }
          await json(route, 200, accountPayload, {}, call);
          return;
        case 'freedom-trades': {
          const delayMs = nextActionDelayMs.get(call.action) || 0;
          nextActionDelayMs.delete(call.action);
          if (delayMs > 0) await delay(delayMs);
          if (failNextBrokerTrades) {
            failNextBrokerTrades = false;
            await json(route, 503, { error: 'Trade history source unavailable in smoke test.' }, {}, call);
            return;
          }
          const payload = includeSyntheticClosedSale
            ? {
                data: {
                  trades: {
                    trade: [...tradesPayload.data.trades.trade, ...closedSalePayload]
                  }
                }
              }
            : tradesPayload;
          await json(route, 200, payload, {}, call);
          return;
        }
        case 'freedom-orders':
          await json(route, 200, { ok: true, data: { orders: { order: [] } } }, {}, call);
          return;
        case 'quote': {
          const symbols = String(url.searchParams.get('symbol') || '').split(',').filter(Boolean);
          await json(route, 200, symbols.map((symbol) => ({
            symbol: symbol.toUpperCase(),
            // Deterministic provider-owned daily move for the Yahoo quote fixture.
            price: {
              current: 11,
              previousClose: 10,
              change: 1,
              changePercent: 10,
              marketState: 'REGULAR'
            }
          })), {}, call);
          return;
        }
        case 'news':
          await json(route, 200, [{
            id: 'smoke-news-1',
            url: 'https://example.com/smoke-news',
            headline: 'Smoke Test Market Update',
            datetime: 1_799_999_940,
            source: 'Smoke Test Wire',
            summary: 'Deterministic news content for modal accessibility coverage.'
          }], {}, call);
          return;
        case 'stocktwits':
          await json(route, 200, { messages: [] }, {}, call);
          return;
        default:
          await json(route, 400, { error: 'Unsupported smoke action: ' + call.action }, {}, call);
          return;
      }
    }

    if (pathname === '/' && method === 'POST' && !call.action &&
        (url.searchParams.has('symbol') || typeof body.symbol === 'string')) {
      if (!currentUser || token !== currentToken) {
        await json(route, 401, { error: 'Not signed in.' }, {}, call);
        return;
      }
      const symbol = String(url.searchParams.get('symbol') || body.symbol || '').trim().toUpperCase();
      const current = symbol === 'AAPL' ? 11 : symbol === 'MSFT' ? 21 : 100;
      const target = symbol === 'AAPL' ? 15 : symbol === 'MSFT' ? 28 : 125;
      await json(route, 200, {
        symbol,
        price: {
          current, previousClose: current - 0.5, change: 0.5,
          changePercent: (0.5 / (current - 0.5)) * 100,
          preMarketPrice: null, preMarketChange: null, preMarketChangePercent: null,
          postMarketPrice: null, postMarketChange: null, postMarketChangePercent: null,
          regularMarketTime: 1_800_000_000, preMarketTime: null, postMarketTime: null, marketState: 'REGULAR'
        },
        valuation: { peTrailing: null, peForward: null, pegRatio: null, shortPercentOfFloat: null, priceToBook: null },
        financialHealth: { profitMargin: null, returnOnEquity: null, totalDebt: null },
        analystTargets: { mean: target, median: target, high: target * 1.1, low: target * 0.9, numberOfAnalysts: 24, consensusRecommendation: 'buy' },
        calendar: { earningsDate: null }, upgradesDowngrades: [], earningsHistory: [], profile: {}
      }, {}, call);
      return;
    }

    if (pathname === '/api/state') {
      if (currentUser?.role !== 'admin' || token !== currentToken) {
        await json(route, 403, { error: 'Administrator access required.' }, {}, call);
        return;
      }
      if (method === 'GET') {
        if (!stateExists) {
          await json(route, 404, { error: 'No cloud workspace has been saved yet.' }, { ETag: etag(stateRevision) }, call);
          return;
        }
        await json(route, 200, { encryptedPayload: stateCiphertext }, { ETag: etag(stateRevision) }, call);
        return;
      }
      if (method === 'POST') {
        if (failNextStateConflict) {
          failNextStateConflict = false;
          stateConflictCount += 1;
          await json(route, 412, { error: 'Cloud revision conflict.' }, { ETag: etag(stateRevision) }, call);
          return;
        }
        if (parseRevision(headers['if-match']) !== stateRevision) {
          stateConflictCount += 1;
          await json(route, 412, { error: 'Cloud revision conflict.' }, { ETag: etag(stateRevision) }, call);
          return;
        }
        stateRevision += 1;
        stateExists = true;
        stateCiphertext = String(body.encryptedPayload || '');
        await json(route, 200, { success: true, revision: stateRevision }, { ETag: etag(stateRevision) }, call);
        return;
      }
    }

    if (pathname === '/api/history') {
      if (currentUser?.role !== 'admin' || token !== currentToken) {
        await json(route, 403, { error: 'Administrator access required.' }, {}, call);
        return;
      }
      if (method === 'HEAD') {
        const status = historyExists ? 200 : 404;
        call.responseStatus = status;
        call.responsePayload = null;
        await route.fulfill({
          status,
          headers: {
            'Access-Control-Allow-Origin': headers.origin || '*',
            'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
            'Access-Control-Expose-Headers': 'ETag',
            'Cache-Control': 'no-store',
            ETag: etag(historyRevision)
          }
        });
        return;
      }
      if (method === 'GET') {
        if (!historyExists) {
          await json(route, 404, { error: 'No cloud history has been saved yet.' }, { ETag: etag(historyRevision) }, call);
          return;
        }
        await json(route, 200, { encryptedPayload: historyCiphertext }, { ETag: etag(historyRevision) }, call);
        return;
      }
      if (method === 'POST') {
        if (parseRevision(headers['if-match']) !== historyRevision) {
          await json(route, 412, { error: 'Cloud history revision conflict.' }, { ETag: etag(historyRevision) }, call);
          return;
        }
        historyRevision += 1;
        historyExists = true;
        historyCiphertext = String(body.encryptedPayload || '');
        await json(route, 200, { success: true, revision: historyRevision }, { ETag: etag(historyRevision) }, call);
        return;
      }
    }

    if (pathname === '/api/guest-portfolio') {
      if (method === 'GET' && currentUser?.role === 'guest' && token === currentToken) {
        const ownPublication = guestPublication?.snapshots?.find((item) => item.guestId === currentUser.id);
        await json(route, 200, {
          snapshot: ownPublication?.snapshot || { updatedAt: 1, tranches: [] },
          ledger: ownPublication?.ledgerUpserts || [],
          ledgerUpdatedAt: guestPublication ? Date.now() : 1
        }, {}, call);
        return;
      }
      if (method === 'POST' && currentUser?.role === 'admin' && token === currentToken) {
        guestPublication = body;
        await json(route, 200, { success: true, revisions: {} }, {}, call);
        return;
      }
      await json(route, 403, { error: 'This session cannot access the guest projection.' }, {}, call);
      return;
    }

    await json(route, 401, { error: 'External services are disabled in the browser smoke test.' }, {}, call);
  });

  return {
    calls,
    count: (method, pathname) => calls.filter((call) => call.method === method && call.pathname === pathname).length,
    countAction: (action) => calls.filter((call) => call.action === action).length,
    failNextBrokerAccount: () => { failNextBrokerAccount = true; },
    enableSyntheticClosedSale: () => { includeSyntheticClosedSale = true; },
    failNextBrokerTrades: () => { failNextBrokerTrades = true; },
    delayNextAction: (action, durationMs) => {
      if (typeof action !== 'string' || !Number.isFinite(durationMs) || durationMs < 0 || durationMs > 10_000) {
        throw new Error('Invalid smoke action delay.');
      }
      nextActionDelayMs.set(action, durationMs);
    },
    failNextStateConflict: () => { failNextStateConflict = true; },
    brokerAccountFailures: () => brokerAccountFailures,
    stateConflictCount: () => stateConflictCount,
    getGuestPublication: () => guestPublication
  };
}
async function waitForAuthOverlay(page, open) {
  await page.waitForFunction(
    (shouldBeOpen) => document.querySelector('#auth-container')?.classList.contains('auth-overlay-open') === shouldBeOpen,
    open,
    { timeout: 20_000 }
  );
  if (!open) {
    // The auth modal can close before the initial authenticated workspace has
    // finished hydrating. Match the Operations journey and wait for startup
    // readiness before making assertions about role-scoped requests.
    await page.locator('.startup-loading').waitFor({ state: 'detached', timeout: 20_000 });
  }
}

async function submitAuth(page, { name, password, bootstrapSecret }) {
  await page.locator('#authUserName').fill(name);
  await page.locator('#authPassword').fill(password);
  if (bootstrapSecret) await page.locator('#bootstrapSecret').fill(bootstrapSecret);
  await page.locator('.auth-submit-button').click();
}

async function waitForCondition(predicate, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + label + '.');
}

const UX_SCREENSHOT_VIEWPORTS = [
  { name: 'mobile', width: 390, height: 844 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'desktop', width: 1440, height: 900 }
];

async function captureUxReviewScreenshots(page, surface) {
  const outputDirectory = process.env.UX_SCREENSHOT_DIR;
  if (!outputDirectory) return;

  await mkdir(outputDirectory, { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 0));

  for (const viewport of UX_SCREENSHOT_VIEWPORTS) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.evaluate(async () => {
      if (document.fonts?.ready) await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() =>
        requestAnimationFrame(resolve)
      ));
    });

    const filename = surface + '-' + viewport.name + '-' +
      viewport.width + 'x' + viewport.height + '.png';
    const screenshotPath = join(outputDirectory, filename);
    await page.screenshot({
      path: screenshotPath,
      fullPage: false,
      animations: 'disabled',
      caret: 'hide'
    });
    console.log('[UX visual review] Captured ' + screenshotPath);
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));


}

async function captureExitComparisonModalReview(page) {
  const outputDirectory = process.env.UX_SCREENSHOT_DIR;
  const dialog = page.locator('#exitComparisonDialog');
  await dialog.waitFor({ state: 'visible', timeout: 10_000 });
  await assertVisibleControlsHaveNames(page, 'Compare Exits modal');
  await assertResponsiveSurface(page, '#exitComparisonDialog', 'Compare Exits modal');

  const isNewComparison = process.env.UX_EXPECT_NEW_HEADER !== 'false';
  const expectedRows = [
    'Projected Cash / Debt Balance',
    'Net P&L',
    'Gross Proceeds',
    'Buy Commission',
    'Sell Commission',
    'Estimated Margin Interest',
    'Total Fee Friction'
  ];

  for (const viewport of UX_SCREENSHOT_VIEWPORTS) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.evaluate(async () => {
      if (document.fonts?.ready) await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() =>
        requestAnimationFrame(resolve)
      ));
    });

    const layout = await dialog.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const resultsSection = Array.from(element.querySelectorAll('section'))
        .find((section) => section.querySelector('h3')?.textContent?.trim() === 'Comparison results');
      const resultsMessage = resultsSection?.textContent?.replace(/\\s+/g, ' ').trim() || '';
      const mobileCards = element.querySelector('[aria-label="Exit comparison by period"]');
      const desktopWrapper = element.querySelector('div.hidden.overflow-x-auto');
      const table = desktopWrapper?.querySelector('table');
      const isVisible = (node) => Boolean(node && node.getClientRects().length > 0 &&
        getComputedStyle(node).display !== 'none' && getComputedStyle(node).visibility !== 'hidden');
      const rows = Array.from(table?.querySelectorAll('tbody tr') || [])
        .map((row) => row.querySelector('th[scope="row"]')?.textContent?.trim() || '');
      const mobileRows = Array.from(mobileCards?.querySelectorAll('article dl') || [])
        .map((list) => Array.from(list.querySelectorAll('dt')).map((item) => item.textContent?.trim() || ''));
      const periodDates = Array.from(element.querySelectorAll('input[type="date"]'))
        .map((input) => input.value);
      const positionBounds = element.querySelector('.exit-comparison-position')?.getBoundingClientRect();
      const actionBounds = element.querySelector('.exit-comparison-toolbar-actions')?.getBoundingClientRect();
      const tickerSelectWidth = element.querySelector('#exitComparisonTicker')?.getBoundingClientRect().width || 0;
      const touchTargets = Array.from(element.querySelectorAll('button, input, select'))
        .filter((control) => control.getClientRects().length > 0)
        .map((control) => {
          const target = control.getBoundingClientRect();
          return {
            name: control.getAttribute('aria-label') || control.getAttribute('title') || control.textContent?.trim() || control.id,
            width: target.width,
            height: target.height
          };
        });
      return {
        viewportWidth: document.documentElement.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
        dialogBounds: { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom },
        mobileCardsVisible: isVisible(mobileCards),
        mobileCardCount: mobileCards?.querySelectorAll(':scope > article').length || 0,
        mobileRows,
        desktopTableVisible: isVisible(desktopWrapper),
        desktopRows: rows,
        periodDates,
        positionBounds: positionBounds ? { top: positionBounds.top, bottom: positionBounds.bottom, width: positionBounds.width } : null,
        actionBounds: actionBounds ? { top: actionBounds.top, bottom: actionBounds.bottom, width: actionBounds.width } : null,
        tickerSelectWidth,
        hasNetPnl: Boolean(resultsSection?.textContent?.includes('Net P&L')),
        hasBestNetPnl: Boolean(resultsSection?.textContent?.includes('BEST NET P&L')),
        hasBalanceDisclosure: element.textContent?.toLowerCase().includes('not portfolio equity') === true,
        resultsMessage,
        touchTargets
      };
    });

    if (layout.documentWidth > layout.viewportWidth + 1 ||
        layout.dialogBounds.left < -1 ||
        layout.dialogBounds.right > layout.viewportWidth + 1 ||
        layout.dialogBounds.top < -1 ||
        layout.dialogBounds.bottom > viewport.height + 1) {
      throw new Error('Compare Exits modal is clipped or causes page overflow at ' +
        viewport.width + 'px: ' + JSON.stringify(layout));
    }
    if (!layout.hasNetPnl || layout.periodDates.length !== 2 || layout.periodDates.some((date) => !date)) {
      throw new Error('Compare Exits did not render both dated periods and a Net P&L result: ' + JSON.stringify(layout));
    }
    if (isNewComparison && layout.touchTargets.some((target) => target.height < 43 || target.width < 43)) {
      throw new Error('Compare Exits has undersized touch targets at ' + viewport.width + 'px: ' + JSON.stringify(layout.touchTargets));
    }
    if (isNewComparison && viewport.width < 640 &&
        (!layout.positionBounds || !layout.actionBounds ||
          layout.tickerSelectWidth < layout.viewportWidth * 0.7 ||
          layout.actionBounds.top < layout.positionBounds.bottom - 1)) {
      throw new Error('Compare Exits position selector and quote provenance should have full width above the Swap/Reset actions on narrow screens: ' + JSON.stringify({
        positionBounds: layout.positionBounds,
        actionBounds: layout.actionBounds,
        tickerSelectWidth: layout.tickerSelectWidth
      }));
    }

    if (isNewComparison) {
      if (JSON.stringify(layout.desktopRows) !== JSON.stringify(expectedRows)) {
        throw new Error('Compare Exits result hierarchy did not match the accepted financial breakdown: ' + JSON.stringify(layout.desktopRows));
      }
      if (!layout.hasBestNetPnl || !layout.hasBalanceDisclosure) {
        throw new Error('Compare Exits is missing its Best Net P&L or cash/debt-vs-equity explanation.');
      }
      if (viewport.width < 640) {
        if (!layout.mobileCardsVisible || layout.mobileCardCount !== 2 ||
            layout.mobileRows.length !== 2 || layout.mobileRows.some((rows) => JSON.stringify(rows) !== JSON.stringify(expectedRows)) ||
            layout.desktopTableVisible) {
          throw new Error('Compare Exits must show equivalent two-period metric cards on narrow screens: ' + JSON.stringify(layout));
        }
      } else if (layout.mobileCardsVisible || !layout.desktopTableVisible) {
        throw new Error('Compare Exits must show its semantic comparison table above the mobile breakpoint: ' + JSON.stringify(layout));
      }
    }

    if (outputDirectory) {
      await mkdir(outputDirectory, { recursive: true });
      const baseName = 'admin-exit-comparison-' + viewport.name + '-' + viewport.width + 'x' + viewport.height;
      await dialog.evaluate((element) => {
        const contentRegion = element.querySelector(':scope > div');
        if (contentRegion) contentRegion.scrollTop = 0;
      });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() =>
        requestAnimationFrame(resolve)
      )));
      await page.screenshot({
        path: join(outputDirectory, baseName + '-inputs.png'),
        fullPage: false,
        animations: 'disabled',
        caret: 'hide'
      });
      await dialog.evaluate((element) => {
        const contentRegion = element.querySelector(':scope > div');
        const resultsSection = Array.from(element.querySelectorAll('section'))
          .find((section) => section.querySelector('h3')?.textContent?.trim() === 'Comparison results');
        if (contentRegion && resultsSection) {
          contentRegion.scrollTop = Math.max(0, resultsSection.offsetTop - 8);
        }
      });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() =>
        requestAnimationFrame(resolve)
      )));
      await page.screenshot({
        path: join(outputDirectory, baseName + '-results.png'),
        fullPage: false,
        animations: 'disabled',
        caret: 'hide'
      });
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await dialog.evaluate((element) => {
    const contentRegion = element.querySelector(':scope > div');
    if (contentRegion) contentRegion.scrollTop = 0;
  });
}

async function assertResponsiveLayout(page, width) {
  await page.setViewportSize({ width, height: 900 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
  const layout = await page.evaluate(() => {
    const viewportWidth = document.documentElement.clientWidth;
    const main = document.querySelector('#mainTerminalView');
    const navigation = document.querySelector('#tickerTabs');
    const mainBounds = main?.getBoundingClientRect();
    const navBounds = navigation?.getBoundingClientRect();
    const navControls = Array.from(navigation?.querySelectorAll('[data-nav-tab="true"]') || [])
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => {
        const bounds = element.getBoundingClientRect();
        const tickerStrip = element.closest('.workspace-nav-ticker-list');
        const tickerStripBounds = tickerStrip?.getBoundingClientRect();
        return {
          left: bounds.left,
          right: bounds.right,
          inScrollableTickerStrip: Boolean(tickerStrip),
          tickerStripWidth: tickerStripBounds?.width || 0,
          tickerStripDisplay: tickerStrip ? getComputedStyle(tickerStrip).display : ''
        };
      });
    const overflowCandidates = Array.from(document.body.querySelectorAll('*'))
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => {
        const bounds = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return {
          tag: element.tagName.toLowerCase(),
          id: element.id,
          className: typeof element.className === 'string' ? element.className.slice(0, 120) : '',
          left: Math.round(bounds.left * 10) / 10,
          right: Math.round(bounds.right * 10) / 10,
          width: Math.round(bounds.width * 10) / 10,
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
          overflowX: style.overflowX,
          whiteSpace: style.whiteSpace
        };
      })
      .filter((item) => item.right > viewportWidth + 1 || item.left < -1)
      .sort((a, b) => b.right - a.right)
      .slice(0, 16);
    return {
      viewportWidth,
      documentWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      bodyClientWidth: document.body.clientWidth,
      rootWidth: document.querySelector('#root')?.getBoundingClientRect().width ?? null,
      rootScrollWidth: document.querySelector('#root')?.scrollWidth ?? null,
      mainBounds: mainBounds ? { left: mainBounds.left, right: mainBounds.right } : null,
      navBounds: navBounds ? { left: navBounds.left, right: navBounds.right } : null,
      navControls,
      overflowCandidates
    };
  });

  if (layout.documentWidth > layout.viewportWidth + 1) {
    throw new Error(`Unexpected page-level horizontal overflow at ${width}px: ${layout.documentWidth}px content in ${layout.viewportWidth}px viewport. Diagnostics: ${JSON.stringify(layout)}`);
  }
  if (!layout.mainBounds || layout.mainBounds.left < -1 || layout.mainBounds.right > layout.viewportWidth + 1) {
    throw new Error(`The portfolio workspace is clipped at ${width}px.`);
  }
  if (!layout.navBounds || layout.navControls.some((control) =>
    !control.inScrollableTickerStrip &&
    (control.left < layout.navBounds.left - 1 || control.right > layout.navBounds.right + 1)
  )) {
    throw new Error(`Workspace navigation contains a clipped fixed destination at ${width}px.`);
  }
  if (layout.navControls.some((control) =>
    control.inScrollableTickerStrip &&
    control.tickerStripDisplay !== 'contents' &&
    control.tickerStripWidth < 1
  )) {
    throw new Error(`The ticker navigation strip is not visible at ${width}px.`);
  }
}

async function assertResponsiveSurface(page, selector, surface) {
  for (const width of [320, 336, 360, 375, 390, 414, 430, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
    const layout = await page.locator(selector).evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return {
        visible: element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden',
        viewportWidth: document.documentElement.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
        left: bounds.left,
        right: bounds.right
      };
    });
    if (!layout.visible) {
      throw new Error(`${surface} is not visible at ${width}px.`);
    }
    if (layout.documentWidth > layout.viewportWidth + 1) {
      throw new Error(`${surface} caused page-level horizontal overflow at ${width}px: ${layout.documentWidth}px content in ${layout.viewportWidth}px viewport.`);
    }
    if (layout.left < -1 || layout.right > layout.viewportWidth + 1) {
      throw new Error(`${surface} is clipped at ${width}px: ${JSON.stringify(layout)}`);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
}

async function assertStandardizedWorkspaceNavigation(page, role, { expectResponsiveShell = true } = {}) {
  const expectations = role === 'admin'
    ? ['balance', 'trades', 'settings']
    : ['balance', 'lots', 'settings'];
  const mobileExpectations = role === 'admin'
    ? ['portfolio', 'balance', 'trades', 'settings']
    : ['balance', 'lots', 'settings'];
  // The visual-diff workflow runs this helper against the base build before the PR build.
  // Apply new sticky-header/mobile-dock assertions only to the PR after-snapshot.

  for (const width of [320, 336, 360, 375, 390, 414, 430, 639, 640, 768, 769, 1024, 1100, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
    const navigation = await page.evaluate(() => {
      const nav = document.querySelector('#tickerTabs');
      const primaryNavigation = nav?.querySelector('.workspace-nav-primary-list');
      const primaryNavigationButtons = Array.from(primaryNavigation?.querySelectorAll('button[data-nav-tab="true"]') || []);
      const controls = Array.from(nav?.querySelectorAll('button[data-nav-tab="true"]') || []);
      const visibleControls = controls.filter((button) => button.getClientRects().length > 0);
      const navStyle = nav ? getComputedStyle(nav) : null;
      const status = document.querySelector('.workspace-header-status');
      const dockStyle = navStyle;
      const mobileNav = document.querySelector('.mobile-workspace-nav');
      const mobileNavStyle = mobileNav ? getComputedStyle(mobileNav) : null;
      const mobileNavBounds = mobileNav?.getBoundingClientRect();
      const mobileButtons = Array.from(mobileNav?.querySelectorAll('button[data-mobile-nav-kind]') || []);
      const header = document.querySelector('#boardHeaderBanner');
      const headerStyle = header ? getComputedStyle(header) : null;
      const tickerRail = nav?.querySelector('.workspace-nav-ticker-list');
      const tickerRailStyle = tickerRail ? getComputedStyle(tickerRail) : null;
      return {
        kinds: controls.map((button) => button.getAttribute('data-nav-kind')),
        buttons: visibleControls.map((button) => {
          const bounds = button.getBoundingClientRect();
          const icon = button.querySelector('svg.workspace-nav-button__icon');
          const label = button.querySelector('.workspace-nav-button__label');
          return {
            name: button.getAttribute('aria-label'),
            pressed: button.getAttribute('aria-pressed'),
            current: button.getAttribute('aria-current'),
            height: bounds.height,
            icon: Boolean(icon?.getClientRects().length),
            labelText: label?.textContent?.trim() || '',
            labelDisplay: label ? getComputedStyle(label).display : 'missing',
            labelFlexDirection: label ? getComputedStyle(label).flexDirection : 'missing',
            radius: getComputedStyle(button).borderRadius,
            kind: button.getAttribute('data-nav-kind')
          };
        }),
        mobileNavDisplay: mobileNavStyle?.display ?? 'missing',
        mobileNavPosition: mobileNavStyle?.position ?? null,
        mobileNavBottomGap: mobileNavBounds ? window.innerHeight - mobileNavBounds.bottom : null,
        mobileKinds: mobileButtons.map((button) => button.getAttribute('data-mobile-nav-kind')),
        primaryNavigationVisible: Boolean(primaryNavigation?.getClientRects().length),
        visiblePrimaryNavigationButtons: primaryNavigationButtons.filter((button) => button.getClientRects().length > 0).length,
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: document.documentElement.clientWidth,
        mobileButtons: mobileButtons.map((button) => {
          const bounds = button.getBoundingClientRect();
          return {
            label: button.textContent?.trim() || '',
            height: bounds.height,
            current: button.getAttribute('aria-current')
          };
        }),
        dockPosition: dockStyle?.position ?? null,
        tickerTabsDisplay: dockStyle?.display ?? 'missing',
        statusOutsideNavigation: Boolean(status && nav && !nav.contains(status)),
        marketStatus: Boolean(status?.querySelector('[data-market-status-role]')),
        cloudStatus: Boolean(status?.querySelector('#cloudStatus')),
        headerPosition: headerStyle?.position ?? null,
        headerZIndex: headerStyle?.zIndex ?? null,
        tickerTabsSnap: navStyle?.scrollSnapType ?? null,
        hasInnerTickerRail: Boolean(tickerRail),
        tickerRailOverflow: tickerRailStyle?.overflowX ?? null,
        tickerRailSnap: tickerRailStyle?.scrollSnapType ?? null,
        marginActive: nav?.getAttribute('data-margin-active') === 'true',
        hasPortfolioPtCopy: document.querySelector('#cashCushionContainer')?.innerText.includes('Margin PT') ?? false
      };
    });

    if (navigation.documentWidth > navigation.viewportWidth + 1) {
      throw new Error('Workspace navigation caused page-level horizontal overflow at ' + width + 'px: ' + JSON.stringify(navigation));
    }
    const kindSet = new Set(navigation.kinds);
    for (const expected of expectations) {
      if (!kindSet.has(expected)) {
        throw new Error(role + ' navigation is missing ' + expected + ' at ' + width + 'px: ' + JSON.stringify(navigation));
      }
    }
    if (!navigation.statusOutsideNavigation || !navigation.marketStatus ||
        (role === 'admin' && !navigation.cloudStatus)) {
      throw new Error('Market status and role-permitted KV sync must stay in the separate shared header status group.');
    }
    if (role === 'admin' && !['margin', 'margin-ticker', 'portfolio'].some(kind => navigation.kinds.includes(kind))) {
      throw new Error('Administrator navigation must retain its Margin workspace destination.');
    }
    for (const button of navigation.buttons) {
      if (!button.name || !button.icon || !button.labelText || button.height < 43 ||
          !button.radius || button.pressed === null) {
        throw new Error('Visible workspace navigation control is missing its icon/label/size/selected-state contract: ' + JSON.stringify(button));
      }
    }
    if (role === 'guest' && navigation.hasPortfolioPtCopy) {
      throw new Error('Guest Stocks must not display the administrator Margin PT.');
    }
    if (expectResponsiveShell && navigation.dockPosition === 'fixed') {
      throw new Error('The header destination group must not become a fixed footer at ' + width + 'px: ' + JSON.stringify(navigation));
    }

    if (expectResponsiveShell && width < 640) {
      if (navigation.mobileNavDisplay === 'none' || navigation.mobileNavPosition !== 'fixed' ||
          navigation.mobileNavBottomGap < 6 || navigation.mobileNavBottomGap > 48) {
        throw new Error('The floating mobile destination dock must clear the viewport edge and safe area below 640px: ' + JSON.stringify(navigation));
      }
      if (navigation.primaryNavigationVisible || navigation.visiblePrimaryNavigationButtons !== 0) {
        throw new Error('The phone dock must be the only visible primary destination navigation surface: ' + JSON.stringify(navigation));
      }
      if (navigation.marginActive ? navigation.tickerTabsDisplay === 'none' : navigation.tickerTabsDisplay !== 'none') {
        throw new Error('The inactive phone ticker surface must collapse while an active Margin ticker rail remains visible: ' + JSON.stringify(navigation));
      }
      if (JSON.stringify(navigation.mobileKinds) !== JSON.stringify(mobileExpectations)) {
        throw new Error(role + ' mobile destinations do not match the account permission set: ' + JSON.stringify(navigation));
      }
      if (navigation.mobileButtons.some(button => !button.label || button.height < 48) ||
          navigation.mobileButtons.filter(button => button.current === 'page').length !== 1) {
        throw new Error('Mobile destinations must be labeled, touch-sized, and expose exactly one active page: ' + JSON.stringify(navigation));
      }
      if (navigation.headerPosition !== 'static') {
        throw new Error('The workspace header should remain in normal document flow on phones.');
      }
      if (role === 'admin' && navigation.marginActive &&
          (navigation.buttons.some(button => button.kind !== 'margin-ticker') ||
           navigation.tickerTabsSnap !== 'x proximity' ||
           (navigation.hasInnerTickerRail &&
            (navigation.tickerRailOverflow !== 'auto' || navigation.tickerRailSnap !== 'x proximity')))) {
        throw new Error('The mobile Margin header rail should contain only horizontally snap-scrolling ticker pills.');
      }
    } else if (expectResponsiveShell) {
      if (!navigation.primaryNavigationVisible || navigation.visiblePrimaryNavigationButtons < 2) {
        throw new Error('Tablet and desktop must retain the complete primary destination group in the shared header.');
      }
      if (navigation.buttons.filter(button => button.current === 'page').length !== 1) {
        throw new Error('The visible header navigation must announce exactly one current destination.');
      }
      if (navigation.mobileNavDisplay !== 'none' || navigation.headerPosition !== 'sticky' ||
          navigation.headerZIndex !== '30') {
        throw new Error('Tablet and desktop should use the sticky shared header and hide the phone-only destination bar: ' + JSON.stringify(navigation));
      }
      if (navigation.buttons.length !== navigation.kinds.length) {
        throw new Error('All permitted header navigation controls must remain visible at tablet and desktop widths.');
      }
    }
  }
  if (expectResponsiveShell) {
    await page.setViewportSize({ width: 390, height: 900 });
    const mobileTabs = page.locator('.mobile-workspace-nav button[data-mobile-nav-kind]');
    const firstMobileTab = mobileTabs.first();
    await firstMobileTab.focus();
    await page.keyboard.press('End');
    if (await page.evaluate(() => document.activeElement?.getAttribute('data-mobile-nav-kind')) !== 'settings') {
      throw new Error('End did not focus the last role-authorized phone destination.');
    }
    await page.keyboard.press('ArrowRight');
    const firstKind = await firstMobileTab.getAttribute('data-mobile-nav-kind');
    if (await page.evaluate(() => document.activeElement?.getAttribute('data-mobile-nav-kind')) !== firstKind) {
      throw new Error('ArrowRight did not wrap from the last phone destination to the first.');
    }
    await page.keyboard.press('Home');
    if (await page.evaluate(() => document.activeElement?.getAttribute('data-mobile-nav-kind')) !== firstKind) {
      throw new Error('Home did not focus the first phone destination.');
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
}
async function waitForTrancheTriggerFocus(page, surface) {
  try {
    // DOM detachment is observed at the render commit; useDialogFocus restores
    // focus in its passive-effect cleanup, which can run just after that commit.
    await page.waitForFunction(() => {
      const trigger = document.querySelector('[data-tranche-details-trigger]');
      return trigger instanceof HTMLElement && document.activeElement === trigger;
    }, null, { timeout: 2_000 });
  } catch (error) {
    const focusState = await page.evaluate(() => {
      const active = document.activeElement;
      const trigger = document.querySelector('[data-tranche-details-trigger]');
      const describe = (element) => element instanceof HTMLElement
        ? {
          tagName: element.tagName,
          id: element.id || null,
          className: typeof element.className === 'string' ? element.className : '',
          ariaLabel: element.getAttribute('aria-label')
        }
        : null;
      return {
        activeElement: describe(active),
        trigger: describe(trigger),
        dialogPresent: Boolean(document.querySelector('#trancheDetailsDialog'))
      };
    });
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Closing the ${surface} tranche details modal did not restore focus to its trigger: ${JSON.stringify(focusState)}; ${reason}`);
  }
}

async function assertFinancialHeaderLayout(page, view) {
  const expectedMetrics = view === 'combined'
    ? ['account-equity', 'margin-market-value', 'gross-unrealized-pnl', 'margin-debt', 'margin-risk']
    : [
      'position-open-shares',
      'position-last-price',
      'position-market-value',
      'position-gross-unrealized-pnl',
      'allocated-equity',
      'margin-debt',
      'margin-risk',
      'carry-break-even'
    ];

  if (view === 'ticker') {
    await page.locator('#tickerScenarioOutlook').waitFor({ state: 'attached', timeout: 10_000 });
  }

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 768, height: 1024 },
    { width: 1440, height: 900 }
  ]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
    const layout = await page.evaluate(() => {
      const metrics = Array.from(document.querySelectorAll('.portfolio-header-kpis [data-header-metric]'))
        .map((element) => element.getAttribute('data-header-metric'));
      const positionOverview = document.querySelector('.ticker-position-overview');
      const accountContext = document.querySelector('.ticker-account-context');
      const tickerScenarioOutlook = document.querySelector('.ticker-scenario-outlook');
      const projectionSection = document.querySelector('#tickerProjectionsSection');
      const marginSectionNav = document.querySelector('.margin-section-nav');
      const marginSectionNavLinks = Array.from(marginSectionNav?.querySelectorAll('a') || []);
      const positionOverviewBounds = positionOverview?.getBoundingClientRect();
      const accountContextBounds = accountContext?.getBoundingClientRect();
      const targetSection = document.querySelector('#boardTargetSection');
      const tickerIdentity = targetSection?.querySelector('#boardTickerIdentity');
      const marginTarget = targetSection?.querySelector('#boardMarginTarget');
      const analystTarget = targetSection?.querySelector('#boardAnalystConsensus');
      const analystTargetParts = Array.from(analystTarget?.children || []).map((element) => {
        const bounds = element.getBoundingClientRect();
        return {
          text: element.textContent?.trim() ?? '',
          centerY: (bounds.top + bounds.bottom) / 2,
          left: bounds.left,
          right: bounds.right
        };
      });
      const analystTargetCenters = analystTargetParts.map((part) => part.centerY);
      const analystTargetContentLeft = analystTargetParts.length > 0
        ? Math.min(...analystTargetParts.map((part) => part.left))
        : null;
      const analystTargetContentRight = analystTargetParts.length > 0
        ? Math.max(...analystTargetParts.map((part) => part.right))
        : null;
      const analystTargetBounds = analystTarget?.getBoundingClientRect();
      const analystTargetContentCenterOffset = analystTargetBounds &&
        analystTargetContentLeft !== null &&
        analystTargetContentRight !== null
        ? Math.abs(
          (analystTargetContentLeft + analystTargetContentRight) / 2 -
          (analystTargetBounds.left + analystTargetBounds.right) / 2
        )
        : null;
      const analystTargetCenterSpread = analystTargetCenters.length > 0
        ? Math.max(...analystTargetCenters) - Math.min(...analystTargetCenters)
        : 0;
      const boardTitle = document.querySelector('#boardTitle');
      const projectionWrapper = document.querySelector('#projectionTableContainer');
      const projectionTable = projectionWrapper?.querySelector('.projection-table');
      const projectionWrapperBounds = projectionWrapper?.getBoundingClientRect();
      const projectionTableBounds = projectionTable?.getBoundingClientRect();
      const projectionColumnWidths = Array.from(projectionTable?.querySelectorAll('thead th') || [])
        .map((cell) => cell.getBoundingClientRect().width);
      const healthColumn = document.querySelector('.portfolio-risk-tools-row > .portfolio-health-summary-column');
      const summary = healthColumn?.querySelector('.portfolio-micro-summary');
      const combinedPositions = document.querySelector('.combined-positions');
      const positionsTable = document.querySelector('.combined-positions-table-region');
      const positionsCards = document.querySelector('.combined-positions > ul');
      const dataQuality = document.querySelector('.portfolio-data-quality-summary');
      const scenarioOutlook = document.querySelector('.portfolio-scenario-outlook');
      const marketSection = summary?.querySelector('.portfolio-micro-market');
      const basisSection = summary?.querySelector('.portfolio-micro-basis');
      const feesSection = basisSection?.querySelector('.portfolio-micro-costs');
      const marketSectionBounds = marketSection?.getBoundingClientRect();
      const basisSectionBounds = basisSection?.getBoundingClientRect();
      const health = healthColumn?.querySelector('.margin-risk-gauge-card');
      const tools = document.querySelector('.portfolio-risk-tools-row > .portfolio-market-tools-row');
      const healthColumnBounds = healthColumn?.getBoundingClientRect();
      const summaryBounds = summary?.getBoundingClientRect();
      const healthBounds = health?.getBoundingClientRect();
      const toolsBounds = tools?.getBoundingClientRect();
      const marketPanel = tools?.querySelector('.portfolio-market-tools');
      const panelBounds = marketPanel?.getBoundingClientRect();
      const marketPanelStyle = marketPanel ? getComputedStyle(marketPanel) : null;
      // CSS container size queries use the content box. Exclude panel padding
      // instead of comparing the border-box width to the 30rem breakpoint.
      const marketPanelContentWidth = marketPanel && marketPanelStyle
        ? Math.max(
          0,
          marketPanel.clientWidth -
            Number.parseFloat(marketPanelStyle.paddingLeft || '0') -
            Number.parseFloat(marketPanelStyle.paddingRight || '0')
        )
        : 0;
      const actionGrid = marketPanel?.querySelector('.market-tools-section--scenario .market-tools-grid');
      const intelligenceGrid = marketPanel?.querySelector('.market-tools-section--intelligence .market-tools-grid');
      const intelligenceSection = marketPanel?.querySelector('.market-tools-section--intelligence');
      const externalResearch = marketPanel?.querySelector('.market-tools-external');
      const actionBounds = actionGrid?.getBoundingClientRect();
      const externalResearchBounds = externalResearch?.getBoundingClientRect();
      const tranchesValue = healthColumn?.querySelector('.portfolio-micro-basis #boardTranches');
      const tranchesRow = tranchesValue?.closest('.portfolio-micro-row');
      const tranchesLabel = tranchesRow?.querySelector('.portfolio-metric-label');
      const tranchesButton = tranchesValue?.querySelector('button');
      const tranchesValueBounds = tranchesValue?.getBoundingClientRect();
      const tranchesLabelBounds = tranchesLabel?.getBoundingClientRect();
      const tranchesButtonBounds = tranchesButton?.getBoundingClientRect();
      const actionButtonsCount = marketPanel?.querySelectorAll('.market-tool-card').length ?? 0;
      const marketPanelRole = marketPanel?.getAttribute('role') ?? null;
      const marketPanelLabel = marketPanel?.getAttribute('aria-label') ?? null;
      const visibleMarketToolsHeading = Boolean(
        marketPanel?.querySelector('.market-tools-kicker')?.getClientRects().length
      );
      return {
        metrics,
        positionOverviewVisible: Boolean(positionOverview?.getClientRects().length),
        accountContextVisible: Boolean(accountContext?.getClientRects().length),
        tickerScenarioOutlookVisible: Boolean(tickerScenarioOutlook?.getClientRects().length),
        marginSectionNavigationVisible: Boolean(marginSectionNav?.getClientRects().length),
        marginSectionNavigationTargets: marginSectionNavLinks.map((link) => link.getAttribute('href')),
        marginSectionNavigationOverflowX: marginSectionNav ? getComputedStyle(marginSectionNav).overflowX : null,
        marginSectionNavigationPosition: marginSectionNav ? getComputedStyle(marginSectionNav).position : null,
        tickerScenarioInsideProjections: Boolean(
          tickerScenarioOutlook && projectionSection && tickerScenarioOutlook.parentElement === projectionSection
        ),
        tickerDataQualityPanelAbsent: !document.querySelector('.ticker-data-quality'),
        positionOverviewBeforeAccountContext: Boolean(
          positionOverviewBounds && accountContextBounds &&
          positionOverviewBounds.bottom <= accountContextBounds.top + 1
        ),
        positionOverviewMetrics: Array.from(positionOverview?.querySelectorAll('[data-header-metric]') || [])
          .map((element) => element.getAttribute('data-header-metric')),
        accountContextMetrics: Array.from(accountContext?.querySelectorAll('[data-header-metric]') || [])
          .map((element) => element.getAttribute('data-header-metric')),
        positionGrossPnlCaveatVisible: Boolean(
          positionOverview?.querySelector('.ticker-position-overview__note')?.getClientRects().length
        ),
        accountAllocationCaveatVisible: Boolean(
          accountContext?.querySelector('.ticker-account-context__note')?.getClientRects().length
        ),
        combinedPositionsVisible: Boolean(combinedPositions?.getClientRects().length),
        positionsTableVisible: Boolean(positionsTable?.getClientRects().length),
        positionsCardsVisible: Boolean(positionsCards?.getClientRects().length),
        dataQualityVisible: Boolean(dataQuality?.getClientRects().length),
        scenarioOutlookVisible: Boolean(scenarioOutlook?.getClientRects().length),
        projectionTableLayout: projectionTable ? getComputedStyle(projectionTable).tableLayout : null,
        projectionTableWidth: projectionTableBounds?.width ?? 0,
        projectionWrapperWidth: projectionWrapperBounds?.width ?? 0,
        projectionColumnWidths,
        targetSectionVisible: Boolean(targetSection?.getClientRects().length),
        targetSegmentsShareSection: Boolean(
          tickerIdentity && marginTarget && analystTarget &&
          tickerIdentity.parentElement === targetSection &&
          marginTarget.parentElement === targetSection &&
          analystTarget.parentElement === targetSection
        ),
        titleContainsMarginPt: boardTitle?.textContent?.includes('Margin PT') ?? false,
        tickerTitle: boardTitle?.textContent?.trim() ?? '',
        tickerShareCountVisible: Boolean(tickerIdentity?.querySelector('.ticker-share-count')?.getClientRects().length),
        dailyMoveText: tickerIdentity?.querySelector('.ticker-daily-move')?.textContent?.trim() ?? '',
        marginTargetText: marginTarget?.textContent?.trim() ?? '',
        analystTargetText: analystTarget?.textContent?.trim() ?? '',
        analystTargetParts,
        analystTargetFlexWrap: analystTarget ? getComputedStyle(analystTarget).flexWrap : null,
        analystTargetCenterSpread,
        analystTargetContentCenterOffset,
        analystTargetScrollFits: analystTarget
          ? analystTarget.scrollWidth <= analystTarget.clientWidth + 1
          : false,
        tickerIdentityBounds: tickerIdentity ? (() => {
          const r = tickerIdentity.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom };
        })() : null,
        marginTargetBounds: marginTarget ? (() => {
          const r = marginTarget.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom };
        })() : null,
        analystTargetBounds: analystTarget ? (() => {
          const r = analystTarget.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom };
        })() : null,
        targetReturnCount: document.querySelectorAll('#boardNetTargetReturn').length,
        viewportWidth: document.documentElement.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
        healthColumnVisible: Boolean(healthColumn?.getClientRects().length),
        summaryVisible: Boolean(summary?.getClientRects().length),
        summaryBeforeHealth: Boolean(summaryBounds && healthBounds && summaryBounds.bottom <= healthBounds.top + 1),
        healthVisible: Boolean(health?.getClientRects().length),
        toolsVisible: Boolean(tools?.getClientRects().length),
        actionButtonsCount,
        marketPanelRole,
        marketPanelLabel,
        visibleMarketToolsHeading,
        actionGridCentered: Boolean(
          panelBounds && actionBounds &&
          Math.abs((panelBounds.left + panelBounds.right) / 2 - (actionBounds.left + actionBounds.right) / 2) <= 3
        ),
        healthColumnTop: healthColumnBounds?.top ?? null,
        healthColumnBottom: healthColumnBounds?.bottom ?? null,
        healthColumnWidth: healthColumnBounds?.width ?? null,
        summaryColumnCount: summary ? getComputedStyle(summary).gridTemplateColumns.split(/\s+/).filter(Boolean).length : 0,
        costsInsideTranches: Boolean(feesSection && feesSection.parentElement === basisSection),
        costsRowCount: feesSection?.querySelectorAll('.portfolio-micro-row').length ?? 0,
        marketSectionVisible: Boolean(marketSection?.getClientRects().length),
        marketAndTranchesSameHeight: Boolean(
          marketSectionBounds && basisSectionBounds &&
          Math.abs(marketSectionBounds.height - basisSectionBounds.height) <= 3
        ),
        summaryHeight: summaryBounds?.height ?? 0,
        summaryValueFontSize: summary?.querySelector('.portfolio-metric-value')
          ? Number.parseFloat(getComputedStyle(summary.querySelector('.portfolio-metric-value')).fontSize)
          : 0,
        scenarioGridClass: actionGrid?.className ?? null,
        scenarioGridTemplateColumns: actionGrid ? getComputedStyle(actionGrid).gridTemplateColumns : null,
        scenarioGridWidth: actionBounds?.width ?? 0,
        intelligenceGridClass: intelligenceGrid?.className ?? null,
        intelligenceGridTemplateColumns: intelligenceGrid ? getComputedStyle(intelligenceGrid).gridTemplateColumns : null,
        scenarioColumns: actionGrid ? getComputedStyle(actionGrid).gridTemplateColumns.split(/\s+/).filter(Boolean).length : 0,
        intelligenceColumns: intelligenceGrid ? getComputedStyle(intelligenceGrid).gridTemplateColumns.split(/\s+/).filter(Boolean).length : 0,
        intelligenceCardCount: intelligenceSection?.querySelectorAll('.market-tool-card').length ?? 0,
        marketPanelWidth: panelBounds?.width ?? 0,
        marketPanelContentWidth,
        sideBlocksSameHeight: Boolean(
          healthColumnBounds && panelBounds &&
          Math.abs(healthColumnBounds.top - panelBounds.top) <= 2 &&
          Math.abs(healthColumnBounds.height - panelBounds.height) <= 3
        ),
        externalResearchVisible: Boolean(externalResearch?.getClientRects().length),
        externalResearchInMarketTools: Boolean(externalResearch && externalResearch.parentElement === marketPanel),
        externalResearchAfterIntelligence: Boolean(
          externalResearchBounds && intelligenceSection &&
          externalResearchBounds.top >= intelligenceSection.getBoundingClientRect().bottom - 1
        ),
        tranchesButtonPresent: Boolean(tranchesButton?.getClientRects().length),
        tranchesButtonRightAligned: Boolean(
          tranchesValueBounds && tranchesButtonBounds &&
          Math.abs(tranchesValueBounds.right - tranchesButtonBounds.right) <= 3
        ),
        tranchesLabelCentered: Boolean(
          tranchesLabelBounds && tranchesButtonBounds &&
          Math.abs((tranchesLabelBounds.top + tranchesLabelBounds.bottom) / 2 -
            (tranchesButtonBounds.top + tranchesButtonBounds.bottom) / 2) <= 3
        ),
        healthTop: healthBounds?.top ?? null,
        healthBottom: healthBounds?.bottom ?? null,
        summaryTop: summaryBounds?.top ?? null,
        summaryBottom: summaryBounds?.bottom ?? null,
        toolsTop: toolsBounds?.top ?? null,
        sameRow: Boolean(healthColumnBounds && toolsBounds && Math.abs(healthColumnBounds.top - toolsBounds.top) <= 2)
      };
    });

    if (JSON.stringify(layout.metrics) !== JSON.stringify(expectedMetrics)) {
      throw new Error('Unexpected ' + view + ' financial header KPI set at ' + viewport.width + 'px: ' + JSON.stringify(layout));
    }
    if (view === 'ticker') {
      const positionMetrics = [
        'position-open-shares',
        'position-last-price',
        'position-market-value',
        'position-gross-unrealized-pnl'
      ];
      const accountMetrics = ['allocated-equity', 'margin-debt', 'margin-risk'];
      const scenarioTargets = [
        '#tickerPositionOverview',
        '#tickerAccountContext',
        '#tickerMarketTools',
        ...(expectsPortfolioChartNavigation ? ['#portfolioPerformanceHistory'] : []),
        '#tickerProjectionsSection',
        '#marketInsightsPanel'
      ];
      if (!layout.positionOverviewVisible || !layout.accountContextVisible ||
          !layout.tickerScenarioOutlookVisible || !layout.marginSectionNavigationVisible ||
          JSON.stringify(layout.marginSectionNavigationTargets) !== JSON.stringify(scenarioTargets) ||
          layout.marginSectionNavigationOverflowX !== 'auto' ||
          layout.marginSectionNavigationPosition !== 'sticky' ||
          !layout.tickerScenarioInsideProjections ||
          !layout.tickerDataQualityPanelAbsent ||
          !layout.positionOverviewBeforeAccountContext ||
          JSON.stringify(layout.positionOverviewMetrics) !== JSON.stringify(positionMetrics) ||
          JSON.stringify(layout.accountContextMetrics) !== JSON.stringify(accountMetrics) ||
          !layout.positionGrossPnlCaveatVisible || !layout.accountAllocationCaveatVisible) {
        throw new Error('Ticker view must lead with selected-position facts and qualify account-level estimates: ' + JSON.stringify(layout));
      }
    }
    if (view === 'combined') {
      if (!layout.combinedPositionsVisible || !layout.dataQualityVisible || !layout.scenarioOutlookVisible) {
        throw new Error('Combined view must show positions, data quality and scenario outlook: ' + JSON.stringify(layout));
      }
      if (viewport.width < 768 && (!layout.positionsCardsVisible || layout.positionsTableVisible)) {
        throw new Error('Combined positions must use mobile cards below tablet width: ' + JSON.stringify(layout));
      }
      if (viewport.width >= 768 && (!layout.positionsTableVisible || layout.positionsCardsVisible)) {
        throw new Error('Combined positions must use a sortable table above mobile width: ' + JSON.stringify(layout));
      }
    }
    if (layout.targetReturnCount !== (view === 'combined' ? 1 : 0)) {
      throw new Error('Ticker target return is duplicated or the Combined KPI is missing: ' + JSON.stringify(layout));
    }
    if (!layout.costsInsideTranches || layout.costsRowCount !== 2) {
      throw new Error('Total commission and accrued margin interest must be inside the Tranches panel: ' + JSON.stringify(layout));
    }
    if (view === 'ticker' && layout.marketSectionVisible) {
      throw new Error('The selected-ticker summary must not reintroduce the removed Quote Context panel: ' + JSON.stringify(layout));
    }
    if (view === 'combined' && layout.summaryColumnCount > 1 && !layout.marketAndTranchesSameHeight) {
      throw new Error('Combined Quote Context and Position Basis panels must have equal heights when side-by-side: ' + JSON.stringify(layout));
    }
    if (view === 'ticker') {
      const target = layout.marginTargetBounds;
      const analyst = layout.analystTargetBounds;
      const identity = layout.tickerIdentityBounds;
      if (!layout.targetSectionVisible || !layout.targetSegmentsShareSection || layout.titleContainsMarginPt ||
          !layout.tickerTitle || layout.tickerShareCountVisible || !layout.marginTargetText.includes('Margin PT') ||
          !/\d/.test(layout.marginTargetText) ||
          !layout.analystTargetText.toLowerCase().includes('analyst') ||
          !/\d/.test(layout.analystTargetText) || !identity || !target || !analyst) {
        throw new Error('Ticker identity, Margin PT and Analyst target must share one separated header section: ' + JSON.stringify(layout));
      }
      const analystParts = layout.analystTargetParts || [];
      if (analystParts.length !== 3 ||
          analystParts[0]?.text !== 'Analyst target' ||
          !/\d/.test(analystParts[1]?.text || '') ||
          !/^[+-]?\d+\.\d%$/.test(analystParts[2]?.text || '') ||
          layout.analystTargetFlexWrap !== 'nowrap' ||
          layout.analystTargetCenterSpread > 3 ||
          layout.analystTargetContentCenterOffset === null ||
          layout.analystTargetContentCenterOffset > 3 ||
          !layout.analystTargetScrollFits) {
        throw new Error('Admin analyst target must be one centered, source-neutral line with a numeric-only percentage: ' + JSON.stringify(layout));
      }
      if (viewport.width >= 768 &&
          (Math.abs(identity.top - target.top) > 3 || Math.abs(target.top - analyst.top) > 3)) {
        throw new Error('Desktop/tablet ticker identity and target segments should be side-by-side: ' + JSON.stringify(layout));
      }
      if (viewport.width < 768 &&
          (target.top < identity.bottom - 2 || analyst.top < target.bottom - 2)) {
        throw new Error('Mobile ticker identity, PT and analyst target should stack vertically: ' + JSON.stringify(layout));
      }
    } else if (layout.targetSectionVisible) {
      throw new Error('Combined Portfolio must not show an individual ticker target section.');
    }

    if (layout.projectionTableWidth > 0 && viewport.width >= 1024) {
      if (layout.projectionTableLayout !== 'auto' ||
          layout.projectionWrapperWidth <= 0 ||
          layout.projectionTableWidth < layout.projectionWrapperWidth * 0.92) {
        throw new Error('The desktop projection table should fill the available panel width while preserving intrinsic column sizing: ' + JSON.stringify(layout));
      }
      const [dateWidth, netWidth, feesWidth, balanceWidth] = layout.projectionColumnWidths;
      const columnTotal = dateWidth + netWidth + feesWidth + balanceWidth;
      if (!columnTotal ||
          dateWidth / columnTotal > 0.3 ||
          netWidth / columnTotal > 0.3 ||
          feesWidth / columnTotal > 0.45 ||
          balanceWidth / columnTotal > 0.3) {
        throw new Error('Projection columns should stay close to their required content widths: ' + JSON.stringify(layout));
      }
    }
    if (!layout.healthColumnVisible || !layout.summaryVisible || !layout.healthVisible || !layout.toolsVisible || !layout.summaryBeforeHealth) {
      throw new Error('The compact financial summary must stay above visible Account Equity Health at ' + viewport.width + 'px: ' + JSON.stringify(layout));
    }
    if (viewport.width >= 1024 && layout.healthColumnWidth >= 30 * 16 && layout.summaryColumnCount < 2) {
      throw new Error('The financial summary should use a multi-column desktop layout when the health column has enough width: ' + JSON.stringify(layout));
    }
    if (viewport.width >= 1024 && layout.summaryValueFontSize < 13) {
      throw new Error('Transferred financial values should use the larger, more readable metric scale: ' + JSON.stringify(layout));
    }
    if (viewport.width >= 1024 && layout.healthColumnWidth > 30 * 16 && layout.summaryHeight < 220) {
      throw new Error('The transferred financial summary should expand to use the available desktop health-column space: ' + JSON.stringify(layout));
    }
    // The production before snapshot retains the 30rem baseline; the dev
    // after snapshot validates the 15rem layout and full-width panel track.
    if (Math.abs(layout.scenarioGridWidth - layout.marketPanelContentWidth) > 3) {
      throw new Error('Market Tools sections must fill the full panel content track: ' + JSON.stringify(layout));
    }
    // Main and dev both carry the 15rem layout, so the before and after
    // snapshots use the same live Market Tools width contract.
    const marketToolsSupportsTwoColumns = layout.marketPanelContentWidth > 15 * 16;
    const expectedScenarioColumns = marketToolsSupportsTwoColumns ? 2 : 1;
    const expectedIntelligenceColumns = marketToolsSupportsTwoColumns && layout.intelligenceCardCount > 1 ? 2 : 1;
    if (layout.scenarioColumns !== expectedScenarioColumns || layout.intelligenceColumns !== expectedIntelligenceColumns) {
      throw new Error('Scenario Planning and Market Intelligence should use two columns when two actions fit: ' + JSON.stringify(layout));
    }
    if (view === 'ticker' && (!layout.externalResearchVisible || !layout.externalResearchInMarketTools || !layout.externalResearchAfterIntelligence)) {
      throw new Error('External Research must appear after Market Intelligence inside the Market Tools panel: ' + JSON.stringify(layout));
    }
    if (view === 'combined' && layout.externalResearchVisible) {
      throw new Error('External Research should remain limited to ticker Market Tools.');
    }
    if (viewport.width >= 768 && !layout.sideBlocksSameHeight) {
      throw new Error('The left health stack and right Market Tools panel must have matching desktop heights: ' + JSON.stringify(layout));
    }
    if (view === 'ticker' && viewport.width >= 768 &&
        (!layout.tranchesButtonPresent || !layout.tranchesButtonRightAligned || !layout.tranchesLabelCentered)) {
      throw new Error('The Tranches control must be visible, right-aligned, and centered vertically with its label: ' + JSON.stringify(layout));
    }
    if (view === 'combined' && layout.externalResearchVisible) {
      throw new Error('External Research should remain scoped to the ticker view after relocation.');
    }
    if (!layout.visibleMarketToolsHeading) {
      throw new Error('The redesigned Market Tools panel must show its section heading.');
    }
    if (layout.marketPanelRole !== 'group' || layout.marketPanelLabel !== 'Portfolio actions') {
      throw new Error('The tools panel must retain its accessible Portfolio actions group name: ' + JSON.stringify(layout));
    }
    if (layout.actionButtonsCount < 3 || !layout.actionGridCentered) {
      throw new Error('Market action cards must be centered in their panel: ' + JSON.stringify(layout));
    }
    if (layout.documentWidth > layout.viewportWidth + 1) {
      throw new Error('Financial header caused page-level horizontal overflow at ' + viewport.width + 'px.');
    }
    if (viewport.width >= 768 && !layout.sameRow) {
      throw new Error('Account Equity Health and Market Tools must share one row above mobile width: ' + JSON.stringify(layout));
    }
    if (viewport.width < 768 && !(layout.toolsTop >= layout.healthColumnBottom - 1)) {
      throw new Error('The financial summary/health column and Market Tools must stack on mobile: ' + JSON.stringify(layout));
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));

  if (view === 'ticker') {
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'auto' }));

    if (expectsPortfolioChartNavigation) {
      await page.locator('.margin-section-nav a[href="#portfolioPerformanceHistory"]').click();
      await page.waitForFunction(() => {
        const details = document.querySelector('#portfolioPerformanceHistory');
        const chart = document.querySelector('#portfolioNetAssetsChart');
        return details instanceof HTMLDetailsElement && details.open && chart &&
          document.querySelector('.margin-section-nav a[aria-current="location"]')?.getAttribute('href') === '#portfolioPerformanceHistory';
      }, null, { timeout: 10_000 });
    }
    await page.locator('.margin-section-nav a[href="#tickerMarketTools"]').click();
    await page.waitForFunction(() =>
      document.querySelector('.margin-section-nav a[aria-current="location"]')?.getAttribute('href') === '#tickerMarketTools',
    null, { timeout: 5_000 });
    const assertMarginNavigationStacking = async (context) => {
      if (process.env.UX_EXPECT_STICKY_STACKING !== 'true') {
        const baseline = await page.locator('.margin-section-nav').evaluate((element) => {
          const workspace = document.querySelector('#mainTerminalView');
          return {
            position: getComputedStyle(element).position,
            top: element.getBoundingClientRect().top,
            stickyHeaderOffset: workspace
              ? getComputedStyle(workspace).getPropertyValue('--workspace-sticky-header-offset').trim()
              : ''
          };
        });
        // A history-only PR can have an identical before/after tree because the
        // baseline branch already contains this layout. Use the legacy top-pinned
        // assertion only for builds without the responsive sticky-offset contract.
        if (!baseline.stickyHeaderOffset || Number.parseFloat(baseline.stickyHeaderOffset) <= 0) {
          if (baseline.position !== 'sticky' || baseline.top < -1 || baseline.top > 12) {
            throw new Error('Baseline Margin navigation must remain pinned near the viewport top (' + context + '): ' + JSON.stringify(baseline));
          }
          return;
        }
      }
      const stacking = await page.locator('.margin-section-nav').evaluate((element) => {
        const header = document.querySelector('#boardHeaderBanner');
        const navBounds = element.getBoundingClientRect();
        const headerBounds = header?.getBoundingClientRect();
        return {
          navPosition: getComputedStyle(element).position,
          navTop: navBounds.top,
          navZIndex: Number(getComputedStyle(element).zIndex),
          headerPosition: header ? getComputedStyle(header).position : 'missing',
          headerTop: headerBounds?.top ?? Number.NaN,
          headerBottom: headerBounds?.bottom ?? Number.NaN,
          headerZIndex: header ? Number(getComputedStyle(header).zIndex) : Number.NaN
        };
      });
      const gap = stacking.navTop - stacking.headerBottom;
      if (
        stacking.navPosition !== 'sticky' ||
        stacking.headerPosition !== 'sticky' ||
        stacking.headerTop < -1 ||
        stacking.headerTop > 1 ||
        gap < -1 ||
        gap > 16 ||
        stacking.navZIndex >= stacking.headerZIndex
      ) {
        throw new Error('Margin navigation must remain visible directly below the sticky workspace header without overlap (' + context + '): ' + JSON.stringify({ ...stacking, gap }));
      }
    };
    await assertMarginNavigationStacking('Market Tools');
    const actionsTargetVisible = await page.locator('#tickerMarketTools').evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return bounds.top < window.innerHeight && bounds.bottom > 0;
    });
    if (!actionsTargetVisible) throw new Error('The Margin section navigation must jump to the existing Market Tools actions.');

    await page.evaluate(() => {
      document.querySelector('#tickerAccountContext')?.scrollIntoView({ block: 'start', behavior: 'auto' });
    });
    await page.waitForFunction(() =>
      document.querySelector('.margin-section-nav a[aria-current="location"]')?.getAttribute('href') === '#tickerAccountContext',
    null, { timeout: 5_000 });
    await page.locator('.margin-section-nav a[href="#tickerAccountContext"]').click();
    const riskAnchorPosition = await page.locator('#tickerAccountContext').evaluate((element) => {
      const nav = document.querySelector('.margin-section-nav');
      return {
        sectionTop: element.getBoundingClientRect().top,
        navBottom: nav?.getBoundingClientRect().bottom ?? 0
      };
    });
    if (riskAnchorPosition.sectionTop < riskAnchorPosition.navBottom - 1) {
      throw new Error('The Risk summary heading must remain visible below the sticky Margin navigation: ' + JSON.stringify(riskAnchorPosition));
    }

    await page.locator('.margin-section-nav a[href="#tickerProjectionsSection"]').click();
    await page.waitForFunction(() =>
      document.querySelector('.margin-section-nav a[aria-current="location"]')?.getAttribute('href') === '#tickerProjectionsSection',
    null, { timeout: 5_000 });
    const scenarioVisible = await page.locator('#tickerScenarioOutlook').evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return bounds.top < window.innerHeight && bounds.bottom > 0;
    });
    if (!scenarioVisible) throw new Error('The Projections destination must lead with the target-sale scenario.');
    await assertMarginNavigationStacking('Projections');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      document.querySelector('#marketInsightsPanel')?.scrollIntoView({ block: 'start', behavior: 'auto' });
    });
    await page.waitForFunction(() => {
      const nav = document.querySelector('.margin-section-nav');
      const active = nav?.querySelector('a[aria-current="location"]');
      if (!nav || !active) return false;
      const navBounds = nav.getBoundingClientRect();
      const activeBounds = active.getBoundingClientRect();
      return activeBounds.left >= navBounds.left - 1 && activeBounds.right <= navBounds.right + 1;
    }, null, { timeout: 5_000 });
    const researchStickyPosition = await page.locator('.margin-section-nav').evaluate((element) => ({
      position: getComputedStyle(element).position,
      top: element.getBoundingClientRect().top
    }));
    if (researchStickyPosition.position !== 'sticky' ||
        researchStickyPosition.top < -1 || researchStickyPosition.top > 12) {
      throw new Error('Margin navigation must remain sticky through the Research section: ' + JSON.stringify(researchStickyPosition));
    }
    const trigger = page.locator('[data-tranche-details-trigger]');
    await trigger.waitFor({ state: 'visible', timeout: 10_000 });
    const expectedCount = Number(await trigger.getAttribute('data-tranche-count'));
    await page.setViewportSize({ width: 390, height: 844 });
    await trigger.click();
    const dialog = page.locator('#trancheDetailsDialog');
    await dialog.waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForFunction(() => {
      const element = document.querySelector('#trancheDetailsDialog');
      const backdrop = element?.parentElement;
      if (!element || !backdrop || element.getAttribute('data-modal-state') !== 'open') return false;
      const rect = element.getBoundingClientRect();
      const backdropRect = backdrop.getBoundingClientRect();
      return Math.abs((rect.left + rect.right) / 2 - (backdropRect.left + backdropRect.right) / 2) <= 2 &&
        Math.abs((rect.top + rect.bottom) / 2 - (backdropRect.top + backdropRect.bottom) / 2) <= 2;
    }, null, { timeout: 5_000 });
    const modalState = await dialog.evaluate((element) => {
      const content = element.querySelector('.tranche-details-content');
      const scroll = element.querySelector('.tranche-details-table-scroll');
      const table = scroll?.querySelector('table');
      const rect = element.getBoundingClientRect();
      const backdrop = element.parentElement;
      const backdropRect = backdrop?.getBoundingClientRect();
      return {
        role: element.getAttribute('role'),
        modal: element.getAttribute('aria-modal'),
        labelledBy: element.getAttribute('aria-labelledby'),
        count: Number(content?.getAttribute('data-tranche-count')),
        rows: element.querySelectorAll('[data-tranche-row]').length,
        headers: Array.from(element.querySelectorAll('thead th')).map((cell) => cell.getAttribute('aria-label') || cell.textContent?.trim() || ''),
        tableFits: Boolean(scroll && table && table.scrollWidth <= scroll.clientWidth + 1),
        mobileRowsAreCards: Array.from(element.querySelectorAll('.tranche-details-table tbody tr')).every((row) => getComputedStyle(row).display === 'grid'),
        mobileLabelsVisible: Array.from(element.querySelectorAll('.tranche-details-table tbody td')).every((cell) => getComputedStyle(cell, '::before').content !== 'none'),
        cellsCentered: Array.from(element.querySelectorAll('.tranche-details-table th, .tranche-details-table td')).every((cell) => getComputedStyle(cell).textAlign === 'center'),
        pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
        dialogWithinViewport: rect.left >= -1 && rect.right <= document.documentElement.clientWidth + 1 &&
          rect.top >= -1 && rect.bottom <= window.innerHeight + 1,
        horizontalCenterOffset: backdropRect
          ? Math.abs((rect.left + rect.right) / 2 - (backdropRect.left + backdropRect.right) / 2)
          : Number.POSITIVE_INFINITY,
        verticalCenterOffset: backdropRect
          ? Math.abs((rect.top + rect.bottom) / 2 - (backdropRect.top + backdropRect.bottom) / 2)
          : Number.POSITIVE_INFINITY
      };
    });
    const requiredHeaders = ['Date', 'Quantity', 'Entry price', 'Cost basis'];
    const allowedHeaders = new Set([...requiredHeaders, 'Buy commission']);
    if (modalState.role !== 'dialog' || modalState.modal !== 'true' ||
        modalState.labelledBy !== 'trancheDetailsTitle' ||
        modalState.count !== expectedCount || modalState.rows !== expectedCount ||
        requiredHeaders.some((header) => !modalState.headers.includes(header)) ||
        modalState.headers.some((header) => !allowedHeaders.has(header)) ||
        !modalState.tableFits || !modalState.mobileRowsAreCards || !modalState.mobileLabelsVisible ||
        !modalState.cellsCentered || !modalState.pageFits || !modalState.dialogWithinViewport ||
        modalState.horizontalCenterOffset > 2 || modalState.verticalCenterOffset > 2) {
      throw new Error('The mobile tranche details modal must show every lot in centered, labelled cards without horizontal overflow: ' + JSON.stringify(modalState));
    }
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 5_000 });
    await waitForTrancheTriggerFocus(page, 'mobile');

    await page.setViewportSize({ width: 1440, height: 900 });
    await trigger.click();
    await dialog.waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector('#trancheDetailsDialog')?.getAttribute('data-modal-state') === 'open', null, { timeout: 5_000 });
    const desktopCentered = await dialog.evaluate((element) => {
      const cells = Array.from(element.querySelectorAll('.tranche-details-table th, .tranche-details-table td'));
      const scroll = element.querySelector('.tranche-details-table-scroll');
      const table = element.querySelector('.tranche-details-table');
      return {
        allCellsCentered: cells.every((cell) => getComputedStyle(cell).textAlign === 'center'),
        noHorizontalOverflow: Boolean(scroll && table && table.scrollWidth <= scroll.clientWidth + 1),
        rowsRemainTabular: Array.from(element.querySelectorAll('.tranche-details-table tbody tr')).every((row) => getComputedStyle(row).display !== 'grid')
      };
    });
    if (!desktopCentered.allCellsCentered || !desktopCentered.noHorizontalOverflow || !desktopCentered.rowsRemainTabular) {
      throw new Error('The desktop tranche details table must remain centered and tabular: ' + JSON.stringify(desktopCentered));
    }
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 5_000 });
    await waitForTrancheTriggerFocus(page, 'desktop');
  }

}

async function assertNewsDialogTouchTargets(page) {
  const controls = await page.locator('.news-article-dialog button, .news-article-dialog a[href]').evaluateAll((elements) =>
    elements.map((element) => {
      const bounds = element.getBoundingClientRect();
      return {
        name: element.getAttribute('aria-label') || element.textContent?.trim() || element.tagName,
        width: bounds.width,
        height: bounds.height
      };
    })
  );
  const undersized = controls.filter((control) => control.height < 43 || control.width < 43);
  if (undersized.length) {
    throw new Error('News dialog actions are below the 44px touch target: ' + JSON.stringify(undersized));
  }
}

async function assertManyTickerNavigation(page) {
  await page.setViewportSize({ width: 360, height: 844 });
  // A one-ticker portfolio uses a generic Portfolio destination instead of
  // displaying the ticker symbol in the header. Build a temporary ticker rail
  // from that destination so the 50-ticker responsive stress test stays real.
  const previousMarginActive = await page.locator('#tickerTabs').evaluate((nav) => {
    const previous = nav.getAttribute('data-margin-active');
    // This stress fixture represents an active Margin desk, even when the
    // preceding authenticated journey last visited Balance or Settings.
    nav.setAttribute('data-margin-active', 'true');
    if (nav.querySelector(':scope > .workspace-nav-ticker-list')) return previous;
    const primaryNavigation = nav.querySelector('.workspace-nav-primary-list');
    const portfolioButton = primaryNavigation?.querySelector(':scope > button[data-nav-tab="true"][data-nav-kind="portfolio"]') ||
      nav.querySelector(':scope > button[data-nav-tab="true"][data-nav-kind="portfolio"]');
    const portfolioLabel = portfolioButton?.querySelector('.workspace-nav-button__label')?.textContent?.trim();
    if (!portfolioButton || portfolioLabel !== 'Portfolio' ||
        nav.querySelector(':scope > button[data-nav-tab="true"][data-nav-kind="margin-ticker"]')) {
      throw new Error('A one-ticker portfolio must expose a generic Portfolio destination, not a ticker-symbol tab.');
    }
    const tickerButton = portfolioButton.cloneNode(true);
    tickerButton.classList.add('workspace-nav-button--ticker');
    tickerButton.setAttribute('data-nav-kind', 'margin-ticker');
    tickerButton.setAttribute('aria-label', 'Margin: SMK00');
    tickerButton.setAttribute('title', 'Margin: SMK00');
    tickerButton.setAttribute('aria-pressed', 'true');
    const tickerLabel = tickerButton.querySelector('.workspace-nav-button__label');
    if (!tickerLabel) throw new Error('The generic Portfolio destination has no label to adapt for the ticker stress fixture.');
    tickerLabel.textContent = 'SMK00';
    const strip = document.createElement('div');
    strip.className = 'workspace-nav-ticker-list';
    strip.setAttribute('role', 'group');
    strip.setAttribute('aria-label', 'MARGIN DESK');
    strip.appendChild(tickerButton);
    if (primaryNavigation) nav.appendChild(strip);
    else nav.insertBefore(strip, portfolioButton);
    return previous;
  });
  const mobileMeasurements = await page.locator('.workspace-nav-ticker-list').evaluate((strip) => {
    const template = strip.querySelector('button');
    if (!template) throw new Error('The ticker navigation strip has no destination to extend.');
    const clones = [];
    for (let index = 0; index < 50; index += 1) {
      const ticker = 'SMK' + String(index + 1).padStart(2, '0');
      const clone = template.cloneNode(true);
      clone.removeAttribute('id');
      clone.removeAttribute('data-nav-tab');
      clone.removeAttribute('data-nav-index');
      clone.classList.add('stage3-nav-smoke-clone');
      clone.textContent = ticker;
      clone.setAttribute('data-nav-kind', 'margin-ticker');
      clone.setAttribute('aria-label', 'Margin: ' + ticker);
      strip.appendChild(clone);
      clones.push(clone);
    }
    const nav = document.querySelector('#tickerTabs');
    const navBounds = nav.getBoundingClientRect();
    const cloneBounds = clones.map((clone) => clone.getBoundingClientRect());
    const mobileNav = document.querySelector('.mobile-workspace-nav');
    const mobileDestinationButtons = Array.from(
      mobileNav?.querySelectorAll('button[data-mobile-nav-kind]') || []
    );
    const primaryHeaderButtons = Array.from(
      nav.querySelectorAll('.workspace-nav-primary-list > button[data-nav-tab="true"]')
    );
    const headerDestinationButtons = primaryHeaderButtons.length
      ? primaryHeaderButtons
      : Array.from(nav.querySelectorAll(':scope > button[data-nav-tab="true"]'));
    const visibleHeaderDestinationButtons = headerDestinationButtons.filter((button) =>
      button.getClientRects().length > 0
    );
    const requiredDestinations = ['balance', 'trades', 'settings'];
    const mobileDestinationKinds = mobileDestinationButtons.map((button) =>
      button.getAttribute('data-mobile-nav-kind')
    );
    const stripStyle = getComputedStyle(strip);
    const navStyle = getComputedStyle(nav);
    const result = {
      stripDisplay: stripStyle.display,
      stripClientWidth: strip.clientWidth,
      stripScrollWidth: strip.scrollWidth,
      stripStyle: {
        width: stripStyle.width,
        minWidth: stripStyle.minWidth,
        maxWidth: stripStyle.maxWidth,
        flex: stripStyle.flex,
        flexBasis: stripStyle.flexBasis,
        overflowX: stripStyle.overflowX,
        flexWrap: stripStyle.flexWrap
      },
      navStyle: {
        marginActive: nav.getAttribute('data-margin-active'),
        width: navStyle.width,
        minWidth: navStyle.minWidth,
        flex: navStyle.flex,
        overflowX: navStyle.overflowX,
        flexWrap: navStyle.flexWrap
      },
      tickerCount: strip.querySelectorAll('button').length,
      stripBounds: (() => {
        const bounds = strip.getBoundingClientRect();
        return { left: bounds.left, right: bounds.right };
      })(),
      navWidth: nav.clientWidth,
      navBounds: { left: navBounds.left, right: navBounds.right },
      cloneTops: cloneBounds.map(({ top }) => Math.round(top)),
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
      visibleHeaderDestinationCount: visibleHeaderDestinationButtons.length,
      visibleHeaderDestinationsInsideNav: visibleHeaderDestinationButtons.every((button) => {
        const bounds = button.getBoundingClientRect();
        return bounds.left >= navBounds.left - 1 && bounds.right <= navBounds.right + 1;
      }),
      mobileNavigationDisplay: mobileNav ? getComputedStyle(mobileNav).display : 'none',
      mobileDestinationKinds,
      mobileDestinationsVisible: requiredDestinations.every((kind) => {
        const button = mobileDestinationButtons.find((candidate) =>
          candidate.getAttribute('data-mobile-nav-kind') === kind
        );
        if (!button) return false;
        const bounds = button.getBoundingClientRect();
        return button.getClientRects().length > 0 && bounds.height >= 48 &&
          bounds.left >= 0 && bounds.right <= window.innerWidth;
      }),
      primaryNavigationDuplicatedInTickerRail: Array.from(
        strip.querySelectorAll('button[data-nav-tab="true"]')
      ).some((button) => button.getClientRects().length > 0 &&
        button.getAttribute('data-nav-kind') !== 'margin-ticker')
    };
    clones.forEach((clone) => clone.remove());
    return result;
  });

  if (mobileMeasurements.stripDisplay !== 'flex' || mobileMeasurements.navWidth < 200) {
    throw new Error('The mobile ticker rail does not retain its own usable navigation row.');
  }
  if (mobileMeasurements.stripScrollWidth <= mobileMeasurements.stripClientWidth + 20) {
    throw new Error('A 50-ticker mobile portfolio did not become independently scrollable: ' + JSON.stringify(mobileMeasurements));
  }
  if (new Set(mobileMeasurements.cloneTops).size !== 1) {
    throw new Error('Mobile ticker destinations wrapped into multiple rows instead of scrolling.');
  }
  if (mobileMeasurements.stripBounds.left < mobileMeasurements.navBounds.left - 1 ||
      mobileMeasurements.stripBounds.right > mobileMeasurements.navBounds.right + 1) {
    throw new Error('The mobile ticker rail extends outside the workspace navigation bounds.');
  }
  if (mobileMeasurements.documentWidth > mobileMeasurements.viewportWidth + 1) {
    throw new Error('A long mobile ticker rail caused page-level horizontal overflow: ' + JSON.stringify(mobileMeasurements));
  }
  // The visual-review baseline may already use the mobile destination bar. Validate
  // the navigation model rendered by this build instead of inferring it from snapshot stage.
  if (mobileMeasurements.mobileNavigationDisplay !== 'none') {
    if (!mobileMeasurements.mobileDestinationsVisible ||
        mobileMeasurements.primaryNavigationDuplicatedInTickerRail) {
      throw new Error('The mobile destination bar must own Balance, Trades, and Settings while the Margin ticker rail remains ticker-only: ' + JSON.stringify(mobileMeasurements));
    }
  } else if (mobileMeasurements.visibleHeaderDestinationCount < 3 ||
      !mobileMeasurements.visibleHeaderDestinationsInsideNav) {
    throw new Error('The phone navigation dock must own primary destinations while the ticker rail remains independent: ' + JSON.stringify(mobileMeasurements));
  }

  await page.setViewportSize({ width: 1024, height: 900 });
  const desktopMeasurements = await page.locator('.workspace-nav-ticker-list').evaluate((strip) => {
    const template = strip.querySelector('button');
    if (!template) throw new Error('The ticker navigation strip has no destination to extend.');
    const clones = [];
    for (let index = 0; index < 50; index += 1) {
      const ticker = 'SMK' + String(index + 1).padStart(2, '0');
      const clone = template.cloneNode(true);
      clone.removeAttribute('id');
      clone.removeAttribute('data-nav-tab');
      clone.removeAttribute('data-nav-index');
      clone.classList.add('stage3-nav-smoke-clone');
      clone.textContent = ticker;
      clone.setAttribute('data-nav-kind', 'margin-ticker');
      clone.setAttribute('aria-label', 'Margin: ' + ticker);
      strip.appendChild(clone);
      clones.push(clone);
    }
    const result = {
      clientWidth: strip.clientWidth,
      scrollWidth: strip.scrollWidth,
      stripWidth: strip.getBoundingClientRect().width,
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
      fixedDestinationVisible: Boolean(document.querySelector('#settingsBtn')?.getClientRects().length)
    };
    clones.forEach((clone) => clone.remove());
    return result;
  });

  // PR visual-review runs intentionally smoke the unmodified base commit first.
  // It may still have the pre-fix narrow ticker rail; enforce the 200px acceptance
  // threshold on the candidate build and all ordinary branch/push runs.
  const enforceDesktopTickerWidth = process.env.UX_EXPECT_NEW_HEADER !== 'false';
  if (enforceDesktopTickerWidth && (desktopMeasurements.stripWidth < 200 || desktopMeasurements.clientWidth < 200)) {
    throw new Error('The desktop ticker strip does not receive usable width: ' + JSON.stringify(desktopMeasurements));
  }
  if (desktopMeasurements.scrollWidth <= desktopMeasurements.clientWidth + 20) {
    throw new Error('A long desktop ticker list did not become independently scrollable.');
  }
  if (desktopMeasurements.documentWidth > desktopMeasurements.viewportWidth + 1) {
    throw new Error('A long desktop ticker list caused page-level horizontal overflow: ' + JSON.stringify(desktopMeasurements));
  }
  if (!desktopMeasurements.fixedDestinationVisible) {
    throw new Error('Fixed workspace destinations disappeared beside a long ticker list.');
  }
  await page.locator('#tickerTabs').evaluate((nav, previous) => {
    nav.querySelector(':scope > .workspace-nav-ticker-list')?.remove();
    if (previous === null) nav.removeAttribute('data-margin-active');
    else nav.setAttribute('data-margin-active', previous);
  }, previousMarginActive);
}

async function assertVisibleControlsHaveNames(page, surface) {
  const readUnnamedControls = () => page.evaluate(() => {
    const selectors = [
      'button',
      'a[href]',
      'input:not([type="hidden"])',
      'select',
      'textarea',
      '[role="button"]',
      '[role="tab"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="switch"]',
      '[role="combobox"]'
    ].join(', ');
    const controls = Array.from(document.querySelectorAll(selectors));
    const getText = (element) => String(element?.textContent || '').replace(/\\s+/g, ' ').trim();
    const isVisible = (element) =>
      element.getClientRects().length > 0 &&
      !element.closest('[hidden], [inert], [aria-hidden="true"]') &&
      getComputedStyle(element).visibility !== 'hidden';
    const getName = (element) => {
      const ariaLabel = element.getAttribute('aria-label')?.trim();
      if (ariaLabel) return ariaLabel;
      const labelledBy = element.getAttribute('aria-labelledby')
        ?.split(/\\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map(getText)
        .filter(Boolean)
        .join(' ');
      if (labelledBy) return labelledBy;
      if ('labels' in element && element.labels?.length) {
        const labels = Array.from(element.labels).map(getText).filter(Boolean).join(' ');
        if (labels) return labels;
      }
      const alt = element.getAttribute('alt') ||
        element.querySelector('img[alt]')?.getAttribute('alt') ||
        element.querySelector('[role="img"][aria-label]')?.getAttribute('aria-label') ||
        getText(element.querySelector('svg title'));
      if (alt) return alt;
      const value = element.matches('input[type="submit"], input[type="button"], input[type="reset"]')
        ? element.value
        : '';
      if (value) return value;
      // Native form controls such as select, input, and textarea do not
      // derive their accessible name from child/option text. Only controls
      // whose naming rules allow content may use their text as a fallback.
      const allowsNameFromContent = element.matches(
        'button, a[href], [role="button"], [role="link"], [role="tab"], [role="menuitem"]'
      );
      const content = allowsNameFromContent ? getText(element) : '';
      if (content && /[a-zA-ZА-Яа-яЁё0-9]/u.test(content)) return content;
      return element.getAttribute('title')?.trim() || '';
    };

    return controls
      .filter(isVisible)
      .map((element) => ({
        tag: element.tagName.toLowerCase(),
        id: element.id || '',
        role: element.getAttribute('role') || '',
        name: getName(element),
        markup: element.outerHTML.slice(0, 240)
      }))
      .filter((control) => !control.name || !/[a-zA-ZА-Яа-яЁё0-9]/u.test(control.name));
  });

  let unnamed;
  try {
    unnamed = await readUnnamedControls();
  } catch (error) {
    if (!String(error?.message ?? error).includes('Execution context was destroyed')) throw error;
    await page.waitForLoadState('domcontentloaded', { timeout: 10_000 });
    unnamed = await readUnnamedControls();
  }

  if (unnamed.length > 0) {
    throw new Error(
      `Visible controls without a meaningful accessible name in ${surface}: ` +
      unnamed.map((control) =>
        `<${control.tag}${control.id ? ' id="' + control.id + '"' : ''}> ${control.markup}`
      ).join(' | ')
    );
  }
}

const expectStartupBundle = process.env.UX_EXPECT_STARTUP_BUNDLE !== 'false';

try {
  await waitForPreview();
  browser = await chromium.launch({ headless: true });
  // Authentication/workspace journeys must always exercise the exact build
  // under test. The dedicated PWA smoke covers service-worker behavior; leaving
  // it enabled here can let a prior cached shell survive the sign-out reload.
  const context = await browser.newContext({ serviceWorkers: 'block' });
  page = await context.newPage();
  tracing = context.tracing;
  await tracing.start({ screenshots: true, snapshots: true, sources: true });
  traceStarted = true;
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const worker = await mockWorkerApi(page);

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 768, height: 1024 },
    { width: 390, height: 844 }
  ]) {
    await page.setViewportSize(viewport);
    await page.goto(appUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => Boolean(document.querySelector('#root')?.firstElementChild),
      null,
      { timeout: 15_000 }
    );
    if (pageErrors.length > 0) {
      throw new Error(`Uncaught browser error at ${viewport.width}px: ${pageErrors.join('; ')}`);
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForFunction(
    () => document.querySelector('#authModalTitle')?.textContent?.includes('Create administrator account'),
    null,
    { timeout: 20_000 }
  );
  await assertVisibleControlsHaveNames(page, 'administrator bootstrap dialog');

  await submitAuth(page, {
    name: 'Smoke Admin',
    password: 'valid-smoke-password',
    bootstrapSecret: 'smoke-bootstrap-secret'
  });
  await waitForAuthOverlay(page, false);

  // Verify page geometry rather than treating successful mounting as responsive QA.
  await page.locator('#boardHeaderBanner #cloudStatus').waitFor({ state: 'visible', timeout: 10_000 });
  await assertVisibleControlsHaveNames(page, 'administrator dashboard');
  if (process.env.UX_EXPECT_NEW_HEADER !== 'false') {
    await assertStandardizedWorkspaceNavigation(page, 'admin', { expectResponsiveShell });
  }
  if (await page.locator('#cloudStatus').count() !== 1) {
    throw new Error('Cloud synchronization health must have one persistent header indicator.');
  }
  for (const width of [320, 360, 390, 430, 640, 768, 1024, 1280, 1440]) {
    await assertResponsiveLayout(page, width);
  }
  // The authenticated startup may restore Balance. Select the Combined Portfolio
  // explicitly so this assertion exercises the Combined admin header, not the initial desk.
  const combinedPortfolioTab = page.locator('#tickerTabs [aria-label="COMBINED PORTFOLIO"]');
  await combinedPortfolioTab.waitFor({ state: 'visible', timeout: 20_000 });
  await combinedPortfolioTab.click();
  if (process.env.UX_EXPECT_NEW_HEADER !== 'false') {
    await page.locator('.portfolio-header-kpis [data-header-metric="account-equity"]')
      .waitFor({ state: 'visible', timeout: 20_000 });
    await assertFinancialHeaderLayout(page, 'combined');
  }
  await captureUxReviewScreenshots(page, 'admin-combined');

  // Exercise roving keyboard navigation through the full destination list.
  const navigationTabs = page.locator('#tickerTabs [data-nav-tab="true"]');
  await navigationTabs.first().focus();
  await page.keyboard.press('End');
  if (await page.evaluate(() => document.activeElement?.id) !== 'settingsBtn') {
    throw new Error('End did not move focus to the final workspace destination.');
  }
  await page.keyboard.press('Enter');
  await page.locator('#settingsDesk').waitFor({ state: 'visible', timeout: 20_000 });
  await assertVisibleControlsHaveNames(page, 'administrator Settings desk navigation');
  await assertResponsiveSurface(page, '#settings', 'administrator Settings desk');
  await page.locator('#settingsBtn').focus();
  await page.keyboard.press('ArrowRight');
  if (!(await navigationTabs.first().evaluate((element) => element === document.activeElement))) {
    throw new Error('ArrowRight did not wrap from the final destination to the first.');
  }

  if (worker.count('POST', '/api/auth/bootstrap') !== 1) {
    throw new Error('Administrator bootstrap did not reach the mocked Worker exactly once.');
  }
  if (expectStartupBundle && !worker.calls.some((call) => call.method === 'GET' &&
      call.pathname === '/api/auth/startup-bundle' && call.responseStatus === 200)) {
    throw new Error('Administrator startup did not receive the authenticated startup bundle.');
  }
  if (worker.count('GET', '/api/guest-portfolio') !== 0) {
    throw new Error('Administrator startup unexpectedly requested the guest-scoped projection.');
  }

  // Assign the active cash tranche through the admin UI and verify that the
  // Worker receives both the guest projection and durable LOTS ledger record.
  await page.getByRole('button', { name: /balance/i }).click();
  await page.locator('#activeTranches').waitFor({ state: 'visible', timeout: 20_000 });
  await assertVisibleControlsHaveNames(page, 'Balance desk before expanding tranches');
  await assertResponsiveSurface(page, '#cashCushionContainer', 'Balance desk');
  await captureUxReviewScreenshots(page, 'admin-balance');
  const activeTranchesPanel = page.locator('#activeTranchesPanel');
  const activeTranchesAlreadyExpanded = await activeTranchesPanel.evaluate((panel) =>
    panel.classList.contains('is-expanded')
  );
  if (!activeTranchesAlreadyExpanded) {
    await page.locator('#activeTranches').getByRole('button', { name: 'Expand' }).click();
  }
  await page.waitForFunction(() => {
    const panel = document.querySelector('#activeTranchesPanel');
    if (!panel?.classList.contains('is-expanded')) return false;
    const bounds = panel.getBoundingClientRect();
    return bounds.height > 100 && Number(getComputedStyle(panel).opacity) >= 0.99;
  }, null, { timeout: 10_000 });
  if (process.env.UX_EXPECT_NEW_HEADER !== 'false' &&
      await page.locator('#activeTranches').getByRole('button', { name: 'Collapse' }).count() !== 1) {
    throw new Error('Open purchase lots should be expanded by default in the Balance desk.');
  }
  await page.locator('#activeTranchesTable .active-tranche-row').first().waitFor({ state: 'visible', timeout: 20_000 });
  await assertVisibleControlsHaveNames(page, 'Expanded Balance tranche table');

  // Keep AAPL cash-funded for the guest assignment journey, while exercising
  // News against a second operation explicitly classified as Margin.
  const msftRow = page.locator('#activeTranchesTable .active-tranche-row').filter({ hasText: 'MSFT' });
  await msftRow.waitFor({ state: 'visible', timeout: 20_000 });
  const msftAllocationEditorButton = msftRow.getByRole('button', { name: 'Edit allocation', exact: true });
  if (await msftAllocationEditorButton.count()) {
    await msftAllocationEditorButton.click();
    const msftAllocationEditor = page.locator('#activeTranchesTable .active-tranche-allocation-row').filter({ hasText: 'MSFT' });
    await msftAllocationEditor.waitFor({ state: 'visible', timeout: 10_000 });
    await msftAllocationEditor.getByRole('button', { name: 'Margin', exact: true }).click();
    const saveMsftAllocation = msftAllocationEditor.getByRole('button', { name: 'Save allocation', exact: true });
    if (!(await saveMsftAllocation.isEnabled())) {
      throw new Error('A complete Margin purchase-lot allocation should be ready to save.');
    }
    await saveMsftAllocation.click();
    await msftAllocationEditor.waitFor({ state: 'detached', timeout: 10_000 });
    await page.waitForFunction(() => {
      const row = Array.from(document.querySelectorAll('#activeTranchesTable .active-tranche-row'))
        .find((item) => item.querySelector('[data-label="Ticker"]')?.textContent?.trim() === 'MSFT');
      return /Margin/.test(row?.querySelector('.funding-summary')?.textContent || '');
    }, null, { timeout: 10_000 });
  } else {
    await msftRow.getByRole('button', { name: 'Margin', exact: true }).click();
  }
  const marginTickerTab = page.locator('#tickerTabs [aria-label="Margin: MSFT"]');
  await marginTickerTab.waitFor({ state: 'visible', timeout: 20_000 });
  await marginTickerTab.click();

  // Inspect ticker-scoped research anchors after the selected ticker is rendered.
  const externalResearchLinks = page.locator('#tickerMarketTools .market-tools-external a.stock-external-link');
  await externalResearchLinks.first().waitFor({ state: 'visible', timeout: 10_000 });
  const actualResearchDestinations = await externalResearchLinks.evaluateAll((anchors) =>
    anchors.map((anchor) => ({
      id: anchor.id,
      href: anchor.getAttribute('href'),
      target: anchor.getAttribute('target'),
      rel: (anchor.getAttribute('rel') || '').split(/\\s+/).filter(Boolean).sort()
    })).sort((left, right) => left.id.localeCompare(right.id))
  );
  const expectedResearchDestinations = [
    { id: 'finvizLink', href: 'https://finviz.com/stock?t=MSFT' },
    { id: 'stocktwitsLink', href: 'https://stocktwits.com/symbol/MSFT' },
    { id: 'tvChartLink', href: 'https://tradingview.com/chart/?symbol=MSFT' },
    { id: 'tvIdeasLink', href: 'https://tradingview.com/symbols/MSFT/ideas/?sort=recent' }
  ].map((link) => ({ ...link, target: '_blank', rel: ['noopener', 'noreferrer'] }))
    .sort((left, right) => left.id.localeCompare(right.id));
  if (JSON.stringify(actualResearchDestinations) !== JSON.stringify(expectedResearchDestinations)) {
    throw new Error('Runtime ticker research destinations or safe new-tab attributes changed: ' +
      JSON.stringify(actualResearchDestinations));
  }

  // Exercise the real News dialog with a deterministic provider response.
  const marketInsights = page.locator('#marketInsightsPanel');
  await marketInsights.waitFor({ state: 'visible', timeout: 20_000 });
  await page.locator('#boardTitle').waitFor({ state: 'visible', timeout: 10_000 });
  if (process.env.UX_EXPECT_NEW_HEADER !== 'false') {
    await assertFinancialHeaderLayout(page, 'ticker');
  }
  await captureUxReviewScreenshots(page, 'admin-ticker');

  // The before-worktree runs the dev baseline, which still owns the legacy tickerQuoteDetails disclosure.
  // Exercise the new Last fetched popover only against the PR-head build.
  if (process.env.UX_EXPECT_NEW_HEADER !== 'false') {
    // Quote provenance opens as an overlay on the daily-move badge, without changing header geometry.
    const quoteDisclosureTrigger = page.locator('.ticker-daily-move-trigger');
    await quoteDisclosureTrigger.waitFor({ state: 'visible', timeout: 10_000 });
    const quoteDisclosure = page.locator('#marginQuoteProvenancePopover');
    const headerBeforeDisclosure = await page.locator('#boardTickerIdentity').boundingBox();
    await quoteDisclosureTrigger.click();
    await quoteDisclosure.waitFor({ state: 'visible', timeout: 10_000 });
    const disclosureText = await quoteDisclosure.innerText();
    for (const label of ['Provider', 'Freshness', 'Last fetched']) {
      if (!disclosureText.includes(label)) {
        throw new Error('Ticker quote disclosure is missing the ' + label + ' field: ' + disclosureText);
      }
    }
    if (disclosureText.includes('Source unavailable')) {
      throw new Error('Ticker quote disclosure must identify the available quote provider.');
    }
    const headerAfterDisclosure = await page.locator('#boardTickerIdentity').boundingBox();
    if (!headerBeforeDisclosure || !headerAfterDisclosure ||
        Math.abs(headerBeforeDisclosure.height - headerAfterDisclosure.height) > 0.5 ||
        Math.abs(headerBeforeDisclosure.width - headerAfterDisclosure.width) > 0.5) {
      throw new Error('Opening quote provenance must not resize or reflow the selected ticker header.');
    }
    await page.keyboard.press('Escape');
    await quoteDisclosure.waitFor({ state: 'hidden', timeout: 10_000 });
    if (!(await quoteDisclosureTrigger.evaluate((element) => element === document.activeElement))) {
      throw new Error('Closing quote provenance with Escape must restore focus to its daily-move trigger.');
    }
    await quoteDisclosureTrigger.click();
    await quoteDisclosure.waitFor({ state: 'visible', timeout: 10_000 });
    await quoteDisclosureTrigger.click();
    await quoteDisclosure.waitFor({ state: 'hidden', timeout: 10_000 });
    await quoteDisclosureTrigger.click();
    await quoteDisclosure.waitFor({ state: 'visible', timeout: 10_000 });
    await page.locator('#boardTitle').click();
    await quoteDisclosure.waitFor({ state: 'hidden', timeout: 10_000 });
  }

  // Review the actual read-only Compare Exits dialog at mobile, tablet and desktop widths.
  const exitComparisonTrigger = page.getByRole('button', { name: 'Compare Exits', exact: true });
  await exitComparisonTrigger.waitFor({ state: 'visible', timeout: 20_000 });
  await exitComparisonTrigger.click();
  const exitComparisonDialog = page.getByRole('dialog', { name: 'Compare Exits' });
  await exitComparisonDialog.waitFor({ state: 'visible', timeout: 10_000 });
  await page.getByRole('row', { name: /Net P&L/ }).waitFor({ state: 'visible', timeout: 10_000 });
  if (await page.locator('#exitComparisonTicker').inputValue() !== 'MSFT') {
    throw new Error('Compare Exits did not open for the selected MSFT Margin position.');
  }
  const exitInitialFocus = await page.evaluate(() =>
    document.activeElement?.getAttribute('aria-label') === 'Close exit comparison'
  );
  if (!exitInitialFocus) {
    throw new Error('Opening Compare Exits did not focus its Close control.');
  }
  await captureExitComparisonModalReview(page);
  await page.keyboard.press('Escape');
  await exitComparisonDialog.waitFor({ state: 'hidden', timeout: 10_000 });
  if (!(await exitComparisonTrigger.evaluate((element) => element === document.activeElement))) {
    throw new Error('Closing Compare Exits with Escape did not restore focus to its trigger.');
  }
  await waitForCondition(
    () => worker.calls.some((call) => call.action === 'news'),
    'Market Insights company news request'
  );
  const newsTrigger = page.getByRole('button', { name: 'Read news: Smoke Test Market Update' });
  await newsTrigger.waitFor({ state: 'visible', timeout: 20_000 });
  await newsTrigger.click();

  const newsDialog = page.getByRole('dialog', { name: 'Smoke Test Market Update' });
  await newsDialog.waitFor({ state: 'visible', timeout: 10_000 });
  await assertVisibleControlsHaveNames(page, 'Market Insights news dialog');
  await assertResponsiveSurface(page, '.news-article-dialog', 'Market Insights news article dialog');
  await assertNewsDialogTouchTargets(page);

  const newsDialogInitialFocus = await page.evaluate(() =>
    document.activeElement?.matches('[data-news-dialog-close]') === true
  );
  if (!newsDialogInitialFocus) {
    throw new Error('Opening a news article did not focus its Close button.');
  }
  const newsBackgroundIsolated = await page.locator('#root').evaluate((element) =>
    element.hasAttribute('inert') && element.getAttribute('aria-hidden') === 'true'
  );
  if (!newsBackgroundIsolated) {
    throw new Error('The news dialog did not isolate the application root from focus and assistive technology.');
  }

  await page.keyboard.press('Escape');
  await newsDialog.waitFor({ state: 'hidden', timeout: 10_000 });
  const newsTriggerRestored = await newsTrigger.evaluate((element) => element === document.activeElement);
  if (!newsTriggerRestored) {
    throw new Error('Closing the news dialog with Escape did not restore focus to its article trigger.');
  }
  const newsBackgroundRestored = await page.locator('#root').evaluate((element) =>
    !element.hasAttribute('inert') && !element.hasAttribute('aria-hidden')
  );
  if (!newsBackgroundRestored) {
    throw new Error('Closing the news dialog did not restore the application root accessibility state.');
  }
  await assertResponsiveSurface(page, '#marketInsightsPanel', 'Market Insights panel');

  await assertManyTickerNavigation(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: /balance/i }).click();
  await page.locator('#cashCushionContainer').waitFor({ state: 'visible', timeout: 20_000 });
  const aaplRow = page.locator('#activeTranchesTable .active-tranche-row').filter({ hasText: 'AAPL' });
  await aaplRow.waitFor({ state: 'visible', timeout: 20_000 });
  const aaplAllocationEditorButton = aaplRow.getByRole('button', { name: 'Edit allocation', exact: true });
  if (!(await aaplAllocationEditorButton.count())) {
    // Older builds expose inline funding controls; newer builds use the
    // explicit allocation editor. Detect the rendered contract, not the
    // comparison-stage label, because the base may already contain this UX.
    const marginTypeButton = aaplRow.locator('button[aria-pressed="true"]').filter({ hasText: 'Margin' });
    await marginTypeButton.waitFor({ state: 'visible', timeout: 20_000 });
    if (await aaplRow.locator('select').count() !== 0) {
      throw new Error('A new unclassified AAPL tranche must default to Margin and must not expose a cash-funded guest assignment.');
    }
    await aaplRow.getByRole('button', { name: 'Mix', exact: true }).click();
    const cashSharesInput = aaplRow.locator('input[aria-label^="Cash shares:"]');
    const marginSharesInput = aaplRow.locator('input[aria-label^="Margin shares:"]');
    await cashSharesInput.waitFor({ state: 'visible', timeout: 10_000 });
    await marginSharesInput.waitFor({ state: 'visible', timeout: 10_000 });
    const trancheTotal = Number((await aaplRow.locator('[data-label="Shares"]').textContent() || '').replace(/,/g, ''));
    if (!Number.isFinite(trancheTotal) || trancheTotal <= 0) {
      throw new Error('The AAPL test tranche must have a positive total share quantity.');
    }
    const cashEdit = Number((trancheTotal * 0.35).toFixed(4));
    await cashSharesInput.fill(String(cashEdit));
    await page.waitForFunction(({ expectedMargin }) => {
      const row = Array.from(document.querySelectorAll('#activeTranchesTable .active-tranche-row'))
        .find((item) => item.querySelector('[data-label="Ticker"]')?.textContent?.trim() === 'AAPL');
      const input = row?.querySelector('input[aria-label^="Margin shares:"]');
      return Boolean(input && Math.abs(Number(input.value) - expectedMargin) < 1e-8);
    }, { expectedMargin: trancheTotal - cashEdit }, { timeout: 10_000 });
    const marginEdit = Number((trancheTotal * 0.2).toFixed(4));
    await marginSharesInput.fill(String(marginEdit));
    await page.waitForFunction(({ expectedCash, expectedMargin }) => {
      const row = Array.from(document.querySelectorAll('#activeTranchesTable .active-tranche-row'))
        .find((item) => item.querySelector('[data-label="Ticker"]')?.textContent?.trim() === 'AAPL');
      const cash = row?.querySelector('input[aria-label^="Cash shares:"]');
      const margin = row?.querySelector('input[aria-label^="Margin shares:"]');
      return Boolean(cash && margin &&
        Math.abs(Number(cash.value) - expectedCash) < 1e-8 &&
        Math.abs(Number(margin.value) - expectedMargin) < 1e-8);
    }, { expectedCash: trancheTotal - marginEdit, expectedMargin: marginEdit }, { timeout: 10_000 });
    await aaplRow.getByRole('button', { name: 'Cash', exact: true }).click();
  } else {
    await page.waitForFunction(() => {
      const row = Array.from(document.querySelectorAll('#activeTranchesTable .active-tranche-row'))
        .find((item) => item.querySelector('[data-label="Ticker"]')?.textContent?.trim() === 'AAPL');
      return Boolean(row && /Margin/.test(row.querySelector('.funding-summary')?.textContent || ''));
    }, null, { timeout: 20_000 });
    if (await aaplRow.locator('select').count() !== 0) {
      throw new Error('A new unclassified AAPL tranche must default to Margin and must not expose a cash-funded guest assignment.');
    }
    const trancheTotal = Number((await aaplRow.locator('[data-label="Shares"]').textContent() || '').replace(/,/g, ''));
    if (!Number.isFinite(trancheTotal) || trancheTotal <= 0) {
      throw new Error('The AAPL test tranche must have a positive total share quantity.');
    }

    // Open the explicit funding editor. An incomplete split must be rejected;
    // a complete split is saved before switching the lot to Cash.
    await aaplRow.getByRole('button', { name: 'Edit allocation', exact: true }).click();
    const allocationEditor = page.locator('#activeTranchesTable .active-tranche-allocation-row').filter({ hasText: 'AAPL' });
    await allocationEditor.waitFor({ state: 'visible', timeout: 10_000 });
    await allocationEditor.getByRole('button', { name: 'Split', exact: true }).click();
    const cashSharesInput = allocationEditor.locator('input[aria-label^="Cash shares:"]');
    const marginSharesInput = allocationEditor.locator('input[aria-label^="Margin shares:"]');
    await cashSharesInput.waitFor({ state: 'visible', timeout: 10_000 });
    await marginSharesInput.waitFor({ state: 'visible', timeout: 10_000 });
    const cashEdit = Number((trancheTotal * 0.35).toFixed(4));
    const marginEdit = trancheTotal - cashEdit;
    const saveAllocation = allocationEditor.getByRole('button', { name: 'Save allocation', exact: true });
    await cashSharesInput.fill(String(cashEdit));
    if (await saveAllocation.isEnabled()) {
      throw new Error('An incomplete cash/margin split must not be savable.');
    }
    await marginSharesInput.fill(String(marginEdit));
    const splitValues = {
      cash: Number(await cashSharesInput.inputValue()),
      margin: Number(await marginSharesInput.inputValue())
    };
    if (Math.abs(splitValues.cash - cashEdit) > 1e-8 ||
        Math.abs(splitValues.margin - marginEdit) > 1e-8 ||
        Math.abs(splitValues.cash + splitValues.margin - trancheTotal) > 1e-8 ||
        !(await saveAllocation.isEnabled())) {
      throw new Error('The explicit Split editor must validate and allow a complete allocation before saving: ' + JSON.stringify({
        splitValues, trancheTotal, saveEnabled: await saveAllocation.isEnabled()
      }));
    }
    await saveAllocation.click();
    await allocationEditor.waitFor({ state: 'detached', timeout: 10_000 });
    await page.waitForFunction(() => {
      const row = Array.from(document.querySelectorAll('#activeTranchesTable .active-tranche-row'))
        .find((item) => item.querySelector('[data-label="Ticker"]')?.textContent?.trim() === 'AAPL');
      return /Split/.test(row?.querySelector('.funding-summary')?.textContent || '');
    }, null, { timeout: 10_000 });

    await aaplRow.getByRole('button', { name: 'Edit allocation', exact: true }).click();
    const cashAllocationEditor = page.locator('#activeTranchesTable .active-tranche-allocation-row').filter({ hasText: 'AAPL' });
    await cashAllocationEditor.waitFor({ state: 'visible', timeout: 10_000 });
    await cashAllocationEditor.getByRole('button', { name: 'Cash', exact: true }).click();
    const saveCashAllocation = cashAllocationEditor.getByRole('button', { name: 'Save allocation', exact: true });
    if (!(await saveCashAllocation.isEnabled())) {
      throw new Error('A complete Cash purchase-lot allocation should be ready to save.');
    }
    await saveCashAllocation.click();
    await cashAllocationEditor.waitFor({ state: 'detached', timeout: 10_000 });
    await page.waitForFunction(() => {
      const row = Array.from(document.querySelectorAll('#activeTranchesTable .active-tranche-row'))
        .find((item) => item.querySelector('[data-label="Ticker"]')?.textContent?.trim() === 'AAPL');
      return /Cash/.test(row?.querySelector('.funding-summary')?.textContent || '');
    }, null, { timeout: 10_000 });
  }
  const guestAssignment = aaplRow.locator('select').first();
  await guestAssignment.waitFor({ state: 'visible', timeout: 20_000 });
  await waitForCondition(
    () => worker.calls.some((call) => call.method === 'GET' && call.pathname === '/api/auth/users'),
    'administrator guest directory request'
  );
  await page.waitForFunction(() => {
    const aaplRow = Array.from(document.querySelectorAll('#activeTranchesTable .active-tranche-row'))
      .find((row) => row.querySelector('[data-label="Ticker"]')?.textContent?.trim() === 'AAPL');
    const select = aaplRow?.querySelector('select');
    return Boolean(select && Array.from(select.options).some((option) => option.value === 'guest-smoke'));
  }, null, { timeout: 20_000 });
  await guestAssignment.selectOption('guest-smoke');
  await waitForCondition(
    () => worker.calls.some((call) =>
      call.method === 'POST' &&
      call.pathname === '/api/guest-portfolio' &&
      Array.isArray(call.body.snapshots) &&
      call.body.snapshots.some((snapshot) => snapshot.guestId === 'guest-smoke' &&
        Array.isArray(snapshot.snapshot?.tranches) &&
        snapshot.snapshot.tranches.some((tranche) => String(tranche.ticker || '').toUpperCase().includes('AAPL')) &&
        Array.isArray(snapshot.ledgerUpserts) &&
        snapshot.ledgerUpserts.some((row) => row.status === 'active'))
    ),
    'guest snapshot and active assignment ledger publication'
  );

  if (process.env.UX_EXPECT_NEW_HEADER !== 'false') {
    // Keep the before-change comparison on its original buy-only fixture. The
    // PR build adds one synthetic completed sale so it can verify last-known-good
    // closed-history rows after an explicit provider failure.
    worker.enableSyntheticClosedSale();
  }
  await page.getByRole('button', { name: 'Trades' }).click();
  await page.locator('#closedHistoryContainer').waitFor({ state: 'visible', timeout: 20_000 });
  await assertVisibleControlsHaveNames(page, 'Administrator Closed History desk');
  await assertResponsiveSurface(page, '#closedHistoryContainer', 'Administrator Closed History desk');

  if (process.env.UX_EXPECT_NEW_HEADER !== 'false') {
    await page.locator('#closedTradesHistory article').first().waitFor({ state: 'visible', timeout: 20_000 });

    const syntheticClosedTrade = page.locator('#closedTradesHistory article').filter({ hasText: 'TSLA' }).first();
    await syntheticClosedTrade.waitFor({ state: 'visible', timeout: 10_000 });
    const executionDetails = syntheticClosedTrade.locator('details').filter({ hasText: 'Execution and FIFO details' }).first();
    await executionDetails.locator('summary').click();
    await executionDetails.getByText('smoke-sell-tsla-1', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
    await executionDetails.getByText('smoke-buy-tsla-1', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
    await assertResponsiveSurface(page, '#closedHistoryContainer', 'Closed-trade execution audit details');

    // Cash Activity review controls must survive the conditional tab unmount.
    const cashActivityTab = page.getByRole('button', { name: 'Cash Activity', exact: true });
    await cashActivityTab.click();
    const cashActivityFilters = page.locator('.history-filter-disclosure');
    const cashActivityFilterSummary = cashActivityFilters.locator('summary');
    if (!(await cashActivityFilters.evaluate(details => details.open))) {
      await cashActivityFilterSummary.click();
    }
    const cashActivitySearch = cashActivityFilters.getByLabel('Search activity', { exact: true });
    const cashActivitySource = cashActivityFilters.locator('label').filter({ hasText: 'Source' }).locator('select');
    await cashActivitySearch.waitFor({ state: 'visible' });
    await cashActivitySource.waitFor({ state: 'visible' });
    await cashActivitySearch.fill('review context retention');
    await cashActivitySource.selectOption('TradeNet');
    if (await cashActivityFilters.evaluate(details => details.open)) {
      await cashActivityFilterSummary.click();
    }
    await page.getByRole('button', { name: 'Clear all', exact: true }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Remove filter: TradeNet', exact: true }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Closed trades', exact: true }).click();
    await cashActivityTab.click();
    if (await cashActivitySearch.inputValue() !== 'review context retention' ||
        await cashActivitySource.inputValue() !== 'TradeNet') {
      throw new Error('Cash Activity filters must survive switching between Trades views.');
    }
    await page.getByRole('button', { name: 'Remove filter: TradeNet', exact: true }).click();
    if (await cashActivitySearch.inputValue() !== 'review context retention' ||
        await cashActivitySource.inputValue() !== 'all') {
      throw new Error('Removing one Cash Activity filter must preserve the other active filters.');
    }
    await page.getByRole('button', { name: 'Clear all', exact: true }).click();
    if (await cashActivitySearch.inputValue() !== '' || await cashActivitySource.inputValue() !== 'all') {
      throw new Error('Clear all must reset every Cash Activity filter.');
    }
    await page.getByRole('button', { name: 'Closed trades', exact: true }).click();

    // Exercise the delayed Trades header indicator against a controllable provider.
  // A short explicit refresh must not flash; a slow one must appear and remain
  // visible for its minimum display interval; a failed refresh must retain rows.
  await waitForCondition(() => {
    const initial = worker.calls.filter((call) => call.action === 'freedom-trades').at(-1);
    return initial?.responseStatus !== undefined;
  }, 'initial cached Trades history refresh');
  const refreshHistoryButton = page.getByRole('button', { name: 'Refresh history' });
  const refreshIndicator = page.getByRole('status', { name: 'Refreshing TradeNet execution history…' });
  await refreshIndicator.waitFor({ state: 'hidden', timeout: 5_000 });
  if (await refreshIndicator.isVisible()) {
    throw new Error('Cached Trades mount must not show the explicit provider-refresh indicator.');
  }

  const quickRefreshBefore = worker.countAction('freedom-trades');
  worker.delayNextAction('freedom-trades', 150);
  await refreshHistoryButton.click();
  await waitForCondition(
    () => worker.countAction('freedom-trades') > quickRefreshBefore,
    'short explicit Trades provider refresh request'
  );
  await waitForCondition(() => {
    const latest = worker.calls.filter((call) => call.action === 'freedom-trades').at(-1);
    return latest?.responseStatus !== undefined;
  }, 'short Trades provider refresh completion');
  if (await refreshIndicator.isVisible()) {
    throw new Error('A short Trades refresh must not flash the header indicator.');
  }

  const slowRefreshBefore = worker.countAction('freedom-trades');
  worker.delayNextAction('freedom-trades', 1_100);
  await refreshHistoryButton.click();
  await waitForCondition(
    () => worker.countAction('freedom-trades') > slowRefreshBefore,
    'slow explicit Trades provider refresh request'
  );
  await refreshIndicator.waitFor({ state: 'visible', timeout: 5_000 });
  await waitForCondition(() => {
    const latest = worker.calls.filter((call) => call.action === 'freedom-trades').at(-1);
    return latest?.responseStatus !== undefined;
  }, 'slow Trades provider refresh completion');
  if (!(await refreshIndicator.isVisible())) {
    throw new Error('A slow Trades refresh must remain visible for its minimum display interval.');
  }
  await refreshIndicator.waitFor({ state: 'hidden', timeout: 10_000 });

  const rowsBeforeFailedRefresh = await page.locator('#closedTradesHistory article').count();
  const failedRefreshBefore = worker.countAction('freedom-trades');
  worker.failNextBrokerTrades();
  await refreshHistoryButton.click();
  await waitForCondition(
    () => worker.countAction('freedom-trades') > failedRefreshBefore,
    'failed Trades provider refresh request'
  );
  await waitForCondition(() => {
    const latest = worker.calls.filter((call) => call.action === 'freedom-trades').at(-1);
    return latest?.responseStatus === 503;
  }, 'failed Trades provider refresh response');
  await page.waitForFunction(() => {
    const button = document.querySelector('#closedHistoryContainer button[aria-label="Refresh history"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  }, null, { timeout: 10_000 });
  const rowsAfterFailedRefresh = await page.locator('#closedTradesHistory article').count();
  if (rowsAfterFailedRefresh !== rowsBeforeFailedRefresh || rowsAfterFailedRefresh === 0) {
    throw new Error('A failed Trades refresh must preserve all last-known-good history rows.');
  }
  }

  await page.getByRole('button', { name: /balance/i }).click();
  await page.locator('#cashCushionContainer').waitFor({ state: 'visible', timeout: 20_000 });

  // The first explicit sync may be the first snapshot trigger in this browser
  // session. It may therefore make the one allowed WebSocket/REST request per
  // source. A second sync must reuse those results and create no backup traffic.
  worker.failNextStateConflict();
  const previousConflicts = worker.stateConflictCount();
  await page.locator('#settingsBtn').click();
  await page.locator('#settingsDesk').waitFor({ state: 'visible', timeout: 20_000 });
  const syncButton = page.locator('#settingsDesk button[aria-label="Sync portfolio"]');
  await syncButton.waitFor({ state: 'visible', timeout: 10_000 });
  await syncButton.click();
  await page.waitForFunction(() => {
    const button = document.querySelector('#settingsDesk button[aria-label="Sync portfolio"]');
    return button instanceof HTMLButtonElement && button.getAttribute('aria-busy') === 'true';
  }, null, { timeout: 5_000 });
  await waitForCondition(
    () => worker.stateConflictCount() > previousConflicts,
    'cloud state revision conflict response'
  );
  await page.waitForFunction(() => {
    const button = document.querySelector('#settingsDesk button[aria-label="Sync portfolio"]');
    return button instanceof HTMLButtonElement && button.getAttribute('aria-busy') === 'false';
  }, null, { timeout: 30_000 });
  // Baseline and candidate share current brand/navigation expectations.
  // Only the candidate enables the focused cloud-error-redaction assertion.
  if (process.env.UX_EXPECT_REDACT_CLOUD_ERRORS === 'true') {
    const rawConflictAlerts = await page.locator('[role="alert"]').evaluateAll((elements) =>
      elements
        .filter((element) => element.textContent?.includes('Cloud revision conflict.'))
        .map((element) => (element.textContent || '').trim().slice(0, 240))
    );
    if (rawConflictAlerts.length > 0) {
      throw new Error('The PR build must not display raw Worker cloud-conflict response details: ' + rawConflictAlerts.join(' | '));
    }
  }

  const snapshotRequestsAfterInitialSync = {
    portfolio: worker.countAction('freedom-portfolio-snapshot') + worker.countAction('freedom-positions'),
    orders: worker.countAction('freedom-orders-stream') + worker.countAction('freedom-orders'),
    quotes: worker.countAction('freedom-quote-stream') + worker.countAction('freedom-quote')
  };
  const previousSecondSyncWrites = worker.count('POST', '/api/state');
  const previousSecondSyncTrades = worker.countAction('freedom-trades');
  await syncButton.click();
  // Do not use any cloud POST as the completion signal: the role-based cadence
  // may issue a separate background checkpoint while this longer browser journey
  // is running. The Settings control is busy for the complete explicit request.
  await page.waitForFunction(() => {
    const button = document.querySelector('#settingsDesk button[aria-label="Sync portfolio"]');
    return button instanceof HTMLButtonElement && button.getAttribute('aria-busy') === 'true';
  }, null, { timeout: 5_000 });
  await waitForCondition(
    () => worker.countAction('freedom-trades') > previousSecondSyncTrades,
    'second manual sync executed-trade REST catch-up'
  );
  await page.waitForFunction(() => {
    const button = document.querySelector('#settingsDesk button[aria-label="Sync portfolio"]');
    return button instanceof HTMLButtonElement && button.getAttribute('aria-busy') === 'false';
  }, null, { timeout: 30_000 });
  if (worker.count('POST', '/api/state') <= previousSecondSyncWrites) {
    throw new Error('Completed manual sync did not checkpoint the portfolio to cloud.');
  }
  const snapshotRequestsAfterSecondSync = {
    portfolio: worker.countAction('freedom-portfolio-snapshot') + worker.countAction('freedom-positions'),
    orders: worker.countAction('freedom-orders-stream') + worker.countAction('freedom-orders'),
    quotes: worker.countAction('freedom-quote-stream') + worker.countAction('freedom-quote')
  };
  if (JSON.stringify(snapshotRequestsAfterSecondSync) !== JSON.stringify(snapshotRequestsAfterInitialSync)) {
    throw new Error('Second manual sync reopened a one-shot WebSocket snapshot or its REST backup.');
  }

  // Export the actual browser snapshot, reject malformed JSON, restore the valid
  // backup and confirm a reset of local portfolio plus revisioned cloud history.
  await page.locator('#settingsBtn').click();
  await page.locator('#settingsDesk').waitFor({ state: 'visible', timeout: 20_000 });
  await assertVisibleControlsHaveNames(page, 'administrator Settings desk');
  const recoveryDisclosure = page.locator('#settings-recovery-section details.settings-backup-disclosure');
  if (await recoveryDisclosure.count() > 0) {
    if (!(await recoveryDisclosure.evaluate((element) => element.open))) {
      await recoveryDisclosure.locator(':scope > summary').click();
      await page.waitForFunction(() => {
        const disclosure = document.querySelector('#settings-recovery-section details.settings-backup-disclosure');
        return disclosure instanceof HTMLDetailsElement && disclosure.open;
      }, null, { timeout: 5_000 });
    }

    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    const backupActionLayout = await page.locator('#settings-recovery-section .settings-backup-actions')
      .evaluate((element) => {
        const buttons = Array.from(element.children).filter((child) => child instanceof HTMLButtonElement);
        const bounds = buttons.map((button) => {
          const rect = button.getBoundingClientRect();
          return { top: rect.top, left: rect.left, width: rect.width, height: rect.height };
        });
        return { count: buttons.length, bounds };
      });
    const [firstButton, secondButton] = backupActionLayout.bounds;
    if (backupActionLayout.count !== 2 || !firstButton || !secondButton ||
        Math.abs(firstButton.top - secondButton.top) > 1 ||
        Math.abs(firstButton.height - secondButton.height) > 1 ||
        Math.abs(firstButton.width - secondButton.width) > 1) {
      throw new Error('Mobile Export and Import controls must be equal-width, equal-height buttons on one row: ' +
        JSON.stringify(backupActionLayout));
    }
    await page.setViewportSize(originalViewport);
  }

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export portfolio backup as JSON' }).click();
  const download = await downloadPromise;
  const exportedFilename = download.suggestedFilename();
  if (!exportedFilename.endsWith('.json')) {
    throw new Error(`Backup export used an extension the importer does not accept: ${exportedFilename}`);
  }
  const importAccept = await page.locator('#importFileInput').getAttribute('accept');
  if (importAccept !== '.json') {
    throw new Error(`Backup importer accepts ${importAccept || 'no explicit extension'}, expected .json`);
  }
  const backupPath = await download.path();
  if (!backupPath) throw new Error('Backup export did not produce a readable download.');
  const backupBytes = await readFile(backupPath);

  await page.locator('#importFileInput').setInputFiles({
    name: 'invalid-smoke-backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{ invalid json')
  });
  await page.getByText(/Backup import failed:/).waitFor({ state: 'visible', timeout: 10_000 });

  const stateWritesBeforeImport = worker.count('POST', '/api/state');
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await page.locator('#importFileInput').setInputFiles({
    name: 'smoke-backup.json',
    mimeType: 'application/json',
    buffer: backupBytes
  });
  await waitForCondition(
    () => worker.count('POST', '/api/state') > stateWritesBeforeImport,
    'valid backup import cloud write'
  );

  const stateWritesBeforeReset = worker.count('POST', '/api/state');
  const historyWritesBeforeReset = worker.count('POST', '/api/history');
  const dangerZoneSummary = page.locator('.settings-danger-zone > summary');
  if (await dangerZoneSummary.count() > 0) await dangerZoneSummary.click();
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await page.getByRole('button', { name: 'Reset local and cloud portfolio data' }).click();
  await waitForCondition(
    () => worker.count('POST', '/api/state') > stateWritesBeforeReset &&
      worker.count('POST', '/api/history') > historyWritesBeforeReset,
    'confirmed local portfolio and closed-history reset'
  );
  // Reset returns the app to its default desk; reopen Settings for sign-out.
  await page.locator('#settingsBtn').click();
  await page.locator('#settingsDesk').waitFor({ state: 'visible', timeout: 20_000 });
  const authStatusChecksBeforeSignOut = worker.count('GET', '/api/auth/status');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await waitForAuthOverlay(page, true);
  await waitForCondition(() => {
    const authStatusCalls = worker.calls.filter((call) =>
      call.method === 'GET' && call.pathname === '/api/auth/status'
    );
    return authStatusCalls.length > authStatusChecksBeforeSignOut &&
      Number.isInteger(authStatusCalls.at(-1)?.responseStatus);
  }, 'authentication status response after sign-out');
  // AuthModal keeps its input unmounted until the status request completes.
  await page.locator('#authUserName').waitFor({ state: 'visible', timeout: 10_000 });
  const authModalTitle = (await page.locator('#authModalTitle').textContent())?.trim() || '';
  const expectsNavigatorBrand = process.env.UX_EXPECT_NEW_HEADER !== 'false';
  const hasExpectedSignInTitle = expectsNavigatorBrand
    ? authModalTitle.includes('Portfolio Navigator sign in') ||
      authModalTitle.includes('Вход в Portfolio Navigator')
    : authModalTitle.includes('Portfolio Terminal sign in');
  if (!hasExpectedSignInTitle) {
    throw new Error(
      'Sign-out reopened authentication with an unexpected brand. ' +
      'Expected ' + (expectsNavigatorBrand ? 'Portfolio Navigator' : 'Portfolio Terminal') +
      '. Observed title: "' + authModalTitle + '".'
    );
  }
  await assertVisibleControlsHaveNames(page, 'sign-in dialog');

  // Preact applies the modal's accessibility isolation from an effect. Wait for
  // that observable state rather than racing the effect immediately after the
  // dialog becomes visible; the assertion below still fails if isolation never occurs.
  await page.waitForFunction(() => {
    const element = document.querySelector('#mainTerminalView');
    const inertAncestor = element?.closest('[inert]');
    return Boolean(inertAncestor && inertAncestor.getAttribute('aria-hidden') === 'true');
  }, null, { timeout: 5_000 });
  const workspaceIsIsolated = await page.locator('#mainTerminalView').evaluate((element) => {
    const inertAncestor = element.closest('[inert]');
    return Boolean(inertAncestor && inertAncestor.getAttribute('aria-hidden') === 'true');
  });
  if (!workspaceIsIsolated) {
    throw new Error('The open authentication dialog did not make the background workspace inert and aria-hidden.');
  }

  // Let the modal's useEffect-based focus owner register after the sign-in surface opens.
  await page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  ));
  // The intro tooltip is an intentional keyboard stop before the name field.
  // Verify that it participates in normal tab order and that both modal boundaries wrap.
  const authIntroTooltip = page.locator('.auth-card [data-info-tooltip] > button').first();
  await page.locator('#authUserName').focus();
  await page.waitForFunction(() => document.activeElement?.id === 'authUserName', null, { timeout: 2_000 });
  await page.keyboard.press('Shift+Tab');
  if (!(await authIntroTooltip.evaluate((element) => element === document.activeElement))) {
    throw new Error('Shift+Tab did not move from the first field to the preceding authentication help control.');
  }
  await page.keyboard.press('Shift+Tab');
  const reverseTabFocus = await page.evaluate(() => {
    const active = document.activeElement;
    const dialog = document.querySelector('.auth-card');
    return {
      tagName: active?.tagName || null,
      id: active?.id || null,
      type: active?.getAttribute('type') || null,
      className: typeof active?.className === 'string' ? active.className : '',
      insideDialog: Boolean(dialog && active && dialog.contains(active)),
      focusables: dialog ? Array.from(dialog.querySelectorAll('a[href], area[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), iframe, object, embed, [contenteditable="true"], [tabindex]:not([tabindex="-1"])'))
        .filter((element) => element.tabIndex >= 0 && element.getClientRects().length > 0 && !element.closest('[hidden], [inert], [aria-hidden="true"]'))
        .map((element) => ({ tagName: element.tagName, id: element.id, type: element.getAttribute('type'), className: element.className }))
        : []
    };
  });
  if (reverseTabFocus.type !== 'submit') {
    throw new Error('Shift+Tab did not wrap from the first auth control to the submit control: ' + JSON.stringify(reverseTabFocus));
  }
  await page.keyboard.press('Tab');
  if (!(await authIntroTooltip.evaluate((element) => element === document.activeElement))) {
    throw new Error('Tab did not wrap to the first authentication dialog control.');
  }

  await submitAuth(page, { name: 'Unknown User', password: 'invalid-smoke-password' });
  await page.locator('.auth-feedback--error').waitFor({ state: 'visible', timeout: 10_000 });
  if (!(await page.locator('.auth-feedback--error').innerText()).includes('Invalid account credentials.')) {
    throw new Error('Failed guest sign-in did not show the expected error.');
  }
  await waitForAuthOverlay(page, true);

  const sharedWorkspaceReadsBeforeGuest = worker.count('GET', '/api/state');
  await submitAuth(page, { name: 'Smoke Guest', password: 'valid-smoke-password' });
  await waitForAuthOverlay(page, false);
  if (process.env.UX_EXPECT_NEW_HEADER !== 'false') {
    await assertStandardizedWorkspaceNavigation(page, 'guest', { expectResponsiveShell });
  }
  const workspaceRestored = await page.locator('#mainTerminalView').evaluate((element) =>
    !element.closest('[inert]') && !element.closest('[aria-hidden="true"]')
  );
  if (!workspaceRestored) {
    throw new Error('Closing the authentication dialog did not restore background workspace interaction.');
  }
  if (expectStartupBundle && !worker.calls.some((call) => call.method === 'GET' && call.pathname === '/api/auth/startup-bundle' &&
      call.token === 'smoke-guest-session' && call.responseStatus === 200 &&
      call.responsePayload?.guestPortfolio && !('cloudKey' in call.responsePayload) && !('state' in call.responsePayload))) {
    throw new Error('Guest login did not receive an isolated authenticated startup bundle.');
  }
  if (worker.count('GET', '/api/state') !== sharedWorkspaceReadsBeforeGuest) {
    throw new Error('Guest login attempted to read the administrator shared workspace.');
  }
  const publishedGuestSnapshot = worker.getGuestPublication()?.snapshots?.find((snapshot) => snapshot.guestId === 'guest-smoke');
  if (!publishedGuestSnapshot?.snapshot?.tranches?.some((tranche) => String(tranche.ticker || '').toUpperCase().includes('AAPL'))) {
    throw new Error('Guest login could not verify the AAPL assignment published by the administrator.');
  }

  await page.getByRole('button', { name: /balance/i }).click();
  await page.locator('#cashCushionContainer').waitFor({ state: 'visible', timeout: 20_000 });
  await page.waitForFunction(
    () => document.querySelector('#cashCushionContainer')?.innerText.includes('AAPL') === true,
    null,
    { timeout: 20_000 }
  );
  if (process.env.UX_EXPECT_NEW_HEADER !== 'false') {
    await page.locator('.guest-stock-analyst-target .instrument-target-value').first()
      .waitFor({ state: 'visible', timeout: 20_000 });
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
      const guestTargetLayout = await page.locator('.guest-stock-card-enter').first().evaluate((card) => {
        const section = card.querySelector('.guest-stock-value-section');
        const market = section?.querySelector('.guest-stock-market-value');
        const analyst = section?.querySelector('.guest-stock-analyst-target');
        const marketRect = market?.getBoundingClientRect();
        const analystRect = analyst?.getBoundingClientRect();
        return {
          sectionVisible: Boolean(section?.getClientRects().length),
          sharedSection: Boolean(market && analyst && market.parentElement === section && analyst.parentElement === section),
          marketValue: market?.textContent || '',
          analystTarget: analyst?.textContent || '',
          hasMarginPt: card.innerText.includes('Margin PT') || card.innerText.includes('Net @ PT'),
          marketBounds: marketRect ? { top: marketRect.top, bottom: marketRect.bottom } : null,
          analystBounds: analystRect ? { top: analystRect.top, bottom: analystRect.bottom } : null
        };
      });
      if (!guestTargetLayout.sectionVisible || !guestTargetLayout.sharedSection ||
          !guestTargetLayout.analystTarget.toLowerCase().includes('analyst target') ||
          !guestTargetLayout.analystTarget.toLowerCase().includes('yahoo') ||
          guestTargetLayout.hasMarginPt || !guestTargetLayout.marketValue.includes('Current market value')) {
        throw new Error('Guest Stocks target information must be combined and PT-free: ' + JSON.stringify(guestTargetLayout));
      }
      if (width >= 768 && Math.abs(guestTargetLayout.marketBounds.top - guestTargetLayout.analystBounds.top) > 3) {
        throw new Error('Desktop guest market value and analyst target should be side-by-side.');
      }
      if (width < 768 && guestTargetLayout.analystBounds.top < guestTargetLayout.marketBounds.bottom - 2) {
        throw new Error('Mobile guest analyst target should stack below market value.');
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  await captureUxReviewScreenshots(page, 'guest-balance');

  await page.locator('#tickerTabs [data-nav-kind="lots"]').click();
  await page.locator('#guestHistoryContainer').waitFor({ state: 'visible', timeout: 20_000 });
  await assertVisibleControlsHaveNames(page, 'History desk');
  await assertResponsiveSurface(page, '#guestHistoryContainer', 'History desk');

  await page.locator('#settingsBtn').click();
  await page.locator('#settingsDesk').waitFor({ state: 'visible', timeout: 20_000 });
  await assertVisibleControlsHaveNames(page, 'guest Settings desk');
  await assertResponsiveSurface(page, '#settings', 'guest Settings desk');
  if (!(await page.locator('#settingsDesk').innerText()).includes('Smoke Guest')) {
    throw new Error('The guest identity was not reflected in Settings after account switching.');
  }
  if (pageErrors.length > 0) {
    throw new Error(`Uncaught browser errors during authenticated journeys: ${pageErrors.join('; ')}`);
  }

  console.log('Browser smoke passed: responsive admin/guest desks, News dialog focus and background isolation, named controls, touch targets, broker partial failure, cloud revision conflict, backup export/import/reset, guest assignment publication, account switching, and guest-only workspace hydration.');
} catch (error) {
  const diagnostics = await captureBrowserFailureDiagnostics({
    page,
    tracing,
    traceStarted,
    error,
    directory: process.env.BROWSER_DIAGNOSTICS_DIR || 'artifacts/browser-diagnostics',
    prefix: 'production-browser'
  });
  if (diagnostics.traceSaved) traceStarted = false;
  console.error('[browser diagnostics] screenshot=' + diagnostics.screenshotSaved +
    ', trace=' + diagnostics.traceSaved + ', report=' + diagnostics.reportSaved);
  throw error;
} finally {
  if (traceStarted && tracing) await tracing.stop().catch(() => {});
  await browser?.close();
  if (server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill('SIGTERM');
    await Promise.race([exited, delay(5_000)]);
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
  }
}
