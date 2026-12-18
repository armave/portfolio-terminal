import { useEffect, useMemo, useState } from 'preact/hooks';
import { usePortfolioSelector } from '../store/portfolioStore';
import { getAppLanguage, translateText } from '../services/i18n';
import { addBrokerEventListener, getLastExecutedTradesRefreshAt } from '../services/brokerEventBus';
import {
  getFreedomAccountStreamHealth,
  subscribeFreedomAccountStreamHealth
} from '../services/freedomAccountStreamHealth';
import {
  getFreedomQuoteStreamStatus,
  subscribeFreedomQuoteStreamStatus
} from '../services/freedomQuoteStreamStatus';
import { useQuoteRefreshInterval } from '../ui/useQuoteRefreshInterval';
import { DEFAULT_ADMIN_REFRESH_INTERVAL_MS } from '../services/portfolioAutoRefresh';
import {
  formatQuoteFreshnessSummary,
  summarizeQuoteFreshness
} from '../utils/formatters';
import { formatRelativeSyncTime, resolveCloudSyncTone } from './CloudSyncIndicator';
import { InfoTooltip } from './InfoTooltip';
import {
  resolveAccountStreamHealthState,
  resolvePortfolioQuoteHealthState,
  resolveTradeHistoryHealthState
} from '../ui/portfolioHealthStatus';
import type { CloudStatus } from '../ui/uiStateStore';

type HealthTone = 'current' | 'delayed' | 'attention' | 'pending' | 'neutral' | 'error';

function hasUsablePrice(value: unknown): boolean {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0;
}

function healthToneClass(tone: HealthTone): string {
  switch (tone) {
    case 'current': return 'text-emerald-300';
    case 'delayed': return 'text-sky-300';
    case 'attention': return 'text-amber-300';
    case 'pending': return 'text-cyan-300';
    case 'error': return 'text-rose-300';
    default: return 'text-slate-300';
  }
}

function HealthItem({ title, status, detail, tone, actionLabel, onAction }: {
  title: string;
  status: string;
  detail: string;
  tone: HealthTone;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <article class="min-w-0 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
      <div class="flex min-w-0 items-center gap-1">
        <h3 class="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{title}</h3>
        {detail && <InfoTooltip label={title}>{detail}</InfoTooltip>}
      </div>
      <p class={'mt-1 text-sm font-semibold ' + healthToneClass(tone)}>{status}</p>
      {actionLabel && onAction && (
        <button
          type="button"
          onClick={onAction}
          class="mt-2 inline-flex min-h-9 items-center self-start rounded border border-slate-700 px-2.5 py-1.5 text-[10px] font-semibold text-cyan-200 transition hover:border-cyan-700 hover:bg-cyan-950/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300"
        >
          {actionLabel}
        </button>
      )}
    </article>
  );
}

