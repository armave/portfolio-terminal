import type { AppLanguage } from './i18n';
import { clearCloudSyncDiagnostics } from './cloudSyncDiagnostics';
import { DEFAULT_REQUEST_TIMEOUT_MS, fetchAndConsumeWithTimeout } from './requestTimeout';
import { logSafeDiagnostic } from './safeDiagnostics';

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

/** Owns authenticated Worker requests, token-scoped identity caches and session mutations. */
export function createAuthTransportRuntime(dependencies: AuthTransportRuntimeDependencies): AuthTransportRuntime {
  const fetchImpl = dependencies.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = dependencies.now || Date.now;
  const warn = dependencies.warn || ((...args: unknown[]) =>
    logSafeDiagnostic('warn', 'auth', args.length > 1 ? args[args.length - 1] : undefined));
  const AUTH_READ_TTL_MS = 15_000;
  const CURRENT_USER_READ_TTL_MS = 5_000;
  const authReadRequests = new Map<string, Promise<unknown>>();
  let currentUserCache: { token: string; expiresAt: number; user: AuthUser } | null = null;
  let startupBundleCache: { token: string; bundle: AuthStartupBundle } | null = null;
  let usersCache: { token: string; expiresAt: number; users: AuthUser[] } | null = null;
  let usersRequest: { token: string; generation: number; promise: Promise<AuthUser[]> } | null = null;
  let usersCacheGeneration = 0;

  const normalizeAuthUser = (value: unknown): AuthUser | null => {
    if (!value || typeof value !== "object") return null;
    const user = value as Partial<AuthUser>;
    if (typeof user.id !== "string" || typeof user.name !== "string" ||
        (user.role !== "admin" && user.role !== "guest") || typeof user.createdAt !== "string") {
      return null;
    }
    return { ...user, language: user.language === "ru" ? "ru" : "en" } as AuthUser;
  };

  const normalizeAuthSession = (session: AuthSession): AuthSession => {
    const user = normalizeAuthUser(session?.user);
    if (!user || typeof session?.token !== "string" || !session.token.trim() ||
        typeof session.expiresAt !== "number" || !Number.isFinite(session.expiresAt)) {
      throw new Error("The authenticated user response was invalid.");
    }
    return { ...session, user };
  };

  const rememberCurrentUser = (token: string, user: AuthUser): void => {
    currentUserCache = { token, user, expiresAt: now() + CURRENT_USER_READ_TTL_MS };
  };

  const invalidateUserDirectoryCache = (token: string): void => {
    usersCacheGeneration += 1;
    usersCache = null;
    usersRequest = null;
    currentUserCache = null;
    if (startupBundleCache?.token === token) startupBundleCache = null;
    authReadRequests.delete(JSON.stringify(["/api/auth/users", token]));
  };

  const clearRequestCaches = (): void => {
    authReadRequests.clear();
    currentUserCache = null;
    startupBundleCache = null;
    usersCache = null;
    usersRequest = null;
    usersCacheGeneration += 1;
  };

  const performAuthRequest = async <T>(path: string, options: AuthRequestOptions = {}): Promise<T> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
      headers["X-App-Auth"] = options.token;
    }
    return fetchAndConsumeWithTimeout(
      fetchImpl,
      new URL(path, dependencies.apiUrl),
      {
        method: options.method || "GET",
        headers,
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        cache: "no-store"
      },
      async (response) => {
        const payload = await response.json().catch(() => null);
        if (!response.ok) throw new Error(payload?.error || `Authentication request failed (HTTP ${response.status}).`);
        return payload as T;
      },
      DEFAULT_REQUEST_TIMEOUT_MS
    );
  };

  const authRequest = <T>(path: string, options: AuthRequestOptions = {}): Promise<T> => {
    const method = (options.method || "GET").toUpperCase();
    if (method === "GET" && !options.body) {
      const key = JSON.stringify([path, options.token || ""]);
      const existing = authReadRequests.get(key);
      if (existing) return existing as Promise<T>;
      const request = performAuthRequest<T>(path, options);
      authReadRequests.set(key, request);
      void request.finally(() => {
        if (authReadRequests.get(key) === request) authReadRequests.delete(key);
      }).catch(() => {
        // The original caller owns error handling; ignore the cleanup chain.
      });
      return request;
    }
    return performAuthRequest<T>(path, options);
  };

  const isRecord = (value: unknown): value is Record<string, unknown> =>
    Boolean(value && typeof value === "object" && !Array.isArray(value));

  const requestStartupResource = (
    path: string,
    token: string,
    stateRevisionHint?: number
  ): Promise<{ response: Response; payload: unknown }> => {
    const url = new URL(path, dependencies.apiUrl);
    if (path === "/api/auth/startup-bundle" && Number.isSafeInteger(stateRevisionHint) && stateRevisionHint! >= 0) {
      url.searchParams.set("stateRevision", String(stateRevisionHint));
    }
    return fetchAndConsumeWithTimeout(
    fetchImpl,
    url,
    {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        "X-App-Auth": token,
        Authorization: `Bearer ${token}`
      },
      cache: "no-store"
    },
    async (response) => ({
      response,
      payload: response.status === 401 || response.status === 403 ||
        typeof response.json !== "function"
        ? null
        : await response.json().catch(() => null)
    }),
    DEFAULT_REQUEST_TIMEOUT_MS
    );
  };

  const readStartupSnapshotReuseRevisionHint = async (token: string): Promise<number | undefined> => {
    try {
      const subtle = globalThis.crypto?.subtle;
      if (!subtle || !dependencies.getStartupSnapshotReuseMarker) return undefined;
      const digest = await subtle.digest("SHA-256", new TextEncoder().encode(token));
      const credentialFingerprint = Array.from(new Uint8Array(digest), byte =>
        byte.toString(16).padStart(2, "0")
      ).join("");
      const raw = dependencies.getStartupSnapshotReuseMarker(credentialFingerprint);
      if (typeof raw !== "string" || !raw) return undefined;
      const marker: unknown = JSON.parse(raw);
      if (!marker || typeof marker !== "object" || Array.isArray(marker)) return undefined;
      const value = marker as Record<string, unknown>;
      if (value.version !== 1 ||
          !Number.isSafeInteger(value.revision) || Number(value.revision) < 0 ||
          typeof value.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.fingerprint) ||
          value.credentialFingerprint !== credentialFingerprint) return undefined;
      return Number(value.revision);
    } catch {
      // A cache hint is optional and never blocks or weakens the normal full startup pull.
      return undefined;
    }
  };

  const normalizeStartupBundle = (value: unknown): AuthStartupBundle | null => {
    if (!isRecord(value)) return null;
    const user = normalizeAuthUser(value.user);
    if (!user) return null;
    if (user.role === "admin") {
      if (typeof value.cloudKey !== "string" || !value.cloudKey ||
          !Number.isSafeInteger(value.stateRevision) || Number(value.stateRevision) < 0 ||
          !(value.state === null || isRecord(value.state)) ||
          (value.stateUnchanged !== undefined && typeof value.stateUnchanged !== "boolean") ||
          (value.statePresent !== undefined && typeof value.statePresent !== "boolean") ||
          (value.stateUnchanged === true && (value.state !== null || typeof value.statePresent !== "boolean")) ||
          (value.stateUnchanged !== true && value.statePresent !== undefined)) return null;
      if (Object.prototype.hasOwnProperty.call(value, "guestPortfolio")) return null;
      return {
        user,
        cloudKey: value.cloudKey,
        state: value.state as Record<string, unknown> | null,
        stateRevision: Number(value.stateRevision),
        ...(value.stateUnchanged === true ? {
          stateUnchanged: true,
          statePresent: value.statePresent as boolean
        } : {})
      };
    }
    if (Object.prototype.hasOwnProperty.call(value, "cloudKey") ||
        Object.prototype.hasOwnProperty.call(value, "state") ||
        Object.prototype.hasOwnProperty.call(value, "stateRevision") ||
        Object.prototype.hasOwnProperty.call(value, "stateUnchanged") ||
        !isRecord(value.guestPortfolio) ||
        !isRecord(value.guestPortfolio.snapshot) ||
        !Array.isArray(value.guestPortfolio.snapshot.tranches) ||
        !Array.isArray(value.guestPortfolio.ledger) ||
        !Number.isFinite(value.guestPortfolio.ledgerUpdatedAt) ||
        !Number.isSafeInteger(value.guestPortfolio.revision) ||
        Number(value.guestPortfolio.revision) < 0) return null;
    return {
      user,
      guestPortfolio: {
        snapshot: {
          updatedAt: Number(value.guestPortfolio.snapshot.updatedAt) || 0,
          tranches: value.guestPortfolio.snapshot.tranches
        },
        ledger: value.guestPortfolio.ledger,
        ledgerUpdatedAt: Number(value.guestPortfolio.ledgerUpdatedAt),
        revision: Number(value.guestPortfolio.revision)
      }
    };
  };

  const fetchLegacyStartupBundle = async (token: string): Promise<AuthStartupBundle | null> => {
    const identity = await requestStartupResource("/api/auth/me", token);
    if (identity.response.status === 401 || identity.response.status === 403) {
      if (currentUserCache?.token === token) currentUserCache = null;
      if (startupBundleCache?.token === token) startupBundleCache = null;
      return null;
    }
    if (!identity.response.ok) {
      throw new Error(isRecord(identity.payload) && typeof identity.payload.error === "string"
        ? identity.payload.error
        : `Account session validation failed (HTTP ${identity.response.status}).`);
    }
    const user = normalizeAuthUser(isRecord(identity.payload) ? identity.payload.user : null);
    if (!user) throw new Error("The authenticated user response was invalid.");

    let bundle: AuthStartupBundle;
    if (user.role === "admin") {
      const [keyResult, stateResult] = await Promise.all([
        requestStartupResource("/api/auth/cloud-key", token),
        requestStartupResource("/api/state", token)
      ]);
      if (!keyResult.response.ok || !isRecord(keyResult.payload) ||
          typeof keyResult.payload.key !== "string" || !keyResult.payload.key) {
        throw new Error(isRecord(keyResult.payload) && typeof keyResult.payload.error === "string"
          ? keyResult.payload.error
          : `Cloud key request failed (HTTP ${keyResult.response.status}).`);
      }
      let state: Record<string, unknown> | null = null;
      if (stateResult.response.status !== 404) {
        if (!stateResult.response.ok || !isRecord(stateResult.payload)) {
          throw new Error(isRecord(stateResult.payload) && typeof stateResult.payload.error === "string"
            ? stateResult.payload.error
            : `Cloud state request failed (HTTP ${stateResult.response.status}).`);
        }
        state = stateResult.payload;
      }
      const etag = stateResult.response.headers.get("ETag");
      const revisionValue = etag?.startsWith('W/') ? etag.slice(2) : etag || '';
      const revision = etag ? Number(revisionValue.replaceAll('"', '')) : 0;
      bundle = {
        user,
        cloudKey: keyResult.payload.key,
        state,
        stateRevision: Number.isSafeInteger(revision) && revision >= 0 ? revision : 0
      };
    } else {
      const guestResult = await requestStartupResource("/api/guest-portfolio", token);
      if (!guestResult.response.ok || !isRecord(guestResult.payload)) {
        throw new Error(isRecord(guestResult.payload) && typeof guestResult.payload.error === "string"
          ? guestResult.payload.error
          : `Guest portfolio request failed (HTTP ${guestResult.response.status}).`);
      }
      const guestBundle = normalizeStartupBundle({ user, guestPortfolio: guestResult.payload });
      if (!guestBundle) throw new Error("The guest startup response was invalid.");
      bundle = guestBundle;
    }

    rememberCurrentUser(token, bundle.user);
    startupBundleCache = { token, bundle };
    return bundle;
  };

  const fetchStartupBundle = async (secret: string): Promise<AuthStartupBundle | null> => {
    const cleanSecret = typeof secret === "string" ? secret.trim() : "";
    if (!cleanSecret) return null;
    try {
      const revisionHint = await readStartupSnapshotReuseRevisionHint(cleanSecret);
      const result = await requestStartupResource("/api/auth/startup-bundle", cleanSecret, revisionHint);
      if (result.response.status === 401 || result.response.status === 403) {
        if (currentUserCache?.token === cleanSecret) currentUserCache = null;
        if (startupBundleCache?.token === cleanSecret) startupBundleCache = null;
        return null;
      }
      if (result.response.status === 404 || result.response.status === 405) {
        return await fetchLegacyStartupBundle(cleanSecret);
      }
      if (!result.response.ok) {
        throw new Error(isRecord(result.payload) && typeof result.payload.error === "string"
          ? result.payload.error
          : `Account startup validation failed (HTTP ${result.response.status}).`);
      }
      if (!isRecord(result.payload) || !normalizeAuthUser(result.payload.user)) {
        throw new Error("The authenticated user response was invalid.");
      }
      const bundle = normalizeStartupBundle(result.payload);
      if (!bundle) throw new Error("The authenticated startup bundle was invalid.");
      rememberCurrentUser(cleanSecret, bundle.user);
      startupBundleCache = { token: cleanSecret, bundle };
      return bundle;
    } catch (error) {
      warn("Account session validation failed:", error);
      throw error instanceof Error ? error : new Error("Account session validation failed.");
    }
  };

  const consumeStartupBundle = (secret: string): AuthStartupBundle | null => {
    const cleanSecret = typeof secret === "string" ? secret.trim() : "";
    if (!cleanSecret || startupBundleCache?.token !== cleanSecret) return null;
    const bundle = startupBundleCache.bundle;
    startupBundleCache = null;
    return bundle;
  };

  const validateGatewaySecret = async (secret: string): Promise<boolean> =>
    (await fetchStartupBundle(secret)) !== null;

  const getUserForGatewaySecret = async (secret: string): Promise<AuthUser | null> => {
    const cleanSecret = typeof secret === "string" ? secret.trim() : "";
    if (!cleanSecret) return null;
    return fetchAndConsumeWithTimeout(fetchImpl, new URL("/api/auth/me", dependencies.apiUrl), {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        "X-App-Auth": cleanSecret,
        Authorization: `Bearer ${cleanSecret}`
      },
      cache: "no-store"
    }, async (response) => {
      if (response.status === 401 || response.status === 403) {
        if (currentUserCache?.token === cleanSecret) currentUserCache = null;
        return null;
      }
      const payload = typeof response.json === "function"
        ? await response.json().catch(() => null)
        : null;
      if (!response.ok) {
        throw new Error(payload?.error || `Account session validation failed (HTTP ${response.status}).`);
      }
      const user = normalizeAuthUser(payload?.user);
      if (!user) throw new Error("The authenticated user response was invalid.");
      rememberCurrentUser(cleanSecret, user);
      return user;
    }, DEFAULT_REQUEST_TIMEOUT_MS);
  };

  const getAuthStatus = (): Promise<{ setupRequired: boolean; userCount: number }> =>
    authRequest("/api/auth/status");

  const loginAccount = async (name: string, password: string): Promise<AuthSession> => {
    // A newly issued session must never inherit a token-scoped bundle/identity
    // from a previous sign-in, even if a provider reuses an opaque token.
    clearRequestCaches();
    const session = normalizeAuthSession(await authRequest<AuthSession>("/api/auth/login", {
      method: "POST", body: { name, password }
    }));
    clearCloudSyncDiagnostics();
    return session;
  };

  const bootstrapAdmin = async (name: string, password: string, bootstrapSecret: string): Promise<AuthSession> => {
    // First-account creation is also a new session boundary.
    clearRequestCaches();
    const session = normalizeAuthSession(await authRequest<AuthSession>("/api/auth/bootstrap", {
      method: "POST", body: { name, password, bootstrapSecret }
    }));
    clearCloudSyncDiagnostics();
    return session;
  };

  const startAdminGuestPreview = async (guestUserId: string): Promise<AuthSession> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) throw new Error("Not signed in.");
    const normalizedUserId = typeof guestUserId === "string" ? guestUserId.trim() : "";
    if (!normalizedUserId || normalizedUserId.length > 128) {
      throw new Error("A valid guest account is required.");
    }
    const session = normalizeAuthSession(await authRequest<AuthSession>("/api/auth/preview", {
      method: "POST", token, body: { userId: normalizedUserId }
    }));
    if (session.user.role !== "guest") {
      throw new Error("Only guest accounts have a separate dashboard to preview.");
    }
    clearCloudSyncDiagnostics();
    clearRequestCaches();
    if (dependencies.clearAllRequestCaches) dependencies.clearAllRequestCaches();
    return session;
  };

  const endAdminGuestPreview = async (): Promise<void> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) throw new Error("Not signed in.");
    await authRequest<{ success: boolean }>("/api/auth/preview/return", {
      method: "POST", token, body: {}
    });
    clearCloudSyncDiagnostics();
    clearRequestCaches();
    if (dependencies.clearAllRequestCaches) dependencies.clearAllRequestCaches();
  };

  const getCurrentUser = (): Promise<AuthUser> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) return Promise.reject(new Error("Not signed in."));
    if (currentUserCache?.token === token && currentUserCache.expiresAt > now()) {
      return Promise.resolve(currentUserCache.user);
    }
    return authRequest<{ user: unknown }>("/api/auth/me", { token }).then((payload) => {
      const user = normalizeAuthUser(payload?.user);
      if (!user) throw new Error("The authenticated user response was invalid.");
      rememberCurrentUser(token, user);
      return user;
    });
  };

  const listUsers = (): Promise<AuthUser[]> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) return Promise.reject(new Error("Not signed in."));
    if (usersCache?.token === token && usersCache.expiresAt > now()) {
      return Promise.resolve(usersCache.users);
    }
    if (usersRequest?.token === token && usersRequest.generation === usersCacheGeneration) {
      return usersRequest.promise;
    }
    const generation = usersCacheGeneration;
    const request = authRequest<{ users: unknown[] }>("/api/auth/users", { token })
      .then((payload) => {
        if (!Array.isArray(payload?.users)) {
          throw new Error("The user directory response was invalid.");
        }
        const normalizedUsers = payload.users.map(normalizeAuthUser);
        const users = normalizedUsers.filter((user): user is AuthUser => user !== null);
        if (users.length !== normalizedUsers.length) {
          throw new Error("The user directory response was invalid.");
        }
        if (generation === usersCacheGeneration) {
          usersCache = { token, users, expiresAt: now() + AUTH_READ_TTL_MS };
        }
        return users;
      })
      .finally(() => {
        if (usersRequest?.promise === request) usersRequest = null;
      });
    usersRequest = { token, generation, promise: request };
    return request;
  };

  const getCachedUsers = (): AuthUser[] | null => {
    const token = dependencies.getActiveGatewaySecret();
    // Display-only stale-while-revalidate: callers still invoke listUsers(),
    // which refreshes expired data. Never expose another session's directory.
    if (!token || usersCache?.token !== token) return null;
    return usersCache.users;
  };

  const createUser = async (input: { name: string; password: string; role: "guest" | "admin"; language?: AppLanguage }): Promise<AuthUser> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) throw new Error("Not signed in.");
    invalidateUserDirectoryCache(token);
    try {
      return (await authRequest<{ user: AuthUser }>("/api/auth/users", {
        method: "POST", token, body: { action: "create", ...input }
      })).user;
    } finally {
      invalidateUserDirectoryCache(token);
    }
  };

  const updateUser = async (id: string, input: { name: string; role: "guest" | "admin"; language?: AppLanguage; password?: string }): Promise<AuthUser> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) throw new Error("Not signed in.");
    invalidateUserDirectoryCache(token);
    try {
      return (await authRequest<{ user: AuthUser }>("/api/auth/users", {
        method: "POST", token, body: { action: "update", id, ...input }
      })).user;
    } finally {
      invalidateUserDirectoryCache(token);
    }
  };

  const updateMyLanguage = async (language: AppLanguage): Promise<AuthUser> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) throw new Error("Not signed in.");
    invalidateUserDirectoryCache(token);
    const payload = await authRequest<{ user: unknown }>("/api/auth/me", {
      method: "POST", token, body: { language }
    });
    const user = normalizeAuthUser(payload?.user);
    if (!user) throw new Error("The authenticated user response was invalid.");
    rememberCurrentUser(token, user);
    return user;
  };

  const deleteUser = async (id: string): Promise<AccountDeletionResult> => {
    const token = dependencies.getActiveGatewaySecret();
    if (!token) throw new Error("Not signed in.");
    invalidateUserDirectoryCache(token);
    try {
      const payload = await authRequest<{
        success?: unknown;
        deletedSurfaces?: unknown;
        revokedSurfaces?: unknown;
      }>("/api/auth/users", {
        method: "POST", token, body: { action: "delete", id }
      });
      const allowedDeleted = new Set<AccountDeletedSurface>(["account", "guest-projection"]);
      const allowedRevoked = new Set<AccountRevokedSurface>(["sessions", "tenant-memberships"]);
      const validSurfaceList = (value: unknown, allowed: Set<string>): value is string[] =>
        Array.isArray(value) &&
        value.every((surface) => typeof surface === "string" && allowed.has(surface)) &&
        new Set(value).size === value.length;
      const deletedSurfaces = payload?.deletedSurfaces;
      const revokedSurfaces = payload?.revokedSurfaces;

      if (
        payload?.success !== true ||
        !validSurfaceList(deletedSurfaces, allowedDeleted) ||
        !validSurfaceList(revokedSurfaces, allowedRevoked) ||
        !deletedSurfaces.includes("account") ||
        !revokedSurfaces.includes("sessions")
      ) {
        throw new Error("The account deletion response was invalid. Refresh the account list before retrying.");
      }

      return {
        deletedSurfaces: deletedSurfaces as AccountDeletedSurface[],
        revokedSurfaces: revokedSurfaces as AccountRevokedSurface[]
      };
    } finally {
      invalidateUserDirectoryCache(token);
    }
  };
  const logoutAccount = async (): Promise<void> => {
    const token = dependencies.getActiveGatewaySecret();
    if (token) await authRequest<{ success: boolean }>("/api/auth/logout", { method: "POST", token, body: {} });
    // The response may settle after a newer login. Never let the old session's
    // completion invalidate caches already populated under a different token.
    if (dependencies.getActiveGatewaySecret() !== token) return;
    clearCloudSyncDiagnostics();
    clearRequestCaches();
    if (dependencies.clearAllRequestCaches) dependencies.clearAllRequestCaches();
  };

  return {
    authRequest,
    validateGatewaySecret,
    fetchStartupBundle,
    consumeStartupBundle,
    getUserForGatewaySecret,
    getAuthStatus,
    loginAccount,
    bootstrapAdmin,
    startAdminGuestPreview,
    endAdminGuestPreview,
    getCurrentUser,
    listUsers,
    getCachedUsers,
    createUser,
    updateUser,
    updateMyLanguage,
    deleteUser,
    logoutAccount,
    clearRequestCaches
  };
}

