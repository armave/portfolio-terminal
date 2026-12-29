import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { captureBrowserFailureDiagnostics } from './browser-failure-diagnostics.mjs';
import { decodePortfolioStateSnapshotJson } from '../src/services/portfolioStateStorageCodec.ts';

import { arch, cpus, platform, release } from 'node:os';
import { buildPerformanceEnvironmentMetadata, parsePerformanceSampleCount, summarizePerformanceViewport } from './browser-performance-baseline-metrics.mjs';
import { buildAuthenticatedPortfolioFixture } from './authenticated-portfolio-fixture.mjs';

const host = '127.0.0.1';
const port = Number(process.env.OPERATIONS_SMOKE_PORT || 4174);
const appUrl = `http://${host}:${port}/portfolio-terminal/`;
const workerOrigin = 'https://trading-proxy.armenavetisyan-sa.workers.dev';
const credentialSentinels = Object.freeze({
  bootstrapSecret: 'PT16_BOOTSTRAP_CREDENTIAL_SENTINEL_20261218',
  adminPassword: 'PT16_ADMIN_PASSWORD_SENTINEL_20261218',
  adminSessionToken: 'PT16_ADMIN_SESSION_TOKEN_SENTINEL_20261218',
  guestSessionToken: 'PT16_GUEST_SESSION_TOKEN_SENTINEL_20261218',
  previewSessionToken: 'PT16_PREVIEW_SESSION_TOKEN_SENTINEL_20261218',
  deletedGuestPassword: 'PT16_DELETED_GUEST_PASSWORD_SENTINEL_20261218',
  keepGuestPassword: 'PT16_KEEP_GUEST_PASSWORD_SENTINEL_20261218',
  updatedGuestPassword: 'PT16_UPDATED_GUEST_PASSWORD_SENTINEL_20261218'
});
async function installPortfolioStateSnapshotDecoder(page) {
  await page.addInitScript({
    content: `window.__decodePortfolioStateSnapshotJson = ${decodePortfolioStateSnapshotJson.toString()};`
  });
}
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

function makeUser(id, name, role, language = 'en') {
  return { id, name, role, language, createdAt: '2026-11-05T00:00:00.000Z' };
}

