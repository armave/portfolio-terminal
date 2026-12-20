import { lazy, memo, Suspense } from 'preact/compat';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { BoardState, BrokerAssumptions, PortfolioState, QuoteDetails } from '../types/portfolio';
import { useActiveView, usePortfolioSelector } from '../store/portfolioStore';
import { formatUSD, formatQuoteFreshnessSummary, formatQuoteLastFetched, formatQuoteMetadata, formatRiskTrigger, getQuoteFreshness, summarizeQuoteFreshness } from '../utils/formatters';
import { arePortfolioPositionsFinanciallyEqual, calculateCombinedMetrics } from '../domain/portfolioSelectors';
import { resolveMarginPositionAllocationBasis, resolveMarginPositionCostBasis } from '../domain/marginCostBasis';
import { FREEDOM_BROKER_TIME_ZONE } from '../domain/brokerAssumptions';
import { getAppLanguage, translateText } from '../services/i18n';
import {
  getMarketDepthAvailability,
  subscribeMarketSessionStatus,
  type MarketDepthAvailability
} from '../services/marketSessionStatus';
import { useQuoteRefreshInterval } from '../ui/useQuoteRefreshInterval';
import { useBreakevenText } from '../ui/uiStateStore';
import { QuoteVolumeBadge } from './QuoteVolumeBadge';
import { InfoTooltip } from './InfoTooltip';
import {
  calculateCommission,
  calculateMarginInterest,
  resolveCommissionConfig
} from '../domain/portfolio';
import {
  calculatePortfolioValuation,
  getPortfolioValuationReliability,
  isBrokerAccountBalanceProvisional,
  isValidFreeCashInput,
  isValidSignedAccountBalance
} from '../domain/portfolioValuation';
import {
  ACCOUNT_EQUITY_HEALTH_REFERENCE,
  calculateMarginRiskSnapshot,
  hasUnresolvedBrokerPositionIntegrity,
  type MarginRiskInput,
  type MarginRiskSnapshot
} from '../domain/marginRisk';
import { getActiveTranchesFromTrades } from '../domain/freedomPortfolio';
import { loadSavedHistory } from '../services/storage';
import { brokerAdapterRegistry } from '../services/brokerAdapters/registry';
import { emitUiEvent } from '../ui/uiEventBus';
import { BoardExternalLinks } from './BoardExternalLinks';
import { MarginRiskOverviewModal } from './MarginRiskOverviewModal';
import { translateMarginText } from './marginCopy';
import { CombinedPositionsTable } from './CombinedPositionsTable';
import { DataQualityNotice } from './DataQualityNotice';
import { getDateTimeFormatter } from '../utils/intlFormatters';
import { ModalLoadingFallback } from './ModalLoadingFallback';

const freedomBrokerAdapter = brokerAdapterRegistry.get('freedom-tradenet');

const TrancheDetailsModal = lazy(() =>
  import('./TrancheDetailsModal').then(({ TrancheDetailsModal }) => ({ default: TrancheDetailsModal }))
);

export function getUsableMarketPrice(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : null;
}

function getCashCushionValueFromState(state: BoardState): number {
  const freeCashInput = state.cashCushion?.freeCash === undefined
    ? state.cashBalance
    : state.cashCushion.freeCash;
  if (!isValidFreeCashInput(freeCashInput)) return Number.NaN;
  const freeCash = Number(freeCashInput ?? 0);
  return freeCash + (state.cashCushion?.holdings || []).reduce((sum, holding) => {
    const shares = Number(holding.shares);
    const price = getUsableMarketPrice(holding.currentPrice) ?? getUsableMarketPrice(holding.price);
    return sum + (Number.isFinite(shares) && shares > 0 && price !== null ? shares * price : 0);
  }, 0);
}

function MarginRiskGaugeCard({ equityPct, risk, equityText, collateralText, rules, valuationStatus = 'current', accountBalanceAvailable = true, unpricedHoldings = 0, scope, healthReferenceRatio, inputUnavailableReason }: {
  equityPct: number;
  risk: MarginRiskDisplay;
  equityText: string;
  collateralText: string;
  rules: BrokerAssumptions;
  valuationStatus?: 'current' | 'provisional' | 'incomplete';
  accountBalanceAvailable?: boolean;
  unpricedHoldings?: number;
  scope: 'account' | 'allocated-ticker';
  healthReferenceRatio?: number;
  inputUnavailableReason?: string;
}) {
  const language = getAppLanguage();
  const isAllocatedTicker = scope === 'allocated-ticker';
  const scopeTitle = isAllocatedTicker ? 'ALLOCATED POSITION RISK' : 'ACCOUNT EQUITY HEALTH';
  const [overviewOpen, setOverviewOpen] = useState(false);
  const openOverview = () => setOverviewOpen(true);
  const closeOverview = () => setOverviewOpen(false);
  const overviewModal = overviewOpen ? (
    <MarginRiskOverviewModal
      onClose={closeOverview}
      assumptions={rules}
      scope={scope}
      riskSnapshot={risk.snapshot}
      equityText={equityText}
      equityPct={equityPct}
      collateralText={collateralText}
      riskLabel={risk.summaryText.split(' · ')[0]}
      riskStatus={risk.status}
      valuationStatus={valuationStatus}
      maintenanceThresholdPct={rules.maintenanceEquityRatio * 100}
      marginCallBufferPct={Number.isFinite(risk.marginCallBufferPct)
        ? risk.marginCallBufferPct
        : risk.baseMaintenanceBufferPct}
      stopOutBufferPct={risk.stopOutBufferPct}
      warnings={risk.warnings}
      riskReason={inputUnavailableReason || risk.reason}
    />
  ) : null;

  const isProvisionalEstimate = risk.status === 'provisional' || valuationStatus === 'provisional';

  if (valuationStatus === 'incomplete' || risk.status === 'unavailable') {
    return (
      <>
        <section class="margin-risk-gauge-card" aria-label={translateMarginText(scopeTitle, language)}>
          <div class="margin-risk-gauge-heading">
            <div><span class="margin-risk-label">{translateMarginText(scopeTitle, language)}</span><strong class="margin-risk-equity">—</strong></div>
            <button
              type="button" class="margin-risk-overview-trigger"
              onClick={openOverview}
              aria-haspopup="dialog"
              aria-label={translateText('Open margin risk overview', language)}
              title={translateText('Click to view margin risk overview', language)}
            >
              <span class="margin-risk-status elevated">
                {isAllocatedTicker ? translateText('View risk details', language) : translateText(valuationStatus === 'incomplete' ? 'Market valuation incomplete' : 'Margin inputs unavailable', language)}
              </span>
            </button>
          </div>
          <p class="mt-2 text-xs leading-relaxed text-amber-200">
            {inputUnavailableReason
              ? translateMarginText(inputUnavailableReason, language)
              : risk.reason?.includes('position integrity')
              ? translateText('Margin risk is unavailable because broker position direction or execution history needs review.', language)
              : risk.status === 'unavailable' && valuationStatus !== 'incomplete'
                ? translateText('Margin risk estimate unavailable because required collateral or broker inputs are missing.', language)
                : translateText('Margin risk estimate unavailable until the account balance and every holding can be valued.', language)}
          </p>
          {!accountBalanceAvailable && (
            <p class="mt-1 text-[10px] text-slate-300">{translateText('Account balance unavailable', language)}</p>
          )}
          {unpricedHoldings > 0 && (
            <p class="mt-1 text-[10px] text-slate-400">
              {translateText('Unpriced holdings', language)}: {unpricedHoldings}
            </p>
          )}
          <p class="mt-1 text-[10px] text-slate-400">
            {translateText('Scenario interpretation may be incomplete because the current account balance or one or more holding prices are unavailable.', language)}
          </p>
        </section>
        {overviewModal}
      </>
    );
  }

  const riskStatusClass = risk.riskLevel === 'Margin-call level' || risk.riskLevel === 'Stop-out level'
    ? 'margin-risk-status danger'
    : isProvisionalEstimate
      ? 'margin-risk-status elevated'
      : risk.riskLevel === 'Healthy' || risk.riskLevel === 'No margin debt'
        ? 'margin-risk-status healthy'
        : 'margin-risk-status elevated';
  const stopOutTitle = translateText(
    isAllocatedTicker
      ? 'Configured stop-out threshold and allocated cash are used as assumptions for this estimate; actual broker requirements may differ.'
      : 'Configured stop-out threshold and account cash are used as assumptions for this estimate; actual broker requirements may differ.',
    language
  ).replace('{threshold}', (rules.stopOutRatio * 100).toFixed(2));
  const equity = Number.isFinite(equityPct) ? equityPct : 0;
  const equityWidth = Math.max(0, Math.min(100, equity));
  const referenceRatio = typeof healthReferenceRatio === 'number' && Number.isFinite(healthReferenceRatio) && healthReferenceRatio >= 0.01 && healthReferenceRatio <= 1
    ? healthReferenceRatio
    : ACCOUNT_EQUITY_HEALTH_REFERENCE;
  const referencePercent = (referenceRatio * 100).toFixed(0);
  return (
    <>
      <section class="margin-risk-gauge-card" aria-label={translateMarginText(scopeTitle, language)}>
        <div class="margin-risk-gauge-heading">
          <div><span class="margin-risk-label">{translateMarginText(scopeTitle, language)}</span><strong class="margin-risk-equity">{equityText}</strong></div>
          <button
            type="button" class="margin-risk-overview-trigger"
            onClick={openOverview}
            aria-haspopup="dialog"
            aria-label={translateText('Open margin risk overview', language)}
            title={translateText('Click to view margin risk overview', language)}
          >
            <span class={riskStatusClass}>
              {isAllocatedTicker ? translateText('View risk details', language) : risk.summaryText.split(' · ')[0]}
            </span>
          </button>
        </div>
        <div class="margin-risk-meter" role="progressbar" aria-label={translateText(isAllocatedTicker ? 'Allocated equity ratio' : 'Account equity percentage', language)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={equityWidth} aria-valuetext={equityWidth.toFixed(1) + '% ' + translateText(isAllocatedTicker ? 'Allocated equity' : 'Account equity', language)}>
          <span class="margin-risk-segment-floor" style={{ width: Math.min(100, Math.max(0, rules.maintenanceEquityRatio * 100)) + '%' }}></span><span class="margin-risk-segment-buffer" style={{ width: Math.max(0, referenceRatio * 100 - Math.min(100, Math.max(0, rules.maintenanceEquityRatio * 100))) + '%' }}></span><span class="margin-risk-segment-capacity"></span>
          <span class="margin-risk-marker" style={{ left: equityWidth + '%' }}></span>
        </div>
        <div class="margin-risk-legend"><span>{(rules.maintenanceEquityRatio * 100).toFixed(1)}% {translateText('maintenance', language)}</span><span>{translateText('{value}% reference', language).replace('{value}', referencePercent)}</span><span>{translateText('100% assets', language)}</span></div>
        <div class="margin-risk-buffer-summary">
          <div class="margin-risk-buffer-stat">
            <span class="margin-risk-label">{translateText('MARGIN-CALL BUFFER', language)}</span>
            <strong>{Number.isFinite(risk.marginCallBufferPct)
              ? risk.marginCallBufferPct.toFixed(1) + '%'
              : Number.isFinite(risk.baseMaintenanceBufferPct) ? risk.baseMaintenanceBufferPct.toFixed(1) + '%' : '—'}</strong>
            {risk.showMarginCall && <span class="margin-risk-buffer-trigger">{risk.marginCallText}</span>}
          </div>
          <div class="margin-risk-buffer-stat">
            <span class="margin-risk-label inline-flex items-center gap-1">
              {translateText('STOP-OUT BUFFER', language)}
              <InfoTooltip label={translateText('STOP-OUT BUFFER', language)}>{stopOutTitle}</InfoTooltip>
            </span>
            <strong>{Number.isFinite(risk.stopOutBufferPct) ? risk.stopOutBufferPct.toFixed(1) + '%' : '—'}</strong>
            {risk.showStopOut && <span class="margin-risk-buffer-trigger">{risk.stopOutText}</span>}
          </div>
        </div>

        {risk.stopOutState === 'unknown' && (
          <p class="mt-1 text-[10px] text-amber-200">
            {translateText('Short-position stop-out buffer unavailable until broker-specific requirements are verified.', language)}
          </p>
        )}
        {risk.hasShortExposure && (
          <p class="mt-1 text-[10px] text-amber-200">
            {translateText('Short borrow fees and availability costs are not included because broker data is unavailable.', language)}
          </p>
        )}


      </section>
      {overviewModal}
    </>
  );
}

function getDailyQuoteMeta(details?: QuoteDetails | null): { text: string; className: string } | null {
  if (!details || typeof details !== 'object') return null;
  const hasChange = Number.isFinite(details.change) && Number.isFinite(details.changePercent);
  const hasRange = Number.isFinite(details.high) && Number.isFinite(details.low);
  if (!hasChange && !hasRange) return null;

  const parts: string[] = [];
  let colorClass = 'text-slate-400';

  if (hasChange && details.change !== undefined && details.changePercent !== undefined) {
    const sign = details.change >= 0 ? '+' : '−';
    parts.push(
      `${sign}${formatUSD(Math.abs(details.change))} (${sign}${Math.abs(
        details.changePercent
      ).toFixed(2)}%)`
    );
    colorClass =
      details.change > 0
        ? 'text-emerald-400'
        : details.change < 0
          ? 'text-rose-400'
          : 'text-slate-400';
  }

  if (hasRange) {
    parts.push(`${translateText('High', getAppLanguage())} ${formatUSD(details.high)} / ${translateText('Low', getAppLanguage())} ${formatUSD(details.low)}`);
  }

  return {
    text: `${translateText('Day:', getAppLanguage())} ${parts.join(' · ')}`,
    className: `mt-0.5 block text-[10px] font-normal tabular-nums text-right ${colorClass}`
  };
}

interface MarginRiskDisplay {
  status: 'available' | 'provisional' | 'unavailable';
  reason?: string;
  snapshot: MarginRiskSnapshot | null;
  warnings: string[];
  riskLevel: string;
  summaryText: string;
  summaryClass: string;
  showMarginCall: boolean;
  marginCallText: string;
  showStopOut: boolean;
  stopOutText: string;
  marginCallBufferPct: number;
  stopOutBufferPct: number;
  baseMaintenanceBuffer: number;
  baseMaintenanceBufferPct: number;
  maintenanceState: 'above-maintenance' | 'maintenance-breach' | 'unknown';
  stopOutState: 'above-stop-out' | 'stop-out-breach' | 'unknown';
  hasShortExposure: boolean;
}

function computeMarginRiskDisplay(input: MarginRiskInput): MarginRiskDisplay {
  const language = getAppLanguage();
  const result = calculateMarginRiskSnapshot(input);
  if (result.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: result.reason,
      snapshot: null,
      warnings: result.warnings,
      riskLevel: 'Unavailable',
      summaryText: translateText('Margin risk estimate unavailable', language),
      summaryClass: 'text-amber-300 font-bold font-mono',
      showMarginCall: false,
      marginCallText: '',
      showStopOut: false,
      stopOutText: '',
      marginCallBufferPct: Number.NaN,
      stopOutBufferPct: Number.NaN,
      baseMaintenanceBuffer: Number.NaN,
      baseMaintenanceBufferPct: Number.NaN,
      maintenanceState: 'unknown',
      stopOutState: 'unknown',
      hasShortExposure: false
    };
  }

  const metrics = result.value;
  const riskLevel = input.marginDebt <= 0 && input.shortExposure <= 0 ? 'No margin debt' : metrics.riskLevel;
  const riskClass = riskLevel === 'Healthy' || riskLevel === 'No margin debt'
    ? 'text-emerald-400'
    : riskLevel === 'Elevated'
      ? 'text-amber-400'
      : 'text-rose-400';
  const equitySummary = metrics.equityRatio !== null && Number.isFinite(metrics.equityRatio)
    ? `${(metrics.equityRatio * 100).toFixed(1)}% ${translateText('equity', language)}`
    : translateText('Equity ratio unavailable', language);
  const summaryText = `${translateText(riskLevel, language)} · ${equitySummary}`;
  return {
    status: result.status,
    snapshot: metrics,
    warnings: result.warnings,
    riskLevel,
    summaryText,
    summaryClass: `${riskClass} font-bold font-mono`,
    showMarginCall: metrics.showMarginCall,
    marginCallText: metrics.marginCallValue !== null && metrics.marginCallValue > 0
      ? formatRiskTrigger(metrics.marginCallValue, input.longExposure)
      : '',
    showStopOut: metrics.showStopOut,
    stopOutText: metrics.stopOutValue !== null && metrics.stopOutValue > 0
      ? formatRiskTrigger(metrics.stopOutValue, input.longExposure)
      : '',
    marginCallBufferPct: metrics.marginCallBufferPct ?? Number.NaN,
    stopOutBufferPct: metrics.stopOutBufferPctOfLongExposure ?? Number.NaN,
    baseMaintenanceBuffer: metrics.baseMaintenanceBuffer ?? Number.NaN,
    baseMaintenanceBufferPct: metrics.baseMaintenanceBufferPct ?? Number.NaN,
    maintenanceState: metrics.maintenanceState,
    stopOutState: metrics.stopOutState,
    hasShortExposure: input.shortExposure > 0
  };
}

