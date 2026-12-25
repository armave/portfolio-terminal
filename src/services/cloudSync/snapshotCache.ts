import { logSafeDiagnostic } from '../safeDiagnostics';
import {
  cloudStateFingerprint,
  isCloudRevisionNewer,
  isValidCloudRevision
} from '../cloudWorkspaceConflictHelpers';
import { isRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudStateSyncRuntimeDependencies } from '../cloudWorkspaceSyncRuntime';
import type { CloudSyncTransport } from './transport';

interface AcceptedCloudSnapshotCacheRecord {
  version: 1;
  revision: number;
  fingerprint: string;
  credentialFingerprint: string;
}

export interface CloudSnapshotCache {
  digestCanonicalValue: (canonicalValue: string) => Promise<string | null>;
  digestCloudSnapshot: (snapshot: CloudStateRecord) => Promise<string | null>;
  readAcceptedCloudSnapshotCache: (secret: string) => Promise<AcceptedCloudSnapshotCacheRecord | null>;
  persistAcceptedCloudSnapshotCache: (
    revision: number,
    snapshot: CloudStateRecord,
    secret: string,
    isCurrentSession: () => boolean
  ) => Promise<void>;
  refreshAcceptedCloudSnapshotCache: (
    revision: number,
    snapshot: CloudStateRecord,
    secret: string,
    isCurrentSession: () => boolean
  ) => void;
}

/** Stores only scoped, credential-fingerprinted metadata for previously accepted snapshots. */
export function createCloudSnapshotCache(
  dependencies: CloudStateSyncRuntimeDependencies,
  transport: CloudSyncTransport
): CloudSnapshotCache {
  const getCloudSnapshotCacheStorageKey = (): string | null => {
    if (!dependencies.getSnapshotCacheScope) return null;
    try {
      const scope = dependencies.getSnapshotCacheScope().trim();
      return scope ? `portfolio_cloud_snapshot_cache_v1::${encodeURIComponent(scope)}` : null;
    } catch {
      return null;
    }
  };
  const digestCanonicalValue = async (canonicalValue: string): Promise<string | null> => {
    try {
      if (dependencies.digestCloudSnapshot) return await dependencies.digestCloudSnapshot(canonicalValue);
      const subtle = globalThis.crypto?.subtle;
      if (!subtle) return null;
      const bytes = new TextEncoder().encode(canonicalValue);
      const digest = await subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('');
    } catch {
      // This cache is an optimization only; failure must fall back to authenticated GET.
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
      const raw = transport.getLocalStorage()?.getItem(key);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) ||
          parsed.version !== 1 ||
          !isValidCloudRevision(parsed.revision) ||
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
    if (!key || !isValidCloudRevision(revision)) return;
    const [fingerprint, credentialFingerprint] = await Promise.all([
      digestCloudSnapshot(snapshot),
      digestCanonicalValue(secret)
    ]);
    if (!fingerprint || !credentialFingerprint || !isCurrentSession()) return;
    try {
      const storage = transport.getLocalStorage();
      const existingRaw = storage?.getItem(key);
      if (existingRaw) {
        try {
          const existing: unknown = JSON.parse(existingRaw);
          if (isRecord(existing) &&
              existing.version === 1 &&
              existing.credentialFingerprint === credentialFingerprint &&
              isCloudRevisionNewer(existing.revision, revision)) {
            // An older async digest must never replace a newer accepted revision.
            return;
          }
        } catch {
          // Replace malformed optional metadata with a verified accepted record.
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

  return {
    digestCanonicalValue,
    digestCloudSnapshot,
    readAcceptedCloudSnapshotCache,
    persistAcceptedCloudSnapshotCache,
    refreshAcceptedCloudSnapshotCache
  };
}
