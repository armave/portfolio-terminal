import { describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '../authTransportRuntime';
import { createAuthCacheRuntime } from './cache';

const user: AuthUser = {
  id: 'user-1',
  name: 'Example',
  role: 'admin',
  language: 'en',
  createdAt: '2026-01-01T00:00:00.000Z'
};

describe('auth cache runtime', () => {
  it('keeps cache invalidation token-scoped and invalidates the directory generation', () => {
    const cache = createAuthCacheRuntime(() => 100);
    cache.rememberCurrentUser('token-a', user);
    cache.state.startupBundleCache = { token: 'token-b', bundle: { user } };
    cache.state.authReadRequests.set(JSON.stringify(['/api/auth/users', 'token-a']), Promise.resolve([]));
    const generation = cache.state.usersCacheGeneration;

    cache.invalidateUserDirectoryCache('token-a');

    expect(cache.state.currentUserCache).toBeNull();
    expect(cache.state.startupBundleCache?.token).toBe('token-b');
    expect(cache.state.authReadRequests.size).toBe(0);
    expect(cache.state.usersCacheGeneration).toBe(generation + 1);
  });

  it('assigns current-user cache entries the bounded five-second lifetime', () => {
    const now = vi.fn(() => 12_345);
    const cache = createAuthCacheRuntime(now);

    cache.rememberCurrentUser('token-a', user);

    expect(cache.state.currentUserCache).toEqual({
      token: 'token-a',
      user,
      expiresAt: 17_345
    });
    expect(now).toHaveBeenCalledTimes(1);
  });

  it('clears a startup bundle only when its account token is invalidated', () => {
    const cache = createAuthCacheRuntime(() => 100);
    cache.state.startupBundleCache = { token: 'token-a', bundle: { user } };

    cache.invalidateUserDirectoryCache('token-a');

    expect(cache.state.startupBundleCache).toBeNull();
    expect(cache.state.usersCacheGeneration).toBe(1);
  });

  it('clears all session caches atomically on an explicit session boundary', () => {
    const cache = createAuthCacheRuntime(vi.fn(() => 200));
    cache.rememberCurrentUser('token-a', user);
    cache.state.startupBundleCache = { token: 'token-a', bundle: { user } };
    cache.state.usersCache = { token: 'token-a', expiresAt: 300, users: [user] };

    cache.clearRequestCaches();

    expect(cache.state.currentUserCache).toBeNull();
    expect(cache.state.startupBundleCache).toBeNull();
    expect(cache.state.usersCache).toBeNull();
    expect(cache.state.usersRequest).toBeNull();
  });
});
