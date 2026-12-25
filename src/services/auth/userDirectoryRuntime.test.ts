import { describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '../authTransportRuntime';
import { createAuthCacheRuntime } from './cache';
import { createUserDirectoryRuntime } from './userDirectoryRuntime';
import type { AuthRequest } from './requestRuntime';

const user: AuthUser = {
  id: 'user-1',
  name: 'Example',
  role: 'guest',
  language: 'en',
  createdAt: '2026-01-01T00:00:00.000Z'
};

describe('auth user directory runtime', () => {
  it('deduplicates list requests and never returns another account directory', async () => {
    let token = 'account-a';
    const authRequest = vi.fn(async () => ({ users: [user] })) as unknown as AuthRequest;
    const cache = createAuthCacheRuntime(() => 100);
    const directory = createUserDirectoryRuntime({
      dependencies: { apiUrl: 'https://portfolio.example.test', getActiveGatewaySecret: () => token },
      authRequest,
      state: cache.state,
      now: () => 100,
      rememberCurrentUser: cache.rememberCurrentUser,
      invalidateUserDirectoryCache: cache.invalidateUserDirectoryCache
    });

    const [first, second] = await Promise.all([directory.listUsers(), directory.listUsers()]);
    expect(first).toEqual([user]);
    expect(second).toEqual([user]);
    expect(authRequest).toHaveBeenCalledTimes(1);
    expect(directory.getCachedUsers()).toEqual([user]);

    token = 'account-b';
    expect(directory.getCachedUsers()).toBeNull();
  });

  it('does not let a response populate a directory cache after invalidation', async () => {
    const completion = { resolve: (_value: { users: AuthUser[] }): void => undefined };
    const authRequest = vi.fn(() => new Promise<{ users: AuthUser[] }>((resolve) => {
      completion.resolve = resolve;
    })) as unknown as AuthRequest;
    const cache = createAuthCacheRuntime(() => 100);
    const directory = createUserDirectoryRuntime({
      dependencies: { apiUrl: 'https://portfolio.example.test', getActiveGatewaySecret: () => 'account-a' },
      authRequest,
      state: cache.state,
      now: () => 100,
      rememberCurrentUser: cache.rememberCurrentUser,
      invalidateUserDirectoryCache: cache.invalidateUserDirectoryCache
    });

    const pending = directory.listUsers();
    cache.invalidateUserDirectoryCache('account-a');
    completion.resolve({ users: [user] });
    await expect(pending).resolves.toEqual([user]);
    expect(directory.getCachedUsers()).toBeNull();
  });
});
