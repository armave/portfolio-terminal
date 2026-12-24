import {
  subscribeToActiveView as subscribeActiveViewFromStore,
  subscribeToPortfolioSelector as subscribePortfolioSelectorFromStore,
  subscribeToPortfolioState as subscribePortfolioStateFromStore,
  useActiveViewFromStore,
  usePortfolioFromStore,
  usePortfolioSelectorFromStore
} from './portfolioSubscriptions';
import {
  PortfolioState,
  ClosedTrade,
  PendingMutation
} from '../types/portfolio';
import type {
  PortfolioTransactionContext,
  PortfolioTransactionDraft,
  PortfolioTransactionEvent,
  PortfolioCorporateActionLotAdjustment
} from '../types/portfolioTransaction';
import {
  appendPortfolioTransactionEvent,
  createPortfolioTransactionEvent,
  hasPortfolioTransactionIdempotencyKey,
  isPortfolioTransactionEvent,
  isPortfolioTransactionEventList,
  normalizePortfolioTransactionIdempotencyKey,
  mergePortfolioTransactionEvents
} from '../domain/portfolioTransactionJournal';

import { replayPortfolioTransactionLots } from '../domain/portfolioLotJournal';
import {
  adjustPositionForSplit,
  adjustCashHoldingForSplit,
  mergePortfolioCorporateActionEvents,
  toPortfolioCorporateActionEvent,
  type CorporateActionEvent,
  isPortfolioCorporateActionEventList,
  type PortfolioCorporateActionEvent
} from '../services/corporateActions';
import {
  isMarketHistoryCorrectionEventList,
  mergeMarketHistoryCorrectionEvents,
  type MarketHistoryCorrectionEvent
} from '../services/marketHistoryCorrections';
import {
  loadSavedState,
  saveState,
  saveAuthoritativeCloudPortfolioSnapshot,
  loadBrokerRules,
  getQuoteRefreshInterval,
  savePortfolioDerivedCache
} from '../services/storage';
import type { PortfolioSnapshotOptions } from '../services/storage';
import { calculateCommission, resolveCommissionConfig } from '../domain/portfolio';
import { isValidFreeCashInput, isValidSignedAccountBalance } from '../domain/portfolioValuation';
import { initializePortfolioState, normalizePortfolioState } from './portfolioStateNormalization';
import { createBlankPortfolioState } from './portfolioDefaults';
import { buildHoldingsProjection } from './portfolioMigrations';
import { reducePortfolioStoreCommand } from './commands/portfolioStoreCommandReducer';
import {
  reducePositionBuy,
  reducePositionTargetPrice,
  reducePositionTrancheRemoval,
  preparePositionSale,
  type PositionSaleResult
} from './commands/positionCommands';
import {
  reduceCashCushionStatePatch,
  prepareCashHoldingAdd,
  prepareCashHoldingRemoval,
  prepareCashHoldingSale,
  reduceFreeCashBalance,
  reduceCashBalance,
  reduceMarginDebt
} from './commands/cashCushionCommands';
import {
  reduceClosedHistoryFeeSync,
  prepareClosedTradeDeletion,
  prepareBalanceAdjustmentReversal,
  prepareReconciliationReview,
  reduceMarketHistoryCorrection,
  reduceCorporateActionEvidence
} from './commands/historyAndFeeCommands';
import {
  reduceDerivedCacheUpdate,
  prepareLiveQuoteCommand
} from './commands/marketAndDerivedCommands';
export { migrateLegacyCloudHoldingsToPositions, migrateLegacyHoldingsToPositions, buildHoldingsProjection } from './portfolioMigrations';
import { DEFAULT_BROKER_ASSUMPTIONS, normalizeBrokerAssumptions } from '../domain/brokerAssumptions';
import { logSafeDiagnostic } from '../services/safeDiagnostics';
import {
  appendCanonicalSnapshotAccountingDetailEvents,
  hasValidClosedHistoryFeeAuditHistory,
  hasValidPortfolioImportShape,
  isRecord
} from './portfolioSnapshotIntegrity';
import type { PortfolioLiveQuoteInput } from './portfolioLiveQuoteMutation';
import { canUsePortfolioUpdateFastPath } from './portfolioUpdateFastPath';

export type PortfolioStoreChangeSource = 'durable' | 'live-quote' | 'derived';

const PORTFOLIO_PERSISTENCE_ERROR_MESSAGE =
  'Could not save portfolio changes. The current portfolio remains open; export a backup before reloading.';

/** Keep a one-ticker Margin workspace on its ticker page instead of Combined. */
function normalizeSingleTickerActiveView(
  view: string,
  positions: PortfolioState['positions']
): string {
  const tickers = Object.keys(positions || {});
  return view === 'COMBINED' && tickers.length === 1 ? tickers[0] : view;
}

/**
 * Structured closed-history fee corrections must retain valid sale links and
 * revision lineage. Corrections after the latest reset must also reference
 * current source cashflows and match exactly one canonical closed-trade row;
 * pre-reset corrections remain archived audit history after reset.
 * Other legacy rows retain their existing compatibility rules and are not
 * upgraded to replayable financial events by this guard.
 */


function preserveDeviceLocalCredentials(incoming: PortfolioState, current: PortfolioState): PortfolioState {
  return { ...incoming, apiKeys: current.apiKeys, gatewaySecret: current.gatewaySecret };
}


/**
 * Extract only position fields that can affect acquisition cost, financing or
 * source-linked open fee attribution. Quote, target-price and presentation
 * metadata deliberately remain outside this audit comparison.
 */


/** Normalize ticker aliases to the same instrument identity for audit matching. */


/**
 * Record accounting-detail changes that cannot be fully explained by a
 * complete ticker-scoped lot replay of the candidate canonical snapshot.
 * The event has no synthetic financial delta and is intentionally classified
 * incomplete by the shadow replay contract.
 */


let fallbackTransactionIdSequence = 0;

