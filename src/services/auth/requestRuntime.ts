import { DEFAULT_REQUEST_TIMEOUT_MS, fetchAndConsumeWithTimeout } from '../requestTimeout';
import type { AuthRuntimeCacheState } from './cache';

export interface AuthRequestOptions {
  method?: 'GET' | 'POST';
  body?: Record<string, unknown>;
  token?: string;
}

export type AuthRequest = <T>(path: string, options?: AuthRequestOptions) => Promise<T>;

export function createAuthRequestRuntime(
  apiUrl: string,
  fetchImpl: typeof fetch,
  state: AuthRuntimeCacheState
): { authRequest: AuthRequest } {
  const performAuthRequest = async <T>(path: string, options: AuthRequestOptions = {}): Promise<T> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
      headers['X-App-Auth'] = options.token;
    }
    return fetchAndConsumeWithTimeout(
      fetchImpl,
      new URL(path, apiUrl),
      {
        method: options.method || 'GET',
        headers,
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        cache: 'no-store'
      },
      async (response) => {
        const payload = await response.json().catch(() => null);
        if (!response.ok) throw new Error(payload?.error || `Authentication request failed (HTTP ${response.status}).`);
        return payload as T;
      },
      DEFAULT_REQUEST_TIMEOUT_MS
    );
  };

  const authRequest: AuthRequest = <T>(path: string, options: AuthRequestOptions = {}): Promise<T> => {
    const method = (options.method || 'GET').toUpperCase();
    if (method === 'GET' && !options.body) {
      const key = JSON.stringify([path, options.token || '']);
      const existing = state.authReadRequests.get(key);
      if (existing) return existing as Promise<T>;
      const request = performAuthRequest<T>(path, options);
      state.authReadRequests.set(key, request);
      void request.finally(() => {
        if (state.authReadRequests.get(key) === request) state.authReadRequests.delete(key);
      }).catch(() => {
        // The original caller owns error handling; ignore the cleanup chain.
      });
      return request;
    }
    return performAuthRequest<T>(path, options);
  };

  return { authRequest };
}
