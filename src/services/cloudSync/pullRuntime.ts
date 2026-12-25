import { logSafeDiagnostic } from '../safeDiagnostics';
import { getAppLanguage, translateText } from '../i18n';
import { assertValidCloudPortfolioPayload } from '../cloudPayloadValidation';
import {
  areCloudStatePayloadsEqual,
  buildCloudSyncFailureDiagnostic,
  buildCloudSyncStatus,
  classifyCloudSyncFailure,
  cloudStateFingerprint,
  hasAesGcmV2Envelope,
  isCloudRevisionUnchanged,
  resolveCloudWorkspaceConflict
} from '../cloudWorkspaceConflictHelpers';
import { getCloudErrorMessage as cloudErrorMessage, isRecord, prepareCloudStateSnapshot, toCloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import { recordCloudSyncDiagnostic } from '../cloudSyncDiagnostics';
import type { CloudStateRecord } from '../cloudWorkspaceSyncHelpers';
import type { SyncOptions } from '../cloudWorkspaceSyncRuntime';
import type { CloudPullRuntimeContext } from './types';
import { CLOSED_HISTORY_MIGRATION_KEY } from './sharedState';

export function createCloudPullRuntime(context: CloudPullRuntimeContext) {
  const {
    dependencies,
    transport,
    snapshotCache,
    sharedState,
    historyRuntime,
    pushCloudState,
    prepareCloudStateSnapshotForSync,
    markClosedHistoryMigrationComplete
  } = context;
  const {
    getActiveGatewaySecret,
    decryptCloudPayload,
    prepareCloudDecryptionKey,
    readCloudRevision,
    revisionCoordinator,
    processRollovers,
    loadSavedState,
    loadSavedHistory,
    saveState,
    normalizeFreedomTrades
  } = dependencies;
  const {
    fetchWithTimeout,
    fetchWithSnapshotProbeTimeout,
    apiUrl,
    authHeaders,
    responseError,
    now,
    getLocalStorage
  } = transport;
  const {
    digestCloudSnapshot,
    readAcceptedCloudSnapshotCache,
    persistAcceptedCloudSnapshotCache
  } = snapshotCache;
  const { pushCloudHistory } = historyRuntime;
  const cloudHistoryRuntime = historyRuntime;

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
    (!handlers.startupSnapshot || handlers.startupSnapshot.stateUnchanged === true) &&
    handlers.skipUnchangedSnapshotOnStartup === true &&
    handlers.cloudAuthoritative === true &&
    handlers.replaceLocalState !== true &&
    sharedState.cloudStateConflictSecret !== currentSecret
  ) {
    const cachedSnapshot = await readAcceptedCloudSnapshotCache(currentSecret);
    if (!isCurrentSession()) return stalePullFallback();
    if (cachedSnapshot) {
      const localStateAtProbeStart = handlers.getState?.() || state;
      const localSnapshotAtProbeStart = prepareCloudStateSnapshotForSync(localStateAtProbeStart);
      const localFingerprintAtProbeStart = await digestCloudSnapshot(localSnapshotAtProbeStart);
      if (!isCurrentSession()) return stalePullFallback();

      if (localFingerprintAtProbeStart && localFingerprintAtProbeStart === cachedSnapshot.fingerprint) {
        let metadataResponse: Response | null = handlers.startupSnapshot?.stateUnchanged === true
          ? new Response(null, {
            status: handlers.startupSnapshot.statePresent === true ? 200 : 404,
            headers: { ETag: `"${handlers.startupSnapshot.stateRevision}"` }
          })
          : null;
        if (!metadataResponse) {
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
        }
        if (!isCurrentSession()) return stalePullFallback();

        const probedRevision = metadataResponse ? readCloudRevision(metadataResponse.headers) : null;
        if (metadataResponse?.status === 404 && cachedSnapshot.revision > 0) {
          // A persisted accepted snapshot proves this workspace was previously
          // populated. Preserve the missing-record conflict even when the normal
          // revision coordinator could not persist its last revision locally.
          sharedState.cloudStateBaseSnapshots.set(currentSecret, localSnapshotAtProbeStart);
        }
        const unchangedRevision = metadataResponse !== null &&
          isCloudRevisionUnchanged(probedRevision, cachedSnapshot.revision) &&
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
            sharedState.cloudStateBaseSnapshots.set(currentSecret, latestLocalSnapshot);
            sharedState.cloudStatePushFingerprints.set(currentSecret, cloudStateFingerprint(latestLocalSnapshot));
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
    if (!isCurrentSession()) return stalePullFallback();
    const res = handlers.startupSnapshot?.stateUnchanged === true
      ? await fetchWithTimeout(apiUrl('/api/state'), {
        method: 'GET',
        headers: authHeaders(currentSecret),
        cache: 'no-store'
      })
      : handlers.startupSnapshot
        ? new Response(
          handlers.startupSnapshot.state === null
            ? JSON.stringify({ error: 'Portfolio state not found.' })
            : JSON.stringify(handlers.startupSnapshot.state),
          {
            status: handlers.startupSnapshot.state === null ? 404 : 200,
            headers: { ETag: `"${handlers.startupSnapshot.stateRevision}"` }
          }
        )
        : await fetchWithTimeout(apiUrl('/api/state'), {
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
      const acceptedBase = sharedState.cloudStateBaseSnapshots.get(currentSecret);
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
        sharedState.cloudStateConflictSecret = currentSecret;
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
      if (sharedState.cloudStateConflictSecret === currentSecret) sharedState.cloudStateConflictSecret = null;
      sharedState.cloudStateBaseSnapshots.set(currentSecret, {});
      handlers.onStatusChange?.('synced');
      sharedState.cloudStatePushFingerprints.delete(currentSecret);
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
      const responseErrorMessage = await responseError(res);
      if (!isCurrentSession()) return stalePullFallback();
      throw new Error(responseErrorMessage);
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
          throw new Error(`Invalid JSON in decrypted state: ${cloudErrorMessage(parseErr)}`);
        }
      } catch (decryptErr: unknown) {
        console.error('[Sync]: Cloud payload authentication/decryption failed.');
        throw new Error(`Failed to decrypt cloud state: ${cloudErrorMessage(decryptErr, 'invalid ciphertext')}`);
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
          sharedState.legacyHistoryPreservationPending = { secret: currentSecret, history: embeddedLegacyHistory };
          historyMigrationDeferred = true;
        }
      } else if (dedicatedHistoryMissing) {
        if (handlers.allowCloudWrites !== false) {
          const migrated = await pushCloudHistory(legacyHistory, currentSecret, historyRevision);
          if (!isCurrentSession()) return stalePullFallback();
          if (!migrated) {
            // An unconfirmed write must not authorize compaction of the only
            // remaining copy embedded in the portfolio record.
            sharedState.legacyHistoryPreservationPending = { secret: currentSecret, history: embeddedLegacyHistory };
            historyMigrationDeferred = true;
          }
        } else {
          sharedState.legacyHistoryPreservationPending = { secret: currentSecret, history: embeddedLegacyHistory };
          historyMigrationDeferred = true;
        }
      } else {
        // Missing/invalid metadata is not a trustworthy existence check. Retain
        // the original full read/decrypt/validate migration for compatibility.
        const historySnapshot = await cloudHistoryRuntime.pullCloudHistorySnapshotForMigration(currentSecret);
        if (!isCurrentSession()) return stalePullFallback();
        if (!historySnapshot.history &&
            (legacyHistory.brokerExecutedTrades.length || legacyHistory.cashflows.length)) {
          if (handlers.allowCloudWrites !== false) {
            const migrated = await pushCloudHistory(legacyHistory, currentSecret, historySnapshot.revision);
            if (!isCurrentSession()) return stalePullFallback();
            if (!migrated) {
              sharedState.legacyHistoryPreservationPending = { secret: currentSecret, history: embeddedLegacyHistory };
              historyMigrationDeferred = true;
            }
          } else {
            sharedState.legacyHistoryPreservationPending = { secret: currentSecret, history: embeddedLegacyHistory };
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
      const reconciledSnapshot = resolveCloudWorkspaceConflict(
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
        sharedState.cloudStateBaseSnapshots.set(currentSecret, remoteSnapshot);
        sharedState.cloudStateConflictSecret = currentSecret;
        handlers.onStatusChange?.('conflict');
        logAppMessage('Cloud startup sync found overlapping local and remote portfolio edits. The local workspace was preserved; resolve the cloud conflict before syncing.');
        reportResult?.(false);
        return loadSavedState(toCloudStateRecord(state));
      }
      preservedLocalChanges = !areCloudStatePayloadsEqual(reconciledSnapshot, remoteSnapshot);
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
        sharedState.cloudStateConflictSecret = currentSecret;
        throw applicationError;
      }
    } else if (!saveState(stateToPersist)) {
      throw new Error('Cloud state was downloaded but could not be saved to this device. Check browser storage availability and free space, then retry.');
    }
    if (!isCurrentSession()) return stalePullFallback();

    // Keep the merge base equal to what the server actually returned. If a
    // local edit was preserved, the follow-up push must compare against this
    // remote snapshot rather than pretending the server already has that edit.
    sharedState.cloudStateBaseSnapshots.set(currentSecret, remoteSnapshot);
    recordCloudSyncDiagnostic({
      operation: 'pull', outcome: 'success', reason: 'confirmed',
      httpStatus: diagnosticHttpStatus, observedRevision: pulledRevision ?? undefined
    });
    // Clear a previous conflict only after the local store accepted the snapshot.
    if (sharedState.cloudStateConflictSecret === currentSecret) sharedState.cloudStateConflictSecret = null;

    sharedState.cloudStatePushFingerprints.delete(currentSecret);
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

    handlers.onStatusChange?.(buildCloudSyncStatus(sharedState.cloudStateConflictSecret === currentSecret, false));
    reportResult?.(sharedState.cloudStateConflictSecret !== currentSecret);
    return stateToPersist;
  } catch (err: unknown) {
    if (!isCurrentSession()) return stalePullFallback();
    recordCloudSyncDiagnostic(buildCloudSyncFailureDiagnostic({
      operation: 'pull',
      error: err,
      httpStatus: diagnosticHttpStatus,
      observedRevision: diagnosticObservedRevision
    }));
    handlers.onStatusChange?.(buildCloudSyncStatus(sharedState.cloudStateConflictSecret === currentSecret, true));
    reportResult?.(false);
    logSafeDiagnostic('error', 'cloud-sync', err);
    showToast(translateText('Cloud sync failed', getAppLanguage()), 'error');
    logAppMessage('[KV Cloud Error]: Pull failed; local workspace was preserved.');
    return loadSavedState(toCloudStateRecord(state));
  }
}

  return { pullCloudState };
}
