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
});