function PortfolioHeaderMetric({
  metric,
  label,
  value,
  detail,
  valueClass = '',
  valueId,
  valueTitle
}: {
  metric: string;
  label: string;
  value: string;
  detail?: string;
  valueClass?: string;
  valueId?: string;
  valueTitle?: string;
}) {
  return (
    <div class="portfolio-header-metric min-w-0 gap-0.5" data-header-metric={metric}>
      <span class="portfolio-header-metric-label min-w-0 break-words leading-tight">{label}</span>
      <strong id={valueId} title={valueTitle} class={'portfolio-header-metric-value min-w-0 max-w-full break-words leading-tight tabular-nums ' + valueClass}>{value}</strong>
      {detail && <span class="portfolio-header-metric-detail min-w-0 break-words text-[9px] leading-snug sm:text-[10px]">{detail}</span>}
    </div>
  );
}

function getHeaderRiskDetail(risk: MarginRiskDisplay): string {
  if (risk.status === 'provisional') return translateText('Provisional estimate', getAppLanguage());
  if (risk.status === 'unavailable') return '';
  return risk.summaryText.split(' · ').slice(1).join(' · ');
}

function getHeaderRiskValueClass(risk: MarginRiskDisplay): string {
  if (risk.status !== 'available' || risk.riskLevel === 'Elevated') return 'is-warning';
  if (risk.riskLevel === 'Healthy' || risk.riskLevel === 'No margin debt') return 'is-positive';
  return 'is-negative';
}

export function getHeaderBreakevenValue(value: string): string {
  const displayValue = value.replace(/^(?:Breakeven|BE|Post-sale floor):\s*/i, '').trim();
  return displayValue || '—';
}

function getStoredMarginTrancheQuantity(tranche: unknown): number | null {
  if (!tranche || typeof tranche !== 'object') return null;
  const value = tranche as { qty?: unknown; shares?: unknown; quantity?: unknown };
  for (const candidate of [value.qty, value.shares, value.quantity]) {
    if (candidate === null || candidate === undefined || candidate === '' || typeof candidate === 'boolean') continue;
    const quantity = Number(candidate);
    if (Number.isFinite(quantity) && quantity > 0) return quantity;
  }
  return null;
}