async function mockWorkerApi(page, { portfolioPositions, portfolioTransactionEvents, ignoreCloudStatePulls = false } = {}) {
  const calls = [];
  const users = [];
  let bootstrapComplete = false;
  let currentUser = null;
  let currentToken = '';
  let previewAdminUser = null;
  let previewAdminToken = '';
  let nextUserId = 1;
  let stateRevision = 0;
  let cloudStatePayload = null;
  let cloudStatePlainPayload = null;
  let failNextStateConflict = false;
  let failNextConflictPull = false;
  let historyRevision = 0;
  let newsRequestCount = 0;
  let stocktwitsRequestCount = 0;
  let nextCloudStateReadGate = null;
  let nextLogoutResponseGate = null;
  let tenantDirectoryRevision = 0;

  const createDeferred = () => {
    let resolve;
    const promise = new Promise((complete) => { resolve = complete; });
    return { promise, resolve };
  };
  const delayNextCloudStateRead = () => {
    if (nextCloudStateReadGate) throw new Error('A delayed cloud-state read is already armed.');
    const started = createDeferred();
    const release = createDeferred();
    nextCloudStateReadGate = { started, release };
    return { started: started.promise, release: () => release.resolve() };
  };
  const delayNextLogoutResponse = (status = 503) => {
    if (nextLogoutResponseGate) throw new Error('A delayed logout response is already armed.');
    const started = createDeferred();
    const release = createDeferred();
    nextLogoutResponseGate = { started, release, status };
    return { started: started.promise, release: () => release.resolve() };
  };
  const tenantDirectories = [];
  const mockedBrokerPositions = portfolioPositions
    ? Object.values(portfolioPositions).map((position, index) => {
        const lots = Array.isArray(position.tranches) ? position.tranches : [];
        const costBasis = lots.reduce((sum, lot) => sum + (Number(lot.qty) * Number(lot.price)), 0);
        const averagePrice = Number(position.shares) > 0 ? costBasis / Number(position.shares) : null;
        const marketValue = Number(position.shares) * Number(position.currentPrice);
        return {
          curr: 'USD',
          i: `${position.ticker}.US`,
          name: position.ticker,
          q: String(position.shares),
          mkt_price: String(position.currentPrice),
          market_value: String(marketValue),
          bal_price_a: averagePrice === null ? '' : String(averagePrice),
          profit_close: averagePrice === null ? '0' : String((Number(position.currentPrice) - averagePrice) * Number(position.shares)),
          acc_pos_id: 7001 + index
        };
      })
    : [
        { curr: 'USD', i: 'AAPL.US', name: 'Apple', q: '5', mkt_price: '11', market_value: '55', bal_price_a: '10', profit_close: '5', acc_pos_id: 7001 },
        { curr: 'USD', i: 'MSFT.US', name: 'Microsoft', q: '2', mkt_price: '21', market_value: '42', bal_price_a: '20', profit_close: '2', acc_pos_id: 7002 }
      ];
  const mockedBrokerTrades = Array.isArray(portfolioTransactionEvents)
    ? portfolioTransactionEvents.flatMap((event) => {
        if (!['trade.buy', 'trade.sell'].includes(event?.type) ||
            typeof event.ticker !== 'string' ||
            !Number.isFinite(Number(event.quantity)) ||
            !Number.isFinite(Number(event.unitPrice))) return [];
        return [{
          trade_id: `performance-${event.id}`,
          instr_nm: `${event.ticker}.US`,
          // TradeNet history type is documented as 1=Buy and 2=Sell.
          type: event.type === 'trade.buy' ? '1' : '2',
          quantity: String(event.quantity),
          p: String(event.unitPrice),
          date: new Date(event.effectiveAt).toISOString(),
          v: String(event.grossAmount ?? Number(event.quantity) * Number(event.unitPrice)),
          curr_c: 'USD',
          commiss: String(event.type === 'trade.buy' ? Number(event.fees ?? 0) : 0),
          profit: String(event.realizedPnl ?? 0)
        }];
      })
    : [
        { trade_id: 'operations-aapl-buy', instr_nm: 'AAPL.US', operation: '1', quantity: '5', p: '10', date: '2026-11-05T09:00:00.000Z', v: '50', curr_c: 'USD', commiss: '0.10', profit: '0' },
        { trade_id: 'operations-msft-buy', instr_nm: 'MSFT.US', operation: '1', quantity: '2', p: '20', date: '2026-11-05T10:00:00.000Z', v: '40', curr_c: 'USD', commiss: '0.10', profit: '0' }
      ];
  const tenantCapabilities = {
    owner: ['tenant.read', 'tenant.manage', 'workspace.manage', 'portfolio.manage', 'membership.manage'],
    manager: ['tenant.read', 'portfolio.read', 'portfolio.write'],
    investor: ['tenant.read', 'portfolio.read'],
    guest: ['portfolio.projection.read']
  };
  const tenantDirectoryViewFor = (user) => {
    const visibleTenants = tenantDirectories.flatMap((entry) => {
      const membership = entry.memberships.find((item) =>
        item.userId === user.id && item.status === 'active'
      );
      if (!membership) return [];
      const isOwner = membership.role === 'owner';
      const grants = membership.portfolioIds || [];
      const portfolios = entry.portfolios.filter((portfolio) =>
        isOwner || grants.includes(portfolio.id)
      ).map((portfolio) => ({
        ...portfolio,
        access: isOwner ? 'owner' : membership.role === 'guest' ? 'projection' : 'portfolio',
        capabilities: isOwner ? tenantCapabilities.owner : tenantCapabilities[membership.role]
      }));
      const workspaceIds = new Set(portfolios.map((portfolio) => portfolio.workspaceId));
      const view = {
        tenant: entry.tenant,
        membership: {
          role: membership.role,
          status: 'active',
          membershipVersion: membership.membershipVersion,
          capabilities: tenantCapabilities[membership.role]
        },
        workspaces: entry.workspaces.filter((workspace) => isOwner || workspaceIds.has(workspace.id)),
        portfolios
      };
      if (isOwner) {
        view.memberships = entry.memberships.map((item) => ({
          userId: item.userId,
          role: item.role,
          status: item.status,
          membershipVersion: item.membershipVersion,
          createdAt: item.createdAt,
          portfolioIds: [...(item.portfolioIds || [])]
        }));
      }
      return [view];
    });
    return {
      version: 1,
      revision: tenantDirectoryRevision,
      mode: 'directory-metadata-only',
      financialDataEnabled: false,
      tenants: visibleTenants
    };
  };

  const json = async (route, status, payload, extraHeaders = {}, call = null) => {
    if (call) { call.responseStatus = status; call.responsePayload = payload; }
    const origin = route.request().headers().origin || '*';
    await route.fulfill({
      status,
      headers: {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-App-Auth, If-Match',
        'Access-Control-Expose-Headers': 'ETag',
        ...extraHeaders
      },
      contentType: 'application/json',
      body: JSON.stringify(payload)
    });
  };
  const publicUser = (user) => ({
    id: user.id, name: user.name, role: user.role,
    language: user.language, createdAt: user.createdAt
  });

  await page.route(workerOrigin + '/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method().toUpperCase();
    const pathname = url.pathname;
    const headers = request.headers();
    const token = headers['x-app-auth'] || headers.authorization?.replace(/^Bearer\\s+/i, '') || '';
    let body = {};
    try { body = request.postDataJSON() || {}; } catch { body = {}; }
    const action = url.searchParams.get('action') || '';
    const call = { method, pathname, action, symbol: url.searchParams.get('symbol') || '', token, body };
    calls.push(call);

    if (method === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': headers.origin || '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-App-Auth, If-Match',
          'Access-Control-Expose-Headers': 'ETag'
        }
      });
      call.responseStatus = 204;
      return;
    }

    if (pathname === '/api/auth/status' && method === 'GET') {
      await json(route, 200, { setupRequired: !bootstrapComplete, userCount: users.length }, {}, call);
      return;
    }
    if (pathname === '/api/auth/bootstrap' && method === 'POST') {
      if (bootstrapComplete || body.bootstrapSecret !== credentialSentinels.bootstrapSecret) {
        await json(route, 401, { error: 'Invalid bootstrap credentials.' }, {}, call);
        return;
      }
      bootstrapComplete = true;
      currentUser = { ...makeUser('admin-operations', String(body.name).trim(), 'admin') };
      currentToken = credentialSentinels.adminSessionToken;
      users.push({ ...currentUser, password: body.password });
      await json(route, 201, {
        token: currentToken, user: publicUser(currentUser), expiresAt: Date.now() + 3_600_000
      }, {}, call);
      return;
    }
    if (pathname === '/api/auth/login' && method === 'POST') {
      const user = users.find((item) =>
        item.name.toLocaleLowerCase('en-US') === String(body.name || '').trim().toLocaleLowerCase('en-US') &&
        item.password === body.password
      );
      if (!user) {
        await json(route, 401, { error: 'Invalid account credentials.' }, {}, call);
        return;
      }
      currentUser = user;
      currentToken = credentialSentinels.guestSessionToken;
      previewAdminUser = null;
      previewAdminToken = '';
      await json(route, 200, {
        token: currentToken, user: publicUser(user), expiresAt: Date.now() + 3_600_000
      }, {}, call);
      return;
    }
    if (pathname.startsWith('/api/auth/')) {
      // A preview session and its parent administrator session remain distinct,
      // concurrently valid credentials on the real Worker.
      if (pathname === '/api/auth/startup-bundle' && method === 'GET' &&
          currentUser?.isImpersonating && previewAdminUser && token === previewAdminToken) {
        await json(route, 200, {
          user: publicUser(previewAdminUser),
          cloudKey: 'operations-smoke-workspace-key',
          state: ignoreCloudStatePulls ? null : cloudStatePlainPayload ??
            (cloudStatePayload ? { encryptedPayload: cloudStatePayload } : null),
          stateRevision
        }, { 'Cache-Control': 'no-store' }, call);
        return;
      }
      if (pathname === '/api/auth/me' && method === 'GET' &&
          currentUser?.isImpersonating && previewAdminUser && token === previewAdminToken) {
        await json(route, 200, { user: publicUser(previewAdminUser) }, {}, call);
        return;
      }
      if (!currentUser || token !== currentToken) {
        await json(route, 401, { error: 'Not signed in.' }, {}, call);
        return;
      }
      if (currentUser.isImpersonating && method === 'POST' && pathname !== '/api/auth/preview/return') {
        await json(route, 403, { error: 'Administrator preview sessions are read-only.' }, {}, call);
        return;
      }
      if (pathname === '/api/auth/preview' && method === 'POST') {
        if (currentUser.role !== 'admin' || currentUser.isImpersonating) {
          await json(route, 403, { error: 'Administrator access required.' }, {}, call);
          return;
        }
        const guest = users.find((user) => user.id === body.userId);
        if (!guest) {
          await json(route, 404, { error: 'User not found.' }, {}, call);
          return;
        }
        if (guest.role !== 'guest') {
          await json(route, 400, { error: 'Only guest accounts have a separate dashboard to preview.' }, {}, call);
          return;
        }
        previewAdminUser = currentUser;
        previewAdminToken = currentToken;
        currentUser = {
          ...guest,
          isImpersonating: true,
          impersonatedById: previewAdminUser.id,
          impersonatedByName: previewAdminUser.name
        };
        currentToken = credentialSentinels.previewSessionToken;
        call.issuedToken = currentToken;
        await json(route, 201, {
          token: currentToken,
          user: publicUser(guest),
          expiresAt: Date.now() + 30 * 60_000
        }, {}, call);
        return;
      }
      if (pathname === '/api/auth/preview/return' && method === 'POST') {
        if (!currentUser.isImpersonating || !previewAdminUser || !previewAdminToken) {
          await json(route, 400, { error: 'No administrator preview is active.' }, {}, call);
          return;
        }
        currentUser = previewAdminUser;
        currentToken = previewAdminToken;
        previewAdminUser = null;
        previewAdminToken = '';
        await json(route, 200, { success: true }, {}, call);
        return;
      }
      if (pathname === '/api/auth/startup-bundle' && method === 'GET') {
        const user = currentUser.isImpersonating
          ? {
              ...publicUser(currentUser),
              isImpersonating: true,
              impersonatedById: currentUser.impersonatedById,
              impersonatedByName: currentUser.impersonatedByName
            }
          : publicUser(currentUser);
        if (currentUser.role === 'admin') {
          await json(route, 200, {
            user,
            cloudKey: 'operations-smoke-workspace-key',
            state: ignoreCloudStatePulls ? null : cloudStatePlainPayload ??
              (cloudStatePayload ? { encryptedPayload: cloudStatePayload } : null),
            stateRevision
          }, { 'Cache-Control': 'no-store' }, call);
          return;
        }
        await json(route, 200, {
          user,
          guestPortfolio: {
            snapshot: { updatedAt: Date.now(), tranches: [] },
            ledger: [],
            ledgerUpdatedAt: Date.now(),
            revision: 0
          }
        }, { 'Cache-Control': 'no-store' }, call);
        return;
      }
      if (pathname === '/api/auth/me' && method === 'GET') {
        const user = publicUser(currentUser);
        await json(route, 200, {
          user: currentUser.isImpersonating
            ? { ...user, isImpersonating: true, impersonatedById: currentUser.impersonatedById, impersonatedByName: currentUser.impersonatedByName }
            : user
        }, {}, call);
        return;
      }
      if (pathname === '/api/auth/me' && method === 'POST') {
        if (body.language !== 'en' && body.language !== 'ru') {
          await json(route, 400, { error: 'Language must be either en or ru.' }, {}, call);
          return;
        }
        currentUser.language = body.language;
        const stored = users.find((user) => user.id === currentUser.id);
        if (stored) stored.language = body.language;
        await json(route, 200, { user: publicUser(currentUser) }, {}, call);
        return;
      }
      if (pathname === '/api/auth/cloud-key' && method === 'GET') {
        if (currentUser.role !== 'admin') {
          await json(route, 403, { error: 'Administrator access required.' }, {}, call);
          return;
        }
        await json(route, 200, { key: 'operations-smoke-workspace-key' }, {}, call);
        return;
      }
      if (pathname === '/api/auth/users' && method === 'GET') {
        if (currentUser.role !== 'admin') {
          await json(route, 403, { error: 'Admin role required.' }, {}, call);
          return;
        }
        await json(route, 200, { users: users.map(publicUser) }, {}, call);
        return;
      }
      if (pathname === '/api/auth/users' && method === 'POST') {
        if (currentUser.role !== 'admin') {
          await json(route, 403, { error: 'Admin role required.' }, {}, call);
          return;
        }
        if (body.action === 'create') {
          const name = String(body.name || '').trim();
          if (name.length < 2 || name.length > 60 || typeof body.password !== 'string' ||
              body.password.length < 6 || body.password.length > 128 ||
              (body.role !== undefined && !['admin', 'guest'].includes(body.role)) ||
              (body.language !== undefined && !['en', 'ru'].includes(body.language))) {
            await json(route, 400, { error: 'Invalid account details.' }, {}, call);
            return;
          }
          if (users.some((user) => user.name.toLocaleLowerCase('en-US') === name.toLocaleLowerCase('en-US'))) {
            await json(route, 409, { error: 'A user with this name already exists.' }, {}, call);
            return;
          }
          const user = {
            ...makeUser(`operations-user-${nextUserId++}`, name, body.role || 'guest', body.language || 'en'),
            password: body.password
          };
          users.push(user);
          await json(route, 201, { user: publicUser(user) }, {}, call);
          return;
        }
        if (body.action === 'update') {
          const target = users.find((user) => user.id === body.id);
          if (!target) {
            await json(route, 404, { error: 'User not found.' }, {}, call);
            return;
          }
          const nextRole = body.role || target.role;
          if (target.role === 'admin' && nextRole !== 'admin' &&
              users.filter((user) => user.role === 'admin').length <= 1) {
            await json(route, 409, { error: 'At least one admin account must remain.' }, {}, call);
            return;
          }
          const nextName = body.name === undefined ? target.name : String(body.name).trim();
          if (nextName.length < 2 || nextName.length > 60 ||
              users.some((user) => user.id !== target.id &&
                user.name.toLocaleLowerCase('en-US') === nextName.toLocaleLowerCase('en-US'))) {
            await json(route, 400, { error: 'Invalid or duplicate account name.' }, {}, call);
            return;
          }
          target.name = nextName;
          target.role = nextRole;
          if (body.language === 'en' || body.language === 'ru') target.language = body.language;
          if (typeof body.password === 'string' && body.password) target.password = body.password;
          await json(route, 200, { user: publicUser(target) }, {}, call);
          return;
        }
        if (body.action === 'delete') {
          if (!body.id || body.id === currentUser.id) {
            await json(route, 400, { error: 'You cannot delete the currently signed-in account.' }, {}, call);
            return;
          }
          const index = users.findIndex((user) => user.id === body.id);
          if (index < 0) {
            await json(route, 404, { error: 'User not found.' }, {}, call);
            return;
          }
          if (users[index].role === 'admin' && users.filter((user) => user.role === 'admin').length <= 1) {
            await json(route, 409, { error: 'At least one admin account must remain.' }, {}, call);
            return;
          }
          users.splice(index, 1);
          await json(route, 200, {
            success: true,
            deletedSurfaces: ['account'],
            revokedSurfaces: ['sessions']
          }, {}, call);
          return;
        }
        await json(route, 400, { error: 'Unsupported account operation.' }, {}, call);
        return;
      }
      if (pathname === '/api/auth/logout' && method === 'POST') {
        const pendingLogout = nextLogoutResponseGate;
        if (pendingLogout) {
          nextLogoutResponseGate = null;
          pendingLogout.started.resolve(call);
          await pendingLogout.release.promise;
          if (pendingLogout.status !== 200) {
            await json(route, pendingLogout.status, { error: 'PT16 synthetic remote logout failure.' }, {}, call);
            return;
          }
        }
        currentUser = null;
        currentToken = '';
        previewAdminUser = null;
        previewAdminToken = '';
        await json(route, 200, { success: true }, {}, call);
        return;
      }
    }

    if (pathname === '/api/tenants' && method === 'GET') {
      if (!currentUser || token !== currentToken) {
        await json(route, 401, { error: 'Not signed in.' }, {}, call);
        return;
      }
      await json(route, 200, tenantDirectoryViewFor(currentUser), {}, call);
      return;
    }
    if (pathname === '/api/tenants' && method === 'POST') {
      if (!currentUser || token !== currentToken || currentUser.role !== 'admin') {
        await json(route, 403, { error: 'Administrator access is required to provision a tenant.' }, {}, call);
        return;
      }
      const name = String(body.name || '').trim();
      const workspaceName = String(body.workspaceName || 'Main workspace').trim();
      const portfolioName = String(body.portfolioName || 'Main portfolio').trim();
      if (name.length < 2 || name.length > 80 ||
          workspaceName.length < 2 || workspaceName.length > 80 ||
          portfolioName.length < 2 || portfolioName.length > 80) {
        await json(route, 400, { error: 'Tenant, workspace and portfolio names must contain 2–80 characters.' }, {}, call);
        return;
      }
      const tenantId = 'tenant-' + (tenantDirectories.length + 1);
      const workspaceId = 'workspace-' + (tenantDirectories.length + 1);
      const portfolioId = 'portfolio-' + (tenantDirectories.length + 1);
      const createdAt = new Date().toISOString();
      const entry = {
        tenant: { id: tenantId, name, status: 'active', createdAt },
        workspaces: [{ id: workspaceId, name: workspaceName, status: 'active' }],
        portfolios: [{ id: portfolioId, workspaceId, name: portfolioName, status: 'active' }],
        memberships: [{
          userId: currentUser.id, role: 'owner', status: 'active',
          membershipVersion: 1, createdAt, portfolioIds: [portfolioId]
        }]
      };
      tenantDirectories.push(entry);
      tenantDirectoryRevision += 1;
      await json(route, 201, {
        success: true,
        revision: tenantDirectoryRevision,
        financialDataEnabled: false,
        tenant: { id: tenantId, name, status: 'active' },
        workspace: { id: workspaceId, tenantId, name: workspaceName },
        portfolio: { id: portfolioId, tenantId, workspaceId, name: portfolioName }
      }, {}, call);
      return;
    }
    const revokeMatch = pathname.match(/^\/api\/tenants\/([^/]+)\/memberships\/revoke$/);
    if (revokeMatch && method === 'POST') {
      const entry = tenantDirectories.find((item) => item.tenant.id === revokeMatch[1]);
      const owner = entry?.memberships.find((item) =>
        item.userId === currentUser?.id && item.role === 'owner' && item.status === 'active'
      );
      const target = entry?.memberships.find((item) =>
        item.userId === body.userId && item.status === 'active'
      );
      if (!entry || !owner || !target || target.role === 'owner') {
        await json(route, 404, { error: 'Tenant not found or membership management is not permitted.' }, {}, call);
        return;
      }
      target.status = 'revoked';
      target.membershipVersion += 1;
      tenantDirectoryRevision += 1;
      await json(route, 200, {
        success: true,
        revision: tenantDirectoryRevision,
        membershipVersion: target.membershipVersion
      }, {}, call);
      return;
    }
    const grantMatch = pathname.match(/^\/api\/tenants\/([^/]+)\/memberships$/);
    if (grantMatch && method === 'POST') {
      const entry = tenantDirectories.find((item) => item.tenant.id === grantMatch[1]);
      const owner = entry?.memberships.find((item) =>
        item.userId === currentUser?.id && item.role === 'owner' && item.status === 'active'
      );
      const role = body.role;
      const portfolioIds = Array.isArray(body.portfolioIds) ? body.portfolioIds : [];
      if (!entry || !owner || !['manager', 'investor', 'guest'].includes(role) ||
          typeof body.userId !== 'string' || body.userId === currentUser?.id ||
          portfolioIds.length < 1 || (role === 'guest' && portfolioIds.length !== 1) ||
          portfolioIds.some((id) => !entry.portfolios.some((portfolio) => portfolio.id === id)) ||
          !users.some((user) => user.id === body.userId)) {
        await json(route, 404, { error: 'Tenant not found or membership management is not permitted.' }, {}, call);
        return;
      }
      let membership = entry.memberships.find((item) => item.userId === body.userId);
      if (membership) {
        membership.role = role;
        membership.status = 'active';
        membership.membershipVersion += 1;
        membership.portfolioIds = [...portfolioIds];
      } else {
        membership = {
          userId: body.userId, role, status: 'active', membershipVersion: 1,
          createdAt: new Date().toISOString(), portfolioIds: [...portfolioIds]
        };
        entry.memberships.push(membership);
      }
      tenantDirectoryRevision += 1;
      await json(route, 201, {
        success: true,
        revision: tenantDirectoryRevision,
        membership: {
          userId: membership.userId,
          role: membership.role,
          status: 'active',
          membershipVersion: membership.membershipVersion,
          capabilities: tenantCapabilities[role]
        }
      }, {}, call);
      return;
    }

    if (pathname === '/api/state') {
      if (currentUser?.role !== 'admin' || token !== currentToken) {
        await json(route, 403, { error: 'Administrator access required.' }, {}, call);
        return;
      }
      if (method === 'GET') {
        // The authenticated performance fixture is intentionally local-only.
        // Do not let a startup cloud snapshot replace the deterministic seed.
        if (ignoreCloudStatePulls) {
          await json(route, 404, { error: 'No cloud workspace is attached to the isolated performance fixture.' }, { ETag: `"${stateRevision}"` }, call);
          return;
        }
        if (failNextConflictPull) {
          failNextConflictPull = false;
          await json(route, 503, { error: 'Temporary conflict-reconciliation read failure.' }, {}, call);
          return;
        }
        const pendingRead = nextCloudStateReadGate;
        if (pendingRead) {
          nextCloudStateReadGate = null;
          pendingRead.started.resolve(call);
          await pendingRead.release.promise;
        }
        if (cloudStatePlainPayload) {
          await json(route, 200, cloudStatePlainPayload, { ETag: `"${stateRevision}"` }, call);
          return;
        }
        if (!cloudStatePayload) {
          await json(route, 404, { error: 'No cloud workspace has been saved yet.' }, { ETag: `"${stateRevision}"` }, call);
          return;
        }
        await json(route, 200, { encryptedPayload: cloudStatePayload }, { ETag: `"${stateRevision}"` }, call);
        return;
      }
      if (method === 'POST' && failNextStateConflict) {
        failNextStateConflict = false;
        failNextConflictPull = true;
        await json(route, 409, {
          error: 'Cloud portfolio changed since this device last synced.',
          conflict: true,
          currentRevision: stateRevision
        }, { ETag: `"${stateRevision}"` }, call);
        return;
      }
      if (typeof body.encryptedPayload === 'string') {
        cloudStatePayload = body.encryptedPayload;
        cloudStatePlainPayload = null;
      }
      stateRevision += 1;
      await json(route, 200, { success: true, revision: stateRevision }, { ETag: `"${stateRevision}"` }, call);
      return;
    }
    if (pathname === '/api/history') {
      if (currentUser?.role !== 'admin' || token !== currentToken) {
        await json(route, 403, { error: 'Administrator access required.' }, {}, call);
        return;
      }
      if (method === 'GET') {
        await json(route, 404, { error: 'No cloud history has been saved yet.' }, { ETag: `"${historyRevision}"` }, call);
        return;
      }
      historyRevision += 1;
      await json(route, 200, { success: true, revision: historyRevision }, { ETag: `"${historyRevision}"` }, call);
      return;
    }
    if (pathname === '/api/guest-portfolio') {
      if (method === 'GET' && currentUser?.role === 'guest' && token === currentToken) {
        await json(route, 200, { snapshot: { updatedAt: Date.now(), tranches: [] }, ledger: [], ledgerUpdatedAt: Date.now() }, {}, call);
        return;
      }
      if (method === 'POST' && currentUser?.role === 'admin' && token === currentToken) {
        await json(route, 200, { success: true, revisions: {} }, {}, call);
        return;
      }
      await json(route, 403, { error: 'This session cannot access the guest projection.' }, {}, call);
      return;
    }

    if (pathname === '/' && method === 'POST' && url.searchParams.has('symbol') && !action) {
      await json(route, 200, {}, {}, call);
      return;
    }

    if (pathname === '/' && action) {
      if (!currentUser || token !== currentToken) {
        await json(route, 401, { error: 'Not signed in.' }, {}, call);
        return;
      }
      if (action === 'freedom-portfolio-snapshot') {
        await json(route, 200, {
          ok: true,
          provider: 'Freedom TradeNet',
          source: 'authenticated_websocket',
          data: { result: { ps: {
            loaded: true,
            acc: [{ curr: 'USD', s: '10000', currval: '10000' }],
            pos: mockedBrokerPositions
          } } }
        }, {}, call);
        return;
      }
      if (action === 'freedom-positions') {
        await json(route, 200, {
          data: { result: { ps: {
            loaded: true,
            acc: [{ curr: 'USD', s: '10000', currval: '10000' }],
            pos: mockedBrokerPositions
          } } }
        }, {}, call);
        return;
      }
      if (action === 'freedom-trades') {
        await json(route, 200, {
          data: { trades: { trade: mockedBrokerTrades } }
        }, {}, call);
        return;
      }
      if (action === 'freedom-orders') {
        await json(route, 200, { ok: true, data: { orders: { order: [] } } }, {}, call);
        return;
      }
      if (action === 'quote') {
        const symbols = String(url.searchParams.get('symbol') || '').split(',').filter(Boolean);
        await json(route, 200, symbols.map((symbol) => ({
          symbol: symbol.toUpperCase(),
          price: { current: 11, previousClose: 10, marketState: 'REGULAR' }
        })), {}, call);
        return;
      }
      if (action === 'news') {
        newsRequestCount += 1;
        if (newsRequestCount === 1) {
          const hostileProviderError = [
            'PT16_PROVIDER_ERROR_SENTINEL',
            credentialSentinels.adminPassword,
            '<script>window.__pt16Xss = 1</script>',
            '<svg onload="window.__pt16Xss = 2"><img src=x onerror="window.__pt16Xss = 3">',
            '<broken><p>malformed provider error'
          ].join(' ');
          await json(route, 503, { error: hostileProviderError }, {}, call);
        } else {
          await json(route, 200, [
            {
              id: 'operations-news-recovered',
              headline: 'Recovered Market News',
              summary: 'News transport recovered after retry.',
              url: 'javascript:alert(1)',
              datetime: Math.floor(Date.now() / 1000),
              source: 'Operations smoke'
            },
            {
              id: 'operations-news-hostile-svg',
              headline: 'PT16_HOSTILE_SVG <img src=x onerror="window.__pt16Xss = 4">',
              summary: '<svg onload="window.__pt16Xss = 5"><script>window.__pt16Xss = 6</script></svg>',
              url: 'data:text/html,<script>window.__pt16Xss = 7</script>',
              datetime: Math.floor(Date.now() / 1000),
              source: 'Untrusted synthetic provider'
            },
            {
              id: 'operations-news-malformed',
              headline: 'PT16_MALFORMED </button><svg/onload=window.__pt16Xss=8><div>',
              summary: '<div><p>Malformed <b>provider markup',
              url: '//attacker.example/article',
              datetime: Math.floor(Date.now() / 1000),
              source: 'Untrusted synthetic provider'
            },
            {
              id: 'operations-news-safe',
              headline: 'Safe external news story',
              summary: 'Plain text article summary.',
              url: 'https://example.com/safe-article',
              datetime: Math.floor(Date.now() / 1000),
              source: 'Operations smoke'
            }
          ], {}, call);
        }
        return;
      }
      if (action === 'stocktwits') {
        stocktwitsRequestCount += 1;
        const streamUrl = stocktwitsRequestCount === 1
          ? 'https://stocktwits.com/symbol/AAPL'
          : 'javascript:alert(1)';
        await json(route, 200, { messages: [], streamUrl }, {}, call);
        return;
      }
      if (action === 'freedom-market-depth-stream-ticket') {
        const symbol = String(url.searchParams.get('symbol') || 'AAPL.US').toUpperCase();
        await json(route, 200, { ok: true, ticket: 'a'.repeat(64), symbol, expiresAt: Date.now() + 60_000 }, {}, call);
        return;
      }
      await json(route, 200, {}, {}, call);
      return;
    }

    await json(route, 200, {}, {}, call);
  });

  return {
    calls,
    users,
    mockedBrokerPositionCount: mockedBrokerPositions.length,
    mockedBrokerExecutionCount: mockedBrokerTrades.length,
    setCloudStateSnapshot: (snapshot) => {
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        throw new Error('The Operations cloud fixture requires a portfolio snapshot object.');
      }
      const cloudSnapshot = JSON.parse(JSON.stringify(snapshot));
      for (const field of ['gatewaySecret', 'apiKeys', 'marginBalance', 'brokerExecutedTrades', 'cashflows', 'closedHistory']) {
        delete cloudSnapshot[field];
      }
      cloudStatePlainPayload = cloudSnapshot;
      cloudStatePayload = null;
    },
    count: (method, pathname) => calls.filter((call) => call.method === method && call.pathname === pathname).length,
    findCalls: (method, pathname) => calls.filter((call) => call.method === method && call.pathname === pathname),
    failNextStateConflict: () => { failNextStateConflict = true; },
    delayNextCloudStateRead,
    delayNextLogoutResponse,
    getCurrentAccount: () => currentUser ? publicUser(currentUser) : null
  };
}

