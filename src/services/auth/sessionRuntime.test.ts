import { describe, expect, it, vi } from 'vitest';
import type { AuthSession, AuthUser } from '../authTransportRuntime';
import { createAuthCacheRuntime } from './cache';
import { createAuthSessionRuntime } from './sessionRuntime';
import type { AuthRequest } from './requestRuntime';

const user: AuthUser = {
  id: 'admin-1',
  name: 'Administrator',
  role: 'admin',
  language: 'en',
  createdAt: '2026-01-01T00:00:00.000Z'
};
const session: AuthSession = { token: 'session-token', user, expiresAt: 100_000 };

describe('auth session runtime', () => {
  it('clears token-scoped caches before creating a new login session', async () => {
    const cache = createAuthCacheRuntime(() => 100);
    cache.rememberCurrentUser('old-token', user);
    cache.state.startupBundleCache = { token: 'old-token', bundle: { user } };
    const authRequest = vi.fn(async <T>() => session as T) as unknown as AuthRequest;
    const clearAllRequestCaches = vi.fn();
    const runtime = createAuthSessionRuntime({
      dependencies: {
        apiUrl: 'https://portfolio.example.test',
        getActiveGatewaySecret: () => ''
      },
      fetchImpl: fetch,
      authRequest,
      state: cache.state,
      clearRequestCaches: cache.clearRequestCaches,
      rememberCurrentUser: cache.rememberCurrentUser,
      fetchStartupBundle: async () => null
    });

    await expect(runtime.loginAccount('administrator', 'password')).resolves.toEqual(session);
    expect(cache.state.currentUserCache).toBeNull();
    expect(cache.state.startupBundleCache).toBeNull();
    expect(authRequest).toHaveBeenCalledWith('/api/auth/login', {
      method: 'POST',
      body: { name: 'administrator', password: 'password' }
    });
    expect(clearAllRequestCaches).not.toHaveBeenCalled();
  });
  it('does not clear caches when the active account changes during logout', async () => {
    const cache = createAuthCacheRuntime(() => 100);
    cache.rememberCurrentUser('new-token', user);
    let activeToken = 'old-token';
    const authRequest = vi.fn(async <T>() => {
      activeToken = 'new-token';
      return { success: true } as T;
    }) as unknown as AuthRequest;
    const clearAllRequestCaches = vi.fn();
    const runtime = createAuthSessionRuntime({
      dependencies: {
        apiUrl: 'https://portfolio.example.test',
        getActiveGatewaySecret: () => activeToken,
        clearAllRequestCaches
      },
      fetchImpl: fetch,
      authRequest,
      state: cache.state,
      clearRequestCaches: cache.clearRequestCaches,
      rememberCurrentUser: cache.rememberCurrentUser,
      fetchStartupBundle: async () => null
    });

    await runtime.logoutAccount();

    expect(authRequest).toHaveBeenCalledWith('/api/auth/logout', {
      method: 'POST',
      token: 'old-token',
      body: {}
    });
    expect(cache.state.currentUserCache?.token).toBe('new-token');
    expect(clearAllRequestCaches).not.toHaveBeenCalled();
  });
  it('validates gateway users only for nonblank secrets and clears only the matching cached identity', async () => {
    const cache = createAuthCacheRuntime(() => 100);
    cache.rememberCurrentUser('revoked-token', user);
    let response: Response = new Response(null, { status: 403 });
    const fetchImpl = vi.fn(async () => response);
    const runtime = createAuthSessionRuntime({
      dependencies: {
        apiUrl: 'https://portfolio.example.test',
        getActiveGatewaySecret: () => 'revoked-token'
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      authRequest: vi.fn() as unknown as AuthRequest,
      state: cache.state,
      clearRequestCaches: cache.clearRequestCaches,
      rememberCurrentUser: cache.rememberCurrentUser,
      fetchStartupBundle: async () => null
    });

    await expect(runtime.getUserForGatewaySecret('   ')).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();

    await expect(runtime.getUserForGatewaySecret(' revoked-token ')).resolves.toBeNull();
    expect(cache.state.currentUserCache).toBeNull();

    cache.rememberCurrentUser('other-token', user);
    await expect(runtime.getUserForGatewaySecret('revoked-token')).resolves.toBeNull();
    expect(cache.state.currentUserCache?.token).toBe('other-token');

    response = new Response(JSON.stringify({ user }), { status: 200 });
    await expect(runtime.getUserForGatewaySecret('revoked-token')).resolves.toEqual(user);
    expect(cache.state.currentUserCache?.token).toBe('revoked-token');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('rejects preview operations without a valid admin session and keeps logout safe when no token exists', async () => {
    let activeToken = '';
    const authRequest = vi.fn(async <T>() => session as T) as unknown as AuthRequest;
    const clearRequestCaches = vi.fn();
    const clearAllRequestCaches = vi.fn();
    const runtime = createAuthSessionRuntime({
      dependencies: {
        apiUrl: 'https://portfolio.example.test',
        getActiveGatewaySecret: () => activeToken,
        clearAllRequestCaches
      },
      fetchImpl: fetch,
      authRequest,
      state: createAuthCacheRuntime(() => 100).state,
      clearRequestCaches,
      rememberCurrentUser: vi.fn(),
      fetchStartupBundle: async () => null
    });

    await expect(runtime.startAdminGuestPreview('guest-1')).rejects.toThrow('Not signed in.');
    await expect(runtime.endAdminGuestPreview()).rejects.toThrow('Not signed in.');
    await runtime.logoutAccount();
    expect(clearRequestCaches).toHaveBeenCalledTimes(1);
    expect(clearAllRequestCaches).toHaveBeenCalledTimes(1);

    activeToken = 'admin-token';
    await expect(runtime.startAdminGuestPreview('  ')).rejects.toThrow('A valid guest account is required.');
    await expect(runtime.startAdminGuestPreview('guest-1')).rejects.toThrow(
      'Only guest accounts have a separate dashboard to preview.'
    );
    expect(authRequest).toHaveBeenCalledWith('/api/auth/preview', {
      method: 'POST',
      token: 'admin-token',
      body: { userId: 'guest-1' }
    });
  });
});