function getTradeNetCalendarDate(timestamp: number): string {
  const parts = getDateTimeFormatter('en-CA', {
    timeZone: FREEDOM_BROKER_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(timestamp));
  const part = (type: string) => parts.find((item) => item.type === type)?.value || '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function getTranchePriceAndDate(tranche: unknown): { price: number; date: string } | null {
  if (!tranche || typeof tranche !== 'object') return null;
  const value = tranche as {
    price?: unknown; entryPrice?: unknown; averagePrice?: unknown;
    date?: unknown; purchaseDate?: unknown; entryDate?: unknown;
  };
  const price = Number(value.price ?? value.entryPrice ?? value.averagePrice);
  const rawDate = value.date ?? value.purchaseDate ?? value.entryDate;
  if (!Number.isFinite(price) || price <= 0 || typeof rawDate !== 'string' || !rawDate.trim()) return null;
  // Persisted tranche dates are broker-local calendar dates (TradeNet Armenia).
  // Broker execution timestamps may be UTC and cross midnight relative to that date.
  const date = rawDate.trim().match(/^(\d{4}-\d{2}-\d{2})(?![T\d])/)?.[1] ||
    (() => {
      const parsed = Date.parse(rawDate);
      if (!Number.isFinite(parsed)) return rawDate;
      return getTradeNetCalendarDate(parsed);
    })();
  return { price, date };
}

/**
 * Resolve all visible lot quantities together. This allows repeated price/date
 * rows (e.g. two separate GOOGL buys at 282.00 on 29 Oct) to be paired one-to-one
 * with their FIFO broker open lots instead of treating each repeated match as
 * ambiguous in isolation.
 */
export function getMarginTrancheQuantities(
  tranches: unknown[],
  brokerLots: ReturnType<typeof getActiveTranchesFromTrades> = [],
  ticker?: string
): Array<number | null> {
  const quantities = tranches.map(getStoredMarginTrancheQuantity);
  const missingByKey = new Map<string, number[]>();
  const lotsByKey = new Map<string, typeof brokerLots>();

  tranches.forEach((tranche, index) => {
    if (quantities[index] !== null) return;
    const match = getTranchePriceAndDate(tranche);
    if (!match) return;
    const key = `${match.price.toFixed(2)}|${match.date}`;
    missingByKey.set(key, [...(missingByKey.get(key) || []), index]);
  });

  brokerLots.forEach((lot) => {
    if (ticker && lot.ticker !== ticker.toUpperCase()) return;
    if (lot.averagePrice === null || !Number.isFinite(lot.averagePrice) || lot.averagePrice <= 0 || lot.purchasedAt === null) return;
    const key = `${Number(lot.averagePrice).toFixed(2)}|${getTradeNetCalendarDate(lot.purchasedAt)}`;
    lotsByKey.set(key, [...(lotsByKey.get(key) || []), lot]);
  });

  for (const [key, indices] of missingByKey) {
    const candidates = lotsByKey.get(key) || [];
    // Assign only a complete one-to-one group. An incomplete or excess broker
    // match remains unresolved rather than inventing a quantity.
    if (candidates.length !== indices.length) continue;
    indices.forEach((index, candidateIndex) => {
      const quantity = Number(candidates[candidateIndex].quantity);
      if (Number.isFinite(quantity) && quantity > 0) quantities[index] = quantity;
    });
  }

  return quantities;
}

/** Resolve one lot quantity when its broker match is unique. */
export function getMarginTrancheQuantity(
  tranche: unknown,
  brokerLots: ReturnType<typeof getActiveTranchesFromTrades> = [],
  ticker?: string
): number | null {
  return getMarginTrancheQuantities([tranche], brokerLots, ticker)[0] ?? null;
}


function MarginMarketTools({ ticker, isAdmin }: { ticker?: string; isAdmin: boolean }) {
  const language = getAppLanguage();
  const [marketDepthAvailability, setMarketDepthAvailability] = useState<MarketDepthAvailability>(() => getMarketDepthAvailability());
  useEffect(() => {
    const refreshMarketSession = () => setMarketDepthAvailability(getMarketDepthAvailability());
    const unsubscribe = subscribeMarketSessionStatus(refreshMarketSession);
    refreshMarketSession();
    const intervalId = window.setInterval(refreshMarketSession, 30_000);
    return () => {
      unsubscribe();
      window.clearInterval(intervalId);
    };
  }, []);
  const reviewLabel = ticker ? 'AI Risk Review' : 'AI Portfolio Review';
  const reviewTitle = ticker
    ? 'Review recent news and margin-position risks with Gemini'
    : 'Review recent news and risk across all margin positions with Gemini';
  const hasMarketDepthAction = Boolean(ticker && isAdmin);
  const marketDepthEnabled = marketDepthAvailability === 'available';
  const marketDepthStatusLabel = marketDepthAvailability === 'checking'
    ? 'Checking market…'
    : marketDepthAvailability === 'closed'
      ? 'Market Closed'
      : marketDepthAvailability === 'unavailable'
        ? 'Market status unavailable'
        : null;
  const marketToolsGridClass = (twoUp: boolean): string =>
    `market-tools-grid${twoUp ? ' market-tools-grid--two-up' : ''}${ticker ? ' [&_button]:min-h-11' : ''}`;

  const buyMoreAction = (
    <div class="relative min-w-0 w-full">
      <button type="button" class="market-tool-card market-tool-card--buy"
        aria-label={translateText('Simulate Buy', language)}
        onClick={() => emitUiEvent('scenario:buy-more-request', ticker ? { ticker } : {})}>
        <span class="market-tool-icon" aria-hidden="true">⇧</span>
        <span class="market-tool-copy"><strong>{translateText('Simulate Buy', language)}</strong></span>
        <span class="market-tool-affordance" aria-hidden="true">↗</span>
      </button>
      <span class="absolute right-1 bottom-1 z-10">
        <InfoTooltip label={translateText('Simulate Buy', language)} align="end">
          {translateText('Preview average entry, P&L and margin impact. No order is placed.', language)}
        </InfoTooltip>
      </span>
    </div>
  );

  const compareExitsAction = (
    <div class="relative min-w-0 w-full">
      <button type="button" class="market-tool-card market-tool-card--exit"
        aria-label={translateText('Compare Exits', language)}
        onClick={() => emitUiEvent('scenario:exit-comparison-request', ticker ? { ticker } : {})}>
        <span class="market-tool-icon" aria-hidden="true">⇄</span>
        <span class="market-tool-copy"><strong>{translateText('Compare Exits', language)}</strong></span>
        <span class="market-tool-affordance" aria-hidden="true">↗</span>
      </button>
      <span class="absolute right-1 bottom-1 z-10">
        <InfoTooltip label={translateText('Compare Exits', language)} align="end">
          {translateText('Compare hypothetical exit dates, prices and net proceeds.', language)}
        </InfoTooltip>
      </span>
    </div>
  );

  const intelligenceAction = (
    <div class="relative min-w-0 w-full">
      <button type="button" class="market-tool-card market-tool-card--ai"
        aria-label={translateText(reviewLabel, language)}
        onClick={() => emitUiEvent('margin:intelligence-request', ticker ? { ticker } : {})}>
        <span class="market-tool-icon" aria-hidden="true">✦</span>
        <span class="market-tool-copy"><strong>{translateText(reviewLabel, language)}</strong></span>
        <span class="market-tool-affordance" aria-hidden="true">↗</span>
      </button>
      <span class="absolute right-1 bottom-1 z-10">
        <InfoTooltip label={translateText(reviewLabel, language)} align="end">
          {translateText(reviewTitle, language)}
        </InfoTooltip>
      </span>
    </div>
  );

  const marketDepthAction = hasMarketDepthAction && ticker ? (
    <div class="relative min-w-0 w-full">
      <button type="button" class="market-tool-card market-tool-card--depth"
        aria-label={marketDepthEnabled
          ? translateText('Market Depth for {ticker}', language).replace('{ticker}', ticker)
          : `${translateText('Market Depth for {ticker}', language).replace('{ticker}', ticker)}: ${translateText(marketDepthStatusLabel || 'Market status unavailable', language)}`}
        disabled={!marketDepthEnabled}
        onClick={() => {
          if (!marketDepthEnabled) return;
          emitUiEvent('market:depth-request', { ticker });
        }}>
        <span class="market-tool-icon" aria-hidden="true">▤</span>
        <span class="market-tool-copy">
          <strong>{translateText('Live Order Book', language)}</strong>
          {!marketDepthEnabled && marketDepthStatusLabel && (
            <span>{translateText(marketDepthStatusLabel, language)}</span>
          )}
        </span>
        <span class="market-tool-affordance" aria-hidden="true">↗</span>
      </button>
      <span class="absolute right-1 bottom-1 z-10">
        <InfoTooltip label={translateText('Live Order Book', language)} align="end">
          {translateText('Inspect live TradeNet bids and asks. Read-only.', language)}
        </InfoTooltip>
      </span>
    </div>
  ) : null;

  return (
    <div class="portfolio-market-tools" role="group" aria-label={translateText('Portfolio actions', language)}>
      <header class="market-tools-header">
        <div class="market-tools-header-copy">
          <span class="market-tools-kicker">{translateText('MARKET TOOLS', language)}</span>
        </div>
      </header>

      <section class="market-tools-section market-tools-section--scenario" aria-label={translateText('SCENARIO PLANNING', language)}>
        <h3 class="market-tools-section-title">{translateText('SCENARIO PLANNING', language)}</h3>
        <div class={marketToolsGridClass(true)}>
          {buyMoreAction}
          {compareExitsAction}
        </div>
      </section>

      <section
        class={`market-tools-section market-tools-section--intelligence${hasMarketDepthAction ? '' : ' market-tools-section--single-action'}${ticker ? '' : ' market-tools-section--portfolio'}`}
        aria-label={translateText('MARKET INTELLIGENCE', language)}
      >
        <h3 class="market-tools-section-title">{translateText('MARKET INTELLIGENCE', language)}</h3>
        <div class={marketToolsGridClass(hasMarketDepthAction)}>
          {intelligenceAction}
          {marketDepthAction}
        </div>
      </section>

      {ticker && (
        <div class="market-tools-external" aria-label={translateText('External market research links', language)}>
          <span class="market-tools-section-title">{translateText('EXTERNAL RESEARCH', language)}</span>
          <div class="market-links-group">
            <BoardExternalLinks />
          </div>
        </div>
      )}
    </div>
  );
}

type SummaryMetricsStoreSlice = Pick<
  PortfolioState,
  | 'balance'
  | 'brokerAccountInfo'
  | 'brokerAssumptions'
  | 'brokerExecutedTrades'
  | 'cashBalance'
  | 'cashCushion'
  | 'portfolioSettings'
  | 'positions'
  | 'realizedMarginCharged'
  | 'tranches'
>;

type CombinedCalculationStoreSlice = Pick<
  PortfolioState,
  'positions' | 'balance' | 'brokerAssumptions' | 'realizedMarginCharged' | 'tranches'
>;

function selectSummaryMetricsStoreSlice(state: PortfolioState): SummaryMetricsStoreSlice {
  return {
    balance: state.balance,
    brokerAccountInfo: state.brokerAccountInfo,
    brokerAssumptions: state.brokerAssumptions,
    brokerExecutedTrades: state.brokerExecutedTrades,
    cashBalance: state.cashBalance,
    cashCushion: state.cashCushion,
    portfolioSettings: state.portfolioSettings,
    positions: state.positions,
    realizedMarginCharged: state.realizedMarginCharged,
    tranches: state.tranches
  };
}

function areSummaryMetricsStoreSlicesEqual(
  previous: SummaryMetricsStoreSlice,
  next: SummaryMetricsStoreSlice
): boolean {
  return previous.balance === next.balance &&
    previous.brokerAccountInfo === next.brokerAccountInfo &&
    previous.brokerAssumptions === next.brokerAssumptions &&
    previous.brokerExecutedTrades === next.brokerExecutedTrades &&
    previous.cashBalance === next.cashBalance &&
    previous.cashCushion === next.cashCushion &&
    previous.portfolioSettings === next.portfolioSettings &&
    previous.positions === next.positions &&
    previous.realizedMarginCharged === next.realizedMarginCharged &&
    previous.tranches === next.tranches;
}

function selectCombinedCalculationStoreSlice(state: PortfolioState): CombinedCalculationStoreSlice {
  return {
    positions: state.positions,
    balance: state.balance,
    brokerAssumptions: state.brokerAssumptions,
    realizedMarginCharged: state.realizedMarginCharged,
    tranches: state.tranches
  };
}

function areCombinedCalculationStoreSlicesEqual(
  previous: CombinedCalculationStoreSlice,
  next: CombinedCalculationStoreSlice
): boolean {
  return previous.balance === next.balance &&
    previous.brokerAssumptions === next.brokerAssumptions &&
    previous.realizedMarginCharged === next.realizedMarginCharged &&
    previous.tranches === next.tranches &&
    arePortfolioPositionsFinanciallyEqual(previous.positions, next.positions);
}

function SummaryMetricsGridView({ isAdmin }: { isAdmin: boolean }) {
  // The render slice still receives live quote updates, while accounting inputs
  // retain their previous references when only quote metadata changes.
  const state = usePortfolioSelector(
    selectSummaryMetricsStoreSlice,
    areSummaryMetricsStoreSlicesEqual
  );
  const calculationInputs = usePortfolioSelector(
    selectCombinedCalculationStoreSlice,
    areCombinedCalculationStoreSlicesEqual
  );
  const activeView = useActiveView();
  const rules = state.brokerAssumptions;
  const refreshIntervalMs = useQuoteRefreshInterval();
  const breakevenText = useBreakevenText();
  const [trancheModalOpen, setTrancheModalOpen] = useState(false);
  const trancheButtonRef = useRef<HTMLButtonElement | null>(null);
  const dailyRate = rules.annualBorrowRate / rules.dayCountBasis;
  const tickers = Object.keys(state.positions || {});
  const isCombined =
    activeView === 'COMBINED' ||
    (tickers.length !== 1 && !state.positions?.[activeView || '']);
  const [calculationClock, setCalculationClock] = useState(() => Date.now());

  useEffect(() => {
    const intervalId = window.setInterval(() => setCalculationClock(Date.now()), 60_000);
    return () => window.clearInterval(intervalId);
  }, []);

  const combinedMetrics = useMemo(() => {
    if (!isCombined) return null;
    const marginInterestTranches = calculationInputs.tranches?.length
      ? calculationInputs.tranches
      : undefined;
    return calculateCombinedMetrics(
      calculationInputs,
      rules,
      Object.keys(calculationInputs.positions || {}),
      dailyRate,
      marginInterestTranches
    );
  }, [isCombined, calculationInputs, rules, dailyRate, calculationClock]);

  if (isCombined) {
    if (!combinedMetrics) return null;
    let totalMarketValue = 0;
    let pricedMarginPositionCount = 0;
    let unpricedMarginPositionCount = 0;

    // Market valuation remains live; lot cost, commissions and margin interest
    // are derived once from the quote-independent accounting slice above.
    tickers.forEach((ticker) => {
      const position = state.positions[ticker];
      const marketPrice = getUsableMarketPrice(position.currentPrice);
      if (position.shares > 0 && marketPrice === null) {
        unpricedMarginPositionCount += 1;
      } else if (marketPrice !== null) {
        pricedMarginPositionCount += 1;
        totalMarketValue += position.shares * marketPrice;
      }
    });

    const totalInvested = combinedMetrics.totalInvested;
    const totalCommBuy = combinedMetrics.totalCommBuy;
    const totalCommSell = combinedMetrics.totalCommSell;
    const totalMarginCharged = combinedMetrics.totalMarginCharged;
    const totalComms = combinedMetrics.totalComms;
    const netTargetReturnPct = combinedMetrics.netPct;
    const totalUnrealized = tickers.length > 0 && unpricedMarginPositionCount === 0 &&
      Number.isFinite(totalMarketValue) && Number.isFinite(totalInvested)
      ? totalMarketValue - totalInvested
      : null;
    const unrealizedPct = totalUnrealized !== null && totalInvested > 0
      ? (totalUnrealized / totalInvested) * 100
      : Number.NaN;
    const totalDebt = isValidSignedAccountBalance(state.balance)
      ? Math.max(0, -Number(state.balance))
      : Number.NaN;
    const dailyAccrual = totalDebt * dailyRate;

    const tranchesText =
      tickers.length > 0
        ? tickers
          .map((t) => `${t}: ${state.positions![t].shares}sh @ PT ${formatUSD(state.positions![t].pt)}`)
          .join(' | ')
        : translateText('None', getAppLanguage());

    const investedText = `${formatUSD(totalInvested)} | ${translateText('Across {count} assets', getAppLanguage()).replace('{count}', String(tickers.length))}`;
    const unSign = totalUnrealized !== null && totalUnrealized >= 0 ? '+' : '';
    const commsText = `${formatUSD(totalComms)} (${formatUSD(totalCommBuy)} ${translateText('buy', getAppLanguage())} / ${formatUSD(
      totalCommSell
    )} ${translateText('sell', getAppLanguage())})`;
    const marginChargedText = `${formatUSD(totalMarginCharged)}`;

    const quoteSummary = summarizeQuoteFreshness(
      tickers.map((ticker) => {
        const position = state.positions![ticker];
        return getUsableMarketPrice(position.currentPrice) === null
          ? { ...position, quoteUpdatedAt: undefined, quoteSource: undefined, quoteDetails: undefined }
          : position;
      }),
      Date.now(),
      refreshIntervalMs
    );
    const quoteMetaText = quoteSummary.total > 0
      ? translateText('Margin quote coverage', getAppLanguage()) + ' · ' + formatQuoteFreshnessSummary(quoteSummary)
      : translateText('No margin positions', getAppLanguage());
    const quoteStatusLabel = translateText('Quote status', getAppLanguage()) + ': ' + quoteMetaText;
    const quoteCoverageClass = unpricedMarginPositionCount > 0 || quoteSummary.stale > 0 || quoteSummary.unknown > 0 || quoteSummary.unavailable > 0
      ? 'text-amber-300'
      : quoteSummary.delayed > 0 ? 'text-sky-300' : 'text-emerald-400';
    const valuation = calculatePortfolioValuation({
      signedAccountBalance: state.balance,
      freeCash: state.cashCushion?.freeCash,
      marginPositions: tickers.map((ticker) => state.positions![ticker]),
      cashHoldings: state.cashCushion?.holdings || []
    });
    const cashHoldingsForQuotes = (state.cashCushion?.holdings || [])
      .filter((holding) => Number(holding.shares) > 0)
      .map((holding) =>
        (getUsableMarketPrice(holding.currentPrice) ?? getUsableMarketPrice(holding.price)) === null
          ? { ...holding, quoteUpdatedAt: undefined, quoteSource: undefined, quoteDetails: undefined }
          : holding
      );
    const valuationQuoteHoldings = [
      ...tickers.map((ticker) => {
        const position = state.positions![ticker];
        return getUsableMarketPrice(position.currentPrice) === null
          ? { ...position, quoteUpdatedAt: undefined, quoteSource: undefined, quoteDetails: undefined }
          : position;
      }),
      ...cashHoldingsForQuotes
    ];
    const valuationQuoteSummary = summarizeQuoteFreshness(
      valuationQuoteHoldings,
      Date.now(),
      refreshIntervalMs
    );
    const hasCurrentBrokerUsdBalance = state.brokerAccountInfo?.loaded === true &&
      Array.isArray(state.brokerAccountInfo.balances) &&
      state.brokerAccountInfo.balances.some((balance) =>
        String(balance.currency ?? '').toUpperCase() === 'USD' &&
        isValidSignedAccountBalance(balance.amount)
      );
    const brokerBalanceIsStale = isBrokerAccountBalanceProvisional({
      loaded: state.brokerAccountInfo?.loaded,
      status: state.brokerAccountInfo?.status,
      quality: state.brokerAccountInfo?.quality,
      hasCurrentUsdBalance: hasCurrentBrokerUsdBalance
    });
    const valuationStatus = getPortfolioValuationReliability({
      accountBalanceAvailable: valuation.accountBalanceAvailable,
      freeCashAvailable: valuation.freeCashAvailable,
      accountBalanceStale: brokerBalanceIsStale,
      unpricedHoldings: valuation.unpricedHoldings,
      staleQuotes: valuationQuoteSummary.stale,
      delayedQuotes: valuationQuoteSummary.delayed,
      unknownQuotes: valuationQuoteSummary.unknown,
      unavailableQuotes: valuationQuoteSummary.unavailable
    });
    const totalAccountEquity = valuation.equity;
    const totalAccountAssets = valuation.totalHoldingsValue + valuation.cashBalance;
    const equityInputsAvailable = valuation.accountBalanceAvailable && valuation.freeCashAvailable;
    const equityPct = equityInputsAvailable && totalAccountAssets > 0
      ? (totalAccountEquity / totalAccountAssets) * 100
      : Number.NaN;
    const equityText = equityInputsAvailable
      ? formatUSD(totalAccountEquity) + ' (' + (Number.isFinite(equityPct) ? equityPct.toFixed(2) + '%' : 'N/A') + ')'
      : translateText('Account balance or free cash unavailable', getAppLanguage());

    const riskObservationValues: unknown[] = [
      state.brokerAccountInfo?.observedAt,
      ...valuationQuoteHoldings.map(holding => holding.quoteDetails?.sourceTimestamp)
    ];
    const riskObservedAt = riskObservationValues.length > 0 &&
      riskObservationValues.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
      ? Math.min(...riskObservationValues as number[])
      : null;
    const riskReceiptValues: unknown[] = [
      ...(state.brokerAccountInfo?.loaded ? [state.brokerAccountInfo.receivedAt] : []),
      ...valuationQuoteHoldings.map(holding => holding.quoteUpdatedAt ?? holding.quoteDetails?.receivedAt)
    ];
    const riskReceivedAt = riskReceiptValues.length > 0 &&
      riskReceiptValues.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
      ? Math.min(...riskReceiptValues as number[])
      : null;
    const riskFreshness = valuationQuoteSummary.stale > 0
      ? 'stale'
      : valuationQuoteSummary.delayed > 0
        ? 'delayed'
        : valuationQuoteSummary.unknown > 0 || valuationQuoteSummary.unavailable > 0 || valuationQuoteSummary.total === 0
          ? 'unknown'
          : 'fresh';
    const risk = computeMarginRiskDisplay({
      currency: 'USD',
      positionIntegrityComplete: !hasUnresolvedBrokerPositionIntegrity(state.brokerAccountInfo),
      longExposure: valuation.totalHoldingsValue,
      shortExposure: 0,
      cashBalance: valuation.cashBalance,
      marginDebt: valuation.marginDebt,
      // Current client data does not expose broker-confirmed eligible collateral.
      // Use account cash only as an explicitly provisional assumption; securities
      // in the cash cushion remain long exposure, not assumed collateral.
      eligibleCollateral: valuation.cashBalance,
      eligibleCollateralSource: 'configured-assumption',
      assumptions: rules,
      accountEquityHealthReferenceRatio: state.portfolioSettings?.accountEquityHealthReferenceRatio,
      quality: valuationStatus,
      freshness: riskFreshness,
      observedAt: riskObservedAt,
      receivedAt: riskReceivedAt,
      calculatedAt: Date.now()
    });

    const unpricedCashHoldingCount = Math.max(0, valuation.unpricedHoldings - unpricedMarginPositionCount);
    const marginQuoteIssueTickers = tickers.filter((ticker) => {
      const position = state.positions![ticker];
      return Number(position.shares) > 0 &&
        getQuoteFreshness(position, Date.now(), refreshIntervalMs) !== 'fresh';
    });
    const dataQualityLabel = valuationStatus === 'incomplete'
      ? 'Incomplete'
      : risk.status === 'unavailable'
        ? 'Unavailable'
        : valuationStatus === 'provisional' || risk.status === 'provisional'
          ? 'Provisional estimate'
          : 'Current';
    const dataQualityStatus = valuationStatus === 'incomplete'
      ? 'incomplete'
      : risk.status === 'unavailable'
        ? 'unavailable'
        : valuationStatus === 'provisional' || risk.status === 'provisional'
          ? 'provisional'
          : 'current';
    const dataQualityHasIssues = unpricedMarginPositionCount > 0 || unpricedCashHoldingCount > 0 ||
      valuationQuoteSummary.stale > 0 || valuationQuoteSummary.delayed > 0 ||
      valuationQuoteSummary.unknown > 0 || valuationQuoteSummary.unavailable > 0 ||
      brokerBalanceIsStale || risk.status !== 'available';

    return (
      <>
        <section class="portfolio-header-kpis text-center" aria-label={translateText('Portfolio key indicators', getAppLanguage())}>
          <div class="grid min-w-0 w-full grid-cols-2 gap-x-2 gap-y-1.5 sm:gap-x-3 sm:gap-y-2 xl:grid-cols-4">
            <div class="col-span-2 min-w-0 xl:col-span-4">
              <PortfolioHeaderMetric
                metric="account-equity"
                label={translateText('Account equity', getAppLanguage())}
                value={equityText}
              />
            </div>
            <PortfolioHeaderMetric
              metric="margin-market-value"
              label={translateText('Margin position value', getAppLanguage())}
              value={tickers.length > 0 && pricedMarginPositionCount > 0
                ? (unpricedMarginPositionCount > 0 ? '≥' : '') + formatUSD(totalMarketValue)
                : '—'}
              valueClass={unpricedMarginPositionCount > 0 ? 'is-warning' : ''}
              detail={unpricedMarginPositionCount > 0
                ? translateText('Some Margin positions are not priced', getAppLanguage())
                : translateText('Based on tracked Margin positions', getAppLanguage())}
            />
            <PortfolioHeaderMetric
              metric="gross-unrealized-pnl"
              label={translateText('Gross unrealized P&L', getAppLanguage())}
              value={totalUnrealized !== null && Number.isFinite(totalUnrealized) && Number.isFinite(unrealizedPct)
                ? (totalUnrealized >= 0 ? '+' : '') + formatUSD(totalUnrealized)
                : '—'}
              valueClass={totalUnrealized === null ? 'is-muted' : totalUnrealized >= 0 ? 'is-positive' : 'is-negative'}
              detail={Number.isFinite(unrealizedPct) && totalInvested > 0
                ? (unrealizedPct >= 0 ? '+' : '') + unrealizedPct.toFixed(2) + '% ' + translateText('on cost basis', getAppLanguage())
                : translateText('Requires complete quotes and cost basis', getAppLanguage())}
            />
            <PortfolioHeaderMetric
              metric="margin-debt"
              label={translateText('Margin Debt', getAppLanguage())}
              value={totalDebt > 0 ? '-' + formatUSD(totalDebt) : formatUSD(0)}
              valueId="boardMargin"
              valueClass={totalDebt > 0 ? 'is-negative' : 'is-muted'}
              detail={formatUSD(dailyAccrual) + ' ' + translateText('per day', getAppLanguage()) + ' @ ' + (dailyRate * 100).toFixed(4) + '%'}
            />
            <PortfolioHeaderMetric
              metric="margin-risk"
              label={translateText('Margin Risk', getAppLanguage())}
              value={risk.summaryText.split(' · ')[0]}
              valueClass={getHeaderRiskValueClass(risk)}
              detail={getHeaderRiskDetail(risk)}
            />
          </div>
        </section>
        <section class="portfolio-scenario-outlook" aria-label={translateText('Scenario outlook', getAppLanguage())}>
          <h2 class="portfolio-section-heading">{translateText('Scenario outlook', getAppLanguage())}</h2>
          <div class="portfolio-scenario-outlook__grid">
            <PortfolioHeaderMetric
              metric="net-target-return"
              label={translateText('Net return at targets', getAppLanguage())}
              value={totalInvested > 0 ? (netTargetReturnPct >= 0 ? '+' : '') + netTargetReturnPct.toFixed(2) + '%' : '—'}
              valueId="boardNetTargetReturn"
              valueClass={totalInvested <= 0 ? 'is-muted' : netTargetReturnPct >= 0 ? 'is-positive' : 'is-negative'}
              detail={translateText('After modeled commissions and financing', getAppLanguage())}
            />
            <PortfolioHeaderMetric
              metric="carry-break-even"
              label={translateText('Post-sale balance floor', getAppLanguage())}
              value={getHeaderBreakevenValue(breakevenText)}
              valueId="daysToBreakeven"
              valueTitle={translateText('Estimated time until post-sale balance breaches the configured floor', getAppLanguage())}
              valueClass="is-carry"
            />
          </div>
        </section>


        <DataQualityNotice
          title={translateText('Risk data quality', getAppLanguage())}
          status={dataQualityStatus}
          statusLabel={translateText(dataQualityLabel, getAppLanguage())}
          className="portfolio-data-quality-summary"
        >
          <div class="portfolio-data-quality-summary__issues">
            {marginQuoteIssueTickers.map((ticker) => {
              const position = state.positions![ticker];
              const quoteStatus = getUsableMarketPrice(position.currentPrice) === null
                ? 'unavailable'
                : getQuoteFreshness(position, Date.now(), refreshIntervalMs);
              return (
                <button
                  key={ticker}
                  type="button"
                  onClick={() => emitUiEvent('portfolio:set-active-view', { view: ticker })}
                  aria-label={translateText('Open Margin position {ticker}', getAppLanguage()).replace('{ticker}', ticker)}
                >
                  {ticker} · {translateText(quoteStatus, getAppLanguage())}
                </button>
              );
            })}
            {unpricedCashHoldingCount > 0 && (
              <button type="button" onClick={() => emitUiEvent('portfolio:set-active-view', { view: 'BALANCE' })}>
                {translateText('Review Balance holdings ({count})', getAppLanguage()).replace('{count}', String(unpricedCashHoldingCount))}
              </button>
            )}
            {valuationQuoteSummary.stale > 0 && <span>{translateText('{count} stale quotes', getAppLanguage()).replace('{count}', String(valuationQuoteSummary.stale))}</span>}
            {valuationQuoteSummary.delayed > 0 && <span>{translateText('{count} delayed quotes', getAppLanguage()).replace('{count}', String(valuationQuoteSummary.delayed))}</span>}
            {valuationQuoteSummary.unknown > 0 && <span>{translateText('{count} quotes with unknown freshness', getAppLanguage()).replace('{count}', String(valuationQuoteSummary.unknown))}</span>}
            {brokerBalanceIsStale && <span>{translateText('Broker balance stale', getAppLanguage())}</span>}
            {!dataQualityHasIssues && <span>{translateText('All tracked quote inputs are current.', getAppLanguage())}</span>}
          </div>
          <p>{translateText('Missing or stale inputs are not treated as zero.', getAppLanguage())}</p>
          {risk.status === 'provisional' && (
            <p class="margin-risk-confidence-note">
              {translateText('Risk is provisional because at least one valuation or broker margin input is assumption-based, stale, delayed or unknown.', getAppLanguage())}
            </p>
          )}
        </DataQualityNotice>

        <div class="portfolio-risk-tools-row">
          <div class="portfolio-health-summary-column">
            <h2 class="portfolio-section-heading">{translateText('Risk & financing', getAppLanguage())}</h2>
            <section class="portfolio-micro-summary portfolio-micro-summary--redesigned" aria-label={translateText('Portfolio financial summary', getAppLanguage())}>
              <div class="portfolio-micro-column portfolio-micro-market" role="group" aria-label={translateText('MARKET VALUATION', getAppLanguage())}>
                <div class="portfolio-micro-row portfolio-micro-market-primary">
                  <span class="portfolio-metric-label text-[10px]">{translateText('Market Value / Return', getAppLanguage())}</span>
                  <span id="boardPrice" class="portfolio-metric-value text-xs sm:text-sm">
                    {unpricedMarginPositionCount > 0 ? (
                      <>
                        {pricedMarginPositionCount > 0 ? `≥${formatUSD(totalMarketValue)} · ${translateText('Priced market value', getAppLanguage())}` : '—'}
                        <br></br><span class="block text-amber-300">
                          {translateText('Unrealized return unavailable', getAppLanguage())} ({translateText('Unpriced positions', getAppLanguage())}: {unpricedMarginPositionCount})
                        </span>
                      </>
                    ) : totalUnrealized !== null && Number.isFinite(unrealizedPct) ? (
                      <>
                        {formatUSD(totalMarketValue)} -{' '}
                        <span class={totalUnrealized >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                          {unSign}{formatUSD(totalUnrealized)} ({unSign}{unrealizedPct.toFixed(2)}%)
                        </span>
                      </>
                    ) : (
                      <>
                        {formatUSD(totalMarketValue)}
                        <br></br><span class="block text-amber-300">
                          {translateText('Gross unrealized P&L unavailable', getAppLanguage())}
                        </span>
                      </>
                    )}
                  </span>
                </div>
                {tickers.length > 0 && (
                  <div class="mt-2 space-y-1 border-t border-slate-800/70 pt-2" aria-label={translateText('Ticker market context', getAppLanguage())}>
                    {tickers.map((ticker) => {
                      const position = state.positions![ticker];
                      const dailyMeta = getDailyQuoteMeta(position.quoteDetails);
                      const marketPrice = getUsableMarketPrice(position.currentPrice);
                      return (
                        <div key={ticker} class="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[10px]">
                          <span class="font-semibold text-slate-300">
                            {ticker} · {marketPrice !== null ? formatUSD(position.shares * marketPrice) : '—'}
                            <span class="inline-flex flex-wrap items-center gap-1.5 align-middle">
                              {dailyMeta && <span class={dailyMeta.className}>{dailyMeta.text}</span>}
                              <QuoteVolumeBadge volumeValue={position.quoteDetails?.volumeValue} currency={position.quoteDetails?.currency} lastTradeTime={position.quoteDetails?.lastTradeTime} serverTime={position.quoteDetails?.serverTime} isAdmin={isAdmin} />
                            </span>
                          </span>
                          <span class="text-slate-500">{formatQuoteMetadata(position, refreshIntervalMs)}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
                <span id="boardDailyQuote" class="block text-[10px] text-slate-500"></span>
                <span id="boardQuoteMeta" class={`portfolio-micro-quote-meta inline-flex items-center gap-1.5 text-[10px] ${quoteCoverageClass}`} aria-label={quoteStatusLabel}>
                  <span class="text-slate-400"> · </span><span>{quoteMetaText}</span>
                </span>
              </div>
              <div class="portfolio-micro-column portfolio-micro-basis" role="group" aria-label={translateText('POSITION BASIS', getAppLanguage())}>
                <div class="portfolio-micro-row">
                  <span class="portfolio-metric-label text-[10px]">{translateText('Shares / Your PT', getAppLanguage())}</span>
                  <span id="boardTranches" class="portfolio-metric-value text-xs sm:text-sm">{tranchesText}</span>
                </div>
                <div class="portfolio-micro-row">
                  <span class="portfolio-metric-label text-[10px]">{translateText('Total Invested', getAppLanguage())}</span>
                  <span id="boardInvested" class="portfolio-metric-value text-xs sm:text-sm">{investedText}</span>
                </div>

                <div class="portfolio-micro-costs" role="group" aria-label={translateText('Fees & accrued interest', getAppLanguage())}>
                  <div class="portfolio-micro-row">
                    <span class="portfolio-metric-label text-[10px]">{translateText('Total Comm.', getAppLanguage())}</span>
                    <span id="boardComms" class="portfolio-metric-value text-xs sm:text-sm">{commsText}</span>
                  </div>
                  <div class="portfolio-micro-row">
                    <span class="portfolio-metric-label text-[10px]">{translateText('Accrued Margin Interest', getAppLanguage())}</span>
                    <span id="boardMarginCharged" class="portfolio-metric-value text-xs sm:text-sm">{marginChargedText}</span>
                  </div>
                </div>
              </div>
            </section>
            <MarginRiskGaugeCard
              scope="account"
              equityPct={equityPct}
              risk={risk}
              equityText={equityText}
              collateralText={formatUSD(valuation.cashBalance)}
              rules={rules}
              healthReferenceRatio={state.portfolioSettings?.accountEquityHealthReferenceRatio}
              valuationStatus={valuationStatus}
              accountBalanceAvailable={valuation.accountBalanceAvailable}
              unpricedHoldings={valuation.unpricedHoldings}
            />
          </div>
          <div class="portfolio-market-tools-row">
            <MarginMarketTools isAdmin={isAdmin} />
          </div>
        </div>
        <CombinedPositionsTable positions={state.positions} refreshIntervalMs={refreshIntervalMs} isAdmin={isAdmin} />
      </>
    );
  }

  // Single Ticker View
  const selectedTicker = activeView && state.positions?.[activeView] ? activeView : tickers[0];
  const pos = state.positions?.[selectedTicker];
  if (!pos) return null;

  const selectedCostBasis = resolveMarginPositionCostBasis(pos);
  const allocationBasis = resolveMarginPositionAllocationBasis(state.positions, selectedTicker);
  const totalInvested = selectedCostBasis.costBasis ?? Number.NaN;
  const avgPrice = selectedCostBasis.averageEntryPrice ?? Number.NaN;
  const valSell = pos.shares * pos.pt;
  const commSell = calculateCommission(pos.shares, valSell, resolveCommissionConfig(rules));
  const totalComms = pos.commBuy + commSell;

  const weight = allocationBasis.selectedWeight ?? Number.NaN;

  const signedAccountBalance = isValidSignedAccountBalance(state.balance)
    ? Number(state.balance)
    : Number.NaN;
  const freeCashInput = state.cashCushion?.freeCash === undefined
    ? state.cashBalance
    : state.cashCushion.freeCash;
  const totalAccountDebt = Number.isFinite(signedAccountBalance)
    ? Math.max(0, -signedAccountBalance)
    : Number.NaN;
  const allocatedDebt = Number.isFinite(totalAccountDebt) && Number.isFinite(weight) ? totalAccountDebt * weight : Number.NaN;
  const freeCashBalance = isValidFreeCashInput(freeCashInput)
    ? Math.max(0, Number(freeCashInput ?? 0))
    : Number.NaN;
  const brokerCashBalance = Number.isFinite(signedAccountBalance)
    ? Math.max(0, signedAccountBalance)
    : Number.NaN;
  const cashCushionValue = getCashCushionValueFromState(state);
  const cashHoldingsMarketValue = Number.isFinite(cashCushionValue) && Number.isFinite(freeCashBalance) ? Math.max(0, cashCushionValue - freeCashBalance) : Number.NaN;
  const allocatedCashBalance = Number.isFinite(weight) && Number.isFinite(freeCashBalance) && Number.isFinite(brokerCashBalance) ? (freeCashBalance + brokerCashBalance) * weight : Number.NaN;
  const allocatedCashHoldingsValue = Number.isFinite(weight) && Number.isFinite(cashHoldingsMarketValue) ? cashHoldingsMarketValue * weight : Number.NaN;
  const allocatedDailyAccrual = Number.isFinite(allocatedDebt) && Number.isFinite(dailyRate) ? allocatedDebt * dailyRate : Number.NaN;
  const tranches =
    pos.tranches && pos.tranches.length > 0
      ? pos.tranches
      : (state.tranches && state.tranches.length > 0 ? state.tranches : []);
  const posMarginCharged = Number.isFinite(allocatedDebt) && Number.isFinite(totalAccountDebt)
    ? calculateMarginInterest(tranches, { dailyRate, marginDebt: allocatedDebt, totalDebt: totalAccountDebt })
    : Number.NaN;

  const usableMarketPrice = getUsableMarketPrice(pos.currentPrice);
  // Keep a zero market value for conservative risk calculations when no usable
  // quote exists, but never display that fallback as a real market price or P&L.
  const currentMktVal = usableMarketPrice === null ? 0 : pos.shares * usableMarketPrice;
  const unrealized = usableMarketPrice === null || selectedCostBasis.status !== 'complete' ? null : currentMktVal - totalInvested;
  const unrealizedPct = usableMarketPrice !== null && Number.isFinite(avgPrice) && avgPrice > 0 ? ((usableMarketPrice - avgPrice) / avgPrice) * 100 : null;

  const positionTranches = pos.tranches || [];
  const persistedBrokerTrades = freedomBrokerAdapter.normalizeExecutions(loadSavedHistory().brokerExecutedTrades, { source: 'cache' }).data;
  const brokerTrades = Array.isArray(state.brokerExecutedTrades) && state.brokerExecutedTrades.length
    ? state.brokerExecutedTrades
    : persistedBrokerTrades;
  const brokerOpenLots = getActiveTranchesFromTrades(
    brokerTrades,
    state.brokerAccountInfo,
    resolveCommissionConfig(rules),
    false
  );
  const trancheQuantities = getMarginTrancheQuantities(positionTranches, brokerOpenLots, pos.ticker);
  const hiddenTrancheCount = positionTranches.length;

  const investedText = selectedCostBasis.status === 'complete' ? `${formatUSD(totalInvested)} | ${formatUSD(avgPrice)}` : '—';
  const unrealizedValueAvailable = unrealized !== null && Number.isFinite(unrealized) &&
    unrealizedPct !== null && Number.isFinite(unrealizedPct);
  const unrealizedText = unrealizedValueAvailable
    ? (unrealized! > 0 ? '+' : unrealized! < 0 ? '−' : '') + formatUSD(Math.abs(unrealized!))
    : '—';
  const unrealizedValueClass = !unrealizedValueAvailable
    ? 'is-muted'
    : unrealized! > 0 ? 'is-positive' : unrealized! < 0 ? 'is-negative' : 'is-muted';
  const unrealizedPercentText = unrealizedValueAvailable
    ? (unrealizedPct! > 0 ? '+' : unrealizedPct! < 0 ? '−' : '') +
      Math.abs(unrealizedPct!).toFixed(2) + '% ' + translateText('on cost basis', getAppLanguage())
    : '';
  const commsText = `${formatUSD(totalComms)} (${formatUSD(pos.commBuy)} ${translateText('buy', getAppLanguage())} / ${formatUSD(
    commSell
  )} ${translateText('sell', getAppLanguage())})`;
  const marginChargedText = Number.isFinite(posMarginCharged) ? formatUSD(posMarginCharged) : '—';
  const cashUnpricedHoldingCount = (state.cashCushion?.holdings || []).filter((holding) => {
    const shares = Number(holding.shares);
    const marketPrice = getUsableMarketPrice(holding.currentPrice) ?? getUsableMarketPrice(holding.price);
    return Number.isFinite(shares) && shares > 0 && marketPrice === null;
  }).length;
  const positionUnpricedHoldingCount = (usableMarketPrice === null ? 1 : 0) + cashUnpricedHoldingCount;
  const cashHoldingsForQuotes = (state.cashCushion?.holdings || [])
    .filter((holding) => Number(holding.shares) > 0)
    .map((holding) =>
      (getUsableMarketPrice(holding.currentPrice) ?? getUsableMarketPrice(holding.price)) === null
        ? { ...holding, quoteUpdatedAt: undefined, quoteSource: undefined, quoteDetails: undefined }
        : holding
    );
  const positionQuoteHolding = usableMarketPrice === null
    ? { ...pos, quoteUpdatedAt: undefined, quoteSource: undefined, quoteDetails: undefined }
    : pos;
  const positionQuoteSummary = summarizeQuoteFreshness(
    [positionQuoteHolding, ...cashHoldingsForQuotes],
    Date.now(),
    refreshIntervalMs
  );
  const accountBalanceAvailable = isValidSignedAccountBalance(state.balance);
  const freeCashAvailable = isValidFreeCashInput(freeCashInput);
  const hasCurrentBrokerUsdBalance = state.brokerAccountInfo?.loaded === true &&
    Array.isArray(state.brokerAccountInfo.balances) &&
    state.brokerAccountInfo.balances.some((balance) =>
      String(balance.currency ?? '').toUpperCase() === 'USD' &&
      isValidSignedAccountBalance(balance.amount)
    );
  const brokerBalanceIsStale = isBrokerAccountBalanceProvisional({
    loaded: state.brokerAccountInfo?.loaded,
    status: state.brokerAccountInfo?.status,
    quality: state.brokerAccountInfo?.quality,
    hasCurrentUsdBalance: hasCurrentBrokerUsdBalance
  });
  const positionValuationStatus = getPortfolioValuationReliability({
    accountBalanceAvailable,
    freeCashAvailable,
    accountBalanceStale: brokerBalanceIsStale,
    unpricedHoldings: positionUnpricedHoldingCount,
    staleQuotes: positionQuoteSummary.stale,
    delayedQuotes: positionQuoteSummary.delayed,
    unknownQuotes: positionQuoteSummary.unknown,
    unavailableQuotes: positionQuoteSummary.unavailable
  });
  const riskValuationStatus = allocationBasis.status !== 'complete' || !Number.isFinite(allocatedDebt) ? 'incomplete' : positionValuationStatus;
  const allocatedLongExposure = currentMktVal + allocatedCashHoldingsValue;
  const positionAssets = allocatedLongExposure + allocatedCashBalance;
  const positionEquity = positionAssets - allocatedDebt;
  const equityInputsAvailable = accountBalanceAvailable && freeCashAvailable && riskValuationStatus !== 'incomplete' &&
    Number.isFinite(positionEquity) && Number.isFinite(positionAssets) && positionAssets > 0;
  const equityPct = equityInputsAvailable ? (positionEquity / positionAssets) * 100 : Number.NaN;
  const equityText = equityInputsAvailable
    ? `${formatUSD(positionEquity)} (${Number.isFinite(equityPct) ? equityPct.toFixed(2) + "%" : "N/A"})`
    : translateMarginText('Allocated equity unavailable', getAppLanguage());
  const inputUnavailableReason = allocationBasis.status !== 'complete'
    ? 'Allocated position risk is unavailable because complete, quantity-matched cost basis is required for every open Margin position.'
    : undefined;

  const riskObservationValues: unknown[] = [
    state.brokerAccountInfo?.observedAt,
    pos.quoteDetails?.sourceTimestamp,
    ...(cashHoldingsForQuotes.map(holding => holding.quoteDetails?.sourceTimestamp))
  ];
  const riskObservedAt = riskObservationValues.length > 0 &&
    riskObservationValues.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
    ? Math.min(...riskObservationValues as number[])
    : null;
  const riskReceiptValues: unknown[] = [
    ...(state.brokerAccountInfo?.loaded ? [state.brokerAccountInfo.receivedAt] : []),
    pos.quoteUpdatedAt ?? pos.quoteDetails?.receivedAt,
    ...cashHoldingsForQuotes.map(holding => holding.quoteUpdatedAt ?? holding.quoteDetails?.receivedAt)
  ];
  const riskReceivedAt = riskReceiptValues.length > 0 &&
    riskReceiptValues.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
    ? Math.min(...riskReceiptValues as number[])
    : null;
  const riskFreshness = positionQuoteSummary.stale > 0
    ? 'stale'
    : positionQuoteSummary.delayed > 0
      ? 'delayed'
      : positionQuoteSummary.unknown > 0 || positionQuoteSummary.unavailable > 0
        ? 'unknown'
        : 'fresh';
  const risk = computeMarginRiskDisplay({
    currency: 'USD',
    positionIntegrityComplete: !hasUnresolvedBrokerPositionIntegrity(state.brokerAccountInfo),
    longExposure: allocatedLongExposure,
    shortExposure: 0,
    cashBalance: allocatedCashBalance,
    marginDebt: allocatedDebt,
    eligibleCollateral: allocatedCashBalance,
    eligibleCollateralSource: 'configured-assumption',
    assumptions: rules,
    accountEquityHealthReferenceRatio: state.portfolioSettings?.accountEquityHealthReferenceRatio,
    quality: riskValuationStatus,
    freshness: riskFreshness,
    observedAt: riskObservedAt,
    receivedAt: riskReceivedAt,
    calculatedAt: Date.now()
  });
  const positionRiskValue = allocationBasis.status === 'complete' ? risk.summaryText.split(' · ')[0] : translateText('Unavailable', getAppLanguage());
  const positionRiskDetail = allocationBasis.status === 'complete'
    ? getHeaderRiskDetail(risk)
    : translateMarginText('Position allocations require complete, quantity-matched open lots across all Margin positions.', getAppLanguage());

  return (
    <>

      <section id="tickerPositionOverview" data-testid="ticker-position-facts" class="ticker-position-overview rounded-xl border border-cyan-900/40 bg-cyan-950/10 p-2.5 sm:p-4" aria-labelledby="tickerPositionOverviewTitle">
        <h2 id="tickerPositionOverviewTitle" class="portfolio-section-heading">{translateText('Position overview', getAppLanguage())}</h2>
        <div class="portfolio-header-kpis text-center" aria-label={translateText('Position overview', getAppLanguage())}>
          <PortfolioHeaderMetric
            metric="position-open-shares"
            label={translateText('Open shares', getAppLanguage())}
            value={Number.isFinite(pos.shares) && pos.shares > 0
              ? pos.shares.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: 3 })
              : '—'}
          />
          <PortfolioHeaderMetric
            metric="position-last-price"
            label={translateText('Last price', getAppLanguage())}
            value={usableMarketPrice !== null ? formatUSD(usableMarketPrice) : '—'}
            valueClass={usableMarketPrice === null ? 'is-muted' : ''}
          />
          <PortfolioHeaderMetric
            metric="position-market-value"
            label={translateText('Market value', getAppLanguage())}
            value={usableMarketPrice !== null ? formatUSD(currentMktVal) : '—'}
            valueClass={usableMarketPrice === null ? 'is-muted' : ''}
          />
          <PortfolioHeaderMetric
            metric="position-gross-unrealized-pnl"
            label={translateText('Gross unrealized P&L', getAppLanguage())}
            value={unrealizedText}
            valueClass={unrealizedValueClass}
            detail={unrealizedValueAvailable
              ? unrealizedPercentText
              : translateText('Requires complete quotes and cost basis', getAppLanguage())}
          />
        </div>
        <p class="ticker-position-overview__note">{translateText('Gross unrealized P&L is before commissions and financing.', getAppLanguage())}</p>
      </section>


      <section id="tickerAccountContext" class="ticker-account-context" aria-labelledby="tickerAccountContextTitle">
        <div class="ticker-account-context__header">
          <h2 id="tickerAccountContextTitle" class="portfolio-section-heading">{translateText('Risk & financing estimates', getAppLanguage())}</h2>
          <p class="ticker-account-context__note">{translateText('Single-ticker figures allocate account-level cash and debt by invested-cost weight. They are estimates, not broker-reported per-position margin.', getAppLanguage())}</p>
        </div>
        <div class="portfolio-header-kpis text-center" aria-label={translateText('Risk & financing estimates', getAppLanguage())}>
          <PortfolioHeaderMetric
            metric="allocated-equity"
            label={translateMarginText('Allocated equity', getAppLanguage())}
            value={equityText}
          />
          <PortfolioHeaderMetric
            metric="margin-debt"
            label={translateMarginText('Allocated margin debt', getAppLanguage())}
            value={Number.isFinite(allocatedDebt)
              ? allocatedDebt > 0 ? '-' + formatUSD(allocatedDebt) : formatUSD(0)
              : '—'}
            valueId="boardMargin"
            valueClass={!Number.isFinite(allocatedDebt) ? 'is-muted' : allocatedDebt > 0 ? 'is-negative' : 'is-muted'}
            detail={Number.isFinite(allocatedDailyAccrual)
              ? formatUSD(allocatedDailyAccrual) + ' ' + translateText('per day', getAppLanguage()) + (totalAccountDebt > 0 ? ' · ' + ((allocatedDebt / totalAccountDebt) * 100).toFixed(0) + '% ' + translateText('of total debt', getAppLanguage()) : '')
              : translateText('Allocated margin debt unavailable', getAppLanguage())}
          />
          <PortfolioHeaderMetric
            metric="margin-risk"
            label={translateMarginText('Position risk estimate', getAppLanguage())}
            value={positionRiskValue}
            valueClass={allocationBasis.status !== 'complete' ? 'is-muted' : getHeaderRiskValueClass(risk)}
            detail={positionRiskDetail}
          />
        </div>
      </section>

      <div id="tickerRiskTools" class="portfolio-risk-tools-row">
        <div class="portfolio-health-summary-column">
          <section class="portfolio-micro-summary portfolio-micro-summary--redesigned portfolio-micro-summary--basis-only" aria-label={translateText('Portfolio financial summary', getAppLanguage())}>
            <div class="portfolio-micro-column portfolio-micro-basis" role="group" aria-label={translateText('POSITION BASIS', getAppLanguage())}>
              <div class="portfolio-micro-row portfolio-micro-tranches-row">
                <span class="portfolio-metric-label text-[10px]">{translateText('Tranches', getAppLanguage())}</span>
                <div id="boardTranches" class="portfolio-metric-value portfolio-tranches-value text-xs sm:text-sm">
                  {hiddenTrancheCount > 0 ? (
                    <button
                      ref={trancheButtonRef}
                      type="button"
                      class="tranche-details-trigger"
                      aria-haspopup="dialog"
                      aria-controls="trancheDetailsDialog"
                      aria-label={translateText('View {count} tranches', getAppLanguage()).replace('{count}', String(hiddenTrancheCount))}
                      data-tranche-details-trigger
                      data-tranche-count={hiddenTrancheCount}
                      onClick={() => setTrancheModalOpen(true)}
                    >
                      <span>{translateText('View {count} tranches', getAppLanguage()).replace('{count}', String(hiddenTrancheCount))}</span>
                      <span class="tranche-details-trigger-icon" aria-hidden="true">↗</span>
                    </button>
                  ) : (
                    <span class="text-slate-500">—</span>
                  )}
                </div>
              </div>
              <div class="portfolio-micro-row">
                <span class="portfolio-metric-label text-[10px]">{translateText('Invested / Avg. Entry', getAppLanguage())}</span>
                <span id="boardInvested" class="portfolio-metric-value text-xs sm:text-sm">{investedText}</span>
              </div>

              <div class="portfolio-micro-costs" role="group" aria-label={translateText('Fees & accrued interest', getAppLanguage())}>
                <div class="portfolio-micro-row">
                  <span class="portfolio-metric-label text-[10px]">{translateText('Total Comm.', getAppLanguage())}</span>
                  <span id="boardComms" class="portfolio-metric-value text-xs sm:text-sm">{commsText}</span>
                </div>
                <div class="portfolio-micro-row">
                  <span class="portfolio-metric-label text-[10px]">{translateText('Accrued Margin Interest', getAppLanguage())}</span>
                  <span id="boardMarginCharged" class="portfolio-metric-value text-xs sm:text-sm">{marginChargedText}</span>
                </div>
              </div>
            </div>
          </section>
          <MarginRiskGaugeCard
            scope="allocated-ticker"
            equityPct={equityPct}
            risk={risk}
            equityText={equityText}
            collateralText={Number.isFinite(allocatedCashBalance) ? formatUSD(allocatedCashBalance) : translateText('Not reported', getAppLanguage())}
            rules={rules}
            healthReferenceRatio={state.portfolioSettings?.accountEquityHealthReferenceRatio}
            valuationStatus={riskValuationStatus}
            accountBalanceAvailable={accountBalanceAvailable}
            unpricedHoldings={positionUnpricedHoldingCount}
            inputUnavailableReason={inputUnavailableReason}
          />
        </div>
        <div id="tickerMarketTools" class="portfolio-market-tools-row">
          <MarginMarketTools ticker={pos.ticker} isAdmin={isAdmin} />
        </div>
      </div>
      {trancheModalOpen && (
        <Suspense fallback={<ModalLoadingFallback />}>
          <TrancheDetailsModal
            ticker={pos.ticker}
            tranches={positionTranches}
            quantities={trancheQuantities}
            restoreFocusRef={trancheButtonRef}
            onClose={() => setTrancheModalOpen(false)}
          />
        </Suspense>
      )}
    </>
  );
}

export function MarginQuoteHeaderMeta({ ticker }: { ticker: string }) {
  const position = usePortfolioSelector((state) => state.positions?.[ticker] ?? null);
  if (!position) return null;

  return (
    <span class="ticker-quote-header-meta" role="group" aria-label={translateText('Ticker market data', getAppLanguage())}>
      <QuoteVolumeBadge
        volumeValue={position.quoteDetails?.volumeValue}
        currency={position.quoteDetails?.currency}
        lastTradeTime={position.quoteDetails?.lastTradeTime}
        serverTime={position.quoteDetails?.serverTime}
        isAdmin
      />
    </span>
  );
}

export function MarginQuoteProvenancePopover({ ticker, open }: { ticker: string; open: boolean }) {
  const position = usePortfolioSelector((state) => state.positions?.[ticker] ?? null);
  const refreshIntervalMs = useQuoteRefreshInterval();
  if (!position) return null;

  const usableMarketPrice = getUsableMarketPrice(position.currentPrice);
  const freshness = usableMarketPrice === null
    ? 'unavailable'
    : getQuoteFreshness(position, Date.now(), refreshIntervalMs);
  const language = getAppLanguage();
  const isManualQuote = position.quoteSource === 'Manual' || position.quoteSource === 'Trade input';
  const provider = isManualQuote ? undefined : position.quoteSource || position.quoteDetails?.provider;
  const hasSuccessfulReceipt = (typeof position.quoteUpdatedAt === 'number' && Number.isSafeInteger(position.quoteUpdatedAt) && position.quoteUpdatedAt > 0) ||
    (typeof position.quoteDetails?.receivedAt === 'number' && Number.isSafeInteger(position.quoteDetails.receivedAt) && position.quoteDetails.receivedAt > 0);
  const freshnessLabel = isManualQuote
    ? 'Not fetched'
    : freshness === 'fresh'
      ? 'Fresh'
      : freshness === 'stale'
        ? 'Stale'
        : freshness === 'delayed'
          ? 'Delayed'
          : freshness === 'unknown' || (freshness === 'unavailable' && (provider || hasSuccessfulReceipt))
            ? 'Unknown'
            : 'Not fetched';
  const providerLabel = isManualQuote
    ? translateText('Manual / trade price', language)
    : provider || translateText('Source unavailable', language);
  const lastFetchedLabel = isManualQuote
    ? translateText('Last fetched time unavailable', language)
    : formatQuoteLastFetched(position);

  return (
    <div
      id="marginQuoteProvenancePopover"
      class="ticker-quote-header-meta__popover"
      data-freshness={freshness}
      hidden={!open}
      role="tooltip"
      aria-label={translateText('Quote status', language) + ': ' + translateText(freshnessLabel, language)}
    >
      <span><strong>{translateText('Provider', language)}</strong><span>{providerLabel}</span></span>
      <span><strong>{translateText('Freshness', language)}</strong><span>{translateText(freshnessLabel, language)}</span></span>
      <span class="ticker-quote-header-meta__last-fetched">{lastFetchedLabel}</span>
    </div>
  );
}

export function MarginSectionNavigation() {
  const activeView = useActiveView();
  const [activeMarginSection, setActiveMarginSection] = useState('tickerPositionOverview');
  const marginSectionNavRef = useRef<HTMLElement | null>(null);
  const activeSectionPreferenceRef = useRef<'tickerProjectionsSection' | 'marketInsightsPanel' | null>(null);

  useEffect(() => {
    const sectionIds = [
      'tickerPositionOverview',
      'tickerAccountContext',
      'tickerMarketTools',
      'tickerProjectionsSection',
      'marketInsightsPanel'
    ] as const;
    let pendingFrame: number | null = null;

    const updateActiveSection = () => {
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
      pendingFrame = window.requestAnimationFrame(() => {
        const navBottom = marginSectionNavRef.current?.getBoundingClientRect().bottom ?? 0;
        const activationTop = Math.max(80, navBottom + 48);
        const sectionPositions: Array<{ id: typeof sectionIds[number]; top: number; bottom: number }> = [];

        for (const sectionId of sectionIds) {
          const section = document.getElementById(sectionId);
          if (section) {
            const bounds = section.getBoundingClientRect();
            sectionPositions.push({ id: sectionId, top: bounds.top, bottom: bounds.bottom });
          }
        }

        const visibleSections = sectionPositions
          .filter(section => section.bottom > 0 && section.top < window.innerHeight)
          .sort((left, right) =>
            Math.abs(left.top - activationTop) - Math.abs(right.top - activationTop)
          );
        const crossedSections = sectionPositions.filter(section =>
          section.top <= activationTop && section.bottom > activationTop
        );
        const preferredSection = activeSectionPreferenceRef.current
          ? sectionPositions.find(section => section.id === activeSectionPreferenceRef.current)
          : undefined;
        const nearestSection = visibleSections[0];
        const nearestDistance = nearestSection
          ? Math.abs(nearestSection.top - activationTop)
          : Number.POSITIVE_INFINITY;
        const hasVisiblePreference = Boolean(preferredSection &&
          preferredSection.bottom > 0 &&
          preferredSection.top < window.innerHeight &&
          Math.abs(preferredSection.top - activationTop) <= nearestDistance + 48);
        let nextActiveSection: typeof sectionIds[number] = hasVisiblePreference
          ? preferredSection!.id
          : crossedSections[crossedSections.length - 1]?.id ?? nearestSection?.id ?? sectionIds[0];

        if (!hasVisiblePreference) activeSectionPreferenceRef.current = null;

        // Projections and Research share a two-column row on wider screens.
        // Their vertical positions can therefore be identical; keep the
        // explicitly chosen peer active instead of letting DOM order win.
        const projections = sectionPositions.find(section => section.id === 'tickerProjectionsSection');
        const research = sectionPositions.find(section => section.id === 'marketInsightsPanel');
        const peersShareRow = projections && research &&
          Math.abs(projections.top - research.top) < 24 &&
          projections.bottom > 0 && research.bottom > 0 &&
          projections.top < window.innerHeight && research.top < window.innerHeight;

        if (peersShareRow && !hasVisiblePreference &&
            projections!.top <= activationTop && research!.top <= activationTop) {
          nextActiveSection = 'tickerProjectionsSection';
        }

        setActiveMarginSection(nextActiveSection);
        pendingFrame = null;
      });
    };

    window.addEventListener('scroll', updateActiveSection, { passive: true });
    document.addEventListener('scroll', updateActiveSection, true);
    window.addEventListener('resize', updateActiveSection);
    updateActiveSection();

    return () => {
      window.removeEventListener('scroll', updateActiveSection);
      document.removeEventListener('scroll', updateActiveSection, true);
      window.removeEventListener('resize', updateActiveSection);
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
    };
  }, [activeView]);

  useEffect(() => {
    const nav = marginSectionNavRef.current;
    const activeLink = nav
      ? Array.from(nav.querySelectorAll<HTMLAnchorElement>('a'))
        .find((link) => link.hash === `#${activeMarginSection}`)
      : null;
    if (!nav || !activeLink) return;

    const navBounds = nav.getBoundingClientRect();
    const linkBounds = activeLink.getBoundingClientRect();
    if (linkBounds.left >= navBounds.left && linkBounds.right <= navBounds.right) return;

    const desiredLeft = nav.scrollLeft + linkBounds.left - navBounds.left -
      (nav.clientWidth - linkBounds.width) / 2;
    nav.scrollTo({
      left: Math.max(0, Math.min(nav.scrollWidth - nav.clientWidth, desiredLeft)),
      behavior: 'auto'
    });
  }, [activeMarginSection]);

  return (
    <nav
      ref={marginSectionNavRef}
      class="margin-section-nav"
      aria-label={translateMarginText('Margin section navigation', getAppLanguage())}
    >
      <a
        href="#tickerPositionOverview"
        aria-current={activeMarginSection === 'tickerPositionOverview' ? 'location' : undefined}
        onClick={() => {
          activeSectionPreferenceRef.current = null;
          setActiveMarginSection('tickerPositionOverview');
        }}
      >{translateMarginText('Overview', getAppLanguage())}</a>
      <a
        href="#tickerAccountContext"
        aria-current={activeMarginSection === 'tickerAccountContext' ? 'location' : undefined}
        onClick={() => {
          activeSectionPreferenceRef.current = null;
          setActiveMarginSection('tickerAccountContext');
        }}
      >{translateMarginText('Risk', getAppLanguage())}</a>
      <a
        href="#tickerMarketTools"
        aria-current={activeMarginSection === 'tickerMarketTools' ? 'location' : undefined}
        onClick={() => {
          activeSectionPreferenceRef.current = null;
          setActiveMarginSection('tickerMarketTools');
        }}
      >{translateMarginText('Actions', getAppLanguage())}</a>
      <a
        href="#tickerProjectionsSection"
        aria-current={activeMarginSection === 'tickerProjectionsSection' ? 'location' : undefined}
        onClick={() => {
          activeSectionPreferenceRef.current = 'tickerProjectionsSection';
          setActiveMarginSection('tickerProjectionsSection');
        }}
      >{translateMarginText('Projections', getAppLanguage())}</a>
      <a
        href="#marketInsightsPanel"
        aria-current={activeMarginSection === 'marketInsightsPanel' ? 'location' : undefined}
        onClick={() => {
          activeSectionPreferenceRef.current = 'marketInsightsPanel';
          setActiveMarginSection('marketInsightsPanel');
        }}
      >{translateMarginText('Research', getAppLanguage())}</a>
    </nav>
  );
}

export function MarginScenarioOutlook() {
  const breakevenText = useBreakevenText();
  const language = getAppLanguage();

  return (
    <section id="tickerScenarioOutlook" class="ticker-scenario-outlook" aria-label={translateMarginText('Target-sale scenario', language)}>
      <div class="ticker-scenario-outlook__header">
        <h2 class="portfolio-section-heading">{translateMarginText('Target-sale scenario', language)}</h2>
        <p>{translateMarginText('This is a target-sale scenario horizon, not current margin risk or net-P&L breakeven.', language)}</p>
      </div>
      <div class="portfolio-header-kpis text-center">
        <PortfolioHeaderMetric
          metric="carry-break-even"
          label={translateMarginText('Time to balance floor', language)}
          value={getHeaderBreakevenValue(breakevenText)}
          valueId="daysToBreakeven"
          valueTitle={translateMarginText('Estimated time until target-sale balance breaches the configured floor', language)}
          valueClass="is-carry"
          detail={translateMarginText('At configured target prices, after modeled sell commission and daily margin interest.', language)}
        />
      </div>
    </section>
  );
}

export const SummaryMetricsGrid = memo(SummaryMetricsGridView);