async function waitForWorkspaceSyncReady(page) {
  await page.locator('#mainTerminalView[data-workspace-sync-ready="true"]')
    .waitFor({ state: 'attached', timeout: 20_000 });
}

async function waitForAuthOverlay(page, open, worker = null) {
  await page.waitForFunction(
    (shouldBeOpen) => document.querySelector('#auth-container')?.classList.contains('auth-overlay-open') === shouldBeOpen,
    open,
    { timeout: 20_000 }
  );
  if (!open) {
    try {
      await page.locator('.startup-loading').waitFor({ state: 'detached', timeout: 20_000 });
    } catch {
      const startupState = await page.locator('.startup-loading').evaluate((element) => ({
        message: element.querySelector('.startup-loading__message')?.textContent?.trim() || '',
        hint: element.querySelector('.startup-loading__hint')?.textContent?.trim() || '',
        failed: element.textContent?.includes('Could not finish initializing the app.') || false,
        authOverlayClass: document.querySelector('#auth-container')?.className || '',
        savedBrokerRulesPresent: localStorage.getItem('tradernet_rules_v1::owner') !== null,
        savedBrokerRulesBytes: localStorage.getItem('tradernet_rules_v1::owner')?.length || 0,
        savedPortfolioPresent: localStorage.getItem('margin_portfolio_state_dynamic_v2::owner') !== null,
        savedHistoryPresent: localStorage.getItem('portfolio_closed_history_v1::owner') !== null
      }));
      const recentWorkerCalls = worker?.calls?.slice(-20).map((call) => ({
        method: call.method,
        pathname: call.pathname,
        action: call.action,
        responseStatus: call.responseStatus
      })) || [];
      throw new Error('Application startup overlay did not detach: ' +
        JSON.stringify({ startupState, recentWorkerCalls }));
    }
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
/**
 * The data coordinator is page-aware: a fresh Combined workspace can be ready
 * without any broker/history requests or quote symbols. Wait for only the
 * authenticated startup requests that actually ran before replacing the
 * canonical local/IndexedDB fixture. Durable seed boundaries use a 1.2-second quiet window.
 */
async function waitForWorkerRequestsToSettle(worker, label, timeoutMs = 20_000, quietWindowMs = 400) {
  let quietSince = 0;
  let observedCallCount = worker.calls.length;
  await waitForCondition(() => {
    const calls = worker.calls;
    const allRequestsSettled = calls.every((call) => Number.isInteger(call.responseStatus));
    if (!allRequestsSettled || calls.length !== observedCallCount) {
      observedCallCount = calls.length;
      quietSince = 0;
      return false;
    }
    if (quietSince === 0) quietSince = Date.now();
    return Date.now() - quietSince >= quietWindowMs;
  }, label, timeoutMs);
}

async function seedSyntheticPortfolio(page, worker) {
  // Wait for the authenticated owner scope and initial recovery/cloud reconciliation
  // to settle before replacing the canonical test portfolio.
  await waitForWorkspaceSyncReady(page);
  await waitForWorkerRequestsToSettle(
    worker,
    'initial authenticated workspace requests and debounced cloud checkpoints to settle',
    20_000,
    1_200
  );

  const seededCloudSnapshot = await page.evaluate(async () => {
    const key = 'margin_portfolio_state_dynamic_v2::owner';
    const recoveryKey = 'margin_portfolio_state_dynamic_v2_recovery_v1::owner';
    const previous = localStorage.getItem(key);
    const state = previous ? JSON.parse(window.__decodePortfolioStateSnapshotJson(previous)) : {};
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    state.positions = {
      ...(state.positions || {}),
      AAPL: {
        ticker: 'AAPL',
        shares: 5,
        currentPrice: 11,
        pt: 12,
        commBuy: 0.1,
        startDate: today,
        tranches: [{ qty: 5, price: 10, date: today, buyCommission: 0.1 }]
      }
    };
    state.activeView = 'AAPL';
    state.lastUpdated = Math.max(now, Number(state.lastUpdated) || 0) + 1;
    const serialized = JSON.stringify(state);
    localStorage.setItem(key, serialized);
    // Startup chooses the newest valid current/recovery snapshot. Keep both
    // local rows aligned so an older recovery copy cannot replace this fixture.
    localStorage.setItem(recoveryKey, serialized);
    // The Market Insights assertion belongs to the Combined desk. Persist the
    // device-level desk choice before reload rather than relying on a tab button
    // that may not render until the authenticated workspace is ready.
    localStorage.setItem('portfolio_active_view', 'COMBINED');

    // Portfolio snapshots are also mirrored in the owner-scoped IndexedDB
    // current and last-known-good records. Mirror the synthetic fixture there;
    // a localStorage-only seed can correctly lose to an older durable snapshot.
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('portfolio-terminal-history-cache::owner', 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('history')) {
          request.result.createObjectStore('history');
        }
      };
      request.onerror = () => reject(request.error || new Error('Could not open the owner portfolio fixture database.'));
      request.onblocked = () => reject(new Error('The owner portfolio fixture database upgrade was blocked.'));
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => database.close();
        let transaction;
        try {
          transaction = database.transaction('history', 'readwrite');
          const store = transaction.objectStore('history');
          store.put(state, 'portfolio-state-v1');
          store.put(state, 'portfolio-state-v1:last-known-good');
        } catch (error) {
          database.close();
          reject(error);
          return;
        }
        transaction.oncomplete = () => {
          database.close();
          resolve();
        };
        transaction.onerror = () => {
          const error = transaction.error || new Error('Could not seed owner portfolio fixture recovery.');
          database.close();
          reject(error);
        };
        transaction.onabort = () => {
          const error = transaction.error || new Error('Owner portfolio fixture recovery was aborted.');
          database.close();
          reject(error);
        };
      };
    });
    return state;
  });

  // Keep local and remote authorities consistent for the authenticated reload.
  // The mock serves this as a legacy/plain cloud snapshot so the real startup
  // flow accepts it and performs the normal encrypted replacement + read-back.
  worker.setCloudStateSnapshot(seededCloudSnapshot);
  const statePostsBeforeSeedReload = worker.count('POST', '/api/state');
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForAuthOverlay(page, false);
    await waitForWorkspaceSyncReady(page);
    await waitForWorkerRequestsToSettle(
      worker,
      'seeded synthetic portfolio startup requests to settle',
      20_000,
      1_200
    );
    await page.waitForFunction(() => {
      try {
        const raw = localStorage.getItem('margin_portfolio_state_dynamic_v2::owner');
        const saved = raw ? JSON.parse(window.__decodePortfolioStateSnapshotJson(raw)) : null;
        return Number(saved?.positions?.AAPL?.shares) >= 5;
      } catch {
        return false;
      }
    }, null, { timeout: 15_000 });
    const seededCloudWrites = worker.findCalls('POST', '/api/state').slice(statePostsBeforeSeedReload);
    if (!seededCloudWrites.some((call) => call.responseStatus === 200)) {
      throw new Error('The accepted legacy cloud fixture was not upgraded to an encrypted snapshot.');
    }
  } catch (error) {
    // Capture only synthetic metadata from the four canonical sources so a
    // restore failure identifies which durable snapshot won without logging
    // full portfolio payloads or credentials.
    const diagnostics = await page.evaluate(async () => {
      const summarize = (raw) => {
        if (!raw) return null;
        try {
          const snapshot = JSON.parse(window.__decodePortfolioStateSnapshotJson(raw));
          return {
            lastUpdated: Number(snapshot?.lastUpdated) || null,
            positionTickers: Object.keys(snapshot?.positions || {}),
            aaplShares: Number(snapshot?.positions?.AAPL?.shares)
          };
        } catch {
          return { decodeFailed: true, rawLength: raw.length };
        }
      };
      const readIndexedSnapshots = () => new Promise((resolve) => {
        const request = indexedDB.open('portfolio-terminal-history-cache::owner', 1);
        request.onerror = () => resolve({ openError: request.error?.name || 'unknown' });
        request.onblocked = () => resolve({ openBlocked: true });
        request.onsuccess = () => {
          const database = request.result;
          let transaction;
          try {
            transaction = database.transaction('history', 'readonly');
            const store = transaction.objectStore('history');
            const currentRequest = store.get('portfolio-state-v1');
            const recoveryRequest = store.get('portfolio-state-v1:last-known-good');
            let current;
            let recovery;
            currentRequest.onsuccess = () => { current = currentRequest.result; };
            recoveryRequest.onsuccess = () => { recovery = recoveryRequest.result; };
            transaction.oncomplete = () => {
              database.close();
              resolve({
                current: current && {
                  lastUpdated: Number(current.lastUpdated) || null,
                  positionTickers: Object.keys(current.positions || {}),
                  aaplShares: Number(current.positions?.AAPL?.shares)
                },
                recovery: recovery && {
                  lastUpdated: Number(recovery.lastUpdated) || null,
                  positionTickers: Object.keys(recovery.positions || {}),
                  aaplShares: Number(recovery.positions?.AAPL?.shares)
                }
              });
            };
            transaction.onerror = () => {
              database.close();
              resolve({ readError: transaction.error?.name || 'unknown' });
            };
            transaction.onabort = () => {
              database.close();
              resolve({ readAborted: true });
            };
          } catch (error) {
            database.close();
            resolve({ readError: error instanceof Error ? error.name : 'unknown' });
          }
        };
      });
      return {
        localStorageScopeMarker: localStorage.getItem('portfolio_session_storage_v1'),
        deviceActiveView: localStorage.getItem('portfolio_active_view'),
        localCurrent: summarize(localStorage.getItem('margin_portfolio_state_dynamic_v2::owner')),
        localRecovery: summarize(localStorage.getItem('margin_portfolio_state_dynamic_v2_recovery_v1::owner')),
        indexedDb: await readIndexedSnapshots()
      };
    });
    throw new Error('Synthetic AAPL portfolio was not restored from durable storage: ' +
      JSON.stringify({ diagnostics, cause: error instanceof Error ? error.message : String(error) }));
  }
  if (await page.locator('#cmdInput').count()) {
    throw new Error('The removed command console is still present in the application.');
  }
}
async function seedAuthenticatedPerformancePortfolio(page, fixture, worker) {
  // The startup overlay waits only for active-desk rendering. Do not seed
  // account-scoped local storage while initial cloud reconciliation can still
  // settle and publish a later canonical portfolio snapshot.
  await waitForWorkspaceSyncReady(page);
  await waitForWorkerRequestsToSettle(
    worker,
    'initial authenticated workspace requests and debounced cloud checkpoints to settle',
    20_000,
    1_200
  );
  const expectedFixtureEventIds = fixture.transactionEvents.map((event) => event.id);
  const fixtureHydrationStartedAt = Date.now();
  await page.evaluate(async (seed) => {
    const key = 'margin_portfolio_state_dynamic_v2::owner';
    const recoveryKey = 'margin_portfolio_state_dynamic_v2_recovery_v1::owner';
    const previous = localStorage.getItem(key);
    const state = previous ? JSON.parse(window.__decodePortfolioStateSnapshotJson(previous)) : {};
    state.positions = seed.positions;
    state.transactionEvents = seed.transactionEvents;
    state.closedTrades = seed.closedTrades;
    state.cashCushion = seed.cashCushion;
    state.balance = 0;
    state.realizedMarginCharged = 0;
    state.startDate = seed.startDate;
    state.activeView = 'AAPL';
    state.lastUpdated = Math.max(Date.now(), Number(state.lastUpdated) || 0) + 1;
    const serialized = JSON.stringify(state);
    localStorage.setItem(key, serialized);
    // Startup selects the newest valid snapshot across current and recovery
    // copies. Keep the local recovery copy aligned with the seeded current row,
    // just as the IndexedDB current/last-known-good rows below are aligned.
    localStorage.setItem(recoveryKey, serialized);
    localStorage.setItem('portfolio_active_view', 'COMBINED');

    // Portfolio recovery is now mirrored in the account-scoped IndexedDB
    // database. Keep this deterministic browser fixture coherent across both
    // durable sources; otherwise a prior startup snapshot can correctly outrank
    // a localStorage-only test seed during authenticated workspace activation.
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('portfolio-terminal-history-cache::owner', 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('history')) {
          request.result.createObjectStore('history');
        }
      };
      request.onerror = () => reject(request.error || new Error('Could not open the owner portfolio fixture database.'));
      request.onblocked = () => reject(new Error('The owner portfolio fixture database upgrade was blocked.'));
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => database.close();
        let transaction;
        try {
          transaction = database.transaction('history', 'readwrite');
          const store = transaction.objectStore('history');
          store.put(state, 'portfolio-state-v1');
          store.put(state, 'portfolio-state-v1:last-known-good');
        } catch (error) {
          database.close();
          reject(error);
          return;
        }
        transaction.oncomplete = () => {
          database.close();
          resolve();
        };
        transaction.onerror = () => {
          const error = transaction.error || new Error('Could not seed owner portfolio fixture recovery.');
          database.close();
          reject(error);
        };
        transaction.onabort = () => {
          const error = transaction.error || new Error('Owner portfolio fixture recovery was aborted.');
          database.close();
          reject(error);
        };
      };
    });
  }, fixture);

  const fixtureHydrationMs = Date.now() - fixtureHydrationStartedAt;
  const dashboardRenderStartedAt = Date.now();
  const quoteCallsBeforeReload = worker.findCalls('GET', '/').filter((call) => call.action === 'quote').length;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForAuthOverlay(page, false);
  await waitForWorkspaceSyncReady(page);
  await waitForCondition(
    () => worker.findCalls('GET', '/').filter((call) => call.action === 'quote').length > quoteCallsBeforeReload,
    'synthetic Combined portfolio quote refresh'
  );
  await waitForWorkerRequestsToSettle(worker, 'Combined portfolio quote requests to settle');
  const syntheticQuoteCalls = worker.findCalls('GET', '/').filter((call) => call.action === 'quote').slice(quoteCallsBeforeReload);
  if (!syntheticQuoteCalls.length || syntheticQuoteCalls.some((call) => call.responseStatus !== 200)) {
    throw new Error('Synthetic Combined portfolio quotes did not settle successfully: ' +
      JSON.stringify(syntheticQuoteCalls.map((call) => ({ status: call.responseStatus, symbol: call.symbol }))));
  }
  const readPersistedFixtureCounts = (fixtureEventIds) => {
    try {
      const raw = localStorage.getItem('margin_portfolio_state_dynamic_v2::owner');
      const saved = raw ? JSON.parse(window.__decodePortfolioStateSnapshotJson(raw)) : null;
      const positions = Object.values(saved?.positions || {});
      const transactionEvents = Array.isArray(saved?.transactionEvents) ? saved.transactionEvents : [];
      const eventCounts = new Map();
      for (const event of transactionEvents) {
        if (typeof event?.id === 'string' && event.id) {
          eventCounts.set(event.id, (eventCounts.get(event.id) || 0) + 1);
        }
      }
      const expectedIds = Array.isArray(fixtureEventIds) ? fixtureEventIds : [];
      return {
        positionCount: positions.length,
        openLotCount: positions.reduce((sum, position) =>
          sum + (Array.isArray(position?.tranches) ? position.tranches.length : 0), 0),
        closedTradeCount: Array.isArray(saved?.closedTrades) ? saved.closedTrades.length : null,
        transactionEventCount: transactionEvents.length,
        missingOrDuplicatedFixtureEventCount: expectedIds.filter((id) => eventCounts.get(id) !== 1).length,
        samplePositionTickers: positions.slice(0, 5).map((position) => position?.ticker || null),
        firstPositionLotCount: Array.isArray(positions[0]?.tranches) ? positions[0].tranches.length : null,
        snapshotPresent: Boolean(saved)
      };
    } catch (error) {
      return { snapshotPresent: false, parseError: String(error) };
    }
  };
  try {
    await page.waitForFunction(({ summary, fixtureEventIds }) => {
      try {
        const raw = localStorage.getItem('margin_portfolio_state_dynamic_v2::owner');
        const saved = raw ? JSON.parse(window.__decodePortfolioStateSnapshotJson(raw)) : null;
        const positions = Object.values(saved?.positions || {});
        const tranches = positions.reduce((sum, position) =>
          sum + (Array.isArray(position?.tranches) ? position.tranches.length : 0), 0);
        const transactionEvents = Array.isArray(saved?.transactionEvents) ? saved.transactionEvents : [];
        const eventCounts = new Map();
        for (const event of transactionEvents) {
          if (typeof event?.id === 'string' && event.id) {
            eventCounts.set(event.id, (eventCounts.get(event.id) || 0) + 1);
          }
        }
        const fixtureEventsPreserved = fixtureEventIds.every((id) => eventCounts.get(id) === 1);
        return positions.length === summary.positionCount &&
          tranches === summary.openLotCount &&
          saved?.closedTrades?.length === summary.closedTradeCount &&
          transactionEvents.length >= summary.transactionEventCount &&
          fixtureEventsPreserved;
      } catch {
        return false;
      }
    }, { summary: fixture.summary, fixtureEventIds: expectedFixtureEventIds }, { timeout: 15_000 });
  } catch (error) {
    const actual = await page.evaluate(readPersistedFixtureCounts, expectedFixtureEventIds);
    const brokerPositionCalls = worker.findCalls('GET', '/')
      .filter((call) => call.action === 'freedom-positions')
      .map((call) => ({
        status: call.responseStatus,
        positionCount: call.responsePayload?.data?.result?.ps?.pos?.length ?? null,
        sampleTickers: call.responsePayload?.data?.result?.ps?.pos?.slice(0, 5).map((row) => row?.i) ?? []
      }));
    const relatedActions = worker.calls
      .filter((call) => /portfolio|positions|account|trades|execution/i.test(String(call.action || call.pathname)))
      .map((call) => ({ action: call.action || null, path: call.pathname, status: call.responseStatus }))
      .slice(-30);
    throw new Error(
      'Authenticated performance fixture did not survive startup. Expected at least ' +
      JSON.stringify(fixture.summary) + ' with each fixture event ID present exactly once; observed ' +
      JSON.stringify(actual) +
      '; mockedBrokerPositionCount=' + worker.mockedBrokerPositionCount +
      '; mockedBrokerExecutionCount=' + worker.mockedBrokerExecutionCount +
      '; brokerPositionCalls=' + JSON.stringify(brokerPositionCalls) +
      '; relatedActions=' + JSON.stringify(relatedActions) +
      '; cause: ' + (error instanceof Error ? error.message : String(error))
    );
  }
  if (await page.locator('#cmdInput').count()) {
    throw new Error('The removed command console is still present in the application.');
  }

  // Measure the real first Combined dashboard path, not just app-shell readiness.
  await page.locator('#portfolioMetricsGrid [data-header-metric="account-equity"]')
    .waitFor({ state: 'visible', timeout: 20_000 });
  await page.locator('#projectionTableBody tr').first()
    .waitFor({ state: 'attached', timeout: 20_000 });
  await page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve))
  ));
  return {
    fixtureHydrationMs,
    dashboardFinancialRenderReadyMs: Date.now() - dashboardRenderStartedAt
  };
}