export function PortfolioHealthCenter({
  accountId,
  cloudStatus,
  cloudSyncStatus,
  onOpenBalance,
  onOpenTrades,
  onOpenSettings,
  onOpenReconciliation
}: {
  accountId: string;
  cloudStatus: CloudStatus;
  cloudSyncStatus: CloudStatus;
  onOpenBalance: () => void;
  onOpenTrades: () => void;
  onOpenSettings: () => void;
  onOpenReconciliation: () => void;
}) {
  const language = getAppLanguage();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const sessionKey = 'admin:' + accountId;
  const refreshIntervalMs = useQuoteRefreshInterval(DEFAULT_ADMIN_REFRESH_INTERVAL_MS, 'admin');
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const intervalId = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(intervalId);
  }, []);
  const portfolioSnapshot = usePortfolioSelector(
    (state) => ({
      positions: state.positions || {},
      cashHoldings: state.cashCushion?.holdings || [],
      brokerExecutionCount: state.brokerExecutedTrades?.length || 0
    }),
    (previous, next) =>
      previous.positions === next.positions &&
      previous.cashHoldings === next.cashHoldings &&
      previous.brokerExecutionCount === next.brokerExecutionCount
  );

  const [streamHealth, setStreamHealth] = useState(() => getFreedomAccountStreamHealth(sessionKey));
  useEffect(() => {
    setStreamHealth(getFreedomAccountStreamHealth(sessionKey));
    return subscribeFreedomAccountStreamHealth((changedSession) => {
      if (changedSession === sessionKey) setStreamHealth(getFreedomAccountStreamHealth(sessionKey));
    });
  }, [sessionKey]);

  const [quoteStreamStatus, setQuoteStreamStatus] = useState(() => getFreedomQuoteStreamStatus());
  useEffect(
    () => subscribeFreedomQuoteStreamStatus(setQuoteStreamStatus),
    []
  );

  const [lastTradeRefreshAt, setLastTradeRefreshAt] = useState(
    () => getLastExecutedTradesRefreshAt(sessionKey)
  );
  useEffect(() => {
    setLastTradeRefreshAt(getLastExecutedTradesRefreshAt(sessionKey));
    return addBrokerEventListener('broker:executed-trades-refresh-complete', (refresh) => {
      if (refresh.sessionIdentity === sessionKey) setLastTradeRefreshAt(refresh.completedAt);
    });
  }, [sessionKey]);

  const quoteHoldings = useMemo(() => {
    const marginHoldings = Object.values(portfolioSnapshot.positions)
      .filter((position) => Number(position.shares) > 0)
      .map((position) => hasUsablePrice(position.currentPrice)
        ? position
        : { ...position, quoteUpdatedAt: undefined, quoteSource: undefined, quoteDetails: undefined });
    const cashHoldings = portfolioSnapshot.cashHoldings
      .filter((holding) => Number(holding.shares) > 0)
      .map((holding) => {
        const price = hasUsablePrice(holding.currentPrice) ? holding.currentPrice : holding.price;
        return hasUsablePrice(price)
          ? { ...holding, currentPrice: price }
          : { ...holding, quoteUpdatedAt: undefined, quoteSource: undefined, quoteDetails: undefined };
      });
    return [...marginHoldings, ...cashHoldings];
  }, [portfolioSnapshot.positions, portfolioSnapshot.cashHoldings]);
  const quoteSummary = useMemo(
    () => summarizeQuoteFreshness(quoteHoldings, now, refreshIntervalMs),
    [quoteHoldings, now, refreshIntervalMs]
  );
  const quoteState = resolvePortfolioQuoteHealthState(quoteSummary);
  const streamState = resolveAccountStreamHealthState({
    ...streamHealth,
    lastRestProbeAt: streamHealth.lastRestProbeAt,
    now
  });
  const tradeState = resolveTradeHistoryHealthState(lastTradeRefreshAt, portfolioSnapshot.brokerExecutionCount);
  const cloudTone = resolveCloudSyncTone(cloudStatus, cloudSyncStatus);
  const needsCloudRecovery = cloudTone === 'conflict' || cloudTone === 'error' || cloudTone === 'warning';

  const streamStatus = streamState === 'verified' ? translateText('Connected · REST verified', language)
    : streamState === 'live' ? translateText('Live', language)
      : streamState === 'waiting' ? translateText('Waiting for snapshots', language)
        : streamState === 'connecting' ? translateText('Connecting', language)
          : streamState === 'blocked' ? translateText('Broker login blocked', language)
            : translateText('REST fallback', language);
  const streamDetail = streamState === 'verified'
    ? translateText('The private stream is connected; a recent authenticated REST check also verified account and order snapshots.', language)
    : streamState === 'live'
      ? translateText('Account and active orders confirmed on the live stream.', language)
      : streamState === 'waiting'
        ? translateText('The socket is connected; waiting for validated account and order snapshots.', language)
        : streamState === 'connecting'
          ? translateText('Opening the private account stream.', language)
          : streamState === 'blocked'
            ? translateText('TradeNet has blocked broker login. Use broker password recovery or contact broker support. Automatic socket retries are paused until the provider retry window ends. Backup REST refreshes continue where available.', language)
            : translateText('The stream is unavailable; REST snapshots are the fallback path.', language);

  const quoteStatus = quoteState === 'current' ? translateText('Current', language)
    : quoteState === 'delayed' ? translateText('Delayed', language)
      : quoteState === 'attention' ? translateText('Attention', language)
        : translateText('Unavailable', language);
  const quoteDetail = quoteSummary.total > 0
    ? formatQuoteFreshnessSummary(quoteSummary)
    : translateText('No tracked holdings to price.', language);
  const quoteTransportDetail = quoteStreamStatus.status === 'paused_market_closed'
    ? translateText('Quote stream paused while the market is closed. Last-known-good prices are retained.', language)
    : quoteStreamStatus.status === 'reconnecting'
      ? translateText('Quote stream reconnecting; REST quote snapshots remain available.', language)
      : quoteStreamStatus.status === 'connecting'
        ? translateText('Quote stream is connecting; REST snapshots remain available.', language)
        : quoteStreamStatus.status === 'blocked'
          ? translateText('Quote stream authentication is blocked; REST quote fallbacks remain available.', language)
          : quoteStreamStatus.status === 'connected'
            ? translateText('Quote transport is connected; each symbol’s observation freshness is tracked separately.', language)
            : quoteStreamStatus.status === 'disconnected'
              ? translateText('Quote stream is unavailable; REST quote snapshots are the fallback.', language)
              : '';
  const quoteCardDetail = [quoteDetail, quoteTransportDetail].filter(Boolean).join(' · ');

  const tradeStatus = tradeState === 'confirmed' ? translateText('Provider-confirmed', language)
    : tradeState === 'cached' ? translateText('Cached only', language)
      : translateText('Not confirmed', language);
  const tradeDetail = lastTradeRefreshAt
    ? translateText('Last provider refresh', language) + ': ' +
      formatRelativeSyncTime(lastTradeRefreshAt, now, language)
    : portfolioSnapshot.brokerExecutionCount > 0
      ? translateText('Saved execution history is available, but no provider refresh is confirmed.', language)
      : translateText('No provider refresh has been confirmed yet.', language);

  const attentionCount = [
    quoteState !== 'current',
    streamState !== 'live' && streamState !== 'verified',
    tradeState !== 'confirmed',
    cloudTone !== 'success'
  ].filter(Boolean).length;
  const showDetails = detailsOpen;

  return (
    <section class="space-y-3 rounded-xl border border-slate-800 bg-slate-900/30 p-3 sm:p-4" aria-labelledby="portfolioHealthTitle" data-portfolio-health-center="true">
      <div
        class={attentionCount > 0
          ? 'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-800/60 bg-amber-950/20 px-3'
          : 'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/50 px-3'}
        data-testid="portfolio-health-summary"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1" role="status" aria-live="polite">
          <div class="flex items-center gap-1">
            <h2 id="portfolioHealthTitle" class="text-sm font-bold text-slate-100">{translateText('Portfolio health', language)}</h2>
            <InfoTooltip label={translateText('Portfolio health', language)}>{translateText('Source connectivity and confirmed update times. Quote quality and cloud synchronization are reported separately.', language)}</InfoTooltip>
          </div>
          <span class={attentionCount > 0 ? 'text-xs font-semibold text-amber-200' : 'text-xs font-semibold text-emerald-300'}>
            {attentionCount > 0
              ? translateText('Needs attention', language) + ' · ' + translateText('{count} sources need attention', language).replace('{count}', String(attentionCount))
              : translateText('Current', language)}
          </span>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          {needsCloudRecovery && (
            <button
              type="button"
              data-testid="portfolio-health-cloud-recovery"
              onClick={onOpenSettings}
              class="inline-flex min-h-11 items-center justify-center rounded border border-amber-700/70 px-3 py-2 text-xs font-semibold text-amber-100 transition hover:bg-amber-900/30 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300"
            >
              {translateText('Open Settings', language)}
            </button>
          )}
          <button
            type="button"
            data-testid="portfolio-health-details-toggle"
            aria-expanded={showDetails}
            aria-controls="portfolioHealthDetails"
            onClick={() => setDetailsOpen(current => !current)}
            disabled={attentionCount > 0}
            class="inline-flex min-h-11 items-center justify-center gap-2 rounded border border-slate-700 px-3 py-2 text-xs font-semibold text-slate-200 transition hover:border-cyan-700 hover:bg-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300 disabled:cursor-not-allowed disabled:opacity-70"
          >
            {translateText('Details', language)}
            <span aria-hidden="true">{showDetails ? '−' : '+'}</span>
          </button>
        </div>
      </div>
      <div id="portfolioHealthDetails" hidden={!showDetails} class="space-y-3">
      {quoteSummary.total > 0 && (
        <div class="rounded-lg border border-slate-800 bg-slate-950/50 p-3" data-testid="portfolio-quote-quality-breakdown" aria-label={translateText('Quote data quality', language)}>
          <div class="flex items-center gap-1">
            <h3 class="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{translateText('Quote data quality', language)}</h3>
            <InfoTooltip label={translateText('Quote data quality', language)}>{translateText('Unknown observation time is not evidence of a fresh quote.', language)}</InfoTooltip>
          </div>
          <div class="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-5">
            {([
              ['Fresh', quoteSummary.fresh, 'text-emerald-300'],
              ['Stale', quoteSummary.stale, 'text-amber-200'],
              ['Delayed', quoteSummary.delayed, 'text-sky-300'],
              ['Unknown', quoteSummary.unknown, 'text-amber-200'],
              ['Unavailable', quoteSummary.unavailable, 'text-rose-300']
            ] as Array<[string, number, string]>).map(([name, count, tone]) => (
              <div key={name} class="min-w-0 rounded bg-slate-900/70 px-2 py-1.5">
                <div class="text-[10px] text-slate-500">{translateText(name, language)}</div>
                <div class={'mt-0.5 font-mono text-sm font-semibold tabular-nums ' + tone}>{count}</div>
              </div>
            ))}
          </div>
        </div>
      )}
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
        <HealthItem
          title={translateText('TradeNet account stream', language)}
          status={streamStatus}
          detail={streamDetail}
          tone={streamState === 'live' || streamState === 'verified' ? 'current' : streamState === 'blocked' ? 'error' : streamState === 'waiting' || streamState === 'connecting' ? 'pending' : 'attention'}
          actionLabel={streamState !== 'live' && streamState !== 'verified' ? translateText('Check account stream', language) : undefined}
          onAction={streamState !== 'live' && streamState !== 'verified' ? onOpenBalance : undefined}
        />
        <HealthItem
          title={translateText('Market quotes', language)}
          status={quoteStatus}
          detail={quoteCardDetail}
          tone={quoteState === 'current' ? 'current' : quoteState === 'delayed' ? 'delayed' : quoteState === 'attention' ? 'attention' : 'neutral'}
          actionLabel={quoteState === 'attention' || quoteState === 'delayed' ? translateText('Review holdings', language) : undefined}
          onAction={quoteState === 'attention' || quoteState === 'delayed' ? onOpenBalance : undefined}
        />
        <HealthItem
          title={translateText('Trade history', language)}
          status={tradeStatus}
          detail={tradeDetail}
          tone={tradeState === 'confirmed' ? 'current' : tradeState === 'cached' ? 'neutral' : 'attention'}
          actionLabel={tradeState !== 'confirmed' ? translateText('Open Trades', language) : undefined}
          onAction={tradeState !== 'confirmed' ? onOpenTrades : undefined}
        />
      </div>
      <div class="flex flex-col gap-2 border-t border-slate-800 pt-3 sm:flex-row sm:items-center sm:justify-between">
        <div class="min-w-0">
          <div class="flex items-center gap-1">
            <h3 class="text-xs font-semibold text-slate-200">{translateText('Broker reconciliation', language)}</h3>
            <InfoTooltip label={translateText('Broker reconciliation', language)}>{translateText('Compare broker executions, cashflows and quote evidence with app journal records. The review is read-only.', language)}</InfoTooltip>
          </div>
        </div>
        <button
          type="button"
          onClick={onOpenReconciliation}
          class="inline-flex min-h-10 shrink-0 items-center justify-center rounded border border-cyan-800/70 px-3 py-2 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-950/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300"
        >
          {translateText('Review broker activity', language)}
        </button>
      </div>
      </div>
    </section>
  );
}
