import { normalizeCloudHistoryPayload } from './cloudPayloadValidation';
import { logSafeDiagnostic } from './safeDiagnostics';
import { isMarketHistoryArchiveEntryList, mergeMarketHistoryArchiveEntries, type MarketHistoryArchiveEntry } from './marketHistoryArchive';

type CloudHistory = { brokerExecutedTrades: unknown[]; cashflows: unknown[]; marketHistory?: MarketHistoryArchiveEntry[]; marketHistoryOnly?: boolean };
type CloudHistoryInput = { brokerExecutedTrades?: unknown[]; cashflows?: unknown[]; marketHistory?: readonly MarketHistoryArchiveEntry[]; marketHistoryOnly?: boolean };
type CloudHistorySnapshot = {
  history: CloudHistory | null;
  serializedHistory?: string;
  revision: number;
  requiresEncryptionUpgrade?: boolean;
};

export interface CloudHistoryPushOptions {
  isCurrentSession?: () => boolean;
  /** Re-check the latest encrypted-history revision and write even if this tab has pushed the same payload before. */
  force?: boolean;
}

export interface CloudHistoryPullOptions {
  isCurrentSession?: () => boolean;
  onEncryptionMigrationFailure?: (error: Error) => void;
}

export interface CloudHistorySyncRuntimeDependencies {
  apiUrl: (path: string) => string;
  authHeaders: (secret: string, ifMatch?: string) => Record<string, string>;
  getActiveGatewaySecret: () => string;
  encryptCloudPayload: (plaintext: string, sessionToken: string) => Promise<string>;
  decryptCloudPayload: (payload: string, sessionToken: string) => Promise<{ plaintext: string; legacy: boolean }>;
  readCloudRevision: (headers?: Headers | null) => number | null;
  fetchWithTimeout: typeof fetch;
  pushCloudWrite: (
    input: RequestInfo | URL,
    init: RequestInit,
    isCurrentSession: () => boolean
  ) => Promise<Response>;
  markClosedHistoryMigrationComplete: (secret: string) => void;
}