async function captureAuthenticatedPortfolioPerformance(browser) {
  const viewports = [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 390, height: 844 }
  ];
  const runsPerViewport = parsePerformanceSampleCount(process.env.AUTHENTICATED_PERFORMANCE_BASELINE_RUNS, 3);
  const minimumRunsPerViewport = parsePerformanceSampleCount(process.env.AUTHENTICATED_PERFORMANCE_MINIMUM_RUNS, 1);
  if (runsPerViewport < minimumRunsPerViewport) {
    throw new Error(`Authenticated performance benchmark requires at least ${minimumRunsPerViewport} runs per viewport; received ${runsPerViewport}.`);
  }
  const samples = [];

  for (const viewport of viewports) {
    for (let run = 1; run <= runsPerViewport; run += 1) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        serviceWorkers: 'block'
      });
      const page = await context.newPage();
      await installPortfolioStateSnapshotDecoder(page);
      const pageErrors = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      const fixture = buildAuthenticatedPortfolioFixture(Date.now());
      const worker = await mockWorkerApi(page, { portfolioPositions: fixture.positions, portfolioTransactionEvents: fixture.transactionEvents, ignoreCloudStatePulls: true });
      const startedAt = Date.now();
      const stageTimings = {};

      try {
        await page.addInitScript(() => {
          window.__ptAuthenticatedPerformance = {
            lcp: null,
            cls: null,
            longTaskCount: 0,
            longTaskMaxDurationMs: 0
          };
          try {
            new PerformanceObserver((list) => {
              const entries = list.getEntries();
              const latest = entries[entries.length - 1];
              if (latest) window.__ptAuthenticatedPerformance.lcp = latest.startTime;
            }).observe({ type: 'largest-contentful-paint', buffered: true });
          } catch {
            // LCP is unavailable in this browser; the report will retain null.
          }
          try {
            window.__ptAuthenticatedPerformance.cls = 0;
            new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                if (!entry.hadRecentInput) window.__ptAuthenticatedPerformance.cls += entry.value;
              }
            }).observe({ type: 'layout-shift', buffered: true });
          } catch {
            window.__ptAuthenticatedPerformance.cls = null;
          }
          try {
            new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                window.__ptAuthenticatedPerformance.longTaskCount += 1;
                window.__ptAuthenticatedPerformance.longTaskMaxDurationMs = Math.max(
                  window.__ptAuthenticatedPerformance.longTaskMaxDurationMs,
                  entry.duration
                );
              }
            }).observe({ type: 'longtask', buffered: true });
          } catch {
            window.__ptAuthenticatedPerformance.longTaskCount = null;
            window.__ptAuthenticatedPerformance.longTaskMaxDurationMs = null;
          }
        });

        await page.goto(appUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(
          () => document.querySelector('#authModalTitle')?.textContent?.includes('Create administrator account'),
          null,
          { timeout: 20_000 }
        );
        stageTimings.authShellReadyMs = Date.now() - startedAt;
        const authenticationStartedAt = Date.now();
        await submitAuth(page, {
          name: 'Performance Admin',
          password: 'performance-admin-password',
          bootstrapSecret: credentialSentinels.bootstrapSecret
        });
        await waitForAuthOverlay(page, false);
        stageTimings.authenticationMs = Date.now() - authenticationStartedAt;
        await waitForWorkspaceSyncReady(page);
        stageTimings.workspaceSyncReadyMs = Date.now() - authenticationStartedAt;

        const isMobileViewport = viewport.width < 640;
        const combinedPortfolio = isMobileViewport
          ? page.locator('[data-mobile-nav-kind="portfolio"]')
          : page.getByRole('button', { name: 'COMBINED PORTFOLIO' });
        await combinedPortfolio.waitFor({ state: 'visible', timeout: 10_000 });
        await combinedPortfolio.click();
        await page.waitForFunction(({ selector, mobile }) => {
          const navigationItem = document.querySelector(selector);
          return mobile
            ? navigationItem?.getAttribute('aria-current') === 'page'
            : navigationItem?.getAttribute('aria-pressed') === 'true';
        }, {
          selector: isMobileViewport ? '[data-mobile-nav-kind="portfolio"]' : '#tickerTabs [data-nav-kind="portfolio"]',
          mobile: isMobileViewport
        }, { timeout: 10_000 });

        const fixtureTimings = await seedAuthenticatedPerformancePortfolio(page, fixture, worker);
        stageTimings.fixtureHydrationMs = fixtureTimings.fixtureHydrationMs;
        stageTimings.dashboardFinancialRenderReadyMs = fixtureTimings.dashboardFinancialRenderReadyMs;
        // Broker account data is intentionally loaded on Balance, not Combined.
        // Exercise that page-scoped request explicitly, then prove reconciliation
        // did not replace or duplicate the synthetic accounting fixture.
        const brokerRefreshStartedAt = Date.now();
        const historyCallsBeforeBalance = worker.findCalls('GET', '/')
          .filter((call) => call.action === 'freedom-trades').length;
        const brokerPortfolioSnapshotCalls = () => worker.findCalls('GET', '/')
          .filter((call) => ['freedom-portfolio-snapshot', 'freedom-positions'].includes(call.action));
        const balanceTab = isMobileViewport
          ? page.locator('[data-mobile-nav-kind="balance"]')
          : page.locator('#tickerTabs [data-nav-kind="balance"]');
        await balanceTab.waitFor({ state: 'visible', timeout: 10_000 });
        await balanceTab.click();
        await page.waitForFunction(({ selector, mobile }) => {
          const navigationItem = document.querySelector(selector);
          return mobile
            ? navigationItem?.getAttribute('aria-current') === 'page'
            : navigationItem?.getAttribute('aria-pressed') === 'true';
        }, {
          selector: isMobileViewport ? '[data-mobile-nav-kind="balance"]' : '#tickerTabs [data-nav-kind="balance"]',
          mobile: isMobileViewport
        }, { timeout: 10_000 });
        try {
          // The one-shot portfolio transport deduplicates an accepted snapshot
          // across page navigation within this authenticated page session. The
          // Balance readiness invariant is a complete accepted snapshot, not a
          // second network request after the tab click.
          await waitForCondition(
            () => brokerPortfolioSnapshotCalls().some((call) => call.responseStatus === 200),
            'complete broker portfolio snapshot available to Balance'
          );
        } catch (error) {
          const recentBrokerCalls = worker.calls
            .filter((call) => /portfolio|positions|account|trades|execution|orders/i.test(String(call.action || call.pathname)))
            .slice(-24)
            .map((call) => ({
              action: call.action || null,
              path: call.pathname,
              method: call.method,
              status: call.responseStatus ?? null
            }));
          throw new Error(String(error?.message || error) + ' Recent broker requests: ' +
            JSON.stringify(recentBrokerCalls));
        }
        await waitForWorkerRequestsToSettle(worker, 'Balance broker account requests to settle');
        const balanceSnapshotCall = brokerPortfolioSnapshotCalls()
          .find((call) => call.responseStatus === 200);
        const brokerSnapshot = balanceSnapshotCall?.responsePayload?.data?.result?.ps;
        if (!brokerSnapshot?.loaded || !Array.isArray(brokerSnapshot.acc) ||
            !Array.isArray(brokerSnapshot.pos) ||
            brokerSnapshot.pos.length !== worker.mockedBrokerPositionCount) {
          throw new Error('Balance did not receive a complete synthetic broker portfolio snapshot: ' +
            JSON.stringify({
              action: balanceSnapshotCall?.action ?? null,
              loaded: brokerSnapshot?.loaded ?? null,
              accountCount: brokerSnapshot?.acc?.length ?? null,
              positionCount: brokerSnapshot?.pos?.length ?? null,
              expectedPositionCount: worker.mockedBrokerPositionCount
            }));
        }
        const expectedFixtureEventIds = fixture.transactionEvents.map((event) => event.id);
        const persistedFixture = await page.evaluate((fixtureEventIds) => {
          const raw = localStorage.getItem('margin_portfolio_state_dynamic_v2::owner');
          const saved = raw ? JSON.parse(window.__decodePortfolioStateSnapshotJson(raw)) : null;
          const positions = Object.values(saved?.positions || {});
          const transactionEvents = Array.isArray(saved?.transactionEvents) ? saved.transactionEvents : [];
          const eventCounts = new Map();
          for (const event of transactionEvents) {
            if (typeof event?.id === 'string' && event.id) {
              eventCounts.set(event.id, (eventCounts.get(event.id) || 0) + 1);
            }
          }
          return {
            positionCount: positions.length,
            openLotCount: positions.reduce((sum, position) =>
              sum + (Array.isArray(position?.tranches) ? position.tranches.length : 0), 0),
            closedTradeCount: saved?.closedTrades?.length ?? 0,
            transactionEventCount: transactionEvents.length,
            missingOrDuplicatedFixtureEventCount: fixtureEventIds.filter((id) => eventCounts.get(id) !== 1).length
          };
        }, expectedFixtureEventIds);
        if (persistedFixture.positionCount !== fixture.summary.positionCount ||
            persistedFixture.openLotCount !== fixture.summary.openLotCount ||
            persistedFixture.closedTradeCount !== fixture.summary.closedTradeCount ||
            persistedFixture.transactionEventCount < fixture.summary.transactionEventCount ||
            persistedFixture.missingOrDuplicatedFixtureEventCount !== 0) {
          throw new Error('Authenticated synthetic portfolio changed during Balance broker reconciliation: ' +
            JSON.stringify(persistedFixture));
        }
        stageTimings.brokerRefreshAndParityMs = Date.now() - brokerRefreshStartedAt;
        const combinedPortfolioTab = isMobileViewport
          ? page.locator('[data-mobile-nav-kind="portfolio"]')
          : page.locator('#tickerTabs [data-nav-kind="portfolio"]');
        await combinedPortfolioTab.waitFor({ state: 'visible', timeout: 10_000 });
        await combinedPortfolioTab.click();
        await page.waitForFunction(({ selector, mobile }) => {
          const navigationItem = document.querySelector(selector);
          return mobile
            ? navigationItem?.getAttribute('aria-current') === 'page'
            : navigationItem?.getAttribute('aria-pressed') === 'true';
        }, {
          selector: isMobileViewport ? '[data-mobile-nav-kind="portfolio"]' : '#tickerTabs [data-nav-kind="portfolio"]',
          mobile: isMobileViewport
        }, { timeout: 10_000 });
        await page.locator('#portfolioMetricsGrid [data-header-metric="account-equity"]')
          .waitFor({ state: 'visible', timeout: 20_000 });
        // This performance sample uses a fresh browser context, so Combined's
        // research disclosure starts closed. Expand it before measuring the
        // authenticated Market Insights readiness path.
        const researchDisclosure = page.locator('details[data-workspace-disclosure="research"]');
        if (await researchDisclosure.count() &&
            !(await researchDisclosure.evaluate(element => element.open))) {
          await researchDisclosure.locator(':scope > summary').click();
        }
        const portfolioRenderStartedAt = Date.now();
        await page.locator('#marketInsightsPanel').waitFor({ state: 'visible', timeout: 20_000 });
        await page.waitForFunction(
          () => document.querySelector('#marketInsightsTicker')?.textContent?.includes('AAPL'),
          null,
          { timeout: 20_000 }
        );
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        stageTimings.portfolioRenderReadyMs = Date.now() - portfolioRenderStartedAt;
        const elapsedToPortfolioReadyMs = Date.now() - startedAt;
        const tradesStartedAt = Date.now();
        const tradesTab = isMobileViewport
          ? page.locator('[data-mobile-nav-kind="trades"]')
          : page.locator('#tickerTabs [data-nav-kind="trades"]');
        await tradesTab.waitFor({ state: 'visible', timeout: 10_000 });
        await tradesTab.click();
        await page.waitForFunction(({ selector, mobile }) => {
          const navigationItem = document.querySelector(selector);
          return mobile
            ? navigationItem?.getAttribute('aria-current') === 'page'
            : navigationItem?.getAttribute('aria-pressed') === 'true';
        }, {
          selector: isMobileViewport ? '[data-mobile-nav-kind="trades"]' : '#tickerTabs [data-nav-kind="trades"]',
          mobile: isMobileViewport
        }, { timeout: 10_000 });
        await waitForCondition(
          () => worker.findCalls('GET', '/')
            .filter((call) => call.action === 'freedom-trades')
            .slice(historyCallsBeforeBalance)
            .some((call) => call.responseStatus === 200),
          'broker execution history on Trades'
        );
        await page.locator('#closedHistoryContainer .desk-page-header__title').waitFor({ state: 'visible', timeout: 20_000 });
        await page.waitForFunction(() =>
          document.querySelectorAll('#closedTradesHistory article').length > 0,
          null,
          { timeout: 20_000 }
        );
        stageTimings.tradesDeskReadyMs = Date.now() - tradesStartedAt;
        const elapsedToTradesDeskReadyMs = Date.now() - startedAt;
        const closedTradeRowCount = await page.locator('#closedTradesHistory article').count();
        if (!closedTradeRowCount) throw new Error('Synthetic closed-history rows did not render.');
        const metrics = await page.evaluate(() => {
          const navigation = performance.getEntriesByType('navigation')[0];
          const paint = (name) => performance.getEntriesByName(name)[0]?.startTime ?? null;
          const resources = performance.getEntriesByType('resource');
          return {
            firstContentfulPaintMs: paint('first-contentful-paint'),
            domContentLoadedMs: navigation?.domContentLoadedEventEnd ?? null,
            loadEventMs: navigation?.loadEventEnd ?? null,
            responseStartMs: navigation?.responseStart ?? null,
            totalResourceTransferBytes: resources.reduce((sum, entry) => sum + (entry.transferSize || 0), 0),
            resourceCount: resources.length,
            largestContentfulPaintMs: window.__ptAuthenticatedPerformance?.lcp ?? null,
            cumulativeLayoutShift: window.__ptAuthenticatedPerformance?.cls ?? null,
            longTaskCount: Number.isSafeInteger(window.__ptAuthenticatedPerformance?.longTaskCount)
              ? window.__ptAuthenticatedPerformance.longTaskCount
              : null,
            longTaskMaxDurationMs: Number.isFinite(window.__ptAuthenticatedPerformance?.longTaskMaxDurationMs)
              ? window.__ptAuthenticatedPerformance.longTaskMaxDurationMs
              : null,
            heapUsedBytes: Number.isFinite(performance.memory?.usedJSHeapSize) ? performance.memory.usedJSHeapSize : null,
            domNodeCount: document.getElementsByTagName('*').length
          };
        });
        if (pageErrors.length) throw new Error('Authenticated performance browser errors: ' + pageErrors.join('; '));

        samples.push({
          run,
          viewport: { name: viewport.name, width: viewport.width, height: viewport.height },
          authenticatedRole: 'admin',
          syntheticPortfolio: fixture.summary,
          closedTradeRowCount,
          elapsedToPortfolioReadyMs,
          elapsedToTradesDeskReadyMs,
          stageTimings,
          ...stageTimings,
          ...metrics
        });
      } finally {
        await context.close();
      }
    }
  }

  await mkdir('artifacts', { recursive: true });
  const samplesByViewport = Object.fromEntries(viewports.map(viewport => [viewport.name, samples.filter(sample => sample.viewport.name === viewport.name)]));
  const statistics = Object.fromEntries(Object.entries(samplesByViewport).map(([name, group]) => [name, summarizePerformanceViewport(group)]));
  if (Object.values(samplesByViewport).some(group => group.length !== runsPerViewport)) throw new Error('Authenticated benchmark sample count mismatch.');
  await writeFile('artifacts/authenticated-portfolio-performance.json', JSON.stringify({
    schemaVersion: 3,
    generatedAt: new Date().toISOString(),
    commitSha: process.env.GITHUB_SHA || null,
    ref: process.env.GITHUB_REF || null,
    workflowRunId: process.env.GITHUB_RUN_ID || null,
    runsPerViewport,
    environment: buildPerformanceEnvironmentMetadata({
      platform: platform(),
      osRelease: release(),
      architecture: arch(),
      nodeVersion: process.version,
      cpuModel: cpus()[0]?.model,
      logicalCpuCount: cpus().length,
      runnerImageOS: process.env.ImageOS,
      runnerImageVersion: process.env.ImageVersion,
      browserName: 'Chromium',
      browserVersion: browser.version(),
      headless: true,
      viewports
    }),
    fixture: {
      authentication: 'Application bootstrap flow with a deterministic mocked Worker API',
      portfolioSeed: 'Local-only deterministic fixture: 100 active positions, 200 stable open lots, 10 linked closed trades and 220 transaction journal events; no order is placed',
      brokerSnapshot: 'Deterministic mocked Freedom positions and synthetic indicative quotes',
      liveBrokerVerification: false,
      replayValidation: 'The fixture is validated by Vitest against transaction-event schema, snapshot replay parity, stable-lot parity and linked closed-history parity before browser use'
    },
    methodology: {
      runsPerViewport, minimumRunsPerViewport, viewports,
      sampling: 'Each run uses a fresh isolated browser context with service workers blocked; samples are collected sequentially on one fixed GitHub-hosted runner image and Chromium build.',
      thresholdPolicy: 'No pass/fail performance thresholds are inferred from this artifact. Establish thresholds only after reviewing repeated same-runner baselines and known variance.',
      readiness: 'Authenticated bootstrap, intact 100-position fixture, first Combined dashboard account-equity metric and projection-row readiness, visible Market Insights panel, and rendered Trades closed-history row',
      stageTimings: {
        authShellReadyMs: 'Bootstrap prompt',
        authenticationMs: 'Admin authentication',
        fixtureHydrationMs: 'Local synthetic fixture hydration',
        dashboardFinancialRenderReadyMs: 'Combined dashboard account-equity metric and projection-row readiness',
        brokerRefreshAndParityMs: 'Mocked broker refresh and fixture parity',
        portfolioRenderReadyMs: 'Market Insights render readiness',
        tradesDeskReadyMs: 'Trades desk lazy-load and first row readiness'
      },
      missingMeasurements: 'Unsupported metrics remain null and are excluded from summaries'
    },
    statistics,
    samples,
    dataClassification: {
      containsCustomerData: false,
      containsAccountIdentifiers: false,
      containsCredentials: false,
      containsProviderPayloads: false,
      financialValues: 'synthetic fixture only'
    }
  }, null, 2));
  console.log('Authenticated synthetic-portfolio performance fixture captured:', samples.length, 'samples.');
}