function createPortfolioTransactionId(): string {
  try {
    const randomUUID = globalThis.crypto?.randomUUID;
    if (typeof randomUUID === 'function') return randomUUID.call(globalThis.crypto);
  } catch {
    // The fallback is only an opaque local identifier, not a security token.
  }
  fallbackTransactionIdSequence += 1;
  return `tx-${Date.now().toString(36)}-${fallbackTransactionIdSequence.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Validate persisted daily valuation rows before exposing them to calculations. */



/**
 * Validate the containers at the import boundary before merging a snapshot.
 * A malformed collection must not be normalized to an empty collection and
 * accidentally replace recoverable portfolio data.
 */


function createMutationFingerprint(parts: readonly (string | number | null | undefined)[]): string {
  return JSON.stringify(parts);
}

function todayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Keep the last known provider turnover when a later q tick omits daily
 * volume fields. Do not carry a previous session's turnover into a new day.
 */


/**
 * Return the US-equity trading date associated with a quote without upgrading
 * its freshness. Client receipt time determines the current session
 * partition first, because a tick can arrive after rollover with an older
 * provider trade timestamp. Source time is a fallback only; neither is
 * rewritten or promoted by this calculation. The 21:00-04:00 overnight phase
 * belongs to its following trading date even when it crosses local midnight.
 */


/**
 * Preserve a partial-tick daily move only when the previous and incoming
 * observations resolve to the same market date. An explicit incoming close
 * always wins; a prior inferred baseline is never carried across dates or
 * when either observation has no usable session identity.
 *
 * Freshness and timestamps always come from the incoming quote. Receipt time
 * may partition a session, but is never promoted to source observation time.
 */


export class PortfolioStore {
  private state: PortfolioState;
  private readonly committedSnapshots = new WeakSet<PortfolioState>();
  private authoritativeCloudSnapshotCommitInFlight = false;
  private authoritativeCloudSnapshotCommitGuard: (() => boolean) | null = null;
  private listeners: Set<(state: PortfolioState, source: PortfolioStoreChangeSource) => void> = new Set();
  private activeViewListeners: Set<(view: string) => void> = new Set();
  private persistenceErrorListeners: Set<(message: string) => void> = new Set();

  constructor() {
    this.state = this.initializeState();
    this.committedSnapshots.add(this.state);
  }

  private initializeState(): PortfolioState {
    const saved = loadSavedState({}) as Partial<PortfolioState> | null;
    const initialized = initializePortfolioState({
      saved, savedRules: loadBrokerRules(), refreshInterval: getQuoteRefreshInterval(),
      deviceActiveView: this.readDeviceActiveView(), now: Date.now(), today: todayIso()
    });
    if (initialized.activeViewToPersist) {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem('portfolio_active_view', initialized.activeViewToPersist);
      } catch {
        // Keep the normalized in-memory view if browser preference storage is unavailable.
      }
    }
    return initialized.state;
  }

  public getState(): PortfolioState {
    return this.state;
  }

  public subscribe(listener: (state: PortfolioState, source: PortfolioStoreChangeSource) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public subscribeActiveView(listener: (view: string) => void): () => void {
    this.activeViewListeners.add(listener);
    return () => {
      this.activeViewListeners.delete(listener);
    };
  }

  private notifyActiveView(): void {
    const activeView = this.state.activeView;
    this.activeViewListeners.forEach((listener) => {
      try {
        listener(activeView);
      } catch (error) {
        // A faulty view subscriber must not prevent other subscribers from
        // observing a committed navigation change.
        logSafeDiagnostic('error', 'portfolio-store', error);
      }
    });
  }

  public subscribePersistenceErrors(listener: (message: string) => void): () => void {
    this.persistenceErrorListeners.add(listener);
    return () => this.persistenceErrorListeners.delete(listener);
  }

  private notify(source: PortfolioStoreChangeSource = 'durable'): void {
    const state = this.state;
    this.listeners.forEach((listener) => {
      try {
        listener(state, source);
      } catch (error) {
        // State is already committed before notification. Isolate subscriber
        // failures so one consumer cannot starve the remaining subscribers or
        // make a successful mutation appear to have failed.
        logSafeDiagnostic('error', 'portfolio-store', error);
      }
    });
  }

  private notifyPersistenceFailure(): void {
    this.persistenceErrorListeners.forEach((listener) => {
      try {
        listener(PORTFOLIO_PERSISTENCE_ERROR_MESSAGE);
      } catch (error) {
        logSafeDiagnostic('error', 'portfolio-store', error);
      }
    });
  }

  /**
   * Commit a candidate snapshot before making it visible to subscribers.
   * saveState mutates candidate.lastUpdated only after its storage transaction
   * succeeds, so a failed write leaves the current in-memory snapshot intact.
   */
  private update(
    updater: (state: PortfolioState) => PortfolioState,
    persist = true,
    source: PortfolioStoreChangeSource = 'durable',
    persistenceOptions?: PortfolioSnapshotOptions
  ): boolean {
    // While an IndexedDB-backed authoritative adoption is committing, reject
    // same-session local mutations instead of silently overwriting them after
    // the asynchronous recovery transaction completes. Account switches are
    // still allowed once the captured session guard becomes stale.
    if (this.authoritativeCloudSnapshotCommitInFlight &&
        this.authoritativeCloudSnapshotCommitGuard?.()) return false;

    const next = updater(this.state);

    // A returned current-state reference is an intentional no-op, not a failed save.
    if (next === this.state) return true;

    const previousState = this.state;
    // Reject malformed financial edits without disturbing the active snapshot.
    // An already-corrupt persisted value may remain visible as unavailable, but
    // unrelated updates must not silently rewrite it to zero.
    if (!Object.is(next.balance, previousState.balance) &&
        !isValidSignedAccountBalance(next.balance)) return false;
    if (!Object.is(next.cashCushion, previousState.cashCushion) &&
        (!isRecord(next.cashCushion) || !isValidFreeCashInput(next.cashCushion.freeCash))) return false;
    if (!Object.is(next.cashCushion?.freeCash, previousState.cashCushion?.freeCash) &&
        !isValidFreeCashInput(next.cashCushion?.freeCash)) return false;
    const canSkipNormalization = !persist && source !== 'durable' &&
      canUsePortfolioUpdateFastPath(previousState, next, source);
    const candidate = canSkipNormalization
      ? {
        ...next,
        ...(source === 'live-quote'
          ? { holdings: buildHoldingsProjection(next.positions || {}, previousState.holdings || []) }
          : {}),
        lastUpdated: Date.now()
      }
      : normalizePortfolioState({
        ...next,
        lastUpdated: Date.now()
      }, { deviceActiveView: this.readDeviceActiveView(), today: todayIso(), now: () => Date.now(), createTransactionEvent: createPortfolioTransactionEvent });

    if (persist && !saveState(candidate, undefined, persistenceOptions)) {
      this.notifyPersistenceFailure();
      return false;
    }

    this.state = candidate;
    this.committedSnapshots.add(candidate);
    this.notify(source);
    if (this.state.activeView !== previousState.activeView) this.notifyActiveView();
    return true;
  }

  /**
   * Roll back to a snapshot reference previously issued by this store. This is
   * reserved for in-memory rollback when a multi-step local/cloud commit fails;
   * ordinary external writes must use the guarded setter or explicit command/import boundary.
   */
  public restoreInMemorySnapshot(snapshot: PortfolioState): boolean {
    if (!this.committedSnapshots.has(snapshot)) return false;
    return this.update(() => snapshot, false);
  }

  /**
   * Atomically commits an app-owned financial mutation and its audit event in
   * the same portfolio snapshot. Existing positions remain canonical; the
   * journal is append-only evidence and never becomes a second source of truth.
   */
  /**
   * Commit the Closed History Sync projections and their immutable fee-correction
   * events in one snapshot. This is the only non-command path allowed to append
   * history-only fee events; generic setState continues to reject journal writes.
   */
  public commitClosedHistoryFeeSync(
    changes: Pick<Partial<PortfolioState>, 'brokerExecutedTrades' | 'positions' | 'cashflows'>,
    closedTrades: ClosedTrade[],
    transactionEvents: PortfolioTransactionEvent[],
    persist = false
  ): boolean {
    if (!Array.isArray(closedTrades) || !isPortfolioTransactionEventList(transactionEvents)) return false;
    let mergeFailed = false;
    const committed = this.update((state) => {
      const candidate = reduceClosedHistoryFeeSync(state, { changes, closedTrades, transactionEvents });
      if (candidate === state) {
        mergeFailed = true;
        return state;
      }
      const mergedEvents = appendCanonicalSnapshotAccountingDetailEvents(
        state,
        candidate,
        candidate.transactionEvents || [],
        'closed-history-sync-detail-reconciliation'
      );
      return mergedEvents === candidate.transactionEvents
        ? candidate
        : { ...candidate, transactionEvents: mergedEvents };
    }, persist);
    return committed && !mergeFailed;
  }

  private updateFinancialMutation(
    context: PortfolioTransactionContext | undefined,
    prepare: (state: PortfolioState) => {
      state: PortfolioState;
      event: PortfolioTransactionDraft;
    } | null,
    persist = true
  ): boolean {
    let idempotencyKey: string | undefined;
    try {
      idempotencyKey = normalizePortfolioTransactionIdempotencyKey(context?.idempotencyKey);
    } catch {
      return false;
    }

    const currentEvents = Array.isArray(this.state.transactionEvents)
      ? this.state.transactionEvents
      : [];
    if (!isPortfolioTransactionEventList(currentEvents)) return false;
    if (idempotencyKey) {
      if (!context?.requestFingerprint?.trim()) return false;
      const previous = currentEvents.find((event) =>
        isPortfolioTransactionEvent(event) && event.idempotencyKey === idempotencyKey
      );
      if (previous) return previous.requestFingerprint === context.requestFingerprint;
    }

    let preparationRejected = false;
    const committed = this.update((state) => {
      const existingEvents = Array.isArray(state.transactionEvents) ? state.transactionEvents : [];
      // Re-check inside the commit boundary. This also protects synchronous
      // re-entrancy from a subscriber or command dispatcher.
      if (idempotencyKey && hasPortfolioTransactionIdempotencyKey(existingEvents, idempotencyKey)) {
        return state;
      }

      const prepared = prepare(state);
      if (!prepared) {
        preparationRejected = true;
        return state;
      }
      if (prepared.state === state) return state;

      const event = createPortfolioTransactionEvent(prepared.event, {
        ...context,
        ...(idempotencyKey ? { idempotencyKey } : {})
      });
      const appended = appendPortfolioTransactionEvent(existingEvents, event);
      if (!appended.appended) return state;

      return {
        ...prepared.state,
        transactionEvents: appended.events
      };
    }, persist);
    return committed && !preparationRejected;
  }

  private findAppliedTransaction(context?: PortfolioTransactionContext): PortfolioTransactionEvent | undefined {
    let idempotencyKey: string | undefined;
    try {
      idempotencyKey = normalizePortfolioTransactionIdempotencyKey(context?.idempotencyKey);
    } catch {
      return undefined;
    }
    if (!idempotencyKey) return undefined;
    return (this.state.transactionEvents || []).find((event) =>
      isPortfolioTransactionEvent(event) && event.idempotencyKey === idempotencyKey
    );
  }

  public setState(
    partial: Partial<PortfolioState>,
    persist = true,
    source: PortfolioStoreChangeSource = 'durable'
  ): boolean {
    // Closed-history rows may change only through audited financial commands,
    // the dedicated linked fee-sync commit, or validated import/workspace/reset paths.
    // Append-only journals likewise remain behind their audited mutation boundaries.
    if (Object.prototype.hasOwnProperty.call(partial, 'closedTrades') ||
        Object.prototype.hasOwnProperty.call(partial, 'transactionEvents') ||
        Object.prototype.hasOwnProperty.call(partial, 'corporateActionEvents') ||
        Object.prototype.hasOwnProperty.call(partial, 'marketHistoryCorrections')) return false;
    return this.update((state) => {
      const candidate = reduceCashCushionStatePatch(state, partial);
      const transactionEvents = Array.isArray(state.transactionEvents)
        ? state.transactionEvents
        : [];
      const auditedEvents = appendCanonicalSnapshotAccountingDetailEvents(
        state,
        candidate,
        transactionEvents,
        'canonical-snapshot-detail-reconciliation'
      );
      return auditedEvents === transactionEvents
        ? candidate
        : { ...candidate, transactionEvents: auditedEvents };
    }, persist, source);
  }

  /** Update derived display values without making them a new durable mutation. */
  public setDerivedState(partial: Partial<PortfolioState>, persist = true): boolean {
    return this.setState(partial, persist, 'derived');
  }

  /**
   * Commit cache-only valuation/history state without normalizing, serializing,
   * or cloud-syncing the authoritative portfolio. The sidecar is account-scoped
   * and best-effort; a later durable save retains inline caches if it cannot be
   * written.
   */
  public setDerivedCacheState(
    partial: Partial<Pick<
      PortfolioState,
      'brokerNetAssetsHistory' | 'performanceValuations' | 'portfolioEquity' | 'portfolioEquityUpdatedAt'
    >>,
    persist = true
  ): boolean {
    if (this.authoritativeCloudSnapshotCommitInFlight &&
        this.authoritativeCloudSnapshotCommitGuard?.()) return false;

    const next = reduceDerivedCacheUpdate(this.state, partial);
    const changed = Object.keys(partial).some(key =>
      !Object.is(
        (this.state as unknown as Record<string, unknown>)[key],
        (next as unknown as Record<string, unknown>)[key]
      )
    );
    if (!changed) return true;

    if (persist && !savePortfolioDerivedCache(next) && !saveState(next)) return false;

    this.state = next;
    this.committedSnapshots.add(next);
    this.notify('derived');
    return true;
  }

  /**
   * Replace the in-memory workspace after the authenticated browser scope changes.
   * Same-workspace cloud and backup imports must continue using importState(),
   * which deliberately merges append-only journals.
   */
  public replaceWorkspace(newState: PortfolioState, persist = true): boolean {
    if (!hasValidPortfolioImportShape(newState) ||
        !hasValidClosedHistoryFeeAuditHistory(
          newState.transactionEvents || [],
          newState.closedTrades || [],
          newState.cashflows || []
        )) return false;
    return this.update(() => ({ ...newState }), persist, 'derived');
  }

  /**
   * Replace the same-workspace snapshot after the user explicitly confirms a
   * backup-protected Pull cloud action. Unlike importState(), this deliberately
   * replaces append-only journals from the cloud instead of merging conflicting
   * local event identities. Keep this behind the Settings confirmation flow.
   */
  public replaceFromConfirmedCloudPull(newState: PortfolioState): boolean {
    if (!hasValidPortfolioImportShape(newState) ||
        !hasValidClosedHistoryFeeAuditHistory(
          newState.transactionEvents || [],
          newState.closedTrades || [],
          newState.cashflows || []
        )) return false;
    return this.update((state) => {
      // Ignore legacy credential copies in cloud records; these belong to this device.
      const candidate = preserveDeviceLocalCredentials(newState, state);
      const transactionEvents = Array.isArray(candidate.transactionEvents)
        ? candidate.transactionEvents
        : [];
      const auditedEvents = appendCanonicalSnapshotAccountingDetailEvents(
        state,
        candidate,
        transactionEvents,
        'confirmed-cloud-pull-detail-reconciliation'
      );
      return auditedEvents === transactionEvents
        ? candidate
        : { ...candidate, transactionEvents: auditedEvents };
    }, true, 'derived');
  }

  /**
   * Adopt a complete, authenticated and validated cloud snapshot as authoritative.
   * This replaces the device snapshot and journals exactly as supplied: it does not
   * merge local event IDs or synthesize financial reconciliation events from stale
   * device state. The normal persistence boundary retains the previous scoped
   * snapshot into the account-scoped last-known-good recovery queue as the new state is committed.
   */
  public replaceFromAuthoritativeCloudSnapshot(newState: PortfolioState): boolean {
    if (!hasValidPortfolioImportShape(newState) ||
        !hasValidClosedHistoryFeeAuditHistory(
          newState.transactionEvents || [],
          newState.closedTrades || [],
          newState.cashflows || []
        )) return false;
    return this.update((state) => preserveDeviceLocalCredentials(newState, state), true, 'derived');
  }

  /**
   * Adopt a validated cloud snapshot with an IndexedDB-backed recovery path.
   * The existing synchronous commit remains the fast path. If localStorage
   * rejects it (for example, because the browser quota is exhausted), IndexedDB
   * must atomically store the cloud snapshot and the previous local snapshot
   * before the new state is published or its cloud revision is accepted.
   */
  public async replaceFromAuthoritativeCloudSnapshotWithRecovery(
    newState: PortfolioState,
    isCurrentSession: () => boolean = () => true
  ): Promise<boolean> {
    if (!hasValidPortfolioImportShape(newState) ||
        !hasValidClosedHistoryFeeAuditHistory(
          newState.transactionEvents || [],
          newState.closedTrades || [],
          newState.cashflows || []
        )) return false;

    const previousState = this.state;
    const candidate = normalizePortfolioState({
      ...preserveDeviceLocalCredentials(newState, previousState),
      lastUpdated: Date.now()
    }, { deviceActiveView: this.readDeviceActiveView(), today: todayIso(), now: () => Date.now(), createTransactionEvent: createPortfolioTransactionEvent });
    if ((!Object.is(candidate.balance, previousState.balance) &&
        !isValidSignedAccountBalance(candidate.balance)) ||
        (!Object.is(candidate.cashCushion, previousState.cashCushion) &&
          (!isRecord(candidate.cashCushion) || !isValidFreeCashInput(candidate.cashCushion.freeCash))) ||
        (!Object.is(candidate.cashCushion?.freeCash, previousState.cashCushion?.freeCash) &&
          !isValidFreeCashInput(candidate.cashCushion?.freeCash))) {
      return false;
    }
    if (!isCurrentSession()) return false;

    let saved = saveState(candidate);
    if (!saved) {
      this.authoritativeCloudSnapshotCommitInFlight = true;
      this.authoritativeCloudSnapshotCommitGuard = isCurrentSession;
      try {
        saved = await saveAuthoritativeCloudPortfolioSnapshot(candidate, previousState);
      } finally {
        this.authoritativeCloudSnapshotCommitInFlight = false;
        this.authoritativeCloudSnapshotCommitGuard = null;
      }
    }
    if (!saved || !isCurrentSession() || this.state !== previousState) {
      if (isCurrentSession()) this.notifyPersistenceFailure();
      return false;
    }

    this.state = candidate;
    this.committedSnapshots.add(candidate);
    this.notify('derived');
    if (this.state.activeView !== previousState.activeView) this.notifyActiveView();
    return true;
  }

  public importState(newState: Partial<PortfolioState>): boolean {
    if (!hasValidPortfolioImportShape(newState)) return false;

    let mergedEvents = this.state.transactionEvents || [];
    if (Array.isArray(newState.transactionEvents)) {
      try {
        mergedEvents = mergePortfolioTransactionEvents(
          mergedEvents,
          newState.transactionEvents
        );
      } catch {
        return false;
      }
    }
    let mergedCorporateActions = this.state.corporateActionEvents || [];
    if (Array.isArray(newState.corporateActionEvents)) {
      try {
        mergedCorporateActions = mergePortfolioCorporateActionEvents(
          mergedCorporateActions,
          newState.corporateActionEvents
        );
      } catch {
        return false;
      }
    }
    let mergedHistoryCorrections = this.state.marketHistoryCorrections || [];
    if (Array.isArray(newState.marketHistoryCorrections)) {
      try {
        mergedHistoryCorrections = mergeMarketHistoryCorrectionEvents(
          mergedHistoryCorrections,
          newState.marketHistoryCorrections
        );
      } catch {
        return false;
      }
    }

    const candidateClosedTrades = newState.closedTrades ?? this.state.closedTrades ?? [];
    const candidateCashflows = newState.cashflows ?? this.state.cashflows ?? [];
    if (!hasValidClosedHistoryFeeAuditHistory(mergedEvents, candidateClosedTrades, candidateCashflows)) {
      return false;
    }

    return this.update((state) => {
      const candidate = {
        ...state,
        ...newState,
        // Imports append/merge history; an older backup may never erase events
        // already committed on this device.
        transactionEvents: mergedEvents,
        corporateActionEvents: mergedCorporateActions,
        marketHistoryCorrections: mergedHistoryCorrections
      };
      const auditedEvents = appendCanonicalSnapshotAccountingDetailEvents(
        state,
        candidate,
        mergedEvents,
        'canonical-import-detail-reconciliation'
      );
      return auditedEvents === mergedEvents
        ? candidate
        : { ...candidate, transactionEvents: auditedEvents };
    });
  }

  /**
   * Clear portfolio and broker-history data while preserving device/account configuration.
   * Broker rules, provider keys, the signed-in Gateway Secret, and refresh preferences
   * are settings rather than portfolio content and intentionally remain in place.
   */
  public resetToBlankState(
    now = Date.now(),
    persist = true,
    context?: PortfolioTransactionContext
  ): boolean {
    // The selected desk is device-local and also participates in normalization.
    // Restore it when the persistent portfolio write fails so navigation cannot
    // advertise a reset while the previous portfolio is still active.
    const previousDeviceView = this.readDeviceActiveView();
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('portfolio_active_view', 'COMBINED');
    } catch {
      // Continue resetting portfolio data when browser preference storage is unavailable.
    }

    const requestFingerprint = createMutationFingerprint(['portfolio.reset', now]);
    const mutationContext: PortfolioTransactionContext = {
      ...context,
      idempotencyKey: context?.idempotencyKey ?? `portfolio-reset:${now}`,
      requestFingerprint,
      source: context?.source ?? 'user-reset',
      actor: context?.actor ?? { type: 'user' },
      effectiveAt: context?.effectiveAt ?? now
    };

    const committed = this.updateFinancialMutation(mutationContext, (state) => ({
      state: {
        ...state,
        ...createBlankPortfolioState(now),
        // Reset portfolio-owned data while retaining device/account configuration.
        // The append-only transaction journal survives reset and receives this event.
        transactionEvents: state.transactionEvents || [],
        brokerAssumptions: state.brokerAssumptions,
        apiKeys: state.apiKeys,
        gatewaySecret: state.gatewaySecret,
        autoRefreshInterval: state.autoRefreshInterval,
        positions: {},
        cashCushion: {
          freeCash: 0,
          holdings: [] as PortfolioState['cashCushion']['holdings']
        },
        activeTrancheTypes: {},
        activeTrancheMixes: {},
        activeTrancheGuestAssignments: {},
        activeTrancheGuestAssignmentDetails: {},
        closedTradeAllocations: {},
        guestPortfolioSnapshot: undefined,
        brokerAccountInfo: undefined,
        portfolioEquity: undefined,
        portfolioEquityUpdatedAt: undefined,
        brokerExecutedTrades: [],
        cashflows: [],
        closedHistory: [],
        tranches: [],
        cashStocks: [],
        selectedTicker: null,
        pendingMutation: null
      },
      event: {
        type: 'portfolio.reset',
        effectiveAt: context?.effectiveAt ?? now,
        note: 'Portfolio-owned state and history sidecars reset; append-only transaction journal retained.'
      }
    }), persist);

    if (!committed) {
      try {
        if (typeof localStorage !== 'undefined') {
          if (previousDeviceView === null) localStorage.removeItem('portfolio_active_view');
          else localStorage.setItem('portfolio_active_view', previousDeviceView);
        }
      } catch (error) {
        logSafeDiagnostic('error', 'browser-storage', error);
      }
    }
    return committed;
  }

    private readDeviceActiveView(): string | null {
    try {
      return typeof localStorage !== 'undefined' ? localStorage.getItem('portfolio_active_view') : null;
    } catch {
      return null;
    }
  }

  public setActiveView(view: string): void {
    const supportedViews = ['COMBINED', 'CASH_CUSHION', 'BALANCE', 'CLOSED_HISTORY', 'GUEST_HISTORY', 'SETTINGS'];
    const requestedView = supportedViews.includes(view) || this.state.positions?.[view] ? view : 'COMBINED';
    const nextView = normalizeSingleTickerActiveView(requestedView, this.state.positions);
    const previousActiveView = this.state.activeView;

    // A desk selection is a device-local UI preference, not a portfolio mutation.
    // Preserve portfolio collection references and avoid normalization, full-state
    // serialization, and notifications to unrelated portfolio subscribers.
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('portfolio_active_view', nextView);
    } catch {
      // Navigation still works if browser storage is unavailable.
    }

    if (previousActiveView === nextView && this.state.selectedTicker === nextView) return;
    this.state = { ...this.state, activeView: nextView, selectedTicker: nextView };
    if (previousActiveView !== nextView) this.notifyActiveView();
  }

  public selectTicker(ticker: string | null): void {
    this.setState({
      selectedTicker: ticker,
      activeView: ticker || 'COMBINED'
    });
  }

  public updateAssumptions(rules: unknown): boolean {
    const mergedRules = normalizeBrokerAssumptions(
      rules,
      this.state.brokerAssumptions || DEFAULT_BROKER_ASSUMPTIONS
    );
    return this.update(
      (state) => ({ ...state, brokerAssumptions: mergedRules }),
      true,
      'durable',
      { brokerRules: mergedRules }
    );
  }

  /** Persist a rollover boundary through the canonical store. */
  public setLastRolloverTimestamp(timestamp: number): boolean {
    if (!Number.isFinite(timestamp) || timestamp <= 0) return false;
    return this.update((state) => reducePortfolioStoreCommand(state, {
      type: 'rollover-timestamp.set',
      timestamp
    }));
  }

  /**
   * Atomically commits accrued rollover debt and its accounting timestamp.
   * Realized charges are tracked separately only when no open investment can
   * carry the interest in the active-position calculations.
   */
  public applyRollover(
    compoundedDebt: number,
    interestAccrued: number,
    timestamp: number,
    recordAsRealized: boolean,
    context?: PortfolioTransactionContext
  ): boolean {
    if (![compoundedDebt, interestAccrued, timestamp].every(Number.isFinite) ||
      compoundedDebt < 0 || interestAccrued < 0 || timestamp <= 0) return false;

    const mutationContext: PortfolioTransactionContext = {
      ...context,
      idempotencyKey: context?.idempotencyKey ?? `rollover:${timestamp}`,
      requestFingerprint: createMutationFingerprint(['margin.interest', timestamp, compoundedDebt, interestAccrued, recordAsRealized ? 1 : 0]),
      actor: context?.actor ?? { type: 'system' },
      source: context?.source ?? 'rollover',
      effectiveAt: context?.effectiveAt ?? timestamp
    };

    return this.updateFinancialMutation(mutationContext, (state) => {
      if (!isValidSignedAccountBalance(state.balance)) return null;
      const nextState = {
        ...state,
        balance: compoundedDebt > 0 ? -compoundedDebt : 0,
        lastRolloverTimestamp: timestamp,
        realizedMarginCharged: Math.max(0, Number(state.realizedMarginCharged) || 0) +
          (recordAsRealized ? interestAccrued : 0)
      };
      return {
        state: nextState,
        event: {
          type: 'margin.interest',
          effectiveAt: timestamp,
          currency: 'USD',
          grossAmount: interestAccrued,
          marginDebtDelta: compoundedDebt - Math.abs(Number(state.balance) || 0),
          realizedMarginChargeDelta: recordAsRealized ? interestAccrued : 0,
          note: recordAsRealized ? 'Recorded as realized margin interest.' : 'Capitalized into margin debt.'
        }
      };
    });
  }

  /** Set the cash-cushion balance without changing margin debt. */
  public setFreeCash(amount: number, context?: PortfolioTransactionContext): boolean {
    const num = Number(amount);
    if (!Number.isFinite(num) || num < 0) {
      throw new Error('Free cash must be a finite non-negative amount.');
    }
    return this.updateFinancialMutation({
      ...context,
      requestFingerprint: createMutationFingerprint(['cash.set-free', num]),
      source: context?.source ?? 'manual-cash-adjustment',
      actor: context?.actor ?? { type: 'user' }
    }, (state) => {
      if (!isValidFreeCashInput(state.cashCushion?.freeCash)) return null;
      const previousCash = Math.max(0, Number(state.cashCushion?.freeCash) || 0);
      return {
        state: reduceFreeCashBalance(state, { amount: num }),
        event: {
          type: 'cash.adjustment',
          effectiveAt: context?.effectiveAt ?? Date.now(),
          grossAmount: Math.abs(num - previousCash),
          cashDelta: num - previousCash,
          note: 'Free cash balance adjusted.'
        }
      };
    });
  }

  public setCashBalance(amount: number, context?: PortfolioTransactionContext): boolean {
    if (!Number.isFinite(amount)) return false;
    const num = amount;
    return this.updateFinancialMutation({
      ...context,
      requestFingerprint: createMutationFingerprint(['cash.set-balance', num]),
      source: context?.source ?? 'manual-cash-adjustment',
      actor: context?.actor ?? { type: 'user' }
    }, (state) => {
      if (!isValidFreeCashInput(state.cashCushion?.freeCash) ||
          !isValidSignedAccountBalance(state.balance)) return null;
      const previousCash = Math.max(0, Number(state.cashCushion?.freeCash) || 0);
      const previousDebt = Math.abs(Number(state.balance) || 0);
      const freeCash = Math.max(0, num);
      const balance = num < 0 ? num : 0;
      const nextDebt = Math.abs(balance);
      return {
        state: reduceCashBalance(state, { amount: num }),
        event: {
          type: 'cash.adjustment',
          effectiveAt: context?.effectiveAt ?? Date.now(),
          grossAmount: Math.abs(freeCash - previousCash),
          cashDelta: freeCash - previousCash,
          marginDebtDelta: nextDebt - previousDebt,
          note: 'Cash balance manually adjusted.'
        }
      };
    });
  }

  public setMarginDebt(debtAmount: number, context?: PortfolioTransactionContext): boolean {
    const amount = Number(debtAmount);
    if (!Number.isFinite(amount)) return false;
    const debt = Math.abs(amount);
    return this.updateFinancialMutation({
      ...context,
      requestFingerprint: createMutationFingerprint(['margin.set-debt', debt]),
      source: context?.source ?? 'manual-margin-adjustment',
      actor: context?.actor ?? { type: 'user' }
    }, (state) => {
      if (!isValidSignedAccountBalance(state.balance)) return null;
      const previousDebt = Math.abs(Number(state.balance) || 0);
      return {
        state: reduceMarginDebt(state, { debt }),
        event: {
          type: 'margin.adjustment',
          effectiveAt: context?.effectiveAt ?? Date.now(),
          grossAmount: Math.abs(debt - previousDebt),
          marginDebtDelta: debt - previousDebt,
          note: 'Margin debt balance adjusted.'
        }
      };
    });
  }

  /**
   * Record that a broker reconciliation finding was reviewed. This appends an
   * audit-only journal event and deliberately leaves every financial field
   * unchanged; it is not a correction, resolution or writeback command.
   */
  public recordReconciliationReview(
    section: 'activity' | 'quote',
    findingId: string,
    findingType: string,
    subject: string,
    reason: string
  ): boolean {
    const cleanFindingId = typeof findingId === 'string' ? findingId.trim() : '';
    const cleanFindingType = typeof findingType === 'string' ? findingType.trim() : '';
    const cleanSubject = typeof subject === 'string' ? subject.trim() : '';
    const cleanReason = typeof reason === 'string' ? reason.trim() : '';
    if ((section !== 'activity' && section !== 'quote') ||
      !cleanFindingId || cleanFindingId.length > 160 ||
      !cleanFindingType || cleanFindingType.length > 60 ||
      !cleanSubject || cleanSubject.length > 80 ||
      !cleanReason || cleanReason.length > 240) return false;

    const idempotencyKey = `reconciliation-review:${section}:${cleanFindingId}`;
    const requestFingerprint = createMutationFingerprint([
      'review', section, cleanFindingType, cleanSubject, cleanReason
    ]);
    const context: PortfolioTransactionContext = {
      idempotencyKey,
      requestFingerprint,
      actor: { type: 'user' },
      source: 'broker-reconciliation-review',
      effectiveAt: Date.now()
    };
    return this.updateFinancialMutation(context, (state) =>
      prepareReconciliationReview(state, {
        section,
        findingId: cleanFindingId,
        findingType: cleanFindingType,
        subject: cleanSubject,
        reason: cleanReason,
        effectiveAt: context.effectiveAt ?? Date.now()
      })
    );
  }

  public reverseBalanceAdjustment(
    originalEventId: string,
    reason: string,
    context?: PortfolioTransactionContext
  ): boolean {
    const originalId = typeof originalEventId === 'string' ? originalEventId.trim() : '';
    const cleanReason = typeof reason === 'string' ? reason.trim() : '';
    if (!originalId || !cleanReason || cleanReason.length > 500) return false;

    const original = (this.state.transactionEvents || []).find((event) =>
      isPortfolioTransactionEvent(event) && event.id === originalId
    );
    if (!original ||
      (original.type !== 'cash.adjustment' && original.type !== 'margin.adjustment')) return false;
    const originalCashDelta = Number(original.cashDelta ?? 0);
    const originalDebtDelta = Number(original.marginDebtDelta ?? 0);
    if (![originalCashDelta, originalDebtDelta].every(Number.isFinite) ||
      (Math.abs(originalCashDelta) < 1e-10 && Math.abs(originalDebtDelta) < 1e-10)) return false;

    const requestFingerprint = createMutationFingerprint([
      'transaction.reversal.balance-adjustment',
      original.id,
      cleanReason
    ]);
    const previousReversal = (this.state.transactionEvents || []).find((event) =>
      isPortfolioTransactionEvent(event) &&
      event.type === 'correction' &&
      event.relatedEventId === original.id
    );
    if (previousReversal) return previousReversal.requestFingerprint === requestFingerprint;

    const currentFreeCashValue = this.state.cashCushion?.freeCash;
    const currentBalanceValue = this.state.balance;
    if (typeof currentFreeCashValue !== 'number' || !Number.isFinite(currentFreeCashValue) ||
      currentFreeCashValue < 0 || typeof currentBalanceValue !== 'number' ||
      !Number.isFinite(currentBalanceValue)) return false;
    const nextFreeCash = currentFreeCashValue - originalCashDelta;
    const nextDebt = Math.abs(currentBalanceValue) - originalDebtDelta;
    const tolerance = 1e-8;
    if (!Number.isFinite(nextFreeCash) || !Number.isFinite(nextDebt) ||
      nextFreeCash < -tolerance || nextDebt < -tolerance) return false;

    const mutationContext: PortfolioTransactionContext = {
      ...context,
      idempotencyKey: context?.idempotencyKey ?? `transaction-reversal:${original.id}`,
      requestFingerprint,
      actor: context?.actor ?? { type: 'user' },
      source: context?.source ?? 'transaction-reversal',
      effectiveAt: context?.effectiveAt ?? Date.now()
    };
    return this.updateFinancialMutation(mutationContext, (state) =>
      prepareBalanceAdjustmentReversal(state, {
        originalEventId: original.id,
        reason: cleanReason,
        effectiveAt: mutationContext.effectiveAt ?? Date.now()
      })
    );
  }

  public buyStock(
    ticker: string,
    shares: number,
    price: number,
    date?: string,
    pt?: number,
    context?: PortfolioTransactionContext
  ): boolean {
    const clean = ticker.trim().toUpperCase();
    if (!clean || !Number.isFinite(shares) || shares <= 0 || !Number.isFinite(price) ||
      price <= 0 || !Number.isFinite(shares * price)) return false;

    const purchaseDate = date || todayIso();
    const parsedEffectiveAt = Date.parse(purchaseDate);
    const effectiveAt = context?.effectiveAt ??
      (Number.isFinite(parsedEffectiveAt) && parsedEffectiveAt > 0 ? parsedEffectiveAt : Date.now());
    const eventId = context?.eventId?.trim() || createPortfolioTransactionId();
    const lotId = `lot-${eventId}`;

    return this.updateFinancialMutation({
      ...context,
      eventId,
      effectiveAt,
      requestFingerprint: createMutationFingerprint(['trade.buy', clean, shares, price, purchaseDate]),
      source: context?.source ?? 'manual',
      actor: context?.actor ?? { type: 'user' }
    }, (state) => {
      if (!isValidSignedAccountBalance(state.balance) ||
          !isValidFreeCashInput(state.cashCushion?.freeCash)) return null;
      const totalValue = shares * price;
      const rules = state.brokerAssumptions || DEFAULT_BROKER_ASSUMPTIONS;
      const buyCommission = Number(calculateCommission(
        shares, totalValue, resolveCommissionConfig(rules)
      ).toFixed(2));
      if (!Number.isFinite(buyCommission) || buyCommission < 0 ||
        !Number.isFinite(totalValue + buyCommission)) return null;

      const previousFreeCash = Math.max(0, Number(state.cashCushion?.freeCash) || 0);
      const previousDebt = Math.abs(Number(state.balance) || 0);
      const nextState = reducePositionBuy(state, {
        ticker: clean,
        shares,
        price,
        purchaseDate,
        targetPrice: pt,
        buyCommission,
        lotId,
        lastTradeAt: Date.now()
      });
      if (nextState === state) return null;
      const freeCash = Math.max(0, Number(nextState.cashCushion?.freeCash) || 0);
      const currentDebt = Math.abs(Number(nextState.balance) || 0);
      return {
        state: nextState,
        event: {
          type: 'trade.buy',
          effectiveAt,
          ticker: clean,
          lotId,
          acquisitionDate: purchaseDate,
          quantity: shares,
          positionQuantityDelta: shares,
          unitPrice: price,
          grossAmount: totalValue,
          fees: buyCommission,
          cashDelta: freeCash - previousFreeCash,
          marginDebtDelta: currentDebt - previousDebt
        }
      };
    });
  }

  public addTranche(
    ticker: string,
    tranche: { shares: number; entryPrice: number; purchaseDate?: string; targetPrice?: number },
    context?: PortfolioTransactionContext
  ): boolean {
    return this.buyStock(
      ticker,
      Number(tranche.shares) || 0,
      Number(tranche.entryPrice) || 0,
      tranche.purchaseDate,
      tranche.targetPrice,
      context
    );
  }

  public removeTranche(
    ticker: string,
    trancheId: string,
    context?: PortfolioTransactionContext
  ): boolean {
    const clean = ticker.trim().toUpperCase();
    const prefix = clean ? `${clean}-` : '';
    if (!prefix || !trancheId.startsWith(prefix)) return false;
    const indexText = trancheId.slice(prefix.length);
    if (!/^\d+$/.test(indexText)) return false;
    const trancheIndex = Number(indexText);
    const position = this.state.positions?.[clean];
    const tranche = position?.tranches?.[trancheIndex];
    if (!position || !tranche) return false;

    const requestFingerprint = createMutationFingerprint([
      'position.adjustment.remove-tranche',
      clean,
      trancheId,
      tranche.qty,
      tranche.price,
      tranche.date
    ]);
    return this.updateFinancialMutation({
      ...context,
      requestFingerprint,
      source: context?.source ?? 'manual-position-correction',
      actor: context?.actor ?? { type: 'user' },
      effectiveAt: context?.effectiveAt ?? Date.now()
    }, (state) => {
      const removed = state.positions?.[clean]?.tranches?.[trancheIndex];
      const nextState = reducePositionTrancheRemoval(state, { ticker: clean, trancheIndex });
      if (!removed || nextState === state) return null;
      return {
        state: nextState,
        event: {
          type: 'position.adjustment',
          effectiveAt: context?.effectiveAt ?? Date.now(),
          ticker: clean,
          quantity: removed.qty,
          positionQuantityDelta: -removed.qty,
          unitPrice: removed.price,
          note: `Active tranche ${trancheId} removed from tracking; no sale proceeds or cash settlement were recorded.`
        }
      };
    });
  }

    public sellStock(
    ticker: string,
    sharesToSell: number | 'ALL',
    sellPrice: number,
    date?: string,
    context?: PortfolioTransactionContext
  ): boolean {
    const clean = ticker.trim().toUpperCase();
    if (!clean || !Number.isFinite(sellPrice) || sellPrice <= 0 ||
      (sharesToSell !== 'ALL' && (!Number.isFinite(sharesToSell) || sharesToSell <= 0))) return false;

    const exitDate = date || todayIso();
    const parsedEffectiveAt = Date.parse(exitDate);
    const effectiveAt = context?.effectiveAt ??
      (Number.isFinite(parsedEffectiveAt) && parsedEffectiveAt > 0 ? parsedEffectiveAt : Date.now());
    const requestFingerprint = createMutationFingerprint([
      'trade.sell',
      clean,
      sharesToSell === 'ALL' ? 'ALL' : sharesToSell,
      sellPrice,
      exitDate
    ]);
    // Generate the journal event identity before the atomic sale mutation so
    // the closed-history row can link back to its exact immutable trade.sell event.
    const eventId = context?.eventId?.trim() || createPortfolioTransactionId();
    const transactionContext: PortfolioTransactionContext = {
      ...context,
      eventId,
      effectiveAt,
      requestFingerprint,
      source: context?.source ?? 'manual',
      actor: context?.actor ?? { type: 'user' }
    };
    const previouslyApplied = this.findAppliedTransaction(transactionContext);
    if (previouslyApplied) {
      return previouslyApplied.type === 'trade.sell' &&
        previouslyApplied.requestFingerprint === requestFingerprint;
    }

    const previousState = this.state;
    this.applyMarginSale(clean, sharesToSell, sellPrice, exitDate, { transactionContext });
    return this.state !== previousState;
  }

  private applyMarginSale(
    ticker: string,
    sharesToSell: number | 'ALL',
    sellPrice: number,
    date?: string,
    options: { closedAt?: number; transactionContext?: PortfolioTransactionContext } = {}
  ): PositionSaleResult | null {
    const clean = ticker.trim().toUpperCase();
    if (!clean || !Number.isFinite(sellPrice) || sellPrice <= 0) return null;
    if (sharesToSell !== 'ALL' && (!Number.isFinite(sharesToSell) || sharesToSell <= 0)) return null;

    const saleDate = date || todayIso();
    const closedTradeId = `${clean}-${Date.now()}`;
    const fallbackTimestamp = Date.now();
    let result: PositionSaleResult | null = null;
    const committed = this.updateFinancialMutation(options.transactionContext, (state) => {
      const prepared = preparePositionSale(state, {
        ticker: clean,
        sharesToSell,
        sellPrice,
        date: saleDate,
        closedAt: options.closedAt,
        transactionContext: options.transactionContext,
        closedTradeId,
        fallbackTimestamp
      });
      if (!prepared) return null;
      result = prepared.result;
      return { state: prepared.state, event: prepared.event };
    });
    return committed ? result : null;
  }

  public updateLiveQuote(
    ticker: string,
    quote: PortfolioLiveQuoteInput
  ): boolean {
    const clean = ticker.trim().toUpperCase();
    const price = Number(quote.currentPrice ?? quote.price);
    if (!clean || !Number.isFinite(price) || price <= 0) return false;

    const receivedAt = Date.now();
    let accepted = false;
    const committed = this.update((latestState) => {
      const result = prepareLiveQuoteCommand(latestState, {
        ticker: clean,
        quote,
        receivedAt
      });
      accepted = result.accepted;
      return result.state;
    }, false, 'live-quote');
    return accepted && committed;
  }

  public updatePrice(ticker: string, price: number): boolean {
    return this.updateLiveQuote(ticker, { price, quoteSource: 'Manual' });
  }

  public updateTargetPrice(ticker: string, pt: number): boolean {
    const clean = ticker.trim().toUpperCase();
    if (!clean || !Number.isFinite(pt) || pt <= 0) return false;
    return this.update((state) => reducePositionTargetPrice(state, {
      ticker: clean,
      targetPrice: pt
    }));
  }

  /**
   * Adds shares to a cash-cushion holding while keeping the holding mutation
   * inside the canonical store. A missing/invalid manual price preserves the
   * existing quote (or initializes a new holding at zero until quote refresh).
   */
  public addCashHolding(
    ticker: string,
    shares: number,
    price = 0,
    context?: PortfolioTransactionContext
  ): { ticker: string; shares: number; price: number } | null {
    const clean = ticker.trim().toUpperCase();
    if (!clean || !Number.isFinite(shares) || shares <= 0) return null;

    const manualPrice = Number(price);
    const hasManualPrice = Number.isFinite(manualPrice) && manualPrice > 0;
    const effectiveAt = context?.effectiveAt ?? Date.now();
    if (!Number.isSafeInteger(effectiveAt) || effectiveAt <= 0 ||
      (hasManualPrice && !Number.isFinite(shares * manualPrice))) return null;
    const acquisitionDateValue = new Date(effectiveAt);
    if (!Number.isFinite(acquisitionDateValue.getTime())) return null;
    const acquisitionDate = acquisitionDateValue.toISOString().slice(0, 10);
    const eventId = context?.eventId?.trim() || createPortfolioTransactionId();
    const currentHoldings = this.state.cashCushion?.holdings || [];
    const existing = currentHoldings.find((holding) =>
      holding.ticker.trim().toUpperCase() === clean
    );
    const resolvedPrice = hasManualPrice ? manualPrice : Number(existing?.price) || 0;
    const requestFingerprint = createMutationFingerprint([
      'cash-holding.buy',
      clean,
      shares,
      hasManualPrice ? manualPrice : null
    ]);

    // Compute the public result before entering the journal boundary so an
    // identical idempotent retry can return the same value without re-running
    // the pure reducer or applying the holding mutation a second time.
    const result = { ticker: clean, shares, price: resolvedPrice };
    const committed = this.updateFinancialMutation({
      ...context,
      eventId,
      requestFingerprint,
      source: context?.source ?? 'manual-cash-holding',
      actor: context?.actor ?? { type: 'user' },
      effectiveAt
    }, (state) => {
      const prepared = prepareCashHoldingAdd(state, {
        ticker: clean,
        shares,
        manualPrice,
        effectiveAt,
        acquisitionDate,
        eventId
      });
      if (!prepared) return null;
      return { state: prepared.state, event: prepared.event };
    });
    return committed ? result : null;
  }

    /** Legacy compatibility wrapper; the canonical mutation is addCashHolding. */
  public addCashStock(ticker: string, shares: number, price: number): boolean {
    if (!Number.isFinite(price) || price <= 0 ) return false;
    return this.addCashHolding(ticker, shares, price) !== null;
  }

  public removeCashStock(
    indexOrTicker: number | string,
    context?: PortfolioTransactionContext
  ): boolean {
    const commandReference = typeof indexOrTicker === 'number'
      ? `index:${indexOrTicker}`
      : `ticker:${indexOrTicker.trim().toUpperCase()}`;
    const requestFingerprint = createMutationFingerprint([
      'cash-holding.adjustment.remove',
      commandReference
    ]);
    const previous = context?.idempotencyKey
      ? this.findAppliedTransaction({ ...context, requestFingerprint })
      : undefined;
    if (previous) {
      return previous.type === 'cash-holding.adjustment' &&
        previous.requestFingerprint === requestFingerprint;
    }

    const holdings = this.state.cashCushion?.holdings || [];
    const target = typeof indexOrTicker === 'number'
      ? (Number.isInteger(indexOrTicker) && indexOrTicker >= 0 ? holdings[indexOrTicker] : undefined)
      : holdings.find((holding) => holding.ticker.trim().toUpperCase() === indexOrTicker.trim().toUpperCase());
    if (!target) return false;

    const clean = target.ticker.trim().toUpperCase();
    const targetIndex = typeof indexOrTicker === 'number'
      ? indexOrTicker
      : holdings.findIndex((holding) => holding.ticker.trim().toUpperCase() === clean);
    const quantity = Number(target.shares) || 0;
    return this.updateFinancialMutation({
      ...context,
      requestFingerprint,
      source: context?.source ?? 'manual-cash-holding-correction',
      actor: context?.actor ?? { type: 'user' },
      effectiveAt: context?.effectiveAt ?? Date.now()
    }, (state) => prepareCashHoldingRemoval(state, {
      ticker: clean,
      targetIndex,
      quantity,
      effectiveAt: context?.effectiveAt ?? Date.now()
    }));
  }

    /**
   * Sells a cash-cushion holding as one atomic balance transition. Unlike a
   * margin-position exit, this does not create a margin closed-trade record.
   */
  public sellCashHolding(
    ticker: string,
    sharesToSell: number,
    sellPrice: number,
    context?: PortfolioTransactionContext
  ): { ticker: string; sharesSold: number; remainingShares: number; netProceeds: number; debtRepaid: number; cashSurplus: number } | null {
    const clean = ticker.trim().toUpperCase();
    if (!clean || !Number.isFinite(sharesToSell) || sharesToSell <= 0 ||
      !Number.isFinite(sellPrice) || sellPrice <= 0 ||
      !Number.isFinite(sharesToSell * sellPrice)) return null;

    const requestFingerprint = createMutationFingerprint([
      'cash-holding.sell',
      clean,
      sharesToSell,
      sellPrice
    ]);
    const transactionContext: PortfolioTransactionContext = {
      ...context,
      requestFingerprint,
      source: context?.source ?? 'manual-cash-holding',
      actor: context?.actor ?? { type: 'user' },
      effectiveAt: context?.effectiveAt ?? Date.now()
    };
    const previouslyApplied = this.findAppliedTransaction(transactionContext);
    if (previouslyApplied) {
      if (previouslyApplied.type !== 'cash-holding.sell' ||
        previouslyApplied.requestFingerprint !== requestFingerprint) return null;
      const debtDelta = Number(previouslyApplied.marginDebtDelta) || 0;
      return {
        ticker: clean,
        sharesSold: Number(previouslyApplied.quantity) || 0,
        remainingShares: Number(this.state.cashCushion?.holdings.find(
          (holding) => holding.ticker.trim().toUpperCase() === clean
        )?.shares) || 0,
        netProceeds: Number(previouslyApplied.netAmount) || 0,
        debtRepaid: Math.max(0, -debtDelta),
        cashSurplus: Math.max(0, Number(previouslyApplied.cashDelta) || 0)
      };
    }

    let result: PositionSaleResult | null = null;
    const committed = this.updateFinancialMutation(transactionContext, (state) => {
      const prepared = prepareCashHoldingSale(state, {
        ticker: clean,
        sharesToSell,
        sellPrice,
        effectiveAt: transactionContext.effectiveAt ?? Date.now()
      });
      if (!prepared) return null;
      result = prepared.result;
      return { state: prepared.state, event: prepared.event };
    });
    return committed ? result : null;
  }

    /**
   * Compatibility entry point for AI-confirmed sales. Terminal and AI sales
   * share the same FIFO, commission, margin-interest, debt/cash, and history path.
   */
  public sellMarginPosition(
    ticker: string,
    sharesToSell: number,
    sellPrice: number,
    closedAt = Date.now(),
    context?: PortfolioTransactionContext
  ): { ticker: string; sharesSold: number; remainingShares: number; netProceeds: number; debtRepaid: number; cashSurplus: number } | null {
    const clean = ticker.trim().toUpperCase();
    const position = this.state.positions?.[clean];
    if (!clean || !position || !Number.isFinite(sharesToSell) || sharesToSell <= 0 ||
      sharesToSell - position.shares > 1e-8 || !Number.isFinite(sellPrice) || sellPrice <= 0 ||
      !Number.isFinite(closedAt) || closedAt <= 0) return null;

    const date = new Date(closedAt).toISOString().slice(0, 10);
    // The caller's idempotency key identifies the command; a retry may naturally
    // arrive at a different wall-clock instant, which must not change its fingerprint.
    const requestFingerprint = createMutationFingerprint(['trade.sell', clean, sharesToSell, sellPrice]);
    const eventId = context?.eventId?.trim() || createPortfolioTransactionId();
    const transactionContext: PortfolioTransactionContext = {
      ...context,
      eventId,
      effectiveAt: context?.effectiveAt ?? closedAt,
      requestFingerprint,
      source: context?.source ?? 'ai-confirmed',
      actor: context?.actor ?? { type: 'ai' }
    };
    const previouslyApplied = this.findAppliedTransaction(transactionContext);
    if (previouslyApplied) {
      if (previouslyApplied.type !== 'trade.sell' ||
        previouslyApplied.requestFingerprint !== requestFingerprint) return null;
      const marginDebtDelta = Number(previouslyApplied.marginDebtDelta) || 0;
      return {
        ticker: clean,
        sharesSold: Number(previouslyApplied.quantity) || 0,
        remainingShares: Number(this.state.positions?.[clean]?.shares) || 0,
        netProceeds: Number(previouslyApplied.netAmount) || 0,
        debtRepaid: Math.max(0, -marginDebtDelta),
        cashSurplus: Math.max(0, Number(previouslyApplied.cashDelta) || 0)
      };
    }

    const previousState = this.state;
    const result = this.applyMarginSale(clean, sharesToSell, sellPrice, date, {
      closedAt,
      transactionContext
    });
    return this.state !== previousState ? result : null;
  }

  public deleteClosedTrade(
    index: number,
    context?: PortfolioTransactionContext
  ): boolean {
    const currentTrade = this.state.closedTrades?.[index];
    if (!currentTrade || !Number.isInteger(index) || index < 0) return false;
    const trade = currentTrade as typeof currentTrade & {
      id?: string;
      ticker?: string;
      shares?: number;
      sellDate?: string;
      netProfit?: number;
    };
    const tradeId = typeof trade.id === 'string' ? trade.id : undefined;
    const ticker = typeof trade.ticker === 'string' ? trade.ticker.trim().toUpperCase() : undefined;
    const quantity = Number.isFinite(Number(trade.shares)) ? Number(trade.shares) : undefined;
    const requestFingerprint = createMutationFingerprint([
      'history.correction.delete-closed-trade',
      tradeId ?? '',
      ticker ?? '',
      quantity ?? 0,
      trade.sellDate ?? '',
      Number.isFinite(Number(trade.netProfit)) ? Number(trade.netProfit) : null
    ]);
    const transactionContext: PortfolioTransactionContext = {
      ...context,
      ...(context?.idempotencyKey || !tradeId ? {} : { idempotencyKey: `closed-trade-delete:${tradeId}` }),
      requestFingerprint,
      source: context?.source ?? 'closed-history-maintenance',
      actor: context?.actor ?? { type: 'user' },
      effectiveAt: context?.effectiveAt ?? Date.now()
    };
    return this.updateFinancialMutation(transactionContext, (state) =>
      prepareClosedTradeDeletion(state, {
        index,
        tradeId,
        ticker,
        quantity,
        effectiveAt: transactionContext.effectiveAt ?? Date.now()
      })
    );
  }

  /** Append a reproducible historical candle correction without rewriting provider history. */
  public recordMarketHistoryCorrection(
    event: MarketHistoryCorrectionEvent
  ): MarketHistoryCorrectionEvent | null {
    if (!isMarketHistoryCorrectionEventList(this.state.marketHistoryCorrections || [])) return null;
    let committed: MarketHistoryCorrectionEvent | null = null;
    const saved = this.update(state => {
      const next = reduceMarketHistoryCorrection(state, event);
      if (next === state) return state;
      committed = next.marketHistoryCorrections?.find(item => item.sourceId === event.sourceId) ?? event;
      return next;
    });
    return saved ? committed : null;
  }

  /**
   * Retain sourced dividend, merger, spin-off or other action evidence without
   * changing positions, cash, debt, or realized P&L. Broker settlement and
   * cost-basis allocation are separate reviewed workflows.
   */
  public recordCorporateActionEvidence(
    event: CorporateActionEvent,
    recordedAt = Date.now()
  ): PortfolioCorporateActionEvent | null {
    if (!isPortfolioCorporateActionEventList(this.state.corporateActionEvents || [])) return null;
    const previous = (this.state.corporateActionEvents || []).find(item => item.sourceId === event.sourceId);
    if (previous) {
      // A duplicate source ID is idempotent only when the provider evidence is
      // unchanged. Do not bypass the journal's immutable-evidence conflict check.
      try {
        mergePortfolioCorporateActionEvents([previous], [
          toPortfolioCorporateActionEvent(event, previous.status, recordedAt, previous.note)
        ]);
      } catch {
        return null;
      }
      return previous;
    }

    let committed: PortfolioCorporateActionEvent | null = null;
    const saved = this.update(state => {
      const next = reduceCorporateActionEvidence(state, { event, recordedAt });
      if (next === state) return state;
      committed = next.corporateActionEvents?.find(item => item.sourceId === event.sourceId) ?? null;
      return next;
    });
    return saved ? committed : null;
  }

  /**
   * Apply a sourced split only after an explicit user action. Position quantity
   * and lot prices are adjusted together; total acquisition cost is conserved.
   * Dividends and mergers remain evidence-only until settlement/basis allocation
   * is modeled. Every attempt is persisted, including review-required outcomes.
   */
  public applyCorporateActionSplit(
    event: CorporateActionEvent,
    recordedAt = Date.now()
  ): PortfolioCorporateActionEvent | null {
    if (event.kind !== 'stock_split' && event.kind !== 'reverse_split') return null;
    if (!isPortfolioCorporateActionEventList(this.state.corporateActionEvents || [])) return null;
    const existing = (this.state.corporateActionEvents || []).find(item => item.sourceId === event.sourceId);
    if (existing) {
      // Preserve idempotency for an already-applied action, but first verify
      // that a reused source ID still describes exactly the same source event.
      try {
        mergePortfolioCorporateActionEvents([existing], [
          toPortfolioCorporateActionEvent(event, existing.status, recordedAt, existing.note)
        ]);
      } catch {
        return null;
      }
      if (existing.status === 'applied' || existing.status === 'not_applicable') return existing;
    }

    let committed: PortfolioCorporateActionEvent | null = null;
    const saved = this.update(state => {
      const currentActions = state.corporateActionEvents || [];
      const normalizeActionTicker = (value: string): string => {
        const token = value.trim().toUpperCase();
        return token.endsWith('.US') ? token.slice(0, -3) : token;
      };
      const actionTicker = normalizeActionTicker(event.symbol);
      const positionEntry = Object.entries(state.positions || {}).find(([key, position]) =>
        normalizeActionTicker(key) === actionTicker || normalizeActionTicker(position.ticker) === actionTicker
      );
      const positionKey = positionEntry?.[0];
      const position = positionEntry?.[1];
      const cashHoldingMatches = (state.cashCushion?.holdings || []).filter(holding =>
        typeof holding?.ticker === 'string' && normalizeActionTicker(holding.ticker) === actionTicker
      );
      const brokerCashMatches = (state.cashStocks || []).filter(holding =>
        typeof holding?.ticker === 'string' && normalizeActionTicker(holding.ticker) === actionTicker
      );
      type BrokerSnapshotWithIntegrity = NonNullable<PortfolioState['brokerAccountInfo']> & {
        positionIntegrityIssues?: Array<{ ticker: string; code: string; source: string }>;
        snapshotQuality?: string;
      };
      const brokerSnapshot = state.brokerAccountInfo as BrokerSnapshotWithIntegrity | undefined;
      const brokerIntegrityIssue = brokerSnapshot?.positionIntegrityIssues?.some(issue =>
        normalizeActionTicker(issue.ticker) === actionTicker
      ) === true;
      const brokerSnapshotNotVerified = brokerSnapshot?.loaded === true &&
        (brokerSnapshot.status !== 'current' ||
          brokerSnapshot.quality !== 'complete' ||
          brokerSnapshot.snapshotQuality !== 'complete');
      const quoteUnavailable = (reason: string) => ({
        status: 'review_required' as const,
        reason
      });
      const cashHolding = cashHoldingMatches.length === 1 ? cashHoldingMatches[0] : undefined;
      const cashShares = Number(cashHolding?.shares);
      const brokerCashMirrorValid = brokerCashMatches.every(item =>
        Number.isFinite(Number(item.shares)) &&
        Math.abs(Number(item.shares) - cashShares) <= Math.max(1e-8, cashShares * 1e-8)
      );
      const cashHoldingLotHistoryValid = (() => {
        if (!cashHolding || !Array.isArray(cashHolding.lots) || cashHolding.lots.length === 0) return false;
        try {
          const replay = replayPortfolioTransactionLots(state.transactionEvents || []);
          const relatedEventIds = new Set((state.transactionEvents || [])
            .filter(item =>
              normalizeActionTicker(item.ticker || '') === actionTicker &&
              (item.type === 'cash-holding.buy' ||
                item.type === 'cash-holding.sell' ||
                item.type === 'cash-holding.adjustment' ||
                (item.type === 'corporate-action' &&
                  (item.cashHoldingQuantityDelta !== undefined ||
                    item.corporateActionLotAdjustments?.some(adjustment => adjustment.ledger === 'cash-holding'))))
            )
            .map(item => item.id));
          if (replay.issues.some(issue => issue.eventId && relatedEventIds.has(issue.eventId))) return false;
          const replayLots = replay.cashHoldingOpenLots.filter(lot => normalizeActionTicker(lot.ticker) === actionTicker);
          if (replayLots.length !== cashHolding.lots.length) return false;
          return cashHolding.lots.every(lot => {
            const replayLot = replayLots.find(item => item.lotId === lot.lotId);
            return Boolean(replayLot) &&
              Math.abs(replayLot!.openQuantity - lot.qty) <= Math.max(1e-8, lot.qty * 1e-8) &&
              Math.abs(replayLot!.acquisitionPrice - lot.price) <= Math.max(1e-8, lot.price * 1e-8) &&
              replayLot!.acquisitionDate === lot.date &&
              Math.abs(replayLot!.acquiredAt - lot.acquiredAt) <= 1 &&
              replayLot!.openBuyCommission !== null &&
              Math.abs(replayLot!.openBuyCommission - lot.buyCommission) <= 0.011;
          });
        } catch {
          return false;
        }
      })();
      const adjusted = brokerIntegrityIssue || brokerSnapshotNotVerified ? {
        status: 'review_required' as const,
        reason: brokerIntegrityIssue
          ? 'Broker position integrity is unresolved for this ticker. Resolve the position-side or execution discrepancy before applying a corporate action.'
          : 'The latest broker position snapshot is stale or incomplete. Refresh and verify it before applying the split.'
      } : position && (cashHoldingMatches.length > 0 || brokerCashMatches.length > 0) ? {
        status: 'review_required' as const,
        reason: 'A margin position and cash holding both exist for this ticker. The split was not partially applied to only one ledger.'
      } : position ? adjustPositionForSplit(position, event)
        : cashHoldingMatches.length > 1 ? quoteUnavailable(
          'More than one cash holding matches this ticker; reconcile duplicate holding rows before applying the split.'
        )
        : cashHolding ? brokerCashMatches.length <= 1 && brokerCashMirrorValid
          ? cashHoldingLotHistoryValid
            ? adjustCashHoldingForSplit(cashHolding, event)
            : quoteUnavailable(
              'Cash-holding lots do not reconcile to the immutable buy/sale journal; restore or reconcile transaction history before applying the split.'
            )
          : quoteUnavailable(
            'The broker cash compatibility quantity is duplicated or does not match the app-owned cash lots; refresh and reconcile the account before applying the split.'
          )
        : brokerCashMatches.length > 0 ? quoteUnavailable(
          'Broker-only cash holdings have no app-recorded acquisition lots; add or reconcile exact lot evidence before applying the split.'
        )
        : quoteUnavailable('No matching open position or app-owned cash holding was found for this corporate action.');
      const status = adjusted.status;
      const portfolioEvent = toPortfolioCorporateActionEvent(
        event,
        status,
        recordedAt,
        adjusted.status === 'applied'
          ? ('holding' in adjusted
              ? 'Verified split applied to every app-owned cash-holding lot; total acquisition cost was preserved and no cash or realized P&L was posted.'
              : 'Verified split applied to all eligible open position lots; aggregate acquisition cost was preserved.')
          : adjusted.reason
      );
      let mergedActions: PortfolioCorporateActionEvent[];
      try {
        mergedActions = mergePortfolioCorporateActionEvents(currentActions, [portfolioEvent]);
      } catch {
        return state;
      }
      committed = mergedActions.find(item => item.sourceId === event.sourceId) ?? portfolioEvent;
      if (adjusted.status !== 'applied') {
        return { ...state, corporateActionEvents: mergedActions };
      }

      const adjustedCashHolding = 'holding' in adjusted ? adjusted.holding : null;
      const adjustedPosition = 'position' in adjusted ? adjusted.position : null;
      const lotAdjustments: PortfolioCorporateActionLotAdjustment[] = adjustedCashHolding && cashHolding
        ? cashHolding.lots!.map((beforeLot, index) => ({
            ledger: 'cash-holding',
            lotId: beforeLot.lotId,
            quantityBefore: beforeLot.qty,
            quantityAfter: adjustedCashHolding.lots![index].qty,
            priceBefore: beforeLot.price,
            priceAfter: adjustedCashHolding.lots![index].price,
            acquisitionDate: beforeLot.date,
            acquiredAt: beforeLot.acquiredAt,
            openBuyCommission: beforeLot.buyCommission
          }))
        : [];
      const sharesBefore = adjusted.sharesBefore;
      const sharesAfter = adjusted.sharesAfter;
      const costBasisAfter = adjusted.costBasisAfter;
      const transactionDraft: PortfolioTransactionDraft = {
        type: 'corporate-action',
        effectiveAt: Date.parse(event.effectiveDate + 'T00:00:00Z'),
        ticker: event.symbol,
        quantity: sharesBefore,
        ...(adjustedCashHolding
          ? {
              cashHoldingQuantityDelta: sharesAfter - sharesBefore,
              corporateActionMultiplier: event.sharesAfterPerShareBefore,
              corporateActionLotAdjustments: lotAdjustments
            }
          : { positionQuantityDelta: sharesAfter - sharesBefore }),
        externalReferenceId: event.sourceId,
        note: (adjustedCashHolding
          ? 'Applied verified ' + event.kind + ' to app-owned cash-holding lots; '
          : 'Applied verified ' + event.kind + ' to open position lots; ') +
          'total acquisition cost remained ' + costBasisAfter.toFixed(8) +
          '; no cash or realized P&L was posted.'
      };
      let transaction: PortfolioTransactionEvent;
      try {
        transaction = createPortfolioTransactionEvent(transactionDraft, {
          actor: { type: 'user' },
          source: 'corporate-action',
          idempotencyKey: 'corporate-action:' + event.sourceId,
          requestFingerprint: JSON.stringify([
            event.sourceId,
            event.fromFactor,
            event.toFactor,
            lotAdjustments
          ]),
          recordedAt
        }, recordedAt);
      } catch {
        committed = null;
        return state;
      }
      const appended = appendPortfolioTransactionEvent(state.transactionEvents || [], transaction);
      if (!appended.appended && !appended.duplicate) {
        committed = null;
        return state;
      }

      if (adjustedPosition && positionKey) {
        return {
          ...state,
          positions: { ...state.positions, [positionKey]: adjustedPosition },
          transactionEvents: appended.events,
          corporateActionEvents: mergedActions
        };
      }
      if (!adjustedCashHolding) return state;

      const holdings = (state.cashCushion?.holdings || []).map(holding =>
        normalizeActionTicker(holding.ticker) === actionTicker ? adjustedCashHolding : holding
      );
      const cashStocks = (state.cashStocks || []).map(holding =>
        normalizeActionTicker(holding.ticker) === actionTicker
          ? {
              ...holding,
              shares: Number(adjustedCashHolding.shares),
              currentPrice: Number(adjustedCashHolding.currentPrice),
              ...(adjustedCashHolding.quoteDetails ? { quoteDetails: adjustedCashHolding.quoteDetails } : {})
            }
          : holding
      );
      return {
        ...state,
        cashCushion: {
          ...(state.cashCushion || { freeCash: 0, holdings: [] }),
          holdings
        },
        ...(state.cashStocks ? { cashStocks } : {}),
        transactionEvents: appended.events,
        corporateActionEvents: mergedActions
      };
    });
    return saved ? committed : null;
  }

  /** Pending confirmation UI state is transient and is never restored from a portfolio snapshot. */
  public setPendingMutation(mutation: PendingMutation | null): void {
    this.update((state) => reducePortfolioStoreCommand(state, {
      type: 'pending-mutation.set',
      mutation
    }), false, 'derived');
  }

  public setApiKey(provider: keyof PortfolioState['apiKeys'], key: string): void {
    this.update((state) => ({
      ...state,
      apiKeys: {
        ...(state.apiKeys || {}),
        [provider]: key
      }
    }));
  }
}

export const portfolioStore = new PortfolioStore();

export function subscribeToPortfolioState(
  listener: (state: PortfolioState) => void,
  store: Pick<PortfolioStore, 'getState' | 'subscribe'> = portfolioStore
): () => void {
  return subscribePortfolioStateFromStore(listener, store);
}

export function subscribeToPortfolioSelector<T>(
  selector: (state: PortfolioState) => T,
  listener: (selection: T) => void,
  isEqual: (previous: T, next: T) => boolean = Object.is,
  store: Pick<PortfolioStore, 'getState' | 'subscribe'> = portfolioStore
): () => void {
  return subscribePortfolioSelectorFromStore(selector, listener, store, isEqual);
}

export function usePortfolioSelector<T>(
  selector: (state: PortfolioState) => T,
  isEqual: (previous: T, next: T) => boolean = Object.is
): T {
  return usePortfolioSelectorFromStore(selector, isEqual, portfolioStore);
}

export function usePortfolio(): PortfolioState {
  return usePortfolioFromStore(portfolioStore);
}

export function subscribeToActiveView(
  listener: (view: string) => void,
  store: Pick<PortfolioStore, 'getState' | 'subscribeActiveView'> = portfolioStore
): () => void {
  return subscribeActiveViewFromStore(listener, store);
}

export function useActiveView(): string {
  return useActiveViewFromStore(portfolioStore);
}