export function createCloudHistorySyncRuntime({
  apiUrl,
  authHeaders,
  getActiveGatewaySecret,
  encryptCloudPayload,
  decryptCloudPayload,
  readCloudRevision,
  fetchWithTimeout,
  pushCloudWrite,
  markClosedHistoryMigrationComplete
}: CloudHistorySyncRuntimeDependencies) {
  // History has an independent revision from portfolio state. Keep the queue,
  // accepted snapshot and in-flight pulls scoped to this runtime instance.
  let lastSyncedHistoryFingerprint: string | undefined;
  let cloudHistoryPushQueue: Promise<void> = Promise.resolve();
  const cloudHistoryPulls = new Map<string, Promise<CloudHistorySnapshot>>();
  const cloudHistorySnapshotCache = new Map<string, CloudHistorySnapshot>();

  function rememberCloudHistorySnapshot(secret: string, snapshot: CloudHistorySnapshot): void {
    const current = cloudHistorySnapshotCache.get(secret);
    if (!current || snapshot.revision >= current.revision) {
      cloudHistorySnapshotCache.set(secret, snapshot);
    }
  }

  function enqueueCloudHistoryWrite(
    history: CloudHistoryInput,
    secret: string,
    knownRevision: number | undefined,
    force: boolean,
    isCurrentSession: () => boolean,
    serializedHistory?: string,
    markMigrationComplete = true
  ): Promise<boolean> {
    const operation = cloudHistoryPushQueue.then(() =>
      performPushCloudHistory(history, secret, knownRevision, force, isCurrentSession, serializedHistory, markMigrationComplete)
    );
    cloudHistoryPushQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async function pushCloudHistory(
    history: CloudHistoryInput,
    secret = getActiveGatewaySecret(),
    knownRevision?: number,
    options: CloudHistoryPushOptions = {}
  ): Promise<boolean> {
    const isCurrentSession = options.isCurrentSession || (() => true);
    if (!secret || !isCurrentSession()) return false;
    let cached = cloudHistorySnapshotCache.get(secret);
    if (!cached && !isUsableRevision(knownRevision) && Array.isArray(history.marketHistory)) {
      await pullCloudHistorySnapshot(secret, { isCurrentSession });
      if (!isCurrentSession()) return false;
      cached = cloudHistorySnapshotCache.get(secret);
    }
    const marketHistory = Array.isArray(history.marketHistory)
      ? mergeMarketHistoryArchiveEntries(cached?.history?.marketHistory ?? [], history.marketHistory)
      : cached?.history?.marketHistory;
    const normalizedHistory: CloudHistory = {
      brokerExecutedTrades: Array.isArray(history.brokerExecutedTrades) ? history.brokerExecutedTrades : [],
      cashflows: Array.isArray(history.cashflows) ? history.cashflows : [],
      ...(marketHistory !== undefined ? { marketHistory } : {})
    };
    const serializedHistory = JSON.stringify(normalizedHistory);
    if (
      !options.force &&
      cached?.history &&
      !cached.requiresEncryptionUpgrade &&
      cached.serializedHistory === serializedHistory
    ) {
      return false;
    }
    const revision = isUsableRevision(knownRevision) ? knownRevision : cached?.revision;
    return enqueueCloudHistoryWrite(
      normalizedHistory,
      secret,
      revision,
      options.force === true,
      isCurrentSession,
      serializedHistory
    );
  }

  async function pushMarketHistoryArchive(
    entries: readonly MarketHistoryArchiveEntry[],
    secret = getActiveGatewaySecret(),
    options: CloudHistoryPushOptions = {}
  ): Promise<boolean> {
    const isCurrentSession = options.isCurrentSession || (() => true);
    if (!secret || !isCurrentSession()) return false;
    if (!isMarketHistoryArchiveEntryList(entries)) {
      throw new TypeError('Refusing to sync an invalid market history archive.');
    }
    const snapshot = await pullCloudHistorySnapshot(secret, { isCurrentSession });
    if (!isCurrentSession()) return false;
    // An archive-only record must not be mistaken for a completed Closed
    // History migration. The explicit marker survives later pulls until the
    // normal broker-history owner writes its arrays and clears that marker.
    const existing = snapshot.history ?? { brokerExecutedTrades: [], cashflows: [] };
    const archiveOnly = snapshot.history === null || snapshot.history.marketHistoryOnly === true;
    const merged = mergeMarketHistoryArchiveEntries(existing.marketHistory ?? [], entries);
    if (JSON.stringify(existing.marketHistory ?? []) === JSON.stringify(merged)) return false;
    return enqueueCloudHistoryWrite(
      {
        ...existing,
        marketHistory: merged,
        ...(archiveOnly ? { marketHistoryOnly: true } : {})
      },
      secret,
      snapshot.revision,
      true,
      isCurrentSession,
      undefined,
      !archiveOnly
    );
  }

  async function pullMarketHistoryArchive(
    secret = getActiveGatewaySecret(),
    options: CloudHistoryPullOptions = {}
  ): Promise<MarketHistoryArchiveEntry[]> {
    if (!secret) return [];
    const snapshot = await pullCloudHistorySnapshot(secret, options);
    if (options.isCurrentSession && !options.isCurrentSession()) return [];
    return snapshot.history?.marketHistory ?? [];
  }

  async function clearCloudHistory(
    secret = getActiveGatewaySecret(),
    options: Pick<CloudHistoryPullOptions, 'isCurrentSession'> = {}
  ): Promise<boolean> {
    const isCurrentSession = options.isCurrentSession || (() => true);
    if (!secret || !isCurrentSession()) return false;
    // Wait for prior writes before taking the revision snapshot. Recheck the
    // queue after the read because a legacy encryption migration may enqueue
    // its own write while the snapshot is being prepared.
    let snapshot: CloudHistorySnapshot;
    while (true) {
      const precedingWrites = cloudHistoryPushQueue;
      await precedingWrites;
      if (!isCurrentSession()) return false;
      snapshot = await pullCloudHistorySnapshot(secret, { isCurrentSession });
      if (!isCurrentSession()) return false;
      if (cloudHistoryPushQueue === precedingWrites) break;
    }
    // Clearing broker history must not erase the separate archived market
    // series. The validated snapshot and following write now share one
    // serialized revision boundary with every other history writer.
    return enqueueCloudHistoryWrite(
      {
        brokerExecutedTrades: [],
        cashflows: [],
        ...(snapshot.history?.marketHistory !== undefined
          ? { marketHistory: snapshot.history.marketHistory }
          : {})
      },
      secret,
      snapshot.revision,
      true,
      isCurrentSession
    );
  }

  async function performPushCloudHistory(
    history: CloudHistoryInput,
    secret: string,
    knownRevision: number | undefined,
    force: boolean,
    isCurrentSession: () => boolean,
    serializedHistory?: string,
    markMigrationComplete = true
  ): Promise<boolean> {
    const brokerExecutedTrades = Array.isArray(history.brokerExecutedTrades) ? history.brokerExecutedTrades : [];
    const cashflows = Array.isArray(history.cashflows) ? history.cashflows : [];
    const marketHistory = Array.isArray(history.marketHistory) ? [...history.marketHistory] : undefined;
    if (!isCurrentSession() || !secret || (!force && !brokerExecutedTrades.length && !cashflows.length && !marketHistory?.length)) return false;
    const normalizedHistory: CloudHistory = {
      brokerExecutedTrades,
      cashflows,
      ...(marketHistory !== undefined ? { marketHistory } : {}),
      ...(history.marketHistoryOnly === true ? { marketHistoryOnly: true } : {})
    };
    const plaintext = serializedHistory ?? JSON.stringify(normalizedHistory);
    const fingerprint = JSON.stringify([secret, plaintext]);
    // Compare serialized content, not object identity: callers often rebuild rows
    // during reconciliation even when the accepted cloud history did not change.
    if (!force && fingerprint === lastSyncedHistoryFingerprint) return false;

    let revision = knownRevision;
    if (!isUsableRevision(revision)) {
      const current = await fetchWithTimeout(apiUrl('/api/history'), {
        method: 'GET',
        headers: authHeaders(secret)
      });
      if (!isCurrentSession()) return false;
      revision = readCloudRevision(current.headers) ?? 0;
      if (!current.ok && current.status !== 404) {
        throw new Error('Closed history revision check failed (HTTP ' + current.status + ').');
      }
    }
    if (!isUsableRevision(revision)) return false;

    const encryptedPayload = await encryptCloudPayload(plaintext, secret);
    if (!isCurrentSession()) return false;
    const response = await pushCloudWrite(apiUrl('/api/history'), {
      method: 'POST',
      headers: authHeaders(secret, '"' + revision + '"'),
      body: JSON.stringify({ encryptedPayload })
    }, isCurrentSession);
    if (!isCurrentSession()) return false;
    if (!response.ok) throw new Error('Closed history sync failed (HTTP ' + response.status + ').');

    const savedRevision = readCloudRevision(response.headers) ?? revision + 1;
    rememberCloudHistorySnapshot(secret, {
      history: normalizedHistory,
      serializedHistory: plaintext,
      revision: savedRevision
    });
    lastSyncedHistoryFingerprint = fingerprint;
    if (markMigrationComplete && normalizedHistory.marketHistoryOnly !== true) {
      markClosedHistoryMigrationComplete(secret);
    }
    return true;
  }

  async function pullCloudHistory(
    secret = getActiveGatewaySecret(),
    options: CloudHistoryPullOptions = {}
  ): Promise<CloudHistory | null> {
    if (!secret) return null;
    const snapshot = await pullCloudHistorySnapshot(secret, options);
    if (snapshot.history) return snapshot.history;

    // A 404 may race a queued legacy migration. Prefer its accepted write rather
    // than reading or posting the same local rows again.
    await cloudHistoryPushQueue;
    const latest = cloudHistorySnapshotCache.get(secret);
    return latest && latest.revision > snapshot.revision ? latest.history : snapshot.history;
  }

  function pullCloudHistorySnapshot(
    secret: string,
    options: CloudHistoryPullOptions = {}
  ): Promise<CloudHistorySnapshot> {
    const existing = cloudHistoryPulls.get(secret);
    if (existing) return existing;
    const isCurrentSession = options.isCurrentSession || (() => true);
    const request = (async () => {
      const cached = cloudHistorySnapshotCache.get(secret);
      if (cached && !cached.requiresEncryptionUpgrade) {
        // Revalidate only the encrypted record manifest. Unchanged history can be
        // reused within this authenticated runtime without downloading ciphertext.
        const metadata = await fetchWithTimeout(apiUrl('/api/history'), {
          method: 'HEAD',
          headers: authHeaders(secret),
          cache: 'no-store'
        });
        if (!isCurrentSession()) return cached;
        const metadataRevision = readCloudRevision(metadata.headers);
        if (!isUsableRevision(metadataRevision)) {
          throw new Error('Closed history revision metadata is missing or invalid.');
        }
        if (metadata.status === 404) {
          if (cached.revision === metadataRevision && cached.history === null) return cached;
          throw new Error('Previously accepted Closed History is missing from the cloud record.');
        }
        if (!metadata.ok) {
          throw new Error('Closed history revision check failed (HTTP ' + metadata.status + ').');
        }
        if (cached.revision === metadataRevision) {
          if (cached.history && cached.history.marketHistoryOnly !== true) markClosedHistoryMigrationComplete(secret);
          return cached;
        }
      }

      const snapshot = await performPullCloudHistory(secret, isCurrentSession);
      if (!isCurrentSession()) return snapshot;
      if (snapshot.history && !snapshot.requiresEncryptionUpgrade && snapshot.history.marketHistoryOnly !== true) {
        markClosedHistoryMigrationComplete(secret);
      }

      if (snapshot.history && snapshot.requiresEncryptionUpgrade) {
        try {
          const saved = await enqueueCloudHistoryWrite(
            snapshot.history,
            secret,
            snapshot.revision,
            true,
            isCurrentSession,
            snapshot.serializedHistory,
            snapshot.history.marketHistoryOnly !== true
          );
          if (!isCurrentSession()) return snapshot;
          if (!saved) throw new Error('The encrypted Closed History replacement was not confirmed.');

          const verified = await performPullCloudHistory(secret, isCurrentSession, snapshot.serializedHistory);
          if (!isCurrentSession()) return snapshot;
          if (
            verified.requiresEncryptionUpgrade ||
            !verified.history ||
            !snapshot.serializedHistory ||
            verified.serializedHistory !== snapshot.serializedHistory
          ) {
            throw new Error('The encrypted Closed History replacement could not be verified.');
          }
          rememberCloudHistorySnapshot(secret, verified);
          return verified;
        } catch (migrationError) {
          if (!isCurrentSession()) return snapshot;
          const error = migrationError instanceof Error
            ? migrationError
            : new Error('Unknown Closed History encryption migration error.');
          if (options.onEncryptionMigrationFailure) options.onEncryptionMigrationFailure(error);
          else logSafeDiagnostic('warn', 'closed-history', error);
          // Retain successfully decrypted rows, but do not mark migration complete.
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
      // The original caller handles the rejection; cleanup must not add an unhandled rejection.
    });
    return request;
  }

  async function performPullCloudHistory(
    secret: string,
    isCurrentSession: () => boolean,
    expectedSerializedHistory?: string
  ): Promise<CloudHistorySnapshot> {
    const response = await fetchWithTimeout(apiUrl('/api/history'), {
      method: 'GET',
      headers: authHeaders(secret),
      cache: 'no-store'
    });
    if (!isCurrentSession()) return { history: null, revision: 0 };
    const revision = readCloudRevision(response.headers) ?? 0;
    if (response.status === 404) return { history: null, revision };
    if (!response.ok) throw new Error('Closed history load failed (HTTP ' + response.status + ').');

    const envelope: unknown = await response.json();
    if (!isCurrentSession()) return { history: null, revision };
    if (!isRecord(envelope) || typeof envelope.encryptedPayload !== 'string') {
      throw new Error('Invalid closed history payload.');
    }
    const decrypted = await decryptCloudPayload(envelope.encryptedPayload, secret);
    if (!isCurrentSession()) return { history: null, revision };
    const parsed: unknown = JSON.parse(decrypted.plaintext);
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

  function clearRequestCache(): void {
    cloudHistoryPulls.clear();
    cloudHistorySnapshotCache.clear();
    lastSyncedHistoryFingerprint = undefined;
  }

  return {
    pushCloudHistory,
    pushMarketHistoryArchive,
    pullMarketHistoryArchive,
    clearCloudHistory,
    pullCloudHistory,
    pullCloudHistorySnapshotForMigration: pullCloudHistorySnapshot,
    clearRequestCache
  };
}

function isUsableRevision(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

