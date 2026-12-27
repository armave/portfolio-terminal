import { assertValidCloudPortfolioPayload } from '../cloudPayloadValidation';
import { hasAesGcmV2Envelope } from '../cloudWorkspaceConflictHelpers';
import { getCloudErrorMessage, isRecord, prepareCloudStateSnapshot } from '../cloudWorkspaceSyncHelpers';
import type { CloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { CloudStateSyncRuntimeDependencies, SyncOptions } from '../cloudWorkspaceSyncRuntime';
import type { CloudSyncTransport } from './transport';

export type DecryptionKeyPreparation = Promise<{ ok: true } | { ok: false; error: unknown }> | null;
export type CloudPayloadHydration =
  | { status: 'stale' }
  | { status: 'hydrated'; state: CloudStateRecord; fetchedRemoteSnapshot: CloudStateRecord; requiresEncryptionUpgrade: boolean };

export async function fetchCloudStateResponse(input: {
  handlers: SyncOptions;
  secret: string;
  isCurrentSession: () => boolean;
  prepareCloudDecryptionKey: CloudStateSyncRuntimeDependencies['prepareCloudDecryptionKey'];
  transport: Pick<CloudSyncTransport, 'fetchWithTimeout' | 'apiUrl' | 'authHeaders'>;
}): Promise<{ status: 'stale' } | { status: 'fetched'; response: Response; decryptionKeyPreparation: DecryptionKeyPreparation }> {
  const { handlers, secret, isCurrentSession, prepareCloudDecryptionKey, transport } = input;
  let decryptionKeyPreparation: DecryptionKeyPreparation = null;
  if (prepareCloudDecryptionKey) {
    try {
      decryptionKeyPreparation = Promise.resolve(prepareCloudDecryptionKey(secret)).then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error })
      );
    } catch (error) {
      decryptionKeyPreparation = Promise.resolve({ ok: false as const, error });
    }
  }
  if (!isCurrentSession()) return { status: 'stale' };
  const response = handlers.startupSnapshot?.stateUnchanged === true
    ? await transport.fetchWithTimeout(transport.apiUrl('/api/state'), {
      method: 'GET', headers: transport.authHeaders(secret), cache: 'no-store'
    })
    : handlers.startupSnapshot
      ? new Response(
        handlers.startupSnapshot.state === null
          ? JSON.stringify({ error: 'Portfolio state not found.' })
          : JSON.stringify(handlers.startupSnapshot.state),
        {
          status: handlers.startupSnapshot.state === null ? 404 : 200,
          headers: { ETag: '"' + handlers.startupSnapshot.stateRevision + '"' }
        }
      )
      : await transport.fetchWithTimeout(transport.apiUrl('/api/state'), {
        method: 'GET', headers: transport.authHeaders(secret), cache: 'no-store'
      });
  if (!isCurrentSession()) return { status: 'stale' };
  return { status: 'fetched', response, decryptionKeyPreparation };
}

/** Decrypt, validate and hydrate without committing anything to local storage. */
export async function hydrateCloudStatePayload(input: {
  responseBody: unknown;
  secret: string;
  decryptionKeyPreparation: DecryptionKeyPreparation;
  isCurrentSession: () => boolean;
  decryptCloudPayload: CloudStateSyncRuntimeDependencies['decryptCloudPayload'];
  now: () => number;
}): Promise<CloudPayloadHydration> {
  const { responseBody, secret, decryptionKeyPreparation, isCurrentSession, decryptCloudPayload, now } = input;
  const data = isRecord(responseBody) ? responseBody : null;
  if (!data) throw new Error('Invalid state payload from KV.');
  let parsedState: unknown;
  let requiresEncryptionUpgrade = false;
  if (typeof data.encryptedPayload === 'string') {
    try {
      if (decryptionKeyPreparation) {
        const prepared = await decryptionKeyPreparation;
        if (!prepared.ok) throw prepared.error;
      }
      const decrypted = await decryptCloudPayload(data.encryptedPayload, secret);
      if (!isCurrentSession()) return { status: 'stale' };
      requiresEncryptionUpgrade = decrypted.legacy;
      try {
        parsedState = JSON.parse(decrypted.plaintext);
      } catch (parseErr: unknown) {
        throw new Error('Invalid JSON in decrypted state: ' + getCloudErrorMessage(parseErr));
      }
    } catch (decryptErr: unknown) {
      console.error('[Sync]: Cloud payload authentication/decryption failed.');
      throw new Error('Failed to decrypt cloud state: ' + getCloudErrorMessage(decryptErr, 'invalid ciphertext'));
    }
  } else {
    parsedState = data;
    requiresEncryptionUpgrade = true;
  }
  assertValidCloudPortfolioPayload(parsedState);
  const state = parsedState as CloudStateRecord;
  // The accepted cache must describe the exact remote projection, before local defaults.
  const fetchedRemoteSnapshot = prepareCloudStateSnapshot(state);
  if ('marginBalance' in state) delete state.marginBalance;
  if (!state.lastRolloverTimestamp) state.lastRolloverTimestamp = now();
  return { status: 'hydrated', state, fetchedRemoteSnapshot, requiresEncryptionUpgrade };
}

/** Verify the encrypted replacement by reading it back from the authenticated endpoint. */
export async function verifyEncryptedCloudRecord(input: {
  path: '/api/state' | '/api/history';
  secret: string;
  isCurrentSession: () => boolean;
  previousRevision: number | null;
  transport: Pick<CloudSyncTransport, 'fetchWithTimeout' | 'apiUrl' | 'authHeaders'>;
  readCloudRevision: CloudStateSyncRuntimeDependencies['readCloudRevision'];
  decryptCloudPayload: CloudStateSyncRuntimeDependencies['decryptCloudPayload'];
  validate: (value: unknown) => void;
}): Promise<boolean> {
  const { path, secret, isCurrentSession, previousRevision, transport, readCloudRevision, decryptCloudPayload, validate } = input;
  const response = await transport.fetchWithTimeout(transport.apiUrl(path), {
    method: 'GET', headers: transport.authHeaders(secret), cache: 'no-store'
  });
  if (!isCurrentSession()) return false;
  if (!response.ok) throw new Error('Cloud encryption verification failed (HTTP ' + response.status + ').');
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
