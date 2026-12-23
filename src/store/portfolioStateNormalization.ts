import type { PortfolioState,Holding,PositionRecord } from '../types/portfolio';
import type { PortfolioTransactionEvent } from '../types/portfolioTransaction';
import { appendPortfolioTransactionEvent,createPortfolioTransactionEvent,isPortfolioTransactionEventList,freezePortfolioTransactionEventList,appendBrokerHistoryAuditEvents,verifyPortfolioTransactionParity } from '../domain/portfolioTransactionJournal';
import { isPortfolioCorporateActionEventList } from '../services/corporateActions';
import { isMarketHistoryCorrectionEventList } from '../services/marketHistoryCorrections';
import { normalizePortfolioTranche } from '../domain/portfolio';
import { isValidFreeCashInput } from '../domain/portfolioValuation';
import { migrateLegacyHoldingsToPositions,buildHoldingsProjection } from './portfolioMigrations';
import { createBlankPortfolioState } from './portfolioDefaults';
import { normalizeBrokerAssumptions } from '../domain/brokerAssumptions';
import { normalizePortfolioSettings } from '../domain/portfolioSettings';
import { isPerformanceValuationSnapshot } from './portfolioSnapshotIntegrity';
import { isBrokerNetAssetsObservation } from '../domain/brokerNetAssetsHistory';
function normalizeSingleTickerActiveView(
  view: string,
  positions: PortfolioState['positions']
): string {
  const tickers = Object.keys(positions || {});
  return view === 'COMBINED' && tickers.length === 1 ? tickers[0] : view;
}