try {
  await waitForPreview();
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  tracing = page.context().tracing;
  await tracing.start({ screenshots: true, snapshots: true, sources: true });
  traceStarted = true;
  await installPortfolioStateSnapshotDecoder(page);
  const pageErrors = [];
  const consoleDiagnostics = [];
  let mainFrameNavigationCount = 0;
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) mainFrameNavigationCount += 1;
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => consoleDiagnostics.push(message.text()));
  await page.addInitScript(() => { window.__pt16Xss = 0; });
  const worker = await mockWorkerApi(page);

  await page.goto(appUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => document.querySelector('#authModalTitle')?.textContent?.includes('Create administrator account'),
    null,
    { timeout: 20_000 }
  );
  await submitAuth(page, {
    name: 'Operations Admin',
    password: credentialSentinels.adminPassword,
    bootstrapSecret: credentialSentinels.bootstrapSecret
  });
  await waitForAuthOverlay(page, false);
  // Admin sign-in can restore the previously selected Balance view. Select the
  // combined margin workspace explicitly before asserting Market Insights.
  const combinedPortfolio = page.getByRole('button', { name: 'COMBINED PORTFOLIO' });
  if (await combinedPortfolio.count()) await combinedPortfolio.click();

  // Seed a deterministic local-only portfolio fixture without a command surface or broker order.
  await seedSyntheticPortfolio(page, worker);

  // Combined now starts with Market research collapsed; open it before validating
  // provider error/recovery behavior and the ticker-scoped research experience.
  const marketResearchDisclosure = page.locator('details[data-workspace-disclosure="research"]');
  if (await marketResearchDisclosure.count()) {
    const summary = marketResearchDisclosure.locator(':scope > summary');
    if (!(await marketResearchDisclosure.evaluate(element => element.open))) await summary.click();
  }

  // Market Insights reads the selected ticker from the canonical local portfolio;
  // Combined does not request broker-account snapshots under the page-aware
  // loading contract. Broker snapshot coverage is exercised separately on Balance.
  // Provider outages must remain visible/recoverable and Stocktwits stays opt-in.
  await page.locator('#marketInsightsPanel').waitFor({ state: 'visible', timeout: 20_000 });
  await page.waitForFunction(() => document.querySelector('#marketInsightsTicker')?.textContent?.includes('AAPL'), null, { timeout: 20_000 });
  await waitForCondition(() => worker.findCalls('GET', '/') .some((call) => call.action === 'news' && call.responseStatus === 503), 'initial News provider failure');
  const providerErrorNotice = page.locator('#marketInsightsContent').getByText(/Failed to load news:/);
  await providerErrorNotice.waitFor({ state: 'visible', timeout: 10_000 });
  const providerErrorText = await providerErrorNotice.textContent();
  if (!providerErrorText?.includes('Unable to load company news.') ||
      providerErrorText.includes(credentialSentinels.adminPassword) ||
      providerErrorText.includes('PT16_PROVIDER_ERROR_SENTINEL') ||
      providerErrorText.includes('<script') || providerErrorText.includes('<svg')) {
    throw new Error('The company-news error surface exposed untrusted provider error content.');
  }
  if (worker.findCalls('GET', '/').some((call) => call.action === 'stocktwits')) {
    throw new Error('Stocktwits was requested before the user opted in.');
  }
  await page.getByRole('button', { name: 'Refresh company news' }).click();
  await waitForCondition(() => worker.findCalls('GET', '/').some((call) => call.action === 'news' && call.responseStatus === 200), 'News retry recovery');
  await page.locator('#marketInsightsContent').getByText('Recovered Market News').waitFor({ state: 'visible', timeout: 10_000 });
  await page.getByLabel('News count').selectOption('10');
  await page.waitForFunction(() => document.querySelectorAll('#marketInsightsContent .news-feed-item').length === 4, null, { timeout: 10_000 });
  const newsCards = page.locator('#marketInsightsContent .news-feed-item');
  const newsPageUrl = page.url();
  const hostileArticleCases = [
    { label: 'Recovered Market News', safeExternalLink: false },
    { label: 'PT16_HOSTILE_SVG', safeExternalLink: false },
    { label: 'PT16_MALFORMED', safeExternalLink: false },
    { label: 'Safe external news story', safeExternalLink: true }
  ];
  for (const articleCase of hostileArticleCases) {
    const articleCard = newsCards.filter({ hasText: articleCase.label });
    if (await articleCard.count() !== 1) {
      throw new Error(`Expected one synthetic article card for ${articleCase.label}.`);
    }
    await articleCard.click();
    const articleDialog = page.locator('.news-article-dialog');
    await articleDialog.waitFor({ state: 'visible', timeout: 10_000 });
    const articleSafety = await articleDialog.evaluate((dialog) => ({
      dangerousElements: dialog.querySelectorAll('script,svg,img,iframe,object,embed').length,
      eventHandlerAttributes: Array.from(dialog.querySelectorAll('*')).flatMap((element) =>
        Array.from(element.attributes).filter((attribute) => /^on/i.test(attribute.name))
          .map((attribute) => attribute.name)
      ),
      links: Array.from(dialog.querySelectorAll('a')).map((anchor) => ({
        href: anchor.getAttribute('href'),
        target: anchor.getAttribute('target'),
        rel: anchor.getAttribute('rel')
      }))
    }));
    if (articleSafety.dangerousElements !== 0 || articleSafety.eventHandlerAttributes.length !== 0) {
      throw new Error('Hostile provider content created executable DOM nodes or event attributes.');
    }
    if (!articleCase.safeExternalLink && articleSafety.links.length !== 0) {
      throw new Error('A javascript, data, or protocol-relative provider destination was rendered as a link.');
    }
    if (articleCase.safeExternalLink && (
      articleSafety.links.length !== 1 ||
      articleSafety.links[0].href !== 'https://example.com/safe-article' ||
      articleSafety.links[0].target !== '_blank' ||
      !articleSafety.links[0].rel?.split(/\s+/).includes('noopener') ||
      !articleSafety.links[0].rel?.split(/\s+/).includes('noreferrer')
    )) {
      throw new Error('A safe external news destination lost its HTTP(S) validation or noopener/noreferrer attributes.');
    }
    const marker = await page.evaluate(() => window.__pt16Xss);
    if (marker !== 0) throw new Error('Hostile provider markup executed in the browser document.');
    await articleDialog.locator('[data-news-dialog-close]').click();
    await articleDialog.waitFor({ state: 'detached', timeout: 10_000 });
    if (page.url() !== newsPageUrl) throw new Error('Inspecting provider news unexpectedly navigated the browser.');
  }
  const newsCallsBeforeDeepData = worker.findCalls('GET', '/').filter((call) => call.action === 'news').length;
  await page.getByRole('tab', { name: 'Fundamentals' }).click();
  await waitForCondition(() => worker.findCalls('POST', '/').some((call) => !call.action && call.symbol === 'AAPL'), 'deep market data request');
  if (worker.findCalls('GET', '/').filter((call) => call.action === 'news').length !== newsCallsBeforeDeepData) {
    throw new Error('Switching to Fundamentals unexpectedly retriggered company News.');
  }
  const stocktwitsCalls = () => worker.findCalls('GET', '/').filter((call) => call.action === 'stocktwits');
  const stocktwitsCallsBeforeOptIn = stocktwitsCalls().length;
  await page.getByRole('button', { name: 'Refresh Stocktwits messages' }).click();
  await waitForCondition(() => stocktwitsCalls().length === stocktwitsCallsBeforeOptIn + 1 &&
    stocktwitsCalls().at(-1)?.responseStatus === 200, 'Stocktwits opt-in request');
  const stocktwitsLink = page.locator('#marketInsightsContent a').filter({ hasText: 'Open Stocktwits' });
  await stocktwitsLink.waitFor({ state: 'visible', timeout: 10_000 });
  const safeStocktwitsLink = await stocktwitsLink.evaluate((anchor) => ({
    href: anchor.getAttribute('href'),
    target: anchor.getAttribute('target'),
    rel: (anchor.getAttribute('rel') || '').split(/\\s+/).filter(Boolean).sort()
  }));
  if (safeStocktwitsLink.href !== 'https://stocktwits.com/symbol/AAPL' ||
      safeStocktwitsLink.target !== '_blank' ||
      JSON.stringify(safeStocktwitsLink.rel) !== JSON.stringify(['noopener', 'noreferrer'])) {
    throw new Error('A safe runtime Stocktwits destination lost URL validation or noopener/noreferrer attributes.');
  }

  // Manual refresh bypasses the provider cache; a hostile updated stream URL must disappear.
  const pageUrlBeforeHostileStreamRefresh = page.url();
  const stocktwitsCallsBeforeHostileRefresh = stocktwitsCalls().length;
  await page.getByRole('button', { name: 'Refresh Stocktwits messages' }).click();
  await waitForCondition(() => stocktwitsCalls().length === stocktwitsCallsBeforeHostileRefresh + 1 &&
    stocktwitsCalls().at(-1)?.responseStatus === 200, 'Stocktwits hostile destination refresh');
  await stocktwitsLink.waitFor({ state: 'detached', timeout: 10_000 });
  if (await stocktwitsLink.count() !== 0 || page.url() !== pageUrlBeforeHostileStreamRefresh) {
    throw new Error('A hostile runtime Stocktwits destination remained navigable or changed the page URL.');
  }

  const visibleSettingsDesk = () => page.locator('#settingsDesk').filter({ visible: true }).first();
  const tradesNavigationButton = page.locator('[data-nav-kind="trades"]');
  await tradesNavigationButton.hover();
  const navigationMotion = await tradesNavigationButton.evaluate((element) => {
    const style = window.getComputedStyle(element);
    const toMilliseconds = (duration) => {
      const value = Number.parseFloat(duration);
      return duration.trim().endsWith('ms') ? value : value * 1_000;
    };
    const durations = style.transitionDuration.split(',').map(toMilliseconds);
    const delays = style.transitionDelay.split(',').map(toMilliseconds);
    return {
      properties: style.transitionProperty.split(',').map((property) => property.trim()),
      maxDurationMs: Math.max(0, ...durations),
      maxDelayMs: Math.max(0, ...delays),
      filter: style.filter,
      transform: style.transform
    };
  });
  if (
    navigationMotion.maxDurationMs > 100 ||
    navigationMotion.maxDelayMs > 0 ||
    navigationMotion.properties.some((property) => ['filter', 'transform', 'box-shadow'].includes(property)) ||
    navigationMotion.filter !== 'none' ||
    navigationMotion.transform !== 'none'
  ) {
    throw new Error('Workspace navigation hover feedback is not immediate and color-only: ' + JSON.stringify(navigationMotion));
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reducedMotionDuration = await tradesNavigationButton.evaluate((element) =>
    window.getComputedStyle(element).transitionDuration
  );
  if (reducedMotionDuration.split(',').some((duration) => Number.parseFloat(duration) > 0)) {
    throw new Error('Button transitions must be disabled when reduced motion is requested: ' + reducedMotionDuration);
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // Inspect the destination section without mounting Trades ahead of the
  // Settings-specific user-directory assertions below.
  const tradesDeskAnimation = await page.locator('#closedHistoryContainer')
    .evaluate((element) => window.getComputedStyle(element).animationName);
  if (tradesDeskAnimation !== 'none') {
    throw new Error('Desk container should not run an extra entrance animation: ' + tradesDeskAnimation);
  }

  const userDirectoryReadsBeforeSettings = worker.count('GET', '/api/auth/users');
  const openUserManagement = async () => {
    const disclosure = visibleSettingsDesk().locator('#settingsUserManagement');
    await disclosure.waitFor({ state: 'visible', timeout: 10_000 });
    if (!(await disclosure.evaluate((element) => element.open))) {
      await disclosure.locator('summary').click();
    }
    await disclosure.locator('form.settings-user-form').waitFor({ state: 'visible', timeout: 10_000 });
  };
  await page.locator('#settingsBtn').hover();
  await page.locator('#settingsBtn').click();
  await visibleSettingsDesk().waitFor({ state: 'visible', timeout: 20_000 });
  if (worker.count('GET', '/api/auth/users') !== userDirectoryReadsBeforeSettings) {
    throw new Error('Collapsed User management fetched the administrator directory before it was expanded.');
  }
  const settingsNavigation = visibleSettingsDesk().getByRole('navigation', { name: 'Settings sections' });
  for (const target of [
    '#settings-account-section',
    '#settings-data-section',
    '#settings-access-section',
    '#settings-broker-section',
    '#settings-maintenance-section',
    '#settings-help-section'
  ]) {
    if (await visibleSettingsDesk().locator(target).count() !== 1 ||
        await settingsNavigation.locator(`a[href="${target}"]`).count() !== 1) {
      throw new Error('Settings navigation is missing a section target: ' + target);
    }
  }
  if (await visibleSettingsDesk().locator('.settings-device-details[open]').count() !== 0 ||
      await visibleSettingsDesk().locator('.settings-maintenance-advanced[open]').count() !== 0 ||
      await visibleSettingsDesk().locator('#settingsUserManagement[open]').count() !== 0 ||
      await visibleSettingsDesk().locator('#settingsUserManagement form.settings-user-form').isVisible()) {
    throw new Error('Technical diagnostics, advanced maintenance, and user management should be collapsed by default.');
  }
  if (await page.locator('#settingsDesk').filter({ visible: true }).count() !== 1) {
    throw new Error('Expected exactly one visible Settings desk after navigation.');
  }
  for (const width of [320, 360, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await visibleSettingsDesk().evaluate((element) => {
      const viewportWidth = document.documentElement.clientWidth;
      const overflowingElements = Array.from(document.querySelectorAll('body *'))
        .flatMap((node) => {
          if (!(node instanceof HTMLElement)) return [];
          const candidate = node;
          const rect = candidate.getBoundingClientRect();
          const style = getComputedStyle(candidate);
          if (!rect.width || !rect.height || style.display === 'none' || style.visibility === 'hidden') return [];
          if (rect.right <= viewportWidth + 1 && rect.left >= -1) return [];
          return [{
            tag: candidate.tagName,
            id: candidate.id || undefined,
            className: typeof candidate.className === 'string' ? candidate.className.slice(0, 120) : undefined,
            left: Math.round(rect.left),
            right: Math.round(rect.right),
            width: Math.round(rect.width),
            scrollWidth: candidate.scrollWidth,
            clientWidth: candidate.clientWidth,
            overflowX: style.overflowX,
            minWidth: style.minWidth,
            position: style.position
          }];
        })
        .sort((left, right) => right.right - left.right)
        .slice(0, 12);
      return {
        viewportWidth,
        documentWidth: document.documentElement.scrollWidth,
        left: element.getBoundingClientRect().left,
        right: element.getBoundingClientRect().right,
        overflowingElements
      };
    });
    if (layout.documentWidth > layout.viewportWidth + 1 || layout.left < -1 || layout.right > layout.viewportWidth + 1) {
      throw new Error(`Settings desk is clipped or causes page overflow at ${width}px: ${JSON.stringify(layout)}`);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // Desktop: the grouped Settings rail occupies its own sticky left column.
  const desktopBrokerSection = visibleSettingsDesk().locator('#settings-broker-section');
  await desktopBrokerSection.evaluate((element) => {
    const originalScrollIntoView = element.scrollIntoView.bind(element);
    element.scrollIntoView = (options) => {
      element.setAttribute('data-settings-scroll-behavior', options?.behavior || 'unset');
      originalScrollIntoView(options);
    };
  });
  await settingsNavigation.locator('a[href="#settings-broker-section"]').click();
  await page.waitForFunction(() => window.location.hash === '#settings-broker-section');
  await page.waitForFunction(() => {
    const section = document.querySelector('#settings-broker-section');
    return Boolean(section && Math.abs(section.getBoundingClientRect().top - 224) <= 3);
  }, null, { timeout: 5_000 });
  const desktopSectionLayout = await desktopBrokerSection.evaluate((element) => {
    const contentColumn = element.parentElement;
    const workspace = contentColumn?.parentElement;
    const rail = workspace?.querySelector('aside');
    const navigation = rail?.querySelector('.settings-section-nav');
    return {
      scrollBehavior: element.getAttribute('data-settings-scroll-behavior'),
      sectionTop: element.getBoundingClientRect().top,
      paddingTop: Number.parseFloat(getComputedStyle(element).paddingTop),
      paddingInline: Number.parseFloat(getComputedStyle(element).paddingLeft),
      railDisplay: rail ? getComputedStyle(rail).display : 'missing',
      railPosition: rail ? getComputedStyle(rail).position : 'missing',
      railTop: rail?.getBoundingClientRect().top ?? 0,
      railRight: rail?.getBoundingClientRect().right ?? 0,
      contentLeft: contentColumn?.getBoundingClientRect().left ?? 0,
      navigationPosition: navigation ? getComputedStyle(navigation).position : 'missing',
      groupCount: rail?.querySelectorAll('.settings-section-nav-groups-rail > .settings-section-nav-group').length ?? 0
    };
  });
  if (desktopSectionLayout.scrollBehavior !== 'smooth' ||
      Math.abs(desktopSectionLayout.sectionTop - 224) > 3 ||
      desktopSectionLayout.paddingTop < 12 ||
      desktopSectionLayout.paddingInline < 12 ||
      desktopSectionLayout.railDisplay === 'none' ||
      desktopSectionLayout.railPosition !== 'sticky' ||
      Math.abs(desktopSectionLayout.railTop - 80) > 4 ||
      desktopSectionLayout.railRight >= desktopSectionLayout.contentLeft ||
      desktopSectionLayout.navigationPosition !== 'sticky' ||
      desktopSectionLayout.groupCount !== 3) {
    throw new Error('Desktop Settings sidebar, anchor spacing, or section surface is incorrect: ' + JSON.stringify(desktopSectionLayout));
  }

  // Tablet is below the lg breakpoint: use the sticky quick-jump bar, not the desktop rail.
  await page.setViewportSize({ width: 768, height: 900 });
  const tabletSectionPicker = visibleSettingsDesk().getByLabel('Jump to Settings section');
  const tabletUtilityBarLayout = await visibleSettingsDesk().locator('.settings-quick-find').evaluate((element) => {
    const utilityBar = element.parentElement;
    const rail = document.querySelector('#settingsDesk aside');
    const picker = document.querySelector('#settingsDesk .settings-section-nav-mobile');
    return {
      utilityPosition: utilityBar ? getComputedStyle(utilityBar).position : 'missing',
      utilityTop: utilityBar ? getComputedStyle(utilityBar).top : 'missing',
      utilityViewportTop: utilityBar?.getBoundingClientRect().top ?? -1,
      railDisplay: rail ? getComputedStyle(rail).display : 'missing',
      pickerDisplay: picker ? getComputedStyle(picker).display : 'missing'
    };
  });
  if (!(await tabletSectionPicker.isVisible()) ||
      tabletUtilityBarLayout.utilityPosition !== 'sticky' ||
      tabletUtilityBarLayout.utilityTop !== '0px' ||
      Math.abs(tabletUtilityBarLayout.utilityViewportTop) > 2 ||
      tabletUtilityBarLayout.railDisplay !== 'none' ||
      tabletUtilityBarLayout.pickerDisplay === 'none') {
    throw new Error('Tablet Settings should use the sticky quick-jump bar below the desktop breakpoint: ' + JSON.stringify(tabletUtilityBarLayout));
  }
  const tabletDataSection = visibleSettingsDesk().locator('#settings-data-section');
  await tabletDataSection.evaluate((element) => {
    const originalScrollIntoView = element.scrollIntoView.bind(element);
    element.scrollIntoView = (options) => {
      element.setAttribute('data-settings-scroll-behavior', options?.behavior || 'unset');
      originalScrollIntoView(options);
    };
  });
  await tabletSectionPicker.selectOption('settings-data-section');
  await page.waitForFunction(() => window.location.hash === '#settings-data-section');
  await page.waitForFunction(() => {
    const section = document.querySelector('#settings-data-section');
    return Boolean(section && Math.abs(section.getBoundingClientRect().top - 224) <= 3);
  }, null, { timeout: 5_000 });
  const tabletSectionLayout = await tabletDataSection.evaluate((element) => ({
    scrollBehavior: element.getAttribute('data-settings-scroll-behavior'),
    sectionTop: element.getBoundingClientRect().top,
    paddingTop: Number.parseFloat(getComputedStyle(element).paddingTop),
    paddingInline: Number.parseFloat(getComputedStyle(element).paddingLeft)
  }));
  if (tabletSectionLayout.scrollBehavior !== 'smooth' ||
      Math.abs(tabletSectionLayout.sectionTop - 224) > 3 ||
      tabletSectionLayout.paddingTop < 12 ||
      tabletSectionLayout.paddingInline < 12) {
    throw new Error('Tablet Settings quick-jump anchor spacing is incorrect: ' + JSON.stringify(tabletSectionLayout));
  }

  // Mobile uses the shorter native section picker; reduced-motion users skip animated scrolling.
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileSectionPicker = visibleSettingsDesk().getByLabel('Jump to Settings section');
  const mobileUtilityBarLayout = await visibleSettingsDesk().locator('.settings-quick-find').evaluate((element) => {
    const utilityBar = element.parentElement;
    const rail = document.querySelector('#settingsDesk aside');
    return {
      utilityPosition: utilityBar ? getComputedStyle(utilityBar).position : 'missing',
      utilityTop: utilityBar ? getComputedStyle(utilityBar).top : 'missing',
      utilityViewportTop: utilityBar?.getBoundingClientRect().top ?? -1,
      railDisplay: rail ? getComputedStyle(rail).display : 'missing'
    };
  });
  if (!(await mobileSectionPicker.isVisible()) ||
      await visibleSettingsDesk().locator('.settings-section-nav-groups-rail').isVisible() ||
      mobileUtilityBarLayout.utilityPosition !== 'sticky' ||
      mobileUtilityBarLayout.utilityTop !== '0px' ||
      Math.abs(mobileUtilityBarLayout.utilityViewportTop) > 2 ||
      mobileUtilityBarLayout.railDisplay !== 'none') {
    throw new Error('Mobile Settings should show the sticky quick-jump bar instead of the desktop sidebar: ' + JSON.stringify(mobileUtilityBarLayout));
  }
  const mobileMaintenanceSection = visibleSettingsDesk().locator('#settings-maintenance-section');
  await mobileMaintenanceSection.evaluate((element) => {
    const originalScrollIntoView = element.scrollIntoView.bind(element);
    element.scrollIntoView = (options) => {
      element.setAttribute('data-settings-scroll-behavior', options?.behavior || 'unset');
      originalScrollIntoView(options);
    };
  });
  await mobileSectionPicker.selectOption('settings-maintenance-section');
  await page.waitForFunction(() => window.location.hash === '#settings-maintenance-section');
  await page.waitForFunction(() => {
    const section = document.querySelector('#settings-maintenance-section');
    return Boolean(section && Math.abs(section.getBoundingClientRect().top - 104) <= 3);
  }, null, { timeout: 5_000 });
  const mobileSectionLayout = await mobileMaintenanceSection.evaluate((element) => ({
    scrollBehavior: element.getAttribute('data-settings-scroll-behavior'),
    sectionTop: element.getBoundingClientRect().top,
    paddingTop: Number.parseFloat(getComputedStyle(element).paddingTop),
    paddingInline: Number.parseFloat(getComputedStyle(element).paddingLeft)
  }));
  if (mobileSectionLayout.scrollBehavior !== 'smooth' ||
      Math.abs(mobileSectionLayout.sectionTop - 104) > 3 ||
      mobileSectionLayout.paddingTop < 10 ||
      mobileSectionLayout.paddingInline < 10) {
    throw new Error('Mobile Settings navigation or section spacing is incorrect: ' + JSON.stringify(mobileSectionLayout));
  }

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reducedMotionTarget = visibleSettingsDesk().locator('#settings-data-section');
  await reducedMotionTarget.evaluate((element) => {
    const originalScrollIntoView = element.scrollIntoView.bind(element);
    element.scrollIntoView = (options) => {
      element.setAttribute('data-settings-scroll-behavior', options?.behavior || 'unset');
      originalScrollIntoView(options);
    };
  });
  await mobileSectionPicker.selectOption('settings-data-section');
  const reducedMotionBehavior = await reducedMotionTarget.getAttribute('data-settings-scroll-behavior');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  if (reducedMotionBehavior !== 'auto') {
    throw new Error('Settings navigation should use instant scrolling when reduced motion is requested.');
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // Startup accepted the matching legacy cloud fixture and verified its
  // encrypted replacement. Exercise conflict recovery on that known baseline.
  const statePostsBeforeConflict = worker.count('POST', '/api/state');
  worker.failNextStateConflict();
  await visibleSettingsDesk().locator('#quoteRefreshInterval').selectOption('60000');
  await page.waitForFunction(() => localStorage.getItem('quote_refresh_interval') === '60000', null, { timeout: 10_000 });
  await waitForCondition(
    () => worker.findCalls('POST', '/api/state').slice(statePostsBeforeConflict)
      .some((call) => call.responseStatus === 409),
    'injected cloud revision conflict from immediate refresh'
  );
  await page.waitForFunction(() => {
    const button = document.querySelector('#settingsDesk button[aria-label="Sync portfolio"]');
    return button instanceof HTMLButtonElement && button.disabled;
  }, null, { timeout: 10_000 });
  const recoverySection = visibleSettingsDesk().locator('#settings-recovery-section');
  await recoverySection.waitFor({ state: 'visible' });
  const recoveryDisclosure = recoverySection.locator('details.settings-backup-disclosure');
  if (await recoveryDisclosure.evaluate((element) => element.open)) {
    throw new Error('Backup & recovery should be collapsed by default on first use.');
  }
  await recoveryDisclosure.locator(':scope > summary').click();
  await page.waitForFunction(() => {
    const disclosure = document.querySelector('#settingsDesk #settings-recovery-section details.settings-backup-disclosure');
    return disclosure instanceof HTMLDetailsElement && disclosure.open;
  }, null, { timeout: 5_000 });

  const conflictPanel = visibleSettingsDesk().locator('#settingsCloudConflictRecovery');
  await conflictPanel.waitFor({ state: 'visible', timeout: 10_000 });
  await conflictPanel.getByRole('heading', { name: 'Cloud data changed elsewhere' }).waitFor({ state: 'visible' });
  const [backupDownload] = await Promise.all([
    page.waitForEvent('download'),
    recoverySection.getByRole('button', { name: 'Export portfolio backup as JSON' }).click()
  ]);
  if (!backupDownload.suggestedFilename().toLowerCase().endsWith('.json')) {
    throw new Error('Cloud conflict recovery did not export a JSON backup.');
  }

  const statePullsBeforeRecovery = worker.count('GET', '/api/state');
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await recoverySection.getByRole('button', { name: 'Replace local portfolio from cloud' }).click();
  await waitForCondition(
    () => worker.count('GET', '/api/state') > statePullsBeforeRecovery,
    'confirmed pull of the latest shared portfolio'
  );
  await conflictPanel.waitFor({ state: 'detached', timeout: 10_000 });
  await page.waitForFunction(() => {
    const button = document.querySelector('#settingsDesk button[aria-label="Sync portfolio"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  }, null, { timeout: 30_000 });

  const syncButton = visibleSettingsDesk().getByRole('button', { name: 'Sync portfolio' });
  const statePostsBeforeRecoverySync = worker.count('POST', '/api/state');
  await syncButton.click();
  await waitForCondition(
    () => worker.findCalls('POST', '/api/state').slice(statePostsBeforeRecoverySync)
      .some((call) => call.responseStatus === 200),
    'cloud writes resuming after successful pull'
  );

  // Create two users, then exercise editing and deletion through the actual Settings form.
  const waitForUserRowClean = async (name) => {
    await page.waitForFunction((userName) => {
      const row = Array.from(Array.from(Array.from(document.querySelectorAll('#settingsDesk')).find((desk) => desk.getClientRects().length > 0)?.querySelectorAll('tbody tr') || [])).find((candidate) =>
        candidate.querySelector('input')?.getAttribute('aria-label') === `Name for ${userName}`
      );
      const saveButton = Array.from(row?.querySelectorAll('button') || [])
        .find((button) => button.textContent?.trim() === 'Save');
      return saveButton instanceof HTMLButtonElement && saveButton.disabled;
    }, name, { timeout: 10_000 });
  };
  const directoryReadsBeforeExpand = worker.count('GET', '/api/auth/users');
  await openUserManagement();
  await waitForCondition(
    () => worker.count('GET', '/api/auth/users') > directoryReadsBeforeExpand,
    'administrator directory loaded after expanding User management'
  );
  const createUser = async (name, password) => {
    await visibleSettingsDesk().getByLabel('User name').fill(name);
    await visibleSettingsDesk().getByLabel('Password (6+ characters)').fill(password);
    if (await visibleSettingsDesk().getByLabel('New user role').inputValue() !== 'guest') {
      throw new Error('New accounts must default to the guest role.');
    }
    await visibleSettingsDesk().getByLabel('New user language').selectOption('en');
    const createCallsBefore = worker.count('POST', '/api/auth/users');
    const directoryReadsBefore = worker.count('GET', '/api/auth/users');
    await visibleSettingsDesk().getByRole('button', { name: 'Add user' }).click();
    try {
      await waitForCondition(
        () => worker.findCalls('POST', '/api/auth/users').slice(createCallsBefore).some((call) =>
          call.body.action === 'create' && call.body.name === name && call.responseStatus === 201
        ),
        'successful creation request for ' + name
      );
    } catch {
      const formState = await visibleSettingsDesk().locator('form.settings-user-form').evaluate((form) => {
        const controls = Array.from(form.querySelectorAll('input, select')).map((control) => ({
          ariaLabel: control.getAttribute('aria-label'),
          value: control.value,
          valid: control.validity.valid,
          validationMessage: control.validationMessage
        }));
        return {
          controls,
          formValid: form.checkValidity(),
          submitDisabled: form.querySelector('button[type="submit"]')?.disabled ?? null,
          alerts: Array.from(document.querySelectorAll('#settingsDesk [role="alert"]')).map((item) => item.textContent?.trim())
        };
      });
      const recentCalls = worker.findCalls('POST', '/api/auth/users').slice(createCallsBefore)
        .map((call) => ({ action: call.body.action, name: call.body.name, status: call.responseStatus }));
      throw new Error('User creation did not submit as expected: ' + JSON.stringify({
        requestedName: name, formState, recentCalls
      }));
    }
    await waitForCondition(
      () => worker.users.some((user) => user.name === name),
      'mock Worker account record for ' + name
    );
    await waitForCondition(
      () => worker.findCalls('GET', '/api/auth/users').slice(directoryReadsBefore)
        .some((call) => call.responseStatus === 200),
      'refreshed administrator user directory after creating ' + name
    );
    const row = visibleSettingsDesk().locator(`input[aria-label="Name for ${name}"]`).locator('xpath=ancestor::tr[1]');
    try {
      await row.waitFor({ state: 'visible', timeout: 20_000 });
    } catch {
      const visibleRows = await visibleSettingsDesk().locator('tbody tr').allInnerTexts();
      const alerts = await visibleSettingsDesk().locator('[role="alert"]').allInnerTexts();
      const recentRequests = worker.findCalls('GET', '/api/auth/users').slice(-3)
        .map((call) => ({ status: call.responseStatus, token: call.token }));
      throw new Error('Created account did not render in Settings: ' + JSON.stringify({
        requestedName: name, workerUsers: worker.users.map((user) => user.name),
        visibleRows, alerts, recentRequests
      }));
    }
    await waitForUserRowClean(name);
  };
  await createUser('Browser Guest Delete', credentialSentinels.deletedGuestPassword);
  await createUser('Browser Guest Keep', credentialSentinels.keepGuestPassword);

  const rowForUser = (name) => visibleSettingsDesk().locator(`input[aria-label="Name for ${name}"]`)
    .locator('xpath=ancestor::tr[1]');

  // Exercise the mobile guest card action and the separate, read-only preview session.
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileGuestCard = visibleSettingsDesk().locator('.settings-user-card').filter({ hasText: 'Browser Guest Keep' });
  const adminCloudSentinel = 'PT16LEAK';
  const adminCloudSnapshot = await page.evaluate((ticker) => {
    const stored = localStorage.getItem('margin_portfolio_state_dynamic_v2::owner');
    if (!stored) throw new Error('Owner storage fixture was unavailable for the account-isolation regression.');
    const state = JSON.parse(window.__decodePortfolioStateSnapshotJson(stored));
    const positions = state.positions || {};
    const positionTemplate = positions.AAPL || Object.values(positions)[0];
    if (!positionTemplate) throw new Error('A valid synthetic position was unavailable for the account-isolation fixture.');
    state.positions = {
      ...positions,
      [ticker]: { ...positionTemplate, ticker }
    };
    state.lastUpdated = Math.max(Date.now(), Number(state.lastUpdated) || 0) + 60_000;
    return state;
  }, adminCloudSentinel);
  worker.setCloudStateSnapshot(adminCloudSnapshot);
  const delayedAdminRead = worker.delayNextCloudStateRead();
  const stateReadCountBeforePreview = worker.count('GET', '/api/state');
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await visibleSettingsDesk().locator('#settings-recovery-section')
    .getByRole('button', { name: 'Replace local portfolio from cloud' }).click();
  const delayedAdminReadCall = await delayedAdminRead.started;
  if (delayedAdminReadCall.token !== credentialSentinels.adminSessionToken) {
    throw new Error('The delayed cloud request was not authenticated by the original administrator session.');
  }
  const previewCallsBefore = worker.count('POST', '/api/auth/preview');
  await mobileGuestCard.getByRole('button', { name: 'View as Browser Guest Keep' }).click();
  await waitForCondition(
    () => worker.findCalls('POST', '/api/auth/preview').slice(previewCallsBefore)
      .some((call) => call.responseStatus === 201 && call.body.userId === 'operations-user-2'),
    'administrator starting a guest preview session'
  );
  await page.getByRole('button', { name: 'Return to admin' }).waitFor({ state: 'visible', timeout: 20_000 });
  await page.getByText('Guest preview: Browser Guest Keep').waitFor({ state: 'visible', timeout: 20_000 });
  await waitForWorkspaceSyncReady(page);
  await waitForCondition(() => worker.getCurrentAccount()?.role === 'guest', 'guest preview session activation');
  const guestScopedSnapshotBefore = await page.evaluate(() => Object.fromEntries(
    Object.keys(localStorage).filter((key) => key.includes('::guest%3A'))
      .map((key) => [key, localStorage.getItem(key) || ''])
  ));
  if (Object.keys(guestScopedSnapshotBefore).length === 0) {
    throw new Error('The guest preview did not activate a guest-scoped local storage snapshot.');
  }
  delayedAdminRead.release();
  await waitForCondition(() => Number.isInteger(delayedAdminReadCall.responseStatus), 'late administrator cloud response');
  await delay(400);
  const guestIsolationEvidence = await page.evaluate(({ ticker, beforeSnapshot }) => {
    const guestScopeSnapshotAfter = Object.fromEntries(
      Object.keys(localStorage).filter((key) => key.includes('::guest%3A'))
        .map((key) => [key, localStorage.getItem(key) || ''])
    );
    const guestScopeUnchanged = JSON.stringify(beforeSnapshot) === JSON.stringify(guestScopeSnapshotAfter);
    const guestStorage = Object.keys(localStorage).filter((key) => key.includes('::guest%3A'))
      .map((key) => {
        const value = localStorage.getItem(key) || '';
        try { return window.__decodePortfolioStateSnapshotJson(value); } catch { return value; }
      }).join('\\n');
    const visibleText = document.body.textContent || '';
    return {
      visibleSentinel: visibleText.includes(ticker),
      guestStorageSentinel: guestStorage.includes(ticker),
      guestScopeKeys: Object.keys(localStorage).filter((key) => key.includes('::guest%3A')),
      guestScopeUnchanged,
      roleLabel: visibleText.includes('Guest preview: Browser Guest Keep')
    };
  }, { ticker: adminCloudSentinel, beforeSnapshot: guestScopedSnapshotBefore });
  if (guestIsolationEvidence.visibleSentinel || guestIsolationEvidence.guestStorageSentinel ||
      !guestIsolationEvidence.guestScopeUnchanged || !guestIsolationEvidence.roleLabel) {
    throw new Error('The delayed administrator cloud response leaked into the guest workspace: ' + JSON.stringify(guestIsolationEvidence));
  }
  const guestStateReadsAfterSwitch = worker.count('GET', '/api/state');
  await delay(400);
  if (worker.count('GET', '/api/state') !== guestStateReadsAfterSwitch ||
      guestStateReadsAfterSwitch !== stateReadCountBeforePreview + 1) {
    throw new Error('The guest preview initiated an administrator shared-portfolio read.');
  }
  if (delayedAdminReadCall.responseStatus !== 200) {
    throw new Error('The delayed administrator cloud response did not complete successfully.');
  }
  if (await visibleSettingsDesk().getByRole('button', { name: 'Sign out', exact: true }).count() !== 0) {
    throw new Error('Read-only guest preview exposed the normal Sign out action.');
  }
  const previewToken = worker.findCalls('POST', '/api/auth/preview').slice(previewCallsBefore)
    .find((call) => call.responseStatus === 201)?.issuedToken;
  if (!previewToken || previewToken === credentialSentinels.adminSessionToken) {
    throw new Error('Guest preview did not use a separate temporary session token.');
  }
  const readOnlyStatus = await page.evaluate(async ({ url, token }) => {
    const response = await fetch(url + '/api/auth/me', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-App-Auth': token },
      body: JSON.stringify({ language: 'ru' })
    });
    return response.status;
  }, { url: workerOrigin, token: previewToken });
  if (readOnlyStatus !== 403) {
    throw new Error('The guest preview allowed a write-capable account operation.');
  }
  const previewReturnCallsBefore = worker.count('POST', '/api/auth/preview/return');
  await page.getByRole('button', { name: 'Return to admin' }).click();
  await waitForCondition(
    () => worker.findCalls('POST', '/api/auth/preview/return').slice(previewReturnCallsBefore)
      .some((call) => call.responseStatus === 200),
    'administrator ending the guest preview session'
  );
  await page.getByText('Guest preview: Browser Guest Keep').waitFor({ state: 'detached', timeout: 20_000 });
  await openUserManagement();
  const adminIdentityAfterPreview = worker.findCalls('GET', '/api/auth/me').slice(-1)[0];
  if (!adminIdentityAfterPreview || adminIdentityAfterPreview.token !== credentialSentinels.adminSessionToken) {
    throw new Error('Returning from preview did not restore the original administrator session.');
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const deleteRow = rowForUser('Browser Guest Delete');
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await deleteRow.getByRole('button', { name: 'Delete', exact: true }).click();
  await deleteRow.waitFor({ state: 'detached', timeout: 10_000 });

  const keepRow = rowForUser('Browser Guest Keep');
  await keepRow.getByLabel('Name for Browser Guest Keep').fill('Browser Guest Updated');
  await keepRow.getByLabel('Role for Browser Guest Keep').selectOption('admin');
  await keepRow.getByLabel('Language for Browser Guest Keep').selectOption('ru');
  await keepRow.getByLabel('New password for Browser Guest Keep').fill(credentialSentinels.updatedGuestPassword);
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await keepRow.getByRole('button', { name: 'Save' }).click();
  await waitForCondition(
    () => worker.users.some((user) => user.name === 'Browser Guest Updated' && user.role === 'admin' &&
      user.language === 'ru' && user.password === credentialSentinels.updatedGuestPassword),
    'user rename, role, language and password update'
  );
  await waitForUserRowClean('Browser Guest Updated');

  const updatedRow = rowForUser('Browser Guest Updated');
  await updatedRow.getByLabel('Role for Browser Guest Updated').selectOption('guest');
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await updatedRow.getByRole('button', { name: 'Save' }).click();
  await waitForCondition(
    () => worker.users.some((user) => user.name === 'Browser Guest Updated' && user.role === 'guest'),
    'guest role restoration'
  );
  await waitForUserRowClean('Browser Guest Updated');

  // Tenant directory is lazy-mounted only after its advanced ownership disclosure opens.
  // Exercise owner metadata creation, least-privilege guest grant, and guest projection-only view.
  const ownershipDisclosure = visibleSettingsDesk().locator('details.settings-subsection')
    .filter({ hasText: 'Portfolio ownership' }).first();
  await ownershipDisclosure.locator('summary').click();
  const tenantPanel = visibleSettingsDesk().locator('section[aria-labelledby="tenantDirectoryTitle"]');
  await tenantPanel.waitFor({ state: 'visible', timeout: 10_000 });
  await tenantPanel.locator('details').filter({ hasText: 'Create tenant metadata' }).locator('summary').click();
  await tenantPanel.getByLabel('Tenant name').fill('Operations Family');
  await tenantPanel.getByLabel('Workspace name').fill('Family workspace');
  await tenantPanel.getByLabel('Portfolio name').fill('Core portfolio');
  const tenantCreateCountBefore = worker.count('POST', '/api/tenants');
  await tenantPanel.getByRole('button', { name: 'Create directory entry' }).click();
  await waitForCondition(
    () => worker.findCalls('POST', '/api/tenants').slice(tenantCreateCountBefore)
      .some((call) => call.body.name === 'Operations Family' && call.responseStatus === 201),
    'tenant metadata creation'
  );
  await tenantPanel.locator('article h4').filter({ hasText: 'Operations Family' }).first().waitFor({ state: 'visible', timeout: 10_000 });
  await tenantPanel.locator('details').filter({ hasText: 'Grant access' }).locator('summary').click();
  await tenantPanel.getByLabel('Member').selectOption({ label: 'Browser Guest Updated · Guest' });
  await tenantPanel.getByLabel('Access role').selectOption('guest');
  await tenantPanel.getByLabel('Core portfolio').check();
  const grantCountBefore = worker.findCalls('POST', '/api/tenants/tenant-1/memberships').length;
  await tenantPanel.getByRole('button', { name: 'Grant access' }).click();
  await waitForCondition(
    () => worker.findCalls('POST', '/api/tenants/tenant-1/memberships').slice(grantCountBefore)
      .some((call) => call.body.role === 'guest' && call.body.portfolioIds.length === 1 && call.responseStatus === 201),
    'single-portfolio guest membership grant'
  );
  await tenantPanel.locator('article').getByText('Browser Guest Updated', { exact: true }).first().waitFor({ state: 'visible', timeout: 10_000 });
  if (await tenantPanel.getByText('Directory only — financial storage is not enabled for newly created tenants.').count() !== 1) {
    throw new Error('Tenant directory UI did not disclose its metadata-only storage boundary.');
  }

  // The server remains authoritative: the sole administrator cannot be demoted.
  const adminRow = rowForUser('Operations Admin');
  if (await adminRow.getByRole('button', { name: 'Delete' }).count() !== 0) {
    throw new Error('Settings exposed a self-delete action for the signed-in administrator.');
  }
  const userUpdateCountBeforeFinalAdmin = worker.count('POST', '/api/auth/users');
  await adminRow.getByLabel('Role for Operations Admin').selectOption('guest');
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await adminRow.getByRole('button', { name: 'Save' }).click();
  await waitForCondition(
    () => worker.findCalls('POST', '/api/auth/users').slice(userUpdateCountBeforeFinalAdmin)
      .some((call) => call.body.action === 'update' && call.body.role === 'guest'),
    'final administrator role update request'
  );
  const finalAdminCalls = worker.findCalls('POST', '/api/auth/users').slice(userUpdateCountBeforeFinalAdmin)
    .filter((call) => call.body.action === 'update' && call.body.role === 'guest');
  const finalAdminCall = finalAdminCalls[finalAdminCalls.length - 1];
  if (finalAdminCall.body.id !== 'admin-operations' || finalAdminCall.responseStatus !== 409) {
    throw new Error('Unexpected final-admin update request: ' + JSON.stringify({ body: finalAdminCall.body, responseStatus: finalAdminCall.responseStatus, users: worker.users.map(({ id, name, role }) => ({ id, name, role })) }));
  }
  const adminError = visibleSettingsDesk().locator('[role="alert"]').filter({ hasText: 'Could not update user.' });
  await adminError.waitFor({ state: 'visible', timeout: 10_000 });
  if (await visibleSettingsDesk().locator('[role="alert"]').filter({
    hasText: 'At least one admin account must remain.'
  }).count()) {
    throw new Error('Settings must not display the raw Worker final-administrator rejection.');
  }
  await adminRow.getByLabel('Role for Operations Admin').selectOption('admin');
  if (await adminRow.getByLabel('Role for Operations Admin').inputValue() !== 'admin') {
    throw new Error('A rejected final-administrator role change must preserve the administrator role.');
  }

  // Role-specific cadence is persisted in its own browser preference.
  await visibleSettingsDesk().locator('#quoteRefreshInterval').selectOption('30000');
  await page.waitForFunction(() => localStorage.getItem('quote_refresh_interval') === '30000', null, { timeout: 10_000 });

  // The stop-out threshold cannot exceed the maintenance threshold.
  const brokerRules = visibleSettingsDesk().locator('details.settings-broker-rules');
  await brokerRules.locator('summary').click();
  // The panel is a native details element. Keep the smoke test focused on
  // broker-rule form validation and ensure the disclosure is open before
  // exercising the inputs.
  await brokerRules.evaluate((element) => {
    if (element instanceof HTMLDetailsElement) element.open = true;
  });
  await brokerRules.locator('#maintenanceMarginInput').waitFor({ state: 'visible', timeout: 5_000 });
  await visibleSettingsDesk().locator('#maintenanceMarginInput').fill('5');
  await visibleSettingsDesk().locator('#stopOutRatioInput').fill('10');
  await visibleSettingsDesk().locator('#brokerRulesForm button[type="submit"]').click();
  const invalidStopOut = await visibleSettingsDesk().locator('#stopOutRatioInput').evaluate((input) => input.validity.customError);
  if (!invalidStopOut) throw new Error('Settings accepted a stop-out threshold above maintenance equity.');
  await visibleSettingsDesk().locator('#maintenanceMarginInput').fill('12.5');
  await visibleSettingsDesk().locator('#stopOutRatioInput').fill('3');
  await visibleSettingsDesk().locator('#annualMarginRateInput').fill('18');
  await visibleSettingsDesk().locator('#brokerRulesForm button[type="submit"]').click();
  try {
    await page.waitForFunction(() => {
      const stored = JSON.parse(localStorage.getItem('tradernet_rules_v1::owner') || 'null');
      return stored && Math.abs(stored.annualBorrowRate - 0.18) < 0.000001 &&
        Math.abs(stored.maintenanceEquityRatio - 0.125) < 0.000001 &&
        Math.abs(stored.stopOutRatio - 0.03) < 0.000001;
    }, null, { timeout: 10_000 });
  } catch {
    const brokerRulesState = await page.locator('#brokerRulesForm').evaluate((form) => {
      const ids = ['annualMarginRateInput', 'maintenanceMarginInput', 'stopOutRatioInput', 'rolloverTimeInput'];
      const inputs = Object.fromEntries(ids.map((id) => {
        const input = form.querySelector('#' + id);
        return [id, input ? {
          value: input.value,
          valid: input.validity.valid,
          customError: input.validity.customError,
          validationMessage: input.validationMessage
        } : null];
      }));
      return {
        inputs,
        formValid: form.checkValidity(),
        savedRules: JSON.parse(localStorage.getItem('tradernet_rules_v1::owner') || 'null')
      };
    });
    throw new Error('Broker Rules values did not persist after a valid submission: ' + JSON.stringify(brokerRulesState));
  }
  await visibleSettingsDesk().getByText('All broker assumptions saved.').waitFor({ state: 'visible', timeout: 10_000 });

  // Per-account language is server-backed and is restored after a browser reload.
  await visibleSettingsDesk().getByLabel('Account language').selectOption('ru');
  await waitForCondition(
    () => worker.findCalls('POST', '/api/auth/me').some((call) => call.body.language === 'ru' && call.responseStatus === 200),
    'account language preference save'
  );
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForAuthOverlay(page, false, worker);
  await page.locator('#settingsBtn').hover();
  await page.locator('#settingsBtn').click();
  await visibleSettingsDesk().waitFor({ state: 'visible', timeout: 20_000 });
  try {
    await page.waitForFunction(() => {
      return Array.from(document.querySelectorAll('#settingsDesk')).some((element) => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        const visible = rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        return visible && element.querySelector('.settings-toolbar select')?.value === 'ru';
      });
    }, null, { timeout: 20_000 });
  } catch {
    const restoredState = await page.evaluate(() => ({
      authClass: document.querySelector('#auth-container')?.className || '',
      desks: Array.from(document.querySelectorAll('#settingsDesk')).map((element) => {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        const language = element.querySelector('select[aria-label="Account language"]');
        return {
          visible: rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden',
          language: language?.value ?? null,
          languageCount: element.querySelectorAll('select[aria-label="Account language"]').length,
          text: (element.textContent || '').trim().slice(0, 180)
        };
      })
    }));
    throw new Error('Account language was not restored after reload: ' + JSON.stringify({
      restoredState,
      workerUser: (() => {
        const user = worker.users.find((item) => item.id === 'admin-operations');
        return user ? { id: user.id, role: user.role, language: user.language } : null;
      })(),
      authMe: worker.findCalls('GET', '/api/auth/me').slice(-3).map((call) => ({
        status: call.responseStatus, payload: call.responsePayload
      })),
      languagePosts: worker.findCalls('POST', '/api/auth/me').map((call) => ({
        language: call.body.language, status: call.responseStatus, payload: call.responsePayload
      }))
    }));
  }
  // Continue the admin journey in English; the created guest keeps its Russian preference.
  const adminLanguageSaveCount = worker.findCalls('POST', '/api/auth/me').length;
  const adminLanguageSelect = visibleSettingsDesk().locator('.settings-toolbar select').first();
  await adminLanguageSelect.waitFor({ state: 'visible', timeout: 10_000 });
  await adminLanguageSelect.selectOption('en');
  await waitForCondition(
    () => worker.findCalls('POST', '/api/auth/me').slice(adminLanguageSaveCount)
      .some((call) => call.body.language === 'en' && call.responseStatus === 200),
    'restore administrator language for remaining browser assertions'
  );

  // A guest sees the account preference and manual sync controls, never admin-only user,
  // backup or broker-rule management. The shared owner workspace is not read.
  const logoutCloudSentinel = 'PT16OUT';
  const logoutCloudSnapshot = await page.evaluate((ticker) => {
    const stored = localStorage.getItem('margin_portfolio_state_dynamic_v2::owner');
    if (!stored) throw new Error('Owner storage fixture was missing before logout.');
    const state = JSON.parse(window.__decodePortfolioStateSnapshotJson(stored));
    const positions = state.positions || {};
    const positionTemplate = positions.AAPL || Object.values(positions)[0];
    if (!positionTemplate) throw new Error('A valid synthetic position was unavailable for the account-isolation fixture.');
    state.positions = {
      ...positions,
      [ticker]: { ...positionTemplate, ticker }
    };
    return state;
  }, logoutCloudSentinel);
  worker.setCloudStateSnapshot(logoutCloudSnapshot);
  const ownerSnapshotBeforeLogout = await page.evaluate(() => localStorage.getItem('margin_portfolio_state_dynamic_v2::owner'));
  const devicePreferenceBeforeLogout = await page.evaluate(() => localStorage.getItem('quote_refresh_interval'));
  const pendingLogoutCloudRead = worker.delayNextCloudStateRead();
  page.once('dialog', (dialog) => { void dialog.accept(); });
  await visibleSettingsDesk().locator('#settings-recovery-section')
    .getByRole('button', { name: 'Replace local portfolio from cloud' }).click();
  const pendingLogoutCloudCall = await pendingLogoutCloudRead.started;
  if (pendingLogoutCloudCall.token !== credentialSentinels.adminSessionToken) {
    throw new Error('The pending logout cloud request did not use the administrator credential.');
  }
  // Count only after the intentional administrator pull has started; this baseline
  // isolates requests initiated by the subsequent guest sign-in.
  const sharedWorkspaceReadsBeforeGuest = worker.count('GET', '/api/state');
  const userDirectoryReadsBeforeGuest = worker.count('GET', '/api/auth/users');
  const heldRemoteLogout = worker.delayNextLogoutResponse(503);
  await visibleSettingsDesk().getByRole('button', { name: 'Sign out' }).click();
  const remoteLogoutCall = await heldRemoteLogout.started;
  if (remoteLogoutCall.token !== credentialSentinels.adminSessionToken) {
    throw new Error('The pending logout request did not use the captured administrator credential.');
  }
  await waitForAuthOverlay(page, true);
  pendingLogoutCloudRead.release();
  await waitForCondition(() => Number.isInteger(pendingLogoutCloudCall.responseStatus), 'old cloud response during sign-out');
  await delay(400);
  const signedOutIsolation = await page.evaluate((ticker) => {
    const visibleText = document.body.textContent || '';
    const stateKeys = Object.keys(localStorage).filter((key) => key.includes('margin_portfolio_state_dynamic_v2'));
    const storedValues = stateKeys.map((key) => {
      const value = localStorage.getItem(key) || '';
      try { return window.__decodePortfolioStateSnapshotJson(value); } catch { return value; }
    });
    return {
      visibleSentinel: visibleText.includes(ticker),
      persistedSentinel: storedValues.some((value) => value.includes(ticker)),
      ownerSnapshot: localStorage.getItem('margin_portfolio_state_dynamic_v2::owner'),
      deviceRefreshPreference: localStorage.getItem('quote_refresh_interval')
    };
  }, logoutCloudSentinel);
  if (signedOutIsolation.visibleSentinel || signedOutIsolation.persistedSentinel ||
      signedOutIsolation.ownerSnapshot !== ownerSnapshotBeforeLogout ||
      signedOutIsolation.deviceRefreshPreference !== devicePreferenceBeforeLogout) {
    throw new Error('A delayed authenticated response restored signed-out data or cleared unrelated device preferences: ' + JSON.stringify(signedOutIsolation));
  }
  if (pendingLogoutCloudCall.responseStatus !== 200) {
    throw new Error('The delayed logout cloud response did not complete successfully.');
  }
  // A newer guest login starts while the previous administrator logout is still pending.
  // Its generation must win even when the old remote logout later fails.
  await submitAuth(page, { name: 'Browser Guest Updated', password: credentialSentinels.updatedGuestPassword });
  await waitForAuthOverlay(page, false);
  await waitForCondition(() => worker.getCurrentAccount()?.role === 'guest', 'new guest login superseding pending logout');
  const guestNavigationCount = mainFrameNavigationCount;
  heldRemoteLogout.release();
  await waitForCondition(() => remoteLogoutCall.responseStatus === 503, 'simulated remote logout failure');
  await waitForAuthOverlay(page, false);
  await delay(300);
  if (worker.getCurrentAccount()?.role !== 'guest' || mainFrameNavigationCount !== guestNavigationCount) {
    throw new Error('The stale administrator logout superseded or reloaded the newer guest login.');
  }
  await page.locator('#settingsBtn').click();
  await page.locator('#settingsDesk').waitFor({ state: 'visible', timeout: 20_000 });
  const guestTenantPanel = visibleSettingsDesk().locator('section[aria-labelledby="tenantDirectoryTitle"]');
  if (await guestTenantPanel.count() !== 0) {
    throw new Error('Guest Settings exposed the administrator-only Portfolio Ownership section.');
  }
  const guestAccountActions = visibleSettingsDesk().locator('.settings-account-actions--guest');
  await guestAccountActions.waitFor({ state: 'visible', timeout: 10_000 });
  const guestActionLayout = await guestAccountActions.evaluate((element) => {
    const cardWidth = element.getBoundingClientRect().width;
    const buttons = Array.from(element.querySelectorAll('button')).map((button) => ({
      width: button.getBoundingClientRect().width,
      gridColumn: window.getComputedStyle(button).gridColumn
    }));
    return { cardWidth, buttons };
  });
  if (guestActionLayout.buttons.length !== 1 ||
      guestActionLayout.buttons.some((button) => Math.abs(button.width - guestActionLayout.cardWidth) > 2)) {
    throw new Error('Guest account actions are not arranged as full-width stacked buttons: ' + JSON.stringify(guestActionLayout));
  }
  if (await visibleSettingsDesk().locator('section.settings-user-panel').count() ||
      await visibleSettingsDesk().locator('details.settings-broker-rules').count()) {
    throw new Error('Guest Settings exposed administrator-only account or broker-rule controls.');
  }
  if (await page.getByRole('button', { name: /Экспорт/ }).count()) {
    throw new Error('Guest Settings exposed the administrator backup action.');
  }
  await visibleSettingsDesk()
    .locator('button.settings-sync-button')
    .waitFor({ state: 'visible', timeout: 10_000 });
  if (!worker.calls.some((call) => call.method === 'GET' && call.pathname === '/api/auth/startup-bundle' &&
      call.token === credentialSentinels.guestSessionToken && call.responseStatus === 200 &&
      call.responsePayload?.guestPortfolio && !('cloudKey' in call.responsePayload) && !('state' in call.responsePayload))) {
    throw new Error('Guest sign-in did not hydrate its isolated startup projection.');
  }
  if (worker.count('GET', '/api/auth/users') !== userDirectoryReadsBeforeGuest) {
    throw new Error('Guest sign-in requested the administrator user directory.');
  }
  if (await visibleSettingsDesk().locator('#quoteRefreshInterval').inputValue() !== '15000') {
    throw new Error('Guest refresh cadence inherited the administrator 30-second preference.');
  }
  if (worker.count('GET', '/api/state') !== sharedWorkspaceReadsBeforeGuest) {
    throw new Error('Guest sign-in attempted to read the administrator shared workspace.');
  }
  if (worker.calls.some((call) => call.method === 'GET' && call.pathname === '/api/state' && call.token === credentialSentinels.guestSessionToken)) {
    throw new Error('Guest session attempted to read the administrator shared workspace.');
  }
  const credentialExposure = await page.evaluate((secrets) => {
    const browserVisibleValues = [
      document.body.textContent || '',
      window.location.href,
      ...Array.from(document.querySelectorAll('*')).flatMap((element) =>
        Array.from(element.attributes).map((attribute) => attribute.value)
      ),
      ...Array.from(document.querySelectorAll('input, textarea, select')).map((element) =>
        'value' in element ? String(element.value) : ''
      ),
      ...Array.from(document.querySelectorAll('[href], [src], [action], [formaction]')).flatMap((element) =>
        ['href', 'src', 'action', 'formaction'].map((name) => element.getAttribute(name) || '')
      )
    ];
    return secrets.filter((secret) => browserVisibleValues.some((value) => value.includes(secret)));
  }, Object.values(credentialSentinels));
  const diagnosticCredentialExposure = Object.values(credentialSentinels)
    .filter((secret) => [...consoleDiagnostics, ...pageErrors].some((entry) => entry.includes(secret)));
  if (credentialExposure.length || diagnosticCredentialExposure.length) {
    throw new Error('A synthetic credential reached browser-visible DOM, URL, external destinations or captured browser diagnostics.');
  }
  if (pageErrors.length) throw new Error(`Browser page errors observed: ${pageErrors.length}.`);

  await captureAuthenticatedPortfolioPerformance(browser);

  console.log('Operations browser smoke passed: account creation, update, password reset, role changes, deletion, final-admin protection, language persistence, refresh cadence, broker-rule validation, and guest Settings isolation.');
} catch (error) {
  const diagnostics = await captureBrowserFailureDiagnostics({
    page,
    tracing,
    traceStarted,
    error,
    directory: process.env.OPERATIONS_BROWSER_DIAGNOSTICS_DIR || 'artifacts/operations-browser-diagnostics',
    prefix: 'operations-browser'
  });
  if (diagnostics.traceSaved) traceStarted = false;
  console.error('[operations browser diagnostics] screenshot=' + diagnostics.screenshotSaved +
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
