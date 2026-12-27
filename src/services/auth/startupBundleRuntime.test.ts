import { describe, expect, it, vi } from 'vitest';
import type { AuthTransportRuntimeDependencies, AuthUser } from '../authTransportRuntime';
import { createAuthCacheRuntime } from './cache';
import { createStartupBundleRuntime } from './startupBundleRuntime';

const user: AuthUser = {
  id: 'admin-1',
  name: 'Administrator',
  role: 'admin',
  language: 'en',
  createdAt: '2026-01-01T00:00:00.000Z'
};

describe('auth startup bundle runtime', () => {
  it('normalizes an administrator bundle and supports one-time cache consumption', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      user,
      cloudKey: 'cloud-key',
      state: { balance: 125 },
      stateRevision: 7
    }), { status: 200 })) as unknown as typeof fetch;
    const dependencies: AuthTransportRuntimeDependencies = {
      apiUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'account-a'
    };
    const cache = createAuthCacheRuntime(() => 100);
    const runtime = createStartupBundleRuntime({
      dependencies,
      fetchImpl,
      warn: vi.fn(),
      state: cache.state,
      rememberCurrentUser: cache.rememberCurrentUser
    });

    await expect(runtime.fetchStartupBundle(' account-a ')).resolves.toMatchObject({
      user: { id: 'admin-1' },
      stateRevision: 7,
      state: { balance: 125 }
    });
    expect(runtime.consumeStartupBundle('account-b')).toBeNull();
    expect(runtime.consumeStartupBundle('account-a')).toMatchObject({ stateRevision: 7 });
    expect(runtime.consumeStartupBundle('account-a')).toBeNull();
  });

  it('accepts and caches a valid guest bundle without requesting administrator resources', async () => {
    const guestUser = { ...user, role: 'guest' as const };
    const guestPortfolio = {
      snapshot: { updatedAt: 100, tranches: [] },
      ledger: [],
      ledgerUpdatedAt: 100,
      revision: 2
    };
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      user: guestUser,
      guestPortfolio
    }), { status: 200 })) as unknown as typeof fetch;
    const cache = createAuthCacheRuntime(() => 100);
    const runtime = createStartupBundleRuntime({
      dependencies: {
        apiUrl: 'https://portfolio.example.test',
        getActiveGatewaySecret: () => 'guest-token'
      },
      fetchImpl,
      warn: vi.fn(),
      state: cache.state,
      rememberCurrentUser: cache.rememberCurrentUser
    });

    await expect(runtime.fetchStartupBundle(' guest-token ')).resolves.toMatchObject({
      user: { role: 'guest' },
      guestPortfolio: { revision: 2, ledgerUpdatedAt: 100 }
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(cache.state.startupBundleCache?.token).toBe('guest-token');
    expect(runtime.consumeStartupBundle('guest-token')).toMatchObject({
      user: { role: 'guest' }
    });
  });

  it('hydrates a guest through the legacy endpoints when the combined route is unsupported', async () => {
    const guestUser = { ...user, role: 'guest' as const };
    const guestPortfolio = {
      snapshot: { updatedAt: 50, tranches: [] },
      ledger: [],
      ledgerUpdatedAt: 50,
      revision: 1
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/api/auth/startup-bundle') return new Response(null, { status: 405 });
      if (url.pathname === '/api/auth/me') return new Response(JSON.stringify({ user: guestUser }), { status: 200 });
      if (url.pathname === '/api/guest-portfolio') return new Response(JSON.stringify(guestPortfolio), { status: 200 });
      return new Response(null, { status: 500 });
    }) as unknown as typeof fetch;
    const cache = createAuthCacheRuntime(() => 100);
    const runtime = createStartupBundleRuntime({
      dependencies: {
        apiUrl: 'https://portfolio.example.test',
        getActiveGatewaySecret: () => 'guest-token'
      },
      fetchImpl,
      warn: vi.fn(),
      state: cache.state,
      rememberCurrentUser: cache.rememberCurrentUser
    });

    await expect(runtime.fetchStartupBundle('guest-token')).resolves.toMatchObject({
      user: { role: 'guest' },
      guestPortfolio: { revision: 1, ledgerUpdatedAt: 50 }
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('falls back to legacy resources when the combined endpoint is unavailable', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/api/auth/startup-bundle') return new Response(null, { status: 404 });
      if (url.pathname === '/api/auth/me') return new Response(JSON.stringify({ user }), { status: 200 });
      if (url.pathname === '/api/auth/cloud-key') return new Response(JSON.stringify({ key: 'legacy-key' }), { status: 200 });
      if (url.pathname === '/api/state') return new Response(null, { status: 404 });
      return new Response(null, { status: 500 });
    }) as unknown as typeof fetch;
    const dependencies: AuthTransportRuntimeDependencies = {
      apiUrl: 'https://portfolio.example.test',
      getActiveGatewaySecret: () => 'account-a'
    };
    const cache = createAuthCacheRuntime(() => 100);
    const runtime = createStartupBundleRuntime({
      dependencies,
      fetchImpl,
      warn: vi.fn(),
      state: cache.state,
      rememberCurrentUser: cache.rememberCurrentUser
    });

    await expect(runtime.fetchStartupBundle('account-a')).resolves.toMatchObject({
      cloudKey: 'legacy-key',
      state: null,
      stateRevision: 0
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});