export interface PortfolioStateNormalizationOptions { allowLegacyMigration?:boolean;deviceActiveView:string|null;today:string;now:()=>number;createTransactionEvent:typeof createPortfolioTransactionEvent; }
export interface PortfolioStateInitializationInput { saved:Partial<PortfolioState>|null;savedRules:unknown;refreshInterval:number;deviceActiveView:string|null;now:number;today:string; }
export interface InitializedPortfolioState { state:PortfolioState;activeViewToPersist:string|null; }
/** Construct initial state from values already read at the imperative boundary. */
export function initializePortfolioState(input:PortfolioStateInitializationInput):InitializedPortfolioState {
 const now=input.now;
 const today=input.today;

    const defaults = createBlankPortfolioState(now);
    // Keep the persisted snapshot's own property set intact so a truly legacy
    // holdings-only record remains distinguishable from a canonical empty map.
    const saved = input.saved;
    const savedRules = input.savedRules;
    const refreshInterval = input.refreshInterval;
    const deviceActiveView = input.deviceActiveView;
    const isRetiredRiskView = deviceActiveView === 'RISK' ||
      (!deviceActiveView && saved?.activeView === 'RISK');
    const requestedActiveView = isRetiredRiskView
      ? 'COMBINED'
      : deviceActiveView || (typeof saved?.activeView === 'string' ? saved.activeView : 'COMBINED');
    const supportedViews = ['COMBINED', 'CASH_CUSHION', 'BALANCE', 'CLOSED_HISTORY', 'GUEST_HISTORY', 'SETTINGS'];
    const activeView = supportedViews.includes(requestedActiveView) || Boolean(saved?.positions?.[requestedActiveView])
      ? requestedActiveView
      : 'COMBINED';

    let activeViewToPersist: string | null = isRetiredRiskView ? 'COMBINED' : null;

    const raw: PortfolioState = {
      ...defaults,
      ...saved,
      positions: saved?.positions || {},
      // Operation-level cash/margin choices are canonical portfolio data and must survive reloads/cloud pulls.
      activeTrancheTypes: saved?.activeTrancheTypes && typeof saved.activeTrancheTypes === 'object'
        ? saved.activeTrancheTypes
        : {},
      activeTrancheMixes: saved?.activeTrancheMixes && typeof saved.activeTrancheMixes === 'object'
        ? saved.activeTrancheMixes
        : {},
      activeTrancheGuestAssignments: saved?.activeTrancheGuestAssignments && typeof saved.activeTrancheGuestAssignments === 'object'
        ? saved.activeTrancheGuestAssignments
        : {},
      activeTrancheGuestAssignmentDetails: saved?.activeTrancheGuestAssignmentDetails &&
        typeof saved.activeTrancheGuestAssignmentDetails === 'object'
        ? saved.activeTrancheGuestAssignmentDetails
        : {},
      closedTradeAllocations: saved?.closedTradeAllocations && typeof saved.closedTradeAllocations === 'object' && !Array.isArray(saved.closedTradeAllocations)
        ? saved.closedTradeAllocations
        : {},
      guestPortfolioSnapshot: saved?.guestPortfolioSnapshot && typeof saved.guestPortfolioSnapshot === 'object'
        ? saved.guestPortfolioSnapshot
        : undefined,
      guestTrancheLedger: Array.isArray(saved?.guestTrancheLedger) ? saved.guestTrancheLedger : [],
      // Balance relies on the last successful broker snapshot being available on
      // the very first render. Older records may not have the newer status field.
      brokerAccountInfo: saved?.brokerAccountInfo &&
        saved.brokerAccountInfo.loaded === true &&
        Array.isArray(saved.brokerAccountInfo.balances) &&
        Array.isArray(saved.brokerAccountInfo.positions)
        ? saved.brokerAccountInfo
        : undefined,
      cashCushion: saved?.cashCushion === undefined
        ? { freeCash: 0, holdings: [] }
        : saved.cashCushion as PortfolioState['cashCushion'],
      // Preserve explicitly malformed persisted values so valuation can mark
      // them unavailable; do not turn a broken balance into a plausible zero.
      balance: saved?.balance === undefined ? defaults.balance : saved.balance as number,
      realizedMarginCharged: Number.isFinite(Number(saved?.realizedMarginCharged))
        ? Number(saved?.realizedMarginCharged)
        : 0,
      tranches: saved?.tranches || [],
      startDate: saved?.startDate || today,
      // Keep navigation preference local to this device; cloud state must not
      // overwrite the user's current view on another device.
      activeView,
      closedTrades: Array.isArray(saved?.closedTrades) ? saved!.closedTrades : [],
      brokerExecutedTrades: Array.isArray(saved?.brokerExecutedTrades) ? saved!.brokerExecutedTrades : [],
      cashflows: Array.isArray(saved?.cashflows) ? saved!.cashflows : [],
      brokerAssumptions: normalizeBrokerAssumptions(
        savedRules,
        normalizeBrokerAssumptions(saved?.brokerAssumptions)
      ),
      lastRolloverTimestamp: saved?.lastRolloverTimestamp,
      lastUpdated: saved?.lastUpdated || now,
      gatewaySecret: saved?.gatewaySecret,
      cashBalance: saved?.cashBalance !== undefined
        ? saved.cashBalance as number
        : saved?.cashCushion?.freeCash !== undefined
          ? saved.cashCushion.freeCash as number
          : defaults.cashBalance,
      holdings: Array.isArray(saved?.holdings) ? saved!.holdings : [],
      cashStocks: Array.isArray(saved?.cashStocks) ? saved!.cashStocks : [],
      apiKeys: saved?.apiKeys || {},
      selectedTicker: saved?.selectedTicker ?? null,
      autoRefreshInterval:
        typeof refreshInterval === 'number' ? refreshInterval : saved?.autoRefreshInterval ?? 60000,
      pendingMutation: null
    };

    // Only migrate legacy holdings when the persisted snapshot truly predates the
    // canonical positions field. An explicitly empty positions map is authoritative.
    const allowLegacyMigration = !Object.prototype.hasOwnProperty.call(saved || {}, 'positions');
    const normalized = normalizePortfolioState(raw, { allowLegacyMigration, deviceActiveView, now: () => now, today, createTransactionEvent: createPortfolioTransactionEvent });

    if (isRetiredRiskView || normalized.activeView !== activeView) activeViewToPersist = normalized.activeView;
    return { state: normalized, activeViewToPersist };
  }

