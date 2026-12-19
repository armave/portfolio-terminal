import { logSafeDiagnostic } from './safeDiagnostics';
import type { CloudRevisionCoordinator } from './cloudRevisionCoordinator';
import { DEFAULT_REQUEST_TIMEOUT_MS, fetchAndConsumeWithTimeout } from './requestTimeout';
import { getAppLanguage, translateText } from './i18n';
import { assertValidCloudPortfolioPayload, normalizeCloudHistoryPayload } from './cloudPayloadValidation';
import type { PortfolioState } from '../types/portfolio';
import type { FreedomExecutedTrade } from '../types/freedomTrade';
import { reconcileCloudStateSnapshots } from './cloudSnapshotReconciliation';
import { recordCloudSyncDiagnostic, type CloudSyncDiagnosticReason } from './cloudSyncDiagnostics';

// The Worker accepts 20 MiB request bodies. AES-GCM's base64 envelope expands
// plaintext by roughly 4/3, so keep enough headroom for the envelope and JSON wrapper.
const MAX_CLOUD_STATE_PLAINTEXT_BYTES = 14 * 1024 * 1024;

interface CloudStateRecord {
  transactionEvents?: PortfolioState['transactionEvents'];
  positions?: Record<string, { shares?: number | string }>;
  cashCushion?: { freeCash?: number | string; holdings?: Array<{ ticker: string; shares: number | string }> };
  balance?: number | string;
  [key: string]: unknown;
}
type CloudStateInput = PortfolioState | CloudStateRecord;

interface AcceptedCloudSnapshotCacheRecord {
  version: 1;
  revision: number;
  fingerprint: string;
  credentialFingerprint: string;
}

function isRecord(value: unknown): value is CloudStateRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function describeLargestCloudStateFields(state: CloudStateRecord): string {
  const encoder = new TextEncoder();
  return Object.entries(state)
    .map(([name, value]) => {
      const serialized = JSON.stringify(value);
      return { name, bytes: encoder.encode(serialized ?? 'null').byteLength };
    })
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 5)
    .map(({ name, bytes }) => `${name} (${(bytes / 1024 / 1024).toFixed(2)} MB)`)
    .join(', ') || 'unavailable';
}

function errorMessage(value: unknown, fallback = 'Unknown error.'): string {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value.message === 'string') return value.message;
  return fallback;
}

function toCloudStateRecord(value?: CloudStateInput): CloudStateRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return { ...value };
}

function prepareCloudStateSnapshot(value?: CloudStateInput): CloudStateRecord {
  const snapshot = toCloudStateRecord(value);
  delete snapshot.gatewaySecret;
  delete snapshot.apiKeys;
  delete snapshot.marginBalance;
  delete snapshot.brokerExecutedTrades;
  delete snapshot.cashflows;
  if (Array.isArray(snapshot.closedTrades)) {
    snapshot.closedTrades = snapshot.closedTrades.map((value: unknown) => {
      const trade = isRecord(value) ? value : {};
      return {
        id: trade.id,
        transactionEventId: trade.transactionEventId,
        ticker: trade.ticker,
        shares: trade.shares,
        avgBuyPrice: trade.avgBuyPrice,
        entryPrice: trade.entryPrice,
        sellPrice: trade.sellPrice,
        exitPrice: trade.exitPrice,
        buyDate: trade.buyDate,
        purchaseDate: trade.purchaseDate,
        sellDate: trade.sellDate,
        exitDate: trade.exitDate,
        date: trade.date,
        closedAt: trade.closedAt,
        grossProfit: trade.grossProfit,
        commissions: trade.commissions,
        feesAndCommissions: trade.feesAndCommissions,
        totalCommissions: trade.totalCommissions,
        marginInterest: trade.marginInterest,
        marginFee: trade.marginFee,
        marginFeeAllocations: trade.marginFeeAllocations,
        netProfit: trade.netProfit,
        netRealizedGain: trade.netRealizedGain,
        holdingDays: trade.holdingDays
      };
    });
  }
  delete snapshot.closedHistory;
  return JSON.parse(JSON.stringify(snapshot)) as CloudStateRecord;
}

function canonicalCloudStateValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalCloudStateValue).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalCloudStateValue(value[key])}`
    ).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function cloudStateFingerprint(snapshot: CloudStateRecord): string {
  const fingerprintState = { ...snapshot };
  delete fingerprintState.lastUpdated;
  return canonicalCloudStateValue(fingerprintState);
}

function classifyCloudSyncFailure(error: unknown, httpStatus?: number): CloudSyncDiagnosticReason {
  if (httpStatus === 401) return 'http-unauthorized';
  if (httpStatus === 403) return 'http-forbidden';
  if (typeof httpStatus === 'number' && httpStatus >= 500) return 'http-server-error';
  if (typeof httpStatus === 'number' && httpStatus >= 400) return 'http-error';
  const name = error && typeof error === 'object' && 'name' in error
    ? String((error as { name?: unknown }).name || '')
    : '';
  const message = errorMessage(error).toLowerCase();
  if (
    name === 'AbortError' || name === 'TimeoutError' ||
    message.includes('timed out') || message.includes('timeout')
  ) return 'timeout';
  if (
    name === 'OperationError' || name === 'DataError' ||
    message.includes('decrypt') || message.includes('cipher') || message.includes('encryption')
  ) return 'decryption-failed';
  if (message.includes('transaction journal') || message.includes('transaction event') || message.includes('history conflicts')) {
    return 'transaction-history-conflict';
  }
  if (message.includes('could not be saved') || message.includes('storage availability') || message.includes('local storage')) {
    return 'local-storage-failed';
  }
  if (message.includes('invalid') || message.includes('malformed') || message.includes('could not be parsed')) {
    return 'invalid-payload';
  }
  if (error instanceof TypeError) return 'network';
  return 'unknown';
}


export interface SyncOptions {
  state?: CloudStateInput;
  secret?: string;
  /** Apply and persist a validated pull; this callback is the local commit boundary. */
  pullCloudAndRewriteLocal?: (
    state: CloudStateRecord,
    replaceLocalState?: boolean,
    cloudAuthoritative?: boolean,
    isCurrentSession?: () => boolean
  ) => void | Promise<void>;
  /** Set only for a user-confirmed Settings pull after the backup warning. */
  replaceLocalState?: boolean;
  getState?: () => CloudStateInput;
  showToast?: (msg: string, type: string) => void;
  logAppMessage?: (msg: string) => void;
  onStatusChange?: (status: 'synced' | 'error' | 'conflict') => void;
  /** Fires after a validated snapshot is committed locally and its cloud revision is accepted. */
  onSnapshotApplied?: () => void;
  /** Start the UI activity state only after a changed snapshot is ready to be written. */
  onPushStart?: () => void;
  isCurrentSession?: () => boolean;
  allowCloudWrites?: boolean;
  onEncryptionMigrationFailure?: (error: Error) => void;
  /** Apply a validated background reconciliation without changing the visible desk. */
  applyAutoReconciledState?: (
    state: CloudStateRecord,
    cloudAuthoritative?: boolean
  ) => boolean | void | Promise<boolean | void>;
  /** Prefer the latest validated cloud snapshot over local state on startup and revision conflicts. */
  cloudAuthoritative?: boolean;
  /** Protect edits made locally while an asynchronous pull is in flight. */
  protectLocalEditsDuringPull?: boolean;
  /** Startup-only optimization: skip the payload GET when local content and the authenticated cloud revision still match. */
  skipUnchangedSnapshotOnStartup?: boolean;
  /** Enqueue a follow-up push when a pull preserves newer local edits. */
  onLocalChangesPreserved?: () => void;
  /** Disable startup-cache writes for uploads that require a separate verification step. */
  persistAcceptedSnapshotCache?: boolean;
}
export interface CloudStateSyncRuntimeDependencies {
  workerProxyUrl: string;
  getActiveGatewaySecret: () => string;
  encryptCloudPayload: (plaintext: string, sessionToken: string) => Promise<string>;
  decryptCloudPayload: (payload: string, sessionToken: string) => Promise<{ plaintext: string; legacy: boolean }>;
  /** Starts the shared-key lookup before the encrypted portfolio response finishes downloading. */
  prepareCloudDecryptionKey?: (sessionToken: string) => Promise<void>;
  readCloudRevision: (headers?: Headers | null) => number | null;
  revisionCoordinator: Pick<CloudRevisionCoordinator, 'recordPulledRevision' | 'setRevision' | 'enqueueWrite'> &
    Partial<Pick<CloudRevisionCoordinator, 'getRevision'>>;
  processRollovers: (state: CloudStateRecord) => boolean;
  loadSavedState: (fallback: CloudStateRecord) => CloudStateRecord;
  loadSavedHistory: () => { brokerExecutedTrades: unknown[]; cashflows: unknown[] };
  saveState: (state: CloudStateRecord) => boolean;
  normalizeFreedomTrades: (trades: unknown) => FreedomExecutedTrade[];
  fetchImpl?: typeof fetch;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Active account-scoped browser storage namespace; required for persisted startup snapshot reuse. */
  getSnapshotCacheScope?: () => string;
  /** Optional deterministic digest adapter for tests; production defaults to Web Crypto SHA-256. */
  digestCloudSnapshot?: (canonicalSnapshot: string) => Promise<string | null>;
  now?: () => number;
  /** Deadline for cloud reads, including response-body consumption. */
  requestTimeoutMs?: number;
  /** Longer deadline for encrypted cloud writes; defaults to 60 seconds. */
  cloudWriteTimeoutMs?: number;
}
export interface CloudHistoryPushOptions {
  isCurrentSession?: () => boolean;
  /** Re-check the latest encrypted-history revision and write even if this tab has pushed the same payload before. */
  force?: boolean;
}
export interface CloudStateSyncRuntime {
  pullCloudState: (
    options?: SyncOptions | ((state: CloudStateRecord) => void | Promise<void>),
    reportResult?: (success: boolean) => void
  ) => Promise<CloudStateRecord>;
  pushCloudState: (state?: CloudStateInput, options?: SyncOptions) => Promise<boolean>;
  syncCloudState: (mode?: string, options?: SyncOptions) => Promise<boolean>;
  pushCloudHistory: (history: { brokerExecutedTrades?: unknown[]; cashflows?: unknown[] }, secret?: string, knownRevision?: number, options?: CloudHistoryPushOptions) => Promise<boolean>;
  clearCloudHistory: (secret?: string, options?: Pick<SyncOptions, 'isCurrentSession'>) => Promise<boolean>;
  pullCloudHistory: (secret?: string, options?: Pick<SyncOptions, 'isCurrentSession' | 'onEncryptionMigrationFailure'>) => Promise<{ brokerExecutedTrades: unknown[]; cashflows: unknown[] } | null>;
  clearRequestCache: () => void;
}

/** Coordinates encrypted portfolio/history transfer, legacy migration and per-secret caches. */
export function createCloudStateSyncRuntime({
  workerProxyUrl,
  getActiveGatewaySecret,
  encryptCloudPayload,
  decryptCloudPayload,
  prepareCloudDecryptionKey,
  readCloudRevision,
  revisionCoordinator,
  processRollovers,
  loadSavedState,
  loadSavedHistory,
  saveState,
  normalizeFreedomTrades,
  fetchImpl: injectedFetch,
  storage: injectedStorage,
  getSnapshotCacheScope: injectedSnapshotCacheScope,
  digestCloudSnapshot: injectedSnapshotDigest,
  now: injectedNow,
  requestTimeoutMs: injectedRequestTimeoutMs,
  cloudWriteTimeoutMs: injectedCloudWriteTimeoutMs
}: CloudStateSyncRuntimeDependencies): CloudStateSyncRuntime {
  const fetchImpl = injectedFetch ?? ((input, init) => fetch(input, init));
  const requestTimeoutMs = injectedRequestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  // Large encrypted history snapshots can need more time to upload and commit.
  // Reads retain their existing 15-second deadline; writes receive a separate,
  // still bounded timeout and keep their idempotent retry identity.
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

  // Keep legacy embedded history in outgoing portfolio snapshots until the
  // dedicated encrypted history record has actually been read or written.
  // A metadata-only HEAD is not proof that its ciphertext can be decrypted.
  let legacyHistoryPreservationPending: {
    secret: string;
    history: { brokerExecutedTrades: unknown[]; cashflows: unknown[] };
  } | null = null;

  const prepareCloudStateSnapshotForSync = (value?: CloudStateInput): CloudStateRecord => {
    const snapshot = prepareCloudStateSnapshot(value);
    let migrationComplete = false;
    try {
      migrationComplete = getLocalStorage()?.getItem(CLOSED_HISTORY_MIGRATION_KEY) === '1';
    } catch {
      // Unavailable local metadata must preserve, not discard, legacy history.
    }
    if (migrationComplete) return snapshot;

    const pending = legacyHistoryPreservationPending;
    if (pending?.secret === getActiveGatewaySecret() &&
        (pending.history.brokerExecutedTrades.length || pending.history.cashflows.length)) {
      snapshot.brokerExecutedTrades = pending.history.brokerExecutedTrades;
      snapshot.cashflows = pending.history.cashflows;
    }
    return snapshot;
  };

  const getCloudSnapshotCacheStorageKey = (): string | null => {
    if (!injectedSnapshotCacheScope) return null;
    try {
      const scope = injectedSnapshotCacheScope().trim();
      return scope ? `portfolio_cloud_snapshot_cache_v1::${encodeURIComponent(scope)}` : null;
    } catch {
      return null;
    }
  };
  const digestCanonicalValue = async (canonicalValue: string): Promise<string | null> => {
    try {
      if (injectedSnapshotDigest) return await injectedSnapshotDigest(canonicalValue);
      const subtle = globalThis.crypto?.subtle;
      if (!subtle) return null;
      const bytes = new TextEncoder().encode(canonicalValue);
      const digest = await subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('');
    } catch {
      // Snapshot reuse is an optional performance optimization. A digest failure
      // must fall back to the ordinary authenticated GET, never block startup.
      return null;
    }
  };
  const digestCloudSnapshot = (snapshot: CloudStateRecord): Promise<string | null> =>
    digestCanonicalValue(cloudStateFingerprint(snapshot));
  const readAcceptedCloudSnapshotCache = async (
    secret: string
  ): Promise<AcceptedCloudSnapshotCacheRecord | null> => {
    const key = getCloudSnapshotCacheStorageKey();
    if (!key) return null;
    const credentialFingerprint = await digestCanonicalValue(secret);
    if (!credentialFingerprint) return null;
    try {
      const raw = getLocalStorage()?.getItem(key);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) ||
          parsed.version !== 1 ||
          !Number.isSafeInteger(parsed.revision) ||
          Number(parsed.revision) < 0 ||
          typeof parsed.fingerprint !== 'string' ||
          !/^[a-f0-9]{64}$/.test(parsed.fingerprint) ||
          parsed.credentialFingerprint !== credentialFingerprint) {
        return null;
      }
      return {
        version: 1,
        revision: Number(parsed.revision),
        fingerprint: parsed.fingerprint,
        credentialFingerprint
      };
    } catch {
      return null;
    }
  };
  const persistAcceptedCloudSnapshotCache = async (
    revision: number,
    snapshot: CloudStateRecord,
    secret: string,
    isCurrentSession: () => boolean
  ): Promise<void> => {
    const key = getCloudSnapshotCacheStorageKey();
    if (!key || !Number.isSafeInteger(revision) || revision < 0) return;
    const [fingerprint, credentialFingerprint] = await Promise.all([
      digestCloudSnapshot(snapshot),
      digestCanonicalValue(secret)
    ]);
    if (!fingerprint || !credentialFingerprint || !isCurrentSession()) return;
    try {
      const storage = getLocalStorage();
      const existingRaw = storage?.getItem(key);
      if (existingRaw) {
        try {
          const existing: unknown = JSON.parse(existingRaw);
          if (isRecord(existing) &&
              existing.version === 1 &&
              existing.credentialFingerprint === credentialFingerprint &&
              Number.isSafeInteger(existing.revision) &&
              Number(existing.revision) > revision) {
            // A slower digest from an older accepted write must not replace
            // a newer startup marker for this same credential.
            return;
          }
        } catch {
          // Replace malformed optional cache metadata with a fresh accepted record.
        }
      }
      if (!isCurrentSession()) return;
      storage?.setItem(key, JSON.stringify({
        version: 1, revision, fingerprint, credentialFingerprint
      }));
    } catch (error) {
      logSafeDiagnostic('warn', 'cloud-sync', error);
    }
  };
  const refreshAcceptedCloudSnapshotCache = (
    revision: number,
    snapshot: CloudStateRecord,
    secret: string,
    isCurrentSession: () => boolean
  ): void => {
    void persistAcceptedCloudSnapshotCache(revision, snapshot, secret, isCurrentSession).catch((error) => {
      logSafeDiagnostic('warn', 'cloud-sync', error);
    });
  };

  const apiUrl = (path: string): string => new URL(path, workerProxyUrl).toString();
  const authHeaders = (secret: string, ifMatch?: string): Record<string, string> => ({
    'Content-Type': 'application/json', 'X-App-Auth': secret,
    Authorization: `Bearer ${secret}`,
    ...(ifMatch ? { 'If-Match': ifMatch } : {})
  });
  const responseError = async (response: Response): Promise<string> => {
    const data: unknown = await response.json().catch(() => null);
    const record = isRecord(data) ? data : null;
    const message = record?.error || record?.message || `HTTP ${response.status}`;
    return typeof message === 'string' ? message : String(message);
  };
  const pushCloudWrite = (...args: [RequestInfo | URL, RequestInit, () => boolean]) =>
    import('./cloudWriteRetry').then(m => m.fetchIdempotentCloudWrite(fetchWithCloudWriteTimeout, ...args));

  const cloudStatePushFingerprints = new Map<string, string>();
  // The encrypted snapshot itself is never persisted as a merge base; keep only the
  // last accepted in-memory copy for this authenticated credential/session.
  const cloudStateBaseSnapshots = new Map<string, CloudStateRecord>();
  // A revision conflict means the local snapshot is based on an obsolete cloud
  // revision. Block writes until a later pull is accepted locally.
  let cloudStateConflictSecret: string | null = null;

  function hasAesGcmV2Envelope(value: unknown): value is string {
    if (typeof value !== 'string' || !value.startsWith('aesgcm:v2:')) return false;
    const parts = value.slice('aesgcm:v2:'.length).split(':');
    return parts.length === 2 && Boolean(parts[0]) && Boolean(parts[1]);
  }

  async function verifyEncryptedCloudRecord(
    path: '/api/state' | '/api/history',
    secret: string,
    isCurrentSession: () => boolean,
    previousRevision: number | null,
    validate: (value: unknown) => void
  ): Promise<boolean> {
    const response = await fetchWithTimeout(apiUrl(path), {
      method: 'GET',
      headers: authHeaders(secret),
      cache: 'no-store'
    });
    if (!isCurrentSession()) return false;
    if (!response.ok) throw new Error(`Cloud encryption verification failed (HTTP ${response.status}).`);

    const savedRevision = readCloudRevision(response.headers);
    if (previousRevision !== null && savedRevision !== null && savedRevision <= previousRevision) {
      throw new Error('Cloud encryption verification did not observe a newer record revision.');
    }

    const envelopeValue: unknown = await response.json();
    const envelope = isRecord(envelopeValue) ? envelopeValue : null;
    if (!envelope || !hasAesGcmV2Envelope(envelope.encryptedPayload)) {
      throw new Error('Cloud record is not stored in the authenticated AES-GCM format.');
    }
    const decrypted = await decryptCloudPayload(envelope.encryptedPayload, secret);
    if (!isCurrentSession()) return false;
    if (decrypted.legacy) throw new Error('Cloud record still uses legacy encryption.');
    let parsed: unknown;
    try {
      parsed = JSON.parse(decrypted.plaintext);
    } catch {
      throw new Error('The saved encrypted cloud record could not be parsed during verification.');
    }
    validate(parsed);
    return true;
  }

async function pullCloudState(
  options: SyncOptions | ((state: CloudStateRecord) => void) = {},
  reportResult?: (success: boolean) => void
): Promise<CloudStateRecord> {
  const handlers: SyncOptions = typeof options === 'function' ? { pullCloudAndRewriteLocal: options } : options;
  const {
    state,
    pullCloudAndRewriteLocal,
    showToast = (_msg: string, _type: string) => logSafeDiagnostic('info', 'cloud-sync'),
    logAppMessage = (_msg: string) => logSafeDiagnostic('info', 'cloud-sync')
  } = handlers;

  const currentSecret = handlers.secret || getActiveGatewaySecret();
  const isCurrentSession = handlers.isCurrentSession || (() => true);
  const pullBaseline = handlers.protectLocalEditsDuringPull && handlers.cloudAuthoritative !== true
    ? prepareCloudStateSnapshot(handlers.getState?.() || state)
    : null;
  let diagnosticHttpStatus: number | undefined;
  let diagnosticObservedRevision: number | undefined;
  const stalePullFallback = (): CloudStateRecord => {
    reportResult?.(false);
    return loadSavedState(toCloudStateRecord(state));
  };
  const notifySnapshotApplied = (): void => {
    try {
      handlers.onSnapshotApplied?.();
    } catch (error) {
      // Readiness observers must not turn an already committed cloud snapshot into a failed pull.
      logSafeDiagnostic('warn', 'cloud-sync', error);
    }
  };

  if (!currentSecret) {
    recordCloudSyncDiagnostic({ operation: 'pull', outcome: 'error', reason: 'missing-credentials' });
    handlers.onStatusChange?.('error');
    reportResult?.(false);
    showToast('Gateway Secret required to access cloud state.', 'error');
    return loadSavedState(toCloudStateRecord(state));
  }

  // The fast path is startup-only. Manual pulls and recovery flows continue to
  // fetch, decrypt, validate and apply the complete current cloud payload.
  if (
    handlers.skipUnchangedSnapshotOnStartup === true &&
    handlers.cloudAuthoritative === true &&
    handlers.replaceLocalState !== true &&
    cloudStateConflictSecret !== currentSecret
  ) {
    const cachedSnapshot = await readAcceptedCloudSnapshotCache(currentSecret);
    if (!isCurrentSession()) return stalePullFallback();
    if (cachedSnapshot) {
      const localStateAtProbeStart = handlers.getState?.() || state;
      const localSnapshotAtProbeStart = prepareCloudStateSnapshotForSync(localStateAtProbeStart);
      const localFingerprintAtProbeStart = await digestCloudSnapshot(localSnapshotAtProbeStart);
      if (!isCurrentSession()) return stalePullFallback();

      if (localFingerprintAtProbeStart && localFingerprintAtProbeStart === cachedSnapshot.fingerprint) {
        let metadataResponse: Response | null = null;
        try {
          metadataResponse = await fetchWithSnapshotProbeTimeout(apiUrl('/api/state'), {
            method: 'HEAD',
            headers: authHeaders(currentSecret),
            cache: 'no-store'
          });
        } catch (probeError) {
          // A failed/unsupported/slow probe falls back to the existing full GET.
          logSafeDiagnostic('warn', 'cloud-sync', probeError);
        }
        if (!isCurrentSession()) return stalePullFallback();

        const probedRevision = metadataResponse ? readCloudRevision(metadataResponse.headers) : null;
        if (metadataResponse?.status === 404 && cachedSnapshot.revision > 0) {
          // A persisted accepted snapshot proves this workspace was previously
          // populated. Preserve the missing-record conflict even when the normal
          // revision coordinator could not persist its last revision locally.
          cloudStateBaseSnapshots.set(currentSecret, localSnapshotAtProbeStart);
        }
        const unchangedRevision = metadataResponse !== null &&
          probedRevision !== null &&
          probedRevision === cachedSnapshot.revision &&
          ((metadataResponse.status === 200 && metadataResponse.ok) ||
            (metadataResponse.status === 404 && probedRevision === 0));

        if (metadataResponse !== null && probedRevision !== null && unchangedRevision) {
          const latestLocalState = handlers.getState?.() || localStateAtProbeStart;
          const latestLocalSnapshot = prepareCloudStateSnapshotForSync(latestLocalState);
          const latestLocalFingerprint = await digestCloudSnapshot(latestLocalSnapshot);
          if (!isCurrentSession()) return stalePullFallback();

          // Recheck local state after the network wait. A local edit while HEAD
          // was in flight must take the ordinary pull/reconciliation path.
          if (latestLocalFingerprint === cachedSnapshot.fingerprint) {
            revisionCoordinator.recordPulledRevision(probedRevision);
            cloudStateBaseSnapshots.set(currentSecret, latestLocalSnapshot);
            cloudStatePushFingerprints.set(currentSecret, cloudStateFingerprint(latestLocalSnapshot));
            recordCloudSyncDiagnostic({
              operation: 'pull',
              outcome: 'success',
              reason: 'confirmed',
              httpStatus: metadataResponse.status,
              observedRevision: probedRevision
            });
            handlers.onStatusChange?.('synced');
            notifySnapshotApplied();
            reportResult?.(true);
            return toCloudStateRecord(latestLocalState);
          }
        }
      }
    }
  }

  // Resolve the administrator workspace key while the encrypted portfolio
  // response is in flight. Keep the rejection handled until we know the response
  // actually contains ciphertext; a confirmed empty cloud baseline needs no key.
  let decryptionKeyPreparation: Promise<{ ok: true } | { ok: false; error: unknown }> | null = null;
  if (prepareCloudDecryptionKey) {
    try {
      decryptionKeyPreparation = Promise.resolve(prepareCloudDecryptionKey(currentSecret)).then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error })
      );
    } catch (error) {
      decryptionKeyPreparation = Promise.resolve({ ok: false as const, error });
    }
  }

  // showToast('Pulling portfolio from KV cloud...', 'info');

  try {
    const url = apiUrl('/api/state');
    if (!isCurrentSession()) return stalePullFallback();
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: authHeaders(currentSecret),
      cache: 'no-store'
    });
    if (!isCurrentSession()) return stalePullFallback();

    diagnosticHttpStatus = res.status;
    const pulledRevision = readCloudRevision(res.headers);
    diagnosticObservedRevision = pulledRevision ?? undefined;

    if (res.status === 404) {
      // A missing record is an empty baseline only when this device has never
      // accepted a populated snapshot/revision. Otherwise it may be a destructive
      // reset on another device; preserve local state and keep recovery blocked.
      const acceptedBase = cloudStateBaseSnapshots.get(currentSecret);
      const knownRevision = revisionCoordinator.getRevision?.() ?? 0;
      const previouslyPopulated = Boolean(
        (acceptedBase && Object.keys(acceptedBase).length > 0) ||
        (Number.isSafeInteger(knownRevision) && knownRevision > 0)
      );
      if (previouslyPopulated) {
        recordCloudSyncDiagnostic({
          operation: 'pull', outcome: 'conflict', reason: 'remote-record-missing',
          httpStatus: 404, expectedRevision: knownRevision, observedRevision: pulledRevision ?? undefined
        });
        cloudStateConflictSecret = currentSecret;
        const conflictMessage = translateText(
          'Cloud data changed on another device. Export this device’s backup, pull the latest shared state, reconcile your changes, then sync again.',
          getAppLanguage()
        );
        handlers.onStatusChange?.('conflict');
        showToast(conflictMessage, 'error');
        logAppMessage('[Cloud Conflict]: The shared cloud record is missing after a previously accepted revision. The local workspace was preserved.');
        reportResult?.(false);
        return loadSavedState(toCloudStateRecord(state));
      }

      recordCloudSyncDiagnostic({
        operation: 'pull', outcome: 'success', reason: 'confirmed', httpStatus: 404,
        expectedRevision: revisionCoordinator.getRevision?.() ?? 0,
        observedRevision: pulledRevision ?? undefined
      });
      if (cloudStateConflictSecret === currentSecret) cloudStateConflictSecret = null;
      cloudStateBaseSnapshots.set(currentSecret, {});
      handlers.onStatusChange?.('synced');
      cloudStatePushFingerprints.delete(currentSecret);
      // A confirmed empty cloud store is safe to use as the current base revision.
      if (pulledRevision !== null) {
        revisionCoordinator.recordPulledRevision(pulledRevision);
        void persistAcceptedCloudSnapshotCache(pulledRevision, {}, currentSecret, isCurrentSession).catch((error) => {
          logSafeDiagnostic('warn', 'cloud-sync', error);
        });
      }
      notifySnapshotApplied();
      reportResult?.(true);
      logAppMessage('[KV Cloud]: State not found (404). Accepted an empty cloud baseline and retained local storage.');
      return loadSavedState(toCloudStateRecord(state));
    }

    if (!res.ok) {
      const errorMessage = await responseError(res);
      if (!isCurrentSession()) return stalePullFallback();
      throw new Error(errorMessage);
    }

    const responseBody: unknown = await res.json();
    if (!isCurrentSession()) return stalePullFallback();
    const data = isRecord(responseBody) ? responseBody : null;
    if (!data) {
      throw new Error('Invalid state payload from KV.');
    }

    let parsedState: unknown;
    let requiresEncryptionUpgrade = false;
    if (typeof data.encryptedPayload === 'string') {
      try {
        if (decryptionKeyPreparation) {
          const prepared = await decryptionKeyPreparation;
          if (!prepared.ok) throw prepared.error;
        }
        const decrypted = await decryptCloudPayload(data.encryptedPayload, currentSecret);
        if (!isCurrentSession()) return stalePullFallback();
        requiresEncryptionUpgrade = decrypted.legacy;
        try {
          parsedState = JSON.parse(decrypted.plaintext);
        } catch (parseErr: unknown) {
          throw new Error(`Invalid JSON in decrypted state: ${errorMessage(parseErr)}`);
        }
      } catch (decryptErr: unknown) {
        console.error('[Sync]: Cloud payload authentication/decryption failed.');
        throw new Error(`Failed to decrypt cloud state: ${errorMessage(decryptErr, 'invalid ciphertext')}`);
      }
    } else {
      parsedState = data;
      requiresEncryptionUpgrade = true;
    }

    assertValidCloudPortfolioPayload(parsedState);
    // Keep the exact server snapshot separate from startup-only local defaults,
    // rollover processing and legacy-history extraction. Only this exact remote
    // projection can authorize a later metadata-only startup hit.
    const fetchedRemoteSnapshot = prepareCloudStateSnapshot(parsedState as CloudStateRecord);

    if ('marginBalance' in parsedState) {
      delete parsedState.marginBalance;
    }

    if (!parsedState.lastRolloverTimestamp) {
      parsedState.lastRolloverTimestamp = now();
    }

    // Migrate legacy history out of the main cloud snapshot. Prefer whichever
    // source has data; the dedicated record is written before the main snapshot
    // is compacted, so a failed history write cannot silently discard records.
    const localHistory = loadSavedHistory();
    const legacyCloudExecutions = normalizeFreedomTrades(parsedState.brokerExecutedTrades);
    const localExecutions = normalizeFreedomTrades(localHistory.brokerExecutedTrades);
    const localExecutionsById = new Map(localExecutions
      .filter((trade) => Boolean(trade.id))
      .map((trade) => [trade.id, trade]));
    // Legacy portfolio snapshots may predate fee allocation. Keep the cloud's
    // execution fields but restore locally calculated fee metadata by stable ID,
    // so opening Balance cannot migrate an older snapshot over allocated fees.
    const migratedExecutions = legacyCloudExecutions.map((trade) => {
      const local = localExecutionsById.get(trade.id);
      if (!local) return trade;
      const preserved = { ...trade };
      preserved.marginFeeAllocations = local.marginFeeAllocations ?? trade.marginFeeAllocations;
      preserved.openMarginFeeAllocations = local.openMarginFeeAllocations ?? trade.openMarginFeeAllocations;
      preserved.openMarginFee = local.openMarginFee ?? trade.openMarginFee;
      preserved.marginFee = local.marginFee ?? trade.marginFee;
      preserved.feesAndCommissions = local.feesAndCommissions ?? trade.feesAndCommissions;
      preserved.netProfit = local.netProfit ?? trade.netProfit;
      return preserved;
    });
    const embeddedLegacyHistory = {
      brokerExecutedTrades: migratedExecutions,
      cashflows: Array.isArray(parsedState.cashflows) ? parsedState.cashflows : []
    };
    const legacyHistory = {
      brokerExecutedTrades: migratedExecutions.length ? migratedExecutions : localHistory.brokerExecutedTrades,
      cashflows: localHistory.cashflows.length
        ? localHistory.cashflows
        : embeddedLegacyHistory.cashflows
    };
    const hasHistory = legacyHistory.brokerExecutedTrades.length > 0 || legacyHistory.cashflows.length > 0;
    const hasEmbeddedLegacyHistory =
      embeddedLegacyHistory.brokerExecutedTrades.length > 0 || embeddedLegacyHistory.cashflows.length > 0;
    let historyMigrationComplete = false;
    try { historyMigrationComplete = getLocalStorage()?.getItem(CLOSED_HISTORY_MIGRATION_KEY) === '1'; } catch { /* migrate safely when storage is unavailable */ }
    let historyMigrationDeferred = false;
    if (hasHistory && !historyMigrationComplete) {
      // The history endpoint already exposes authenticated revision-only HEAD.
      // Use it to avoid downloading multi-megabyte history merely to learn
      // whether a dedicated record exists. A 200 does not validate ciphertext,
      // so preserve the embedded legacy rows in later portfolio writes until
      // the Trades history owner actually reads/decrypts the dedicated record.
      let historyMetadata: Response | null = null;
      try {
        historyMetadata = await fetchWithTimeout(apiUrl('/api/history'), {
          method: 'HEAD',
          headers: authHeaders(currentSecret),
          cache: 'no-store'
        });
      } catch (metadataError) {
        // Older Worker deployments and transient failures retain the validated
        // full-GET fallback below.
        logSafeDiagnostic('warn', 'cloud-sync', metadataError);
      }
      if (!isCurrentSession()) return stalePullFallback();

      const historyRevision = historyMetadata ? readCloudRevision(historyMetadata.headers) : null;
      const dedicatedHistoryExists = historyMetadata?.status === 200 &&
        historyMetadata.ok && historyRevision !== null;
      const dedicatedHistoryMissing = historyMetadata?.status === 404 && historyRevision === 0;

      if (dedicatedHistoryExists) {
        if (hasEmbeddedLegacyHistory) {
          legacyHistoryPreservationPending = { secret: currentSecret, history: embeddedLegacyHistory };
          historyMigrationDeferred = true;
        }
      } else if (dedicatedHistoryMissing) {
        if (handlers.allowCloudWrites !== false) {
          const migrated = await pushCloudHistory(legacyHistory, currentSecret, historyRevision);
          if (!isCurrentSession()) return stalePullFallback();
          if (!migrated) {
            // An unconfirmed write must not authorize compaction of the only
            // remaining copy embedded in the portfolio record.
            legacyHistoryPreservationPending = { secret: currentSecret, history: embeddedLegacyHistory };
            historyMigrationDeferred = true;
          }
        } else {
          legacyHistoryPreservationPending = { secret: currentSecret, history: embeddedLegacyHistory };
          historyMigrationDeferred = true;
        }
      } else {
        // Missing/invalid metadata is not a trustworthy existence check. Retain
        // the original full read/decrypt/validate migration for compatibility.
        const historySnapshot = await pullCloudHistorySnapshot(currentSecret);
        if (!isCurrentSession()) return stalePullFallback();
        if (!historySnapshot.history &&
            (legacyHistory.brokerExecutedTrades.length || legacyHistory.cashflows.length)) {
          if (handlers.allowCloudWrites !== false) {
            const migrated = await pushCloudHistory(legacyHistory, currentSecret, historySnapshot.revision);
            if (!isCurrentSession()) return stalePullFallback();
            if (!migrated) {
              legacyHistoryPreservationPending = { secret: currentSecret, history: embeddedLegacyHistory };
              historyMigrationDeferred = true;
            }
          } else {
            legacyHistoryPreservationPending = { secret: currentSecret, history: embeddedLegacyHistory };
            historyMigrationDeferred = true;
          }
        } else if (historySnapshot.history) {
          // The payload was successfully decrypted and normalized, even when a
          // best-effort legacy-encryption rewrite remains pending.
          markClosedHistoryMigrationComplete(currentSecret);
        }
      }
    }
    delete parsedState.brokerExecutedTrades;
    delete parsedState.cashflows;
    const mergedLocalData = hasHistory && !historyMigrationDeferred;

    if (!isCurrentSession()) return stalePullFallback();
    const wasUpdated = processRollovers(parsedState);
    let stateToPersist = parsedState as CloudStateRecord;
    const remoteSnapshot = prepareCloudStateSnapshot(stateToPersist);
    let preservedLocalChanges = false;
    if (pullBaseline) {
      const latestLocalSnapshot = prepareCloudStateSnapshot(handlers.getState?.() || state);
      const reconciledSnapshot = reconcileCloudStateSnapshots(
        pullBaseline,
        latestLocalSnapshot,
        remoteSnapshot
      );
      if (!reconciledSnapshot) {
        recordCloudSyncDiagnostic({
          operation: 'pull', outcome: 'conflict', reason: 'overlapping-edits',
          httpStatus: 200, observedRevision: pulledRevision ?? undefined
        });
        // A local edit and a remote financial edit both landed after the
        // startup baseline. Keep the current device data and block writes until
        // the user resolves the cloud conflict; never silently replace either.
        cloudStateBaseSnapshots.set(currentSecret, remoteSnapshot);
        cloudStateConflictSecret = currentSecret;
        handlers.onStatusChange?.('conflict');
        logAppMessage('Cloud startup sync found overlapping local and remote portfolio edits. The local workspace was preserved; resolve the cloud conflict before syncing.');
        reportResult?.(false);
        return loadSavedState(toCloudStateRecord(state));
      }
      preservedLocalChanges = cloudStateFingerprint(reconciledSnapshot) !== cloudStateFingerprint(remoteSnapshot);
      stateToPersist = reconciledSnapshot;
    }
    // A supplied application callback owns the local commit (and journal
    // validation). Never persist the raw remote snapshot before it succeeds:
    // a rejected import must leave the current device's saved portfolio intact.
    if (typeof pullCloudAndRewriteLocal === 'function') {
      try {
        if (handlers.cloudAuthoritative === true) {
          await pullCloudAndRewriteLocal(
            stateToPersist,
            handlers.replaceLocalState === true,
            true,
            isCurrentSession
          );
        } else {
          // Preserve the established callback arity for manual/non-authoritative pulls.
          await pullCloudAndRewriteLocal(stateToPersist, handlers.replaceLocalState === true);
        }
      } catch (applicationError) {
        recordCloudSyncDiagnostic({
          operation: 'pull', outcome: 'conflict',
          reason: classifyCloudSyncFailure(applicationError) === 'transaction-history-conflict'
            ? 'transaction-history-conflict' : 'local-apply-rejected',
          httpStatus: 200, observedRevision: pulledRevision ?? undefined
        });
        cloudStateConflictSecret = currentSecret;
        throw applicationError;
      }
    } else if (!saveState(stateToPersist)) {
      throw new Error('Cloud state was downloaded but could not be saved to this device. Check browser storage availability and free space, then retry.');
    }
    if (!isCurrentSession()) return stalePullFallback();

    // Keep the merge base equal to what the server actually returned. If a
    // local edit was preserved, the follow-up push must compare against this
    // remote snapshot rather than pretending the server already has that edit.
    cloudStateBaseSnapshots.set(currentSecret, remoteSnapshot);
    recordCloudSyncDiagnostic({
      operation: 'pull', outcome: 'success', reason: 'confirmed',
      httpStatus: diagnosticHttpStatus, observedRevision: pulledRevision ?? undefined
    });
    // Clear a previous conflict only after the local store accepted the snapshot.
    if (cloudStateConflictSecret === currentSecret) cloudStateConflictSecret = null;

    cloudStatePushFingerprints.delete(currentSecret);
    // Only trust the cloud revision after decryption, validation and local
    // application/persistence. A failed pull must not authorize a later overwrite.
    if (pulledRevision !== null) {
      revisionCoordinator.recordPulledRevision(pulledRevision);
      // Keep the accepted-snapshot cache cold while legacy history is pending:
      // a revision-only history probe does not authenticate the history ciphertext.
      if (!requiresEncryptionUpgrade && !mergedLocalData && !historyMigrationDeferred) {
        void persistAcceptedCloudSnapshotCache(pulledRevision, fetchedRemoteSnapshot, currentSecret, isCurrentSession).catch((error) => {
          logSafeDiagnostic('warn', 'cloud-sync', error);
        });
      }
    }
    // The authoritative snapshot is now locally committed and revision-safe. Startup
    // can begin quote-only work while optional encryption maintenance continues.
    notifySnapshotApplied();

    if (handlers.allowCloudWrites !== false && requiresEncryptionUpgrade) {
      try {
        const saved = await pushCloudState(handlers.getState?.() || stateToPersist, {
          ...handlers,
          secret: currentSecret,
          // Encryption migration is not startup-cache eligible until the separate
          // authenticated read-back verification below has completed.
          persistAcceptedSnapshotCache: false,
          showToast: () => { }
        });
        if (!isCurrentSession()) return stalePullFallback();
        if (!saved) throw new Error('The encrypted cloud replacement was not confirmed.');

        const verified = await verifyEncryptedCloudRecord(
          '/api/state',
          currentSecret,
          isCurrentSession,
          pulledRevision,
          assertValidCloudPortfolioPayload
        );
        if (!isCurrentSession()) return stalePullFallback();
        if (!verified) throw new Error('The encrypted cloud replacement could not be verified.');
      } catch {
        if (!isCurrentSession()) return stalePullFallback();
        const notice = translateText(
          'Cloud encryption upgrade could not be verified. Your local portfolio is safe; retry cloud sync.',
          getAppLanguage()
        );
        showToast(notice, 'error');
        logAppMessage('[Cloud Security]: Encryption upgrade remains pending.');
      }
    } else if (handlers.allowCloudWrites !== false && (wasUpdated || mergedLocalData)) {
      pushCloudState(handlers.getState?.() || stateToPersist, {
        ...handlers,
        secret: currentSecret,
        showToast: () => { }
      }).catch((err) => {
        logSafeDiagnostic('warn', 'cloud-sync', err);
      });
    }

    if (preservedLocalChanges) handlers.onLocalChangesPreserved?.();

    handlers.onStatusChange?.(cloudStateConflictSecret === currentSecret ? 'conflict' : 'synced');
    reportResult?.(cloudStateConflictSecret !== currentSecret);
    return stateToPersist;
  } catch (err: unknown) {
    if (!isCurrentSession()) return stalePullFallback();
    const failureReason = classifyCloudSyncFailure(err, diagnosticHttpStatus);
    recordCloudSyncDiagnostic({
      operation: 'pull', outcome: failureReason === 'transaction-history-conflict' ? 'conflict' : 'error',
      reason: failureReason, httpStatus: diagnosticHttpStatus,
      observedRevision: diagnosticObservedRevision
    });
    handlers.onStatusChange?.(cloudStateConflictSecret === currentSecret ? 'conflict' : 'error');
    reportResult?.(false);
    logSafeDiagnostic('error', 'cloud-sync', err);
    showToast(translateText('Cloud sync failed', getAppLanguage()), 'error');
    logAppMessage('[KV Cloud Error]: Pull failed; local workspace was preserved.');
    return loadSavedState(toCloudStateRecord(state));
  }
}


/**
 * Fetch the newest encrypted snapshot after a 409 and make one conservative
 * three-way reconciliation attempt. This runs inside the current serialized
 * write, so it deliberately posts directly instead of re-enqueueing a write.
 */
async function tryAutoReconcileCloudConflict(
  conflictedState: CloudStateInput,
  secret: string,
  expectedRevision: number,
  handlers: SyncOptions
): Promise<boolean> {
  const applyReconciledState = handlers.applyAutoReconciledState;
  const base = cloudStateBaseSnapshots.get(secret);
  const isCurrentSession = handlers.isCurrentSession || (() => true);
  const fail = (
    reason: CloudSyncDiagnosticReason,
    httpStatus?: number,
    observedRevision?: number
  ): false => {
    recordCloudSyncDiagnostic({
      operation: 'reconcile', outcome: 'conflict', reason,
      httpStatus, expectedRevision, observedRevision
    });
    return false;
  };
  if (!applyReconciledState || !base) return fail('no-accepted-baseline');

  try {
    const response = await fetchWithTimeout(apiUrl('/api/state'), {
      method: 'GET',
      headers: authHeaders(secret),
      cache: 'no-store'
    });
    if (!isCurrentSession()) return false;

    const latestRevision = readCloudRevision(response.headers);
    // Classify an HTTP failure before requiring a revision header: error responses
    // commonly omit ETag, but their status is the most actionable diagnostic.
    if (response.status !== 404 && !response.ok) {
      return fail(classifyCloudSyncFailure(undefined, response.status), response.status, latestRevision ?? undefined);
    }
    // A previously populated workspace disappearing may represent an explicit
    // destructive reset. Never auto-adopt an empty snapshot over that base.
    if (response.status === 404 && Object.keys(base).length > 0) {
      return fail('remote-record-missing', 404, latestRevision ?? undefined);
    }
    if (!Number.isSafeInteger(latestRevision) || latestRevision === null || latestRevision <= expectedRevision) {
      return fail('latest-revision-unavailable', response.status, latestRevision ?? undefined);
    }

    let remoteState: CloudStateRecord;
    if (response.status === 404) {
      remoteState = {};
    } else {
      const body: unknown = await response.json();
      if (!isCurrentSession()) return false;
      if (!isRecord(body) || !hasAesGcmV2Envelope(body.encryptedPayload)) {
        return fail('invalid-payload', response.status, latestRevision);
      }
      const decrypted = await decryptCloudPayload(body.encryptedPayload, secret);
      if (!isCurrentSession()) return false;
      if (decrypted.legacy) return fail('legacy-history-requires-migration', response.status, latestRevision);
      const parsed: unknown = JSON.parse(decrypted.plaintext);
      assertValidCloudPortfolioPayload(parsed);
      const parsedState = parsed as CloudStateRecord;
      // Legacy embedded history still needs the normal migration path; do not
      // strip it during an automatic portfolio-only reconciliation.
      if (
        (Array.isArray(parsedState.brokerExecutedTrades) && parsedState.brokerExecutedTrades.length > 0) ||
        (Array.isArray(parsedState.cashflows) && parsedState.cashflows.length > 0)
      ) {
        return fail('legacy-history-requires-migration', response.status, latestRevision);
      }
      processRollovers(parsedState);
      remoteState = prepareCloudStateSnapshot(parsedState);
    }

    const remoteFingerprint = cloudStateFingerprint(remoteState);
    if (handlers.cloudAuthoritative === true) {
      // A 409 means the server has a newer accepted revision. Adopt that exact
      // validated snapshot instead of merging stale device financial state back.
      const applied = await applyReconciledState(remoteState, true);
      if (applied === false || !isCurrentSession()) {
        return fail('local-apply-rejected', response.status, latestRevision);
      }
      // Trust the new server revision only after the canonical local commit has
      // accepted the cloud snapshot and the authenticated session is still current.
      revisionCoordinator.recordPulledRevision(latestRevision);

      cloudStateBaseSnapshots.set(secret, remoteState);
      cloudStatePushFingerprints.set(secret, remoteFingerprint);
      refreshAcceptedCloudSnapshotCache(latestRevision, remoteState, secret, isCurrentSession);
      if (cloudStateConflictSecret === secret) cloudStateConflictSecret = null;
      recordCloudSyncDiagnostic({
        operation: 'reconcile', outcome: 'success', reason: 'auto-reconciled',
        expectedRevision, observedRevision: latestRevision
      });
      handlers.onStatusChange?.('synced');
      handlers.logAppMessage?.(
        '[Cloud Conflict]: The latest validated cloud snapshot replaced this device snapshot during automatic recovery.'
      );
      return true;
    }

    const latestLocal = handlers.getState?.() || conflictedState;
    const localState = prepareCloudStateSnapshot(latestLocal);
    const merged = reconcileCloudStateSnapshots(base, localState, remoteState);
    if (!merged) return fail('overlapping-edits', response.status, latestRevision);

    const mergedFingerprint = cloudStateFingerprint(merged);
    let encryptedMerged: string | null = null;
    let acceptedCacheRevision: number | null = latestRevision;
    if (mergedFingerprint !== remoteFingerprint) {
      const serialized = JSON.stringify(merged);
      const serializedBytes = new TextEncoder().encode(serialized).byteLength;
      if (serializedBytes > MAX_CLOUD_STATE_PLAINTEXT_BYTES) {
        return fail('invalid-payload', response.status, latestRevision);
      }
      encryptedMerged = await encryptCloudPayload(serialized, secret);
      if (!isCurrentSession()) return false;

      // Encryption is asynchronous. Refuse to apply the earlier candidate if
      // the user edited this device while the background merge was preparing.
      const localAfterEncryption = prepareCloudStateSnapshot(handlers.getState?.() || conflictedState);
      if (cloudStateFingerprint(localAfterEncryption) !== cloudStateFingerprint(localState)) {
        return fail('local-edits-changed-during-merge', response.status, latestRevision);
      }
    }

    // Advance the pull generation before importing state: store subscribers may
    // enqueue another save during import and must capture the refreshed revision.
    revisionCoordinator.recordPulledRevision(latestRevision);
    const applied = await applyReconciledState(merged);
    if (applied === false || !isCurrentSession()) {
      return fail('local-apply-rejected', response.status, latestRevision);
    }

    if (mergedFingerprint !== remoteFingerprint) {
      const retry = await pushCloudWrite(apiUrl('/api/state'), {
        method: 'POST',
        headers: authHeaders(secret, `"${latestRevision}"`),
        body: JSON.stringify({ encryptedPayload: encryptedMerged })
      }, isCurrentSession);
      if (!isCurrentSession()) return false;
      if (!retry.ok) return fail('conditional-retry-failed', retry.status, latestRevision);
      const responseRevision = readCloudRevision(retry.headers);
      const savedRevision = responseRevision ?? latestRevision + 1;
      revisionCoordinator.setRevision(savedRevision);
      // Persist only an explicit server revision for a newly written merged state.
      acceptedCacheRevision = responseRevision;
    }

    cloudStateBaseSnapshots.set(secret, merged);
    cloudStatePushFingerprints.set(secret, mergedFingerprint);
    if (acceptedCacheRevision !== null) {
      refreshAcceptedCloudSnapshotCache(acceptedCacheRevision, merged, secret, isCurrentSession);
    }
    if (cloudStateConflictSecret === secret) cloudStateConflictSecret = null;
    recordCloudSyncDiagnostic({
      operation: 'reconcile', outcome: 'success', reason: 'auto-reconciled',
      expectedRevision, observedRevision: latestRevision
    });
    handlers.onStatusChange?.('synced');
    (handlers.logAppMessage || ((_message: string) => logSafeDiagnostic('info', 'cloud-sync'))) (
      '[Cloud Conflict]: Non-conflicting changes were reconciled and synchronized in the background.'
    );
    return true;
  } catch (error) {
    recordCloudSyncDiagnostic({
      operation: 'reconcile', outcome: 'conflict',
      reason: classifyCloudSyncFailure(error), expectedRevision
    });
    // The original local snapshot remains available. Keep the conflict latch
    // set and let the existing recovery panel handle ambiguous or failed cases.
    return false;
  }
}

/**
 * Closed-history data uses its own encrypted Durable Object record so normal
 * portfolio sync never transfers the large historical arrays.
 */
const CLOSED_HISTORY_MIGRATION_KEY = 'closed_history_cloud_migrated_v1';

  const markClosedHistoryMigrationComplete = (secret: string): void => {
    try {
      const storage = getLocalStorage();
      if (!storage) return;
      storage.setItem(CLOSED_HISTORY_MIGRATION_KEY, '1');
      if (legacyHistoryPreservationPending?.secret === secret) {
        legacyHistoryPreservationPending = null;
      }
    } catch {
      // Keep the legacy embedded copy eligible for outgoing snapshots unless
      // the successful migration marker can be persisted on this device.
    }
  };

// History has an independent Durable Object revision from portfolio state. Share
// concurrent reads and serialize writes, coalescing structurally identical snapshots.
type CloudHistory = { brokerExecutedTrades: unknown[]; cashflows: unknown[] };
type CloudHistorySnapshot = { history: CloudHistory | null; serializedHistory?: string; revision: number; requiresEncryptionUpgrade?: boolean };
let lastSyncedHistoryFingerprint: string | undefined;
let cloudHistoryPushQueue: Promise<void> = Promise.resolve();
let cloudHistoryPulls = new Map<string, Promise<CloudHistorySnapshot>>();
const cloudHistorySnapshotCache = new Map<string, CloudHistorySnapshot>();

function rememberCloudHistorySnapshot(secret: string, snapshot: CloudHistorySnapshot): void {
  const current = cloudHistorySnapshotCache.get(secret);
  if (!current || snapshot.revision >= current.revision) cloudHistorySnapshotCache.set(secret, snapshot);
}

function enqueueCloudHistoryWrite(
  history: { brokerExecutedTrades?: unknown[]; cashflows?: unknown[] },
  secret: string,
  knownRevision: number | undefined,
  force: boolean,
  isCurrentSession: () => boolean = () => true,
  serializedHistory?: string
): Promise<boolean> {
  const operation = cloudHistoryPushQueue.then(() =>
    performPushCloudHistory(history, secret, knownRevision, force, isCurrentSession, serializedHistory)
  );
  cloudHistoryPushQueue = operation.then(() => undefined, () => undefined);
  return operation;
}

function pushCloudHistory(
  history: { brokerExecutedTrades?: unknown[]; cashflows?: unknown[] },
  secret = getActiveGatewaySecret(),
  knownRevision?: number,
  options: CloudHistoryPushOptions = {}
): Promise<boolean> {
  const normalizedHistory = {
    brokerExecutedTrades: Array.isArray(history.brokerExecutedTrades) ? history.brokerExecutedTrades : [],
    cashflows: Array.isArray(history.cashflows) ? history.cashflows : []
  };
  if (options.isCurrentSession && !options.isCurrentSession()) return Promise.resolve(false);
  const serializedHistory = secret ? JSON.stringify(normalizedHistory) : undefined;
  const cached = secret ? cloudHistorySnapshotCache.get(secret) : undefined;
  if (
    !options.force &&
    cached?.history &&
    !cached.requiresEncryptionUpgrade &&
    cached.serializedHistory === serializedHistory
  ) {
    return Promise.resolve(false);
  }
  const revision = Number.isSafeInteger(knownRevision) && (knownRevision as number) >= 0
    ? knownRevision
    : cached?.revision;
  return enqueueCloudHistoryWrite(
    normalizedHistory,
    secret,
    revision,
    options.force === true,
    options.isCurrentSession,
    serializedHistory
  );
}

/**
 * Persist an authoritative empty history record for a full portfolio reset.
 * The forced write bypasses the ordinary no-change fingerprint so a previous
 * empty snapshot cannot hide cloud history added by another device later.
 */
function clearCloudHistory(
  secret = getActiveGatewaySecret(),
  options: Pick<SyncOptions, 'isCurrentSession'> = {}
): Promise<boolean> {
  return enqueueCloudHistoryWrite({
    brokerExecutedTrades: [],
    cashflows: []
  }, secret, undefined, true, options.isCurrentSession);
}

async function performPushCloudHistory(
  history: { brokerExecutedTrades?: unknown[]; cashflows?: unknown[] },
  secret: string,
  knownRevision: number | undefined,
  force: boolean,
  isCurrentSession: () => boolean = () => true,
  serializedHistory?: string
): Promise<boolean> {
  const brokerExecutedTrades = Array.isArray(history.brokerExecutedTrades) ? history.brokerExecutedTrades : [];
  const cashflows = Array.isArray(history.cashflows) ? history.cashflows : [];
  if (!isCurrentSession() || !secret || (!force && !brokerExecutedTrades.length && !cashflows.length)) return false;
  const plaintext = serializedHistory ?? JSON.stringify({ brokerExecutedTrades, cashflows });
  const fingerprint = JSON.stringify([secret, plaintext]);
  // Compare serialized content, not object identity: stores often rebuild arrays
  // during render/recalculation even when no history record has actually changed.
  if (!force && fingerprint === lastSyncedHistoryFingerprint) return false;

  let revision = knownRevision;
  if (!Number.isSafeInteger(revision) || (revision as number) < 0) {
    const url = apiUrl('/api/history');
    const current = await fetchWithTimeout(url, { method: 'GET', headers: authHeaders(secret) });
    if (!isCurrentSession()) return false;
    revision = readCloudRevision(current.headers) ?? 0;
    if (!current.ok && current.status !== 404) throw new Error(`Closed history revision check failed (HTTP ${current.status}).`);
  }
  const encryptedPayload = await encryptCloudPayload(plaintext, secret);
  if (!isCurrentSession()) return false;
  const res = await pushCloudWrite(apiUrl('/api/history'), {
    method: 'POST',
    headers: authHeaders(secret, `"${revision}"`),
    body: JSON.stringify({ encryptedPayload })
  }, isCurrentSession);
  if (!isCurrentSession()) return false;
  if (!res.ok) throw new Error(`Closed history sync failed (HTTP ${res.status}).`);
  const savedRevision = readCloudRevision(res.headers) ?? (revision as number) + 1;
  rememberCloudHistorySnapshot(secret, {
    history: { brokerExecutedTrades, cashflows },
    serializedHistory: plaintext,
    revision: savedRevision
  });
  lastSyncedHistoryFingerprint = fingerprint;
  markClosedHistoryMigrationComplete(secret);
  return true;
}

async function pullCloudHistory(
  secret = getActiveGatewaySecret(),
  options: Pick<SyncOptions, 'isCurrentSession' | 'onEncryptionMigrationFailure'> = {}
): Promise<CloudHistory | null> {
  if (!secret) return null;
  const snapshot = await pullCloudHistorySnapshot(secret, options);
  if (snapshot.history) return snapshot.history;

  // If this 404 raced a legacy-history migration, wait for its queued write.
  // Return the saved snapshot from memory instead of re-reading or posting the
  // same local rows back to the record that was just created.
  await cloudHistoryPushQueue;
  const latest = cloudHistorySnapshotCache.get(secret);
  return latest && latest.revision > snapshot.revision ? latest.history : snapshot.history;
}

function pullCloudHistorySnapshot(
  secret: string,
  options: Pick<SyncOptions, 'isCurrentSession' | 'onEncryptionMigrationFailure'> = {}
): Promise<CloudHistorySnapshot> {
  const existing = cloudHistoryPulls.get(secret);
  if (existing) return existing;
  const isCurrentSession = options.isCurrentSession || (() => true);
  const request = (async () => {
    const cached = cloudHistorySnapshotCache.get(secret);
    if (cached && !cached.requiresEncryptionUpgrade) {
      // Revalidate only the encrypted record manifest. Unchanged history can be
      // reused from this authenticated session without downloading/decrypting
      // multi-megabyte ciphertext on every 60-second reconciliation.
      const metadata = await fetchWithTimeout(apiUrl('/api/history'), {
        method: 'HEAD',
        headers: authHeaders(secret),
        cache: 'no-store'
      });
      if (!isCurrentSession()) return cached;
      const metadataRevision = readCloudRevision(metadata.headers);
      if (!Number.isSafeInteger(metadataRevision) || (metadataRevision as number) < 0) {
        throw new Error('Closed history revision metadata is missing or invalid.');
      }
      if (metadata.status === 404) {
        if (cached.revision === metadataRevision && cached.history === null) return cached;
        throw new Error('Previously accepted Closed History is missing from the cloud record.');
      }
      if (!metadata.ok) {
        throw new Error(`Closed history revision check failed (HTTP ${metadata.status}).`);
      }
      if (cached.revision === metadataRevision) {
        if (cached.history) markClosedHistoryMigrationComplete(secret);
        return cached;
      }
    }

    const snapshot = await performPullCloudHistory(secret, isCurrentSession);
    if (!isCurrentSession()) return snapshot;
    if (snapshot.history && !snapshot.requiresEncryptionUpgrade) {
      markClosedHistoryMigrationComplete(secret);
    }

    if (snapshot.history && snapshot.requiresEncryptionUpgrade) {
      try {
        const saved = await enqueueCloudHistoryWrite(
          snapshot.history, secret, snapshot.revision, true, isCurrentSession, snapshot.serializedHistory
        );
        if (!isCurrentSession()) return snapshot;
        if (!saved) throw new Error('The encrypted Closed History replacement was not confirmed.');

        const verified = await performPullCloudHistory(secret, isCurrentSession, snapshot.serializedHistory);
        if (!isCurrentSession()) return snapshot;
        if (verified.requiresEncryptionUpgrade || !verified.history ||
            !snapshot.serializedHistory || verified.serializedHistory !== snapshot.serializedHistory) {
          throw new Error('The encrypted Closed History replacement could not be verified.');
        }
        rememberCloudHistorySnapshot(secret, verified);
        return verified;
      } catch (migrationError) {
        if (!isCurrentSession()) return snapshot;
        const error = migrationError instanceof Error ? migrationError : new Error('Unknown Closed History encryption migration error.');
        if (options.onEncryptionMigrationFailure) options.onEncryptionMigrationFailure(error);
        else logSafeDiagnostic('warn', 'closed-history', error);
        // Keep the successfully decrypted rows available. No migration marker is
        // written on failure, so a later open retries the migration.
        rememberCloudHistorySnapshot(secret, snapshot);
        return snapshot;
      }
    }

    rememberCloudHistorySnapshot(secret, snapshot);
    return snapshot;
  })();
  cloudHistoryPulls.set(secret, request);
  void request.finally(() => {
    if (cloudHistoryPulls.get(secret) === request) cloudHistoryPulls.delete(secret);
  }).catch(() => {
    // The caller handles the original rejection; don't create an unhandled cleanup rejection.
  });
  return request;
}

async function performPullCloudHistory(
  secret: string,
  isCurrentSession: () => boolean = () => true,
  expectedSerializedHistory?: string
): Promise<CloudHistorySnapshot> {
  const res = await fetchWithTimeout(apiUrl('/api/history'), {
    method: 'GET',
    headers: authHeaders(secret),
    cache: 'no-store'
  });
  if (!isCurrentSession()) return { history: null, revision: 0 };
  const revision = readCloudRevision(res.headers) ?? 0;
  if (res.status === 404) return { history: null, revision };
  if (!res.ok) throw new Error(`Closed history load failed (HTTP ${res.status}).`);
  const envelope = await res.json();
  if (!isCurrentSession()) return { history: null, revision };
  if (typeof envelope?.encryptedPayload !== 'string') throw new Error('Invalid closed history payload.');
  const decrypted = await decryptCloudPayload(envelope.encryptedPayload, secret);
  if (!isCurrentSession()) return { history: null, revision };
  const parsed = JSON.parse(decrypted.plaintext);
  const history = normalizeCloudHistoryPayload(parsed);
  const serializedHistory = expectedSerializedHistory !== undefined &&
      decrypted.plaintext === expectedSerializedHistory
    ? expectedSerializedHistory
    : JSON.stringify(history);
  return {
    history,
    serializedHistory,
    revision,
    requiresEncryptionUpgrade: decrypted.legacy
  };
}

function pushCloudState(state?: CloudStateInput, options: SyncOptions = {}): Promise<boolean> {
  return revisionCoordinator.enqueueWrite((expectedRevision) =>
    performPushCloudState(state, options, expectedRevision)
  );
}

async function performPushCloudState(
  state: CloudStateInput | undefined = undefined,
  options: SyncOptions = {},
  expectedRevision: number
): Promise<boolean> {
  const handlers: SyncOptions = typeof options === 'function' ? {} : options;
  const {
    getState,
    logAppMessage = (_msg: string) => logSafeDiagnostic('info', 'cloud-sync'),
    showToast = (_msg: string, _type: string) => logSafeDiagnostic('info', 'cloud-sync')
  } = handlers;
  const isCurrentSession = handlers.isCurrentSession || (() => true);
  if (!isCurrentSession()) return false;
  let diagnosticHttpStatus: number | undefined;

  const currentState = state || (typeof getState === 'function' ? getState() : {});
  const currentSecret = handlers.secret || getActiveGatewaySecret();

  if (!currentSecret) {
    recordCloudSyncDiagnostic({ operation: 'push', outcome: 'error', reason: 'missing-credentials' });
    showToast('Gateway Secret required to access cloud state.', 'error');
    return false;
  }
  if (cloudStateConflictSecret === currentSecret) {
    recordCloudSyncDiagnostic({ operation: 'push', outcome: 'conflict', reason: 'revision-conflict', expectedRevision });
    handlers.onStatusChange?.('conflict');
    return false;
  }

  try {
    // Closed history has its own record and is synchronized only by its data
    // owner when source history or calculated fee metadata actually changes.
    // Portfolio UI/state writes must never implicitly trigger history GET/POST pairs.
    const stateToEncrypt = prepareCloudStateSnapshotForSync(currentState);
    const stateFingerprint = cloudStateFingerprint(stateToEncrypt);
    if (cloudStatePushFingerprints.get(currentSecret) === stateFingerprint) {
      recordCloudSyncDiagnostic({
        operation: 'push', outcome: 'success', reason: 'confirmed', expectedRevision,
        observedRevision: revisionCoordinator.getRevision?.()
      });
      handlers.onStatusChange?.('synced');
      return true;
    }

    const serializedState = JSON.stringify(stateToEncrypt);
    const serializedBytes = new TextEncoder().encode(serializedState).byteLength;
    if (serializedBytes > MAX_CLOUD_STATE_PLAINTEXT_BYTES) {
      const largestFields = describeLargestCloudStateFields(stateToEncrypt);
      throw new Error(`Cloud state is still too large after compacting (${(serializedBytes / 1024 / 1024).toFixed(2)} MB; limit ${(MAX_CLOUD_STATE_PLAINTEXT_BYTES / 1024 / 1024).toFixed(0)} MB). Largest fields: ${largestFields}.`);
    }
    const ciphertext = await encryptCloudPayload(serializedState, currentSecret);
    if (!isCurrentSession()) return false;
    // Do not flash the sync indicator for unchanged snapshots or a latched conflict.
    handlers.onPushStart?.();
    const payload = { encryptedPayload: ciphertext };

    const url = new URL('/api/state', workerProxyUrl);
    const res = await pushCloudWrite(url.toString(), {
      method: 'POST',
      headers: authHeaders(currentSecret, `"${expectedRevision}"`),
      body: JSON.stringify(payload)
    }, isCurrentSession);
    if (!isCurrentSession()) return false;
    diagnosticHttpStatus = res.status;

    if (!res.ok) {
      if (res.status === 409) {
        // The Worker revision-recovery contract is HTTP 409. Other HTTP failures
        // retain the ordinary error status and use a fixed, redacted notification.
        recordCloudSyncDiagnostic({
          operation: 'push', outcome: 'conflict', reason: 'revision-conflict',
          httpStatus: 409, expectedRevision
        });
        cloudStateConflictSecret = currentSecret;
        const reconciled = await tryAutoReconcileCloudConflict(
          currentState,
          currentSecret,
          expectedRevision,
          handlers
        );
        if (reconciled) return true;

        // Report a visible conflict only after background recovery is declined
        // or fails, so successful auto-reconciliation does not flicker the UI.
        handlers.onStatusChange?.('conflict');
        const conflictMessage = translateText(
          'Cloud data changed on another device. Export this device’s backup, pull the latest shared state, reconcile your changes, then sync again.',
          getAppLanguage()
        );
        showToast(conflictMessage, 'error');
        logAppMessage('[Cloud Conflict]: Shared cloud state changed; local edits were preserved pending reconciliation.');
        return false;
      }
      throw new Error(await responseError(res));
    }

    const savedRevision = readCloudRevision(res.headers);
    if (savedRevision !== null) {
      revisionCoordinator.setRevision(savedRevision);
      if (handlers.persistAcceptedSnapshotCache !== false) {
        refreshAcceptedCloudSnapshotCache(savedRevision, stateToEncrypt, currentSecret, isCurrentSession);
      }
    }
    cloudStatePushFingerprints.set(currentSecret, stateFingerprint);
    cloudStateBaseSnapshots.set(currentSecret, stateToEncrypt);
    recordCloudSyncDiagnostic({
      operation: 'push', outcome: 'success', reason: 'confirmed',
      httpStatus: diagnosticHttpStatus, expectedRevision, observedRevision: savedRevision ?? undefined
    });

    handlers.onStatusChange?.('synced');
    return true;
  } catch (err: unknown) {
    if (!isCurrentSession()) return false;
    recordCloudSyncDiagnostic({
      operation: 'push', outcome: 'error',
      reason: classifyCloudSyncFailure(err, diagnosticHttpStatus),
      httpStatus: diagnosticHttpStatus, expectedRevision
    });
    logSafeDiagnostic('error', 'cloud-sync', err);
    handlers.onStatusChange?.(cloudStateConflictSecret === currentSecret ? 'conflict' : 'error');
    showToast(translateText('Cloud sync failed', getAppLanguage()), 'error');
    return false;
  }
}

async function syncCloudState(mode = 'push', options: SyncOptions = {}): Promise<boolean> {
  const handlers = options;
  if (mode === 'push') {
    const currentState = handlers.state || handlers.getState?.() || {};
    return pushCloudState(currentState, handlers);
  }
  if (mode === 'pull') {
    let succeeded = false;
    await pullCloudState(handlers, (success) => {
      succeeded = success;
    });
    return succeeded;
  }
  return false;
}
  const clearRequestCache = (): void => {
    cloudStateConflictSecret = null;
    cloudStatePushFingerprints.clear();
    cloudStateBaseSnapshots.clear();
    cloudHistoryPulls.clear();
    cloudHistorySnapshotCache.clear();
    legacyHistoryPreservationPending = null;
    lastSyncedHistoryFingerprint = undefined;
  };
  return {
    pullCloudState, pushCloudState, syncCloudState,
    pushCloudHistory, clearCloudHistory, pullCloudHistory,
    clearRequestCache
  };
}
