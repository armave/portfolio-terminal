import { DEFAULT_REQUEST_TIMEOUT_MS, fetchAndConsumeWithTimeout } from '../requestTimeout';
import type { CloudStateSyncRuntimeDependencies } from '../cloudWorkspaceSyncRuntime';

export interface CloudSyncTransport {
  fetchImpl: typeof fetch;
  requestTimeoutMs: number;
  fetchWithTimeout: typeof fetch;
  fetchWithSnapshotProbeTimeout: typeof fetch;
  fetchWithCloudWriteTimeout: typeof fetch;
  now: () => number;
  getLocalStorage: () => Pick<Storage, 'getItem' | 'setItem'> | null;
  apiUrl: (path: string) => string;
  authHeaders: (secret: string, ifMatch?: string) => Record<string, string>;
  responseError: (response: Response) => Promise<string>;
  pushCloudWrite: (
    input: RequestInfo | URL,
    init: RequestInit,
    isCurrentSession: () => boolean
  ) => Promise<Response>;
}

/** Owns authenticated cloud transport, bounded body consumption and idempotent writes. */
export function createCloudSyncTransport(
  dependencies: CloudStateSyncRuntimeDependencies
): CloudSyncTransport {
  const {
    workerProxyUrl,
    fetchImpl: injectedFetch,
    storage: injectedStorage,
    now: injectedNow,
    requestTimeoutMs: injectedRequestTimeoutMs,
    cloudWriteTimeoutMs: injectedCloudWriteTimeoutMs
  } = dependencies;
  const fetchImpl = injectedFetch ?? ((input, init) => fetch(input, init));
  const requestTimeoutMs = injectedRequestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  // Preserve the longer bounded deadline for encrypted writes and their idempotent retry.
  const cloudWriteTimeoutMs = injectedCloudWriteTimeoutMs ??
    (injectedRequestTimeoutMs ?? 60_000);
  const createTimedFetch = (timeoutMs: number): typeof fetch => (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => fetchAndConsumeWithTimeout(
    fetchImpl,
    input,
    init ?? {},
    async (response) => {
      let body: unknown = null;
      try {
        if (typeof response.json === 'function') body = await response.json();
      } catch {
        body = null;
      }
      return {
        ok: response.ok,
        status: response.status,
        headers: response.headers,
        json: async () => body
      } as Response;
    },
    timeoutMs
  );
  const fetchWithTimeout = createTimedFetch(requestTimeoutMs);
  const fetchWithSnapshotProbeTimeout = createTimedFetch(Math.min(requestTimeoutMs, 3_000));
  const fetchWithCloudWriteTimeout = createTimedFetch(cloudWriteTimeoutMs);
  const now = injectedNow || Date.now;
  const getLocalStorage = (): Pick<Storage, 'getItem' | 'setItem'> | null => {
    if (injectedStorage !== undefined) return injectedStorage;
    try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
  };
  const apiUrl = (path: string): string => new URL(path, workerProxyUrl).toString();
  const authHeaders = (secret: string, ifMatch?: string): Record<string, string> => ({
    'Content-Type': 'application/json',
    'X-App-Auth': secret,
    Authorization: `Bearer ${secret}`,
    ...(ifMatch ? { 'If-Match': ifMatch } : {})
  });
  const responseError = async (response: Response): Promise<string> => {
    const data: unknown = await response.json().catch(() => null);
    const record = data !== null && typeof data === 'object' && !Array.isArray(data)
      ? data as Record<string, unknown>
      : null;
    const message = record?.error || record?.message || `HTTP ${response.status}`;
    return typeof message === 'string' ? message : String(message);
  };
  const pushCloudWrite = (
    input: RequestInfo | URL,
    init: RequestInit,
    isCurrentSession: () => boolean
  ): Promise<Response> =>
    import('../cloudWriteRetry').then((module) =>
      module.fetchIdempotentCloudWrite(fetchWithCloudWriteTimeout, input, init, isCurrentSession)
    );

  return {
    fetchImpl,
    requestTimeoutMs,
    fetchWithTimeout,
    fetchWithSnapshotProbeTimeout,
    fetchWithCloudWriteTimeout,
    now,
    getLocalStorage,
    apiUrl,
    authHeaders,
    responseError,
    pushCloudWrite
  };
}