/** Normalize canonical positions and immutable evidence without storage or store access. */
export function normalizePortfolioState(raw:PortfolioState,options:PortfolioStateNormalizationOptions):PortfolioState {
 const allowLegacyMigration=options.allowLegacyMigration??false,deviceView=options.deviceActiveView;
 const today=options.today,now=options.now,createEvent=options.createTransactionEvent;
    const legacyHoldings: Holding[] = Array.isArray(raw.holdings) ? raw.holdings : [];
    const candidatePositions = raw.positions && typeof raw.positions === 'object' && !Array.isArray(raw.positions)
      ? raw.positions
      : {};
    // A partially written or old snapshot must not make normalization crash or
    // expose malformed records as active positions.
    const sourcePositions = Object.fromEntries(
      Object.entries(candidatePositions).filter(([ticker, position]) => {
        if (!ticker || !position || typeof position !== 'object' || Array.isArray(position)) return false;
        const shares = Number((position as PositionRecord).shares);
        return Number.isFinite(shares) && shares > 0;
      }).map(([ticker, position]) => {
        const record = position as PositionRecord;
        const cleanTicker = String(record.ticker || ticker).trim().toUpperCase();
        return [cleanTicker, {
          ...record,
          ticker: cleanTicker,
          shares: Number(record.shares),
          currentPrice: Number.isFinite(Number(record.currentPrice)) ? Number(record.currentPrice) : 0,
          pt: Number.isFinite(Number(record.pt)) ? Number(record.pt) : 0,
          commBuy: Number.isFinite(Number(record.commBuy)) ? Number(record.commBuy) : 0,
          tranches: Array.isArray(record.tranches)
            ? record.tranches
              .filter((tranche) => tranche && typeof tranche === 'object' && !Array.isArray(tranche))
              .map((tranche) => normalizePortfolioTranche(tranche as unknown as Record<string, unknown>))
              .filter((tranche) => tranche.qty > 0 && tranche.price > 0)
            : []
        }];
      })
    ) as Record<string, PositionRecord>;
    const positions = allowLegacyMigration
      ? migrateLegacyHoldingsToPositions(sourcePositions, legacyHoldings, today)
      : { ...sourcePositions };
    const holdings = buildHoldingsProjection(positions, legacyHoldings, today);

    const cashCushionWasProvided = raw.cashCushion !== undefined;
    const cashCushion = raw.cashCushion && typeof raw.cashCushion === 'object' && !Array.isArray(raw.cashCushion)
      ? raw.cashCushion
      : cashCushionWasProvided
        ? { freeCash: null, holdings: [] }
        : { freeCash: 0, holdings: [] };
    const assignmentDetails = raw.activeTrancheGuestAssignmentDetails &&
      typeof raw.activeTrancheGuestAssignmentDetails === 'object' && !Array.isArray(raw.activeTrancheGuestAssignmentDetails)
      ? raw.activeTrancheGuestAssignmentDetails
      : {};
    const guestTrancheLedger = Array.isArray(raw.guestTrancheLedger)
      ? raw.guestTrancheLedger.filter((record) => record && typeof record === 'object' && !Array.isArray(record))
      : [];
    const rawFreeCash = Object.hasOwn(cashCushion, 'freeCash') && cashCushion.freeCash !== undefined
      ? cashCushion.freeCash
      : raw.cashBalance;
    const freeCash = rawFreeCash === undefined
      ? 0
      : isValidFreeCashInput(rawFreeCash) ? Number(rawFreeCash) : rawFreeCash;
    const cashHoldings = Array.isArray(cashCushion.holdings)
      ? cashCushion.holdings.filter((holding) =>
          holding && typeof holding === 'object' && !Array.isArray(holding) &&
          typeof holding.ticker === 'string' && holding.ticker.trim().length > 0 &&
          Number.isFinite(Number(holding.shares)) && Number(holding.shares) > 0
        )
      : [];

    // Cloud hydration runs after the initial constructor state and can otherwise
    // overwrite the device's chosen desk with an older cloud activeView.

    const requestedView = deviceView || (typeof raw.activeView === 'string' ? raw.activeView : 'COMBINED');
    const supportedViews = ['COMBINED', 'CASH_CUSHION', 'BALANCE', 'CLOSED_HISTORY', 'GUEST_HISTORY', 'SETTINGS'];
    const normalizedView = supportedViews.includes(requestedView) || positions[requestedView]
      ? requestedView
      : 'COMBINED';
    const activeView = normalizeSingleTickerActiveView(normalizedView, positions);

    const normalized: PortfolioState = {
      ...raw,
      brokerAssumptions: normalizeBrokerAssumptions(raw.brokerAssumptions),
      portfolioSettings: normalizePortfolioSettings(raw.portfolioSettings),
      transactionEvents: Array.isArray(raw.transactionEvents)
        ? (isPortfolioTransactionEventList(raw.transactionEvents)
          ? freezePortfolioTransactionEventList(raw.transactionEvents)
          : Object.freeze([...raw.transactionEvents]) as unknown as PortfolioTransactionEvent[])
        : freezePortfolioTransactionEventList([]),
      corporateActionEvents: Array.isArray(raw.corporateActionEvents) &&
        isPortfolioCorporateActionEventList(raw.corporateActionEvents)
        ? raw.corporateActionEvents
        : [],
      marketHistoryCorrections: Array.isArray(raw.marketHistoryCorrections) &&
        isMarketHistoryCorrectionEventList(raw.marketHistoryCorrections)
        ? raw.marketHistoryCorrections
        : [],
      brokerNetAssetsHistory: Array.isArray(raw.brokerNetAssetsHistory)
        ? raw.brokerNetAssetsHistory.filter(isBrokerNetAssetsObservation).slice(-1095)
        : [],
      performanceValuations: Array.isArray(raw.performanceValuations)
        ? raw.performanceValuations.filter(isPerformanceValuationSnapshot).slice(-1095)
        : [],
      activeView,
      positions,
      holdings,
      activeTrancheGuestAssignments: raw.activeTrancheGuestAssignments &&
        typeof raw.activeTrancheGuestAssignments === 'object' && !Array.isArray(raw.activeTrancheGuestAssignments)
        ? raw.activeTrancheGuestAssignments
        : {},
      activeTrancheGuestAssignmentDetails: assignmentDetails,
      guestTrancheLedger,
      cashBalance: freeCash as number,
      cashCushion: {
        freeCash: freeCash as PortfolioState['cashCushion']['freeCash'],
        holdings: cashHoldings
      }
    };

    // Imported broker rows are immutable external evidence, not app-owned
    // position/cash commands. Keep them in the same snapshot journal so cloud,
    // local history and backup restoration share an auditable provenance trail.
    if (!isPortfolioTransactionEventList(normalized.transactionEvents || [])) return normalized;

    let transactionEvents = appendBrokerHistoryAuditEvents(
      normalized.transactionEvents || [],
      Array.isArray(normalized.brokerExecutedTrades) ? normalized.brokerExecutedTrades : [],
      Array.isArray(normalized.cashflows) ? normalized.cashflows : []
    );

    // Catch any financial mutation path that still writes canonical state
    // directly (imports, broker reconciliation, legacy UI paths). Record only
    // the observed quantity/balance delta; never infer a sale, proceeds, cost
    // basis, commission or investment return from a snapshot difference.
    const parity = verifyPortfolioTransactionParity(transactionEvents, normalized);
    if (!parity.matches) {
      for (const discrepancy of parity.discrepancies) {
        // An invalid canonical cash/balance input is not a numeric correction.
        // Keep the source value unavailable and skip inventing a NaN journal delta.
        if (![discrepancy.replayed, discrepancy.canonical, discrepancy.delta].every(Number.isFinite)) {
          continue;
        }
        const event = createEvent({
          type: 'portfolio.reconciliation',
          effectiveAt: now(),
          ...(discrepancy.ticker ? { ticker: discrepancy.ticker } : {}),
          ...(discrepancy.field === 'position'
            ? { positionQuantityDelta: discrepancy.delta }
            : discrepancy.field === 'cash-holding'
              ? { cashHoldingQuantityDelta: discrepancy.delta }
              : discrepancy.field === 'free-cash'
                ? { cashDelta: discrepancy.delta }
                : discrepancy.field === 'margin-debt'
                  ? { marginDebtDelta: discrepancy.delta }
                  : { realizedMarginChargeDelta: discrepancy.delta }),
          note: `Canonical snapshot reconciliation (${discrepancy.field}${discrepancy.ticker ? ` ${discrepancy.ticker}` : ''}): journal ${discrepancy.replayed}, canonical ${discrepancy.canonical}. No execution, cost basis, fee or P&L was inferred.`
        }, {
          actor: { type: 'system' },
          source: 'canonical-snapshot-reconciliation'
        }, now());
        transactionEvents = appendPortfolioTransactionEvent(transactionEvents, event).events;
      }
    }

    return {
      ...normalized,
      transactionEvents
    };
  }

