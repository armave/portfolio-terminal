import type { AuthStartupBundle, AuthUser } from '../authTransportRuntime';

export interface AuthRuntimeCacheState {
  readonly authReadRequests: Map<string, Promise<unknown>>;
  currentUserCache: { token: string; expiresAt: number; user: AuthUser } | null;
  startupBundleCache: { token: string; bundle: AuthStartupBundle } | null;
  usersCache: { token: string; expiresAt: number; users: AuthUser[] } | null;
  usersRequest: { token: string; generation: number; promise: Promise<AuthUser[]> } | null;
  usersCacheGeneration: number;
}

export function createAuthCacheRuntime(now: () => number) {
  const state: AuthRuntimeCacheState = {
    authReadRequests: new Map<string, Promise<unknown>>(),
    currentUserCache: null,
    startupBundleCache: null,
    usersCache: null,
    usersRequest: null,
    usersCacheGeneration: 0
  };

  const rememberCurrentUser = (token: string, user: AuthUser): void => {
    state.currentUserCache = { token, user, expiresAt: now() + 5_000 };
  };

  const invalidateUserDirectoryCache = (token: string): void => {
    state.usersCacheGeneration += 1;
    state.usersCache = null;
    state.usersRequest = null;
    state.currentUserCache = null;
    if (state.startupBundleCache?.token === token) state.startupBundleCache = null;
    state.authReadRequests.delete(JSON.stringify(['/api/auth/users', token]));
  };

  const clearRequestCaches = (): void => {
    state.authReadRequests.clear();
    state.currentUserCache = null;
    state.startupBundleCache = null;
    state.usersCache = null;
    state.usersRequest = null;
    state.usersCacheGeneration += 1;
  };

  return { state, rememberCurrentUser, invalidateUserDirectoryCache, clearRequestCaches };
}
