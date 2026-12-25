import { clearCloudSyncDiagnostics } from '../cloudSyncDiagnostics';
import { DEFAULT_REQUEST_TIMEOUT_MS, fetchAndConsumeWithTimeout } from '../requestTimeout';
import type {
  AuthTransportRuntimeDependencies,
  AuthUser,
  AuthSession,
  AuthStartupBundle
} from '../authTransportRuntime';
import type { AuthRequest } from './requestRuntime';
import type { AuthRuntimeCacheState } from './cache';
import { normalizeAuthSession, normalizeAuthUser } from './normalization';

export function createAuthSessionRuntime(args: {
  dependencies: AuthTransportRuntimeDependencies;
  fetchImpl: typeof fetch;
  authRequest: AuthRequest;
  state: AuthRuntimeCacheState;
  clearRequestCaches: () => void;
  rememberCurrentUser: (token: string, user: AuthUser) => void;
  fetchStartupBundle: (secret: string) => Promise<AuthStartupBundle | null>;
}) {
  const { dependencies, fetchImpl, authRequest, state, clearRequestCaches, rememberCurrentUser } = args;

  const validateGatewaySecret = async (secret: string): Promise<boolean> =>
    (await args.fetchStartupBundle(secret)) !== null;

  const getUserForGatewaySecret = async (secret: string): Promise<AuthUser | null> => {
    const cleanSecret = typeof secret === 'string' ? secret.trim() : '';
    if (!cleanSecret) return null;
    return fetchAndConsumeWithTimeout(fetchImpl, new URL('/api/auth/me', dependencies.apiUrl), {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Auth': cleanSecret,
        Authorization: `Bearer ${cleanSecret}`
      },
      cache: 'no-store'
    }, async (response) => {
      if (response.status === 401 || response.status === 403) {
        if (state.currentUserCache?.token === cleanSecret) state.currentUserCache = null;
        return null;
      }
      const payload = typeof response.json === 'function'
        ? await response.json().catch(() => null)
        : null;
      if (!response.ok) {
        throw new Error(payload?.error || `Account session validation failed (HTTP ${response.status}).`);
      }
      const user = normalizeAuthUser(payload?.user);
      if (!user) throw new Error('The authenticated user response was invalid.');
      rememberCurrentUser(cleanSecret, user);
      return user;
    }, DEFAULT_REQUEST_TIMEOUT_MS);
  };

  const getAuthStatus = (): Promise<{ setupRequired: boolean; userCount: number }> =>
    authRequest('/api/auth/status');

  const loginAccount = async (name: string, password: string): Promise<AuthSession> => {
    clearRequestCaches();
    const session = normalizeAuthSession(await authRequest<AuthSession>('/api/auth/login', {
      method: 'POST', body: { name, password }
    }));
    clearCloudSyncDiagnostics();
    return session;
  };

  const bootstrapAdmin = async (name: string, password: string, bootstrapSecret: string): Promise<AuthSession> => {
    clearRequestCaches();
    const session = normalizeAuthSession(await authRequest<AuthSession>('/api/auth/bootstrap', {
      method: 'POST', body: { name, password, bootstrapSecret }
    }));
    clearCloudSyncDiagnostics();
    return session;
  };

  const startAdminGuestPreview = async (guestUserId: string): Promise<AuthSession> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) throw new Error('Not signed in.');
    const normalizedUserId = typeof guestUserId === 'string' ? guestUserId.trim() : '';
    if (!normalizedUserId || normalizedUserId.length > 128) {
      throw new Error('A valid guest account is required.');
    }
    const session = normalizeAuthSession(await authRequest<AuthSession>('/api/auth/preview', {
      method: 'POST', token, body: { userId: normalizedUserId }
    }));
    if (session.user.role !== 'guest') {
      throw new Error('Only guest accounts have a separate dashboard to preview.');
    }
    clearCloudSyncDiagnostics();
    clearRequestCaches();
    if (dependencies.clearAllRequestCaches) dependencies.clearAllRequestCaches();
    return session;
  };

  const endAdminGuestPreview = async (): Promise<void> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) throw new Error('Not signed in.');
    await authRequest<{ success: boolean }>('/api/auth/preview/return', {
      method: 'POST', token, body: {}
    });
    clearCloudSyncDiagnostics();
    clearRequestCaches();
    if (dependencies.clearAllRequestCaches) dependencies.clearAllRequestCaches();
  };

  const logoutAccount = async (): Promise<void> => {
    const token = dependencies.getActiveGatewaySecret();
    if (token) await authRequest<{ success: boolean }>('/api/auth/logout', { method: 'POST', token, body: {} });
    if (dependencies.getActiveGatewaySecret() !== token) return;
    clearCloudSyncDiagnostics();
    clearRequestCaches();
    if (dependencies.clearAllRequestCaches) dependencies.clearAllRequestCaches();
  };

  return {
    validateGatewaySecret,
    getUserForGatewaySecret,
    getAuthStatus,
    loginAccount,
    bootstrapAdmin,
    startAdminGuestPreview,
    endAdminGuestPreview,
    logoutAccount
  };
}
