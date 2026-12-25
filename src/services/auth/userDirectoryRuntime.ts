import type { AppLanguage } from '../i18n';
import type { AuthTransportRuntimeDependencies, AuthUser } from '../authTransportRuntime';
import type { AuthRequest } from './requestRuntime';
import type { AuthRuntimeCacheState } from './cache';
import { normalizeAuthUser } from './normalization';

type AccountDeletedSurface = 'account' | 'guest-projection';
type AccountRevokedSurface = 'sessions' | 'tenant-memberships';

export function createUserDirectoryRuntime(args: {
  dependencies: AuthTransportRuntimeDependencies;
  authRequest: AuthRequest;
  state: AuthRuntimeCacheState;
  now: () => number;
  rememberCurrentUser: (token: string, user: AuthUser) => void;
  invalidateUserDirectoryCache: (token: string) => void;
}) {
  const { dependencies, authRequest, state, now, rememberCurrentUser, invalidateUserDirectoryCache } = args;

  const getCurrentUser = (): Promise<AuthUser> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) return Promise.reject(new Error('Not signed in.'));
    if (state.currentUserCache?.token === token && state.currentUserCache.expiresAt > now()) {
      return Promise.resolve(state.currentUserCache.user);
    }
    return authRequest<{ user: unknown }>('/api/auth/me', { token }).then((payload) => {
      const user = normalizeAuthUser(payload?.user);
      if (!user) throw new Error('The authenticated user response was invalid.');
      rememberCurrentUser(token, user);
      return user;
    });
  };

  const listUsers = (): Promise<AuthUser[]> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) return Promise.reject(new Error('Not signed in.'));
    if (state.usersCache?.token === token && state.usersCache.expiresAt > now()) {
      return Promise.resolve(state.usersCache.users);
    }
    if (state.usersRequest?.token === token && state.usersRequest.generation === state.usersCacheGeneration) {
      return state.usersRequest.promise;
    }
    const generation = state.usersCacheGeneration;
    const request = authRequest<{ users: unknown[] }>('/api/auth/users', { token })
      .then((payload) => {
        if (!Array.isArray(payload?.users)) throw new Error('The user directory response was invalid.');
        const normalizedUsers = payload.users.map(normalizeAuthUser);
        const users = normalizedUsers.filter((user): user is AuthUser => user !== null);
        if (users.length !== normalizedUsers.length) throw new Error('The user directory response was invalid.');
        if (generation === state.usersCacheGeneration) {
          state.usersCache = { token, users, expiresAt: now() + 15_000 };
        }
        return users;
      })
      .finally(() => {
        if (state.usersRequest?.promise === request) state.usersRequest = null;
      });
    state.usersRequest = { token, generation, promise: request };
    return request;
  };

  const getCachedUsers = (): AuthUser[] | null => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token || state.usersCache?.token !== token) return null;
    return state.usersCache.users;
  };

  const createUser = async (input: { name: string; password: string; role: 'guest' | 'admin'; language?: AppLanguage }): Promise<AuthUser> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) throw new Error('Not signed in.');
    invalidateUserDirectoryCache(token);
    try {
      return (await authRequest<{ user: AuthUser }>('/api/auth/users', {
        method: 'POST', token, body: { action: 'create', ...input }
      })).user;
    } finally {
      invalidateUserDirectoryCache(token);
    }
  };

  const updateUser = async (id: string, input: { name: string; role: 'guest' | 'admin'; language?: AppLanguage; password?: string }): Promise<AuthUser> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) throw new Error('Not signed in.');
    invalidateUserDirectoryCache(token);
    try {
      return (await authRequest<{ user: AuthUser }>('/api/auth/users', {
        method: 'POST', token, body: { action: 'update', id, ...input }
      })).user;
    } finally {
      invalidateUserDirectoryCache(token);
    }
  };

  const updateMyLanguage = async (language: AppLanguage): Promise<AuthUser> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) throw new Error('Not signed in.');
    invalidateUserDirectoryCache(token);
    const payload = await authRequest<{ user: unknown }>('/api/auth/me', {
      method: 'POST', token, body: { language }
    });
    const user = normalizeAuthUser(payload?.user);
    if (!user) throw new Error('The authenticated user response was invalid.');
    rememberCurrentUser(token, user);
    return user;
  };

  const deleteUser = async (id: string): Promise<{
    deletedSurfaces: AccountDeletedSurface[];
    revokedSurfaces: AccountRevokedSurface[];
  }> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) throw new Error('Not signed in.');
    invalidateUserDirectoryCache(token);
    try {
      const payload = await authRequest<{
        success?: unknown;
        deletedSurfaces?: unknown;
        revokedSurfaces?: unknown;
      }>('/api/auth/users', {
        method: 'POST', token, body: { action: 'delete', id }
      });
      const allowedDeleted = new Set<AccountDeletedSurface>(['account', 'guest-projection']);
      const allowedRevoked = new Set<AccountRevokedSurface>(['sessions', 'tenant-memberships']);
      const validSurfaceList = (value: unknown, allowed: Set<string>): value is string[] =>
        Array.isArray(value) &&
        value.every((surface) => typeof surface === 'string' && allowed.has(surface)) &&
        new Set(value).size === value.length;
      const deletedSurfaces = payload?.deletedSurfaces;
      const revokedSurfaces = payload?.revokedSurfaces;
      if (
        payload?.success !== true ||
        !validSurfaceList(deletedSurfaces, allowedDeleted) ||
        !validSurfaceList(revokedSurfaces, allowedRevoked) ||
        !deletedSurfaces.includes('account') ||
        !revokedSurfaces.includes('sessions')
      ) {
        throw new Error('The account deletion response was invalid. Refresh the account list before retrying.');
      }
      return {
        deletedSurfaces: deletedSurfaces as AccountDeletedSurface[],
        revokedSurfaces: revokedSurfaces as AccountRevokedSurface[]
      };
    } finally {
      invalidateUserDirectoryCache(token);
    }
  };

  return { getCurrentUser, listUsers, getCachedUsers, createUser, updateUser, updateMyLanguage, deleteUser };
}
