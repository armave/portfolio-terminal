import { DEFAULT_REQUEST_TIMEOUT_MS, fetchAndConsumeWithTimeout } from '../requestTimeout';
import type { AuthTransportRuntimeDependencies, AuthUser, AuthStartupBundle } from '../authTransportRuntime';
import type { AuthRuntimeCacheState } from './cache';
import { isRecord, normalizeAuthUser, normalizeStartupBundle } from './normalization';

export function createStartupBundleRuntime(args: {
  dependencies: AuthTransportRuntimeDependencies;
  fetchImpl: typeof fetch;
  now: () => number;
  warn: (...args: unknown[]) => void;
  state: AuthRuntimeCacheState;
  rememberCurrentUser: (token: string, user: AuthUser) => void;
}) {
  const { dependencies, fetchImpl, now, warn, state, rememberCurrentUser } = args;

  const requestStartupResource = (
    path: string,
    token: string,
    stateRevisionHint?: number
  ): Promise<{ response: Response; payload: unknown }> => {
    const url = new URL(path, dependencies.apiUrl);
    if (path === '/api/auth/startup-bundle' && Number.isSafeInteger(stateRevisionHint) && stateRevisionHint! >= 0) {
      url.searchParams.set('stateRevision', String(stateRevisionHint));
    }
    return fetchAndConsumeWithTimeout(
      fetchImpl,
      url,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'X-App-Auth': token,
          Authorization: `Bearer ${token}`
        },
        cache: 'no-store'
      },
      async (response) => ({
        response,
        payload: response.status === 401 || response.status === 403 ||
          typeof response.json !== 'function'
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
      const digest = await subtle.digest('SHA-256', new TextEncoder().encode(token));
      const credentialFingerprint = Array.from(new Uint8Array(digest), byte =>
        byte.toString(16).padStart(2, '0')
      ).join('');
      const raw = dependencies.getStartupSnapshotReuseMarker(credentialFingerprint);
      if (typeof raw !== 'string' || !raw) return undefined;
      const marker: unknown = JSON.parse(raw);
      if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return undefined;
      const value = marker as Record<string, unknown>;
      if (value.version !== 1 ||
          !Number.isSafeInteger(value.revision) || Number(value.revision) < 0 ||
          typeof value.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(value.fingerprint) ||
          value.credentialFingerprint !== credentialFingerprint) return undefined;
      return Number(value.revision);
    } catch {
      // A cache hint is optional and never blocks or weakens the normal full startup pull.
      return undefined;
    }
  };

  const fetchLegacyStartupBundle = async (token: string): Promise<AuthStartupBundle | null> => {
    const identity = await requestStartupResource('/api/auth/me', token);
    if (identity.response.status === 401 || identity.response.status === 403) {
      if (state.currentUserCache?.token === token) state.currentUserCache = null;
      if (state.startupBundleCache?.token === token) state.startupBundleCache = null;
      return null;
    }
    if (!identity.response.ok) {
      throw new Error(isRecord(identity.payload) && typeof identity.payload.error === 'string'
        ? identity.payload.error
        : `Account session validation failed (HTTP ${identity.response.status}).`);
    }
    const user = normalizeAuthUser(isRecord(identity.payload) ? identity.payload.user : null);
    if (!user) throw new Error('The authenticated user response was invalid.');

    let bundle: AuthStartupBundle;
    if (user.role === 'admin') {
      const [keyResult, stateResult] = await Promise.all([
        requestStartupResource('/api/auth/cloud-key', token),
        requestStartupResource('/api/state', token)
      ]);
      if (!keyResult.response.ok || !isRecord(keyResult.payload) ||
          typeof keyResult.payload.key !== 'string' || !keyResult.payload.key) {
        throw new Error(isRecord(keyResult.payload) && typeof keyResult.payload.error === 'string'
          ? keyResult.payload.error
          : `Cloud key request failed (HTTP ${keyResult.response.status}).`);
      }
      let stateValue: Record<string, unknown> | null = null;
      if (stateResult.response.status !== 404) {
        if (!stateResult.response.ok || !isRecord(stateResult.payload)) {
          throw new Error(isRecord(stateResult.payload) && typeof stateResult.payload.error === 'string'
            ? stateResult.payload.error
            : `Cloud state request failed (HTTP ${stateResult.response.status}).`);
        }
        stateValue = stateResult.payload;
      }
      const etag = stateResult.response.headers.get('ETag');
      const revisionValue = etag?.startsWith('W/') ? etag.slice(2) : etag || '';
      const revision = etag ? Number(revisionValue.replaceAll('"', '')) : 0;
      bundle = {
        user,
        cloudKey: keyResult.payload.key,
        state: stateValue,
        stateRevision: Number.isSafeInteger(revision) && revision >= 0 ? revision : 0
      };
    } else {
      const guestResult = await requestStartupResource('/api/guest-portfolio', token);
      if (!guestResult.response.ok || !isRecord(guestResult.payload)) {
        throw new Error(isRecord(guestResult.payload) && typeof guestResult.payload.error === 'string'
          ? guestResult.payload.error
          : `Guest portfolio request failed (HTTP ${guestResult.response.status}).`);
      }
      const guestBundle = normalizeStartupBundle({ user, guestPortfolio: guestResult.payload });
      if (!guestBundle) throw new Error('The guest startup response was invalid.');
      bundle = guestBundle;
    }

    rememberCurrentUser(token, bundle.user);
    state.startupBundleCache = { token, bundle };
    return bundle;
  };

  const fetchStartupBundle = async (secret: string): Promise<AuthStartupBundle | null> => {
    const cleanSecret = typeof secret === 'string' ? secret.trim() : '';
    if (!cleanSecret) return null;
    try {
      const revisionHint = await readStartupSnapshotReuseRevisionHint(cleanSecret);
      const result = await requestStartupResource('/api/auth/startup-bundle', cleanSecret, revisionHint);
      if (result.response.status === 401 || result.response.status === 403) {
        if (state.currentUserCache?.token === cleanSecret) state.currentUserCache = null;
        if (state.startupBundleCache?.token === cleanSecret) state.startupBundleCache = null;
        return null;
      }
      if (result.response.status === 404 || result.response.status === 405) {
        return await fetchLegacyStartupBundle(cleanSecret);
      }
      if (!result.response.ok) {
        throw new Error(isRecord(result.payload) && typeof result.payload.error === 'string'
          ? result.payload.error
          : `Account startup validation failed (HTTP ${result.response.status}).`);
      }
      if (!isRecord(result.payload) || !normalizeAuthUser(result.payload.user)) {
        throw new Error('The authenticated user response was invalid.');
      }
      const bundle = normalizeStartupBundle(result.payload);
      if (!bundle) throw new Error('The authenticated startup bundle was invalid.');
      rememberCurrentUser(cleanSecret, bundle.user);
      state.startupBundleCache = { token: cleanSecret, bundle };
      return bundle;
    } catch (error) {
      warn('Account session validation failed:', error);
      throw error instanceof Error ? error : new Error('Account session validation failed.');
    }
  };

  const consumeStartupBundle = (secret: string): AuthStartupBundle | null => {
    const cleanSecret = typeof secret === 'string' ? secret.trim() : '';
    if (!cleanSecret || state.startupBundleCache?.token !== cleanSecret) return null;
    const bundle = state.startupBundleCache.bundle;
    state.startupBundleCache = null;
    return bundle;
  };

  return { fetchStartupBundle, consumeStartupBundle };
}
