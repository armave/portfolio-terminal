import type { AppLanguage } from './i18n';
import { logSafeDiagnostic } from './safeDiagnostics';
import { createAuthCacheRuntime } from './auth/cache';
import { createAuthRequestRuntime } from './auth/requestRuntime';
import { createStartupBundleRuntime } from './auth/startupBundleRuntime';
import { createAuthSessionRuntime } from './auth/sessionRuntime';
import { createUserDirectoryRuntime } from './auth/userDirectoryRuntime';

export interface AuthUser {
  id: string;
  name: string;
  role: "guest" | "admin";
  language: AppLanguage;
  createdAt: string;
  isImpersonating?: boolean;
  impersonatedById?: string;
  impersonatedByName?: string;
}
export interface AuthSession {
  token: string;
  user: AuthUser;
  expiresAt: number;
}

export interface AuthGuestPortfolioBundle {
  snapshot?: { updatedAt?: number; tranches?: unknown[] };
  ledger?: unknown;
  ledgerUpdatedAt?: number;
  revision?: number;
}

export interface AuthStartupBundle {
  user: AuthUser;
  cloudKey?: string;
  state?: Record<string, unknown> | null;
  stateRevision?: number;
  stateUnchanged?: boolean;
  statePresent?: boolean;
  guestPortfolio?: AuthGuestPortfolioBundle;
}
type AccountDeletedSurface = "account" | "guest-projection";
type AccountRevokedSurface = "sessions" | "tenant-memberships";
interface AccountDeletionResult {
  deletedSurfaces: AccountDeletedSurface[];
  revokedSurfaces: AccountRevokedSurface[];
}
interface AuthRequestOptions {
  method?: "GET" | "POST";
  body?: Record<string, unknown>;
  token?: string;
}
export interface AuthTransportRuntimeDependencies {
  apiUrl: string;
  getActiveGatewaySecret: () => string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  clearAllRequestCaches?: () => void;
  /** Returns the active account-scoped accepted snapshot marker, if present. */
  getStartupSnapshotReuseMarker?: (credentialFingerprint: string) => string | null;
  warn?: (...args: unknown[]) => void;
}
export interface AuthTransportRuntime {
  authRequest: <T>(path: string, options?: AuthRequestOptions) => Promise<T>;
  validateGatewaySecret: (secret: string) => Promise<boolean>;
  fetchStartupBundle: (secret: string) => Promise<AuthStartupBundle | null>;
  consumeStartupBundle: (secret: string) => AuthStartupBundle | null;
  /** Returns null only for an actual unauthorized/forbidden response; transport and server errors reject. */
  getUserForGatewaySecret: (secret: string) => Promise<AuthUser | null>;
  getAuthStatus: () => Promise<{ setupRequired: boolean; userCount: number }>;
  loginAccount: (name: string, password: string) => Promise<AuthSession>;
  bootstrapAdmin: (name: string, password: string, bootstrapSecret: string) => Promise<AuthSession>;
  startAdminGuestPreview: (guestUserId: string) => Promise<AuthSession>;
  endAdminGuestPreview: () => Promise<void>;
  getCurrentUser: () => Promise<AuthUser>;
  listUsers: () => Promise<AuthUser[]>;
  /** Returns this session's in-memory directory snapshot synchronously, including stale rows during revalidation. */
  getCachedUsers: () => AuthUser[] | null;
  createUser: (input: { name: string; password: string; role: "guest" | "admin"; language?: AppLanguage }) => Promise<AuthUser>;
  updateUser: (id: string, input: { name: string; role: "guest" | "admin"; language?: AppLanguage; password?: string }) => Promise<AuthUser>;
  updateMyLanguage: (language: AppLanguage) => Promise<AuthUser>;
  deleteUser: (id: string) => Promise<AccountDeletionResult>;
  logoutAccount: () => Promise<void>;
  clearRequestCaches: () => void;
}

/** Owns the public auth transport contract and composes focused internal runtimes. */
export function createAuthTransportRuntime(dependencies: AuthTransportRuntimeDependencies): AuthTransportRuntime {
  const fetchImpl = dependencies.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = dependencies.now || Date.now;
  const warn = dependencies.warn || ((...args: unknown[]) =>
    logSafeDiagnostic('warn', 'auth', args.length > 1 ? args[args.length - 1] : undefined));

  const cache = createAuthCacheRuntime(now);
  const { authRequest } = createAuthRequestRuntime(dependencies.apiUrl, fetchImpl, cache.state);
  const startup = createStartupBundleRuntime({
    dependencies,
    fetchImpl,
    now,
    warn,
    state: cache.state,
    rememberCurrentUser: cache.rememberCurrentUser
  });
  const sessions = createAuthSessionRuntime({
    dependencies,
    fetchImpl,
    authRequest,
    state: cache.state,
    clearRequestCaches: cache.clearRequestCaches,
    rememberCurrentUser: cache.rememberCurrentUser,
    fetchStartupBundle: startup.fetchStartupBundle
  });
  const directory = createUserDirectoryRuntime({
    dependencies,
    authRequest,
    state: cache.state,
    now,
    rememberCurrentUser: cache.rememberCurrentUser,
    invalidateUserDirectoryCache: cache.invalidateUserDirectoryCache
  });

  return {
    authRequest,
    ...startup,
    ...sessions,
    ...directory,
    clearRequestCaches: cache.clearRequestCaches
  };
}
