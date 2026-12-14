import { useEffect, useMemo, useState } from 'preact/hooks';
import { calculateHistoricalCorrelation, calculateHistoricalRisk, calculatePortfolioRiskSnapshot, calculateRiskStressScenario } from '../domain/portfolioRisk';
import type { PortfolioRiskSnapshot, RiskHistoricalSeriesInput } from '../domain/portfolioRisk';
import { buildPortfolioRiskSnapshot, createRiskStressShocks, selectRiskHistoryTargets, toRiskHistoricalSeries } from '../features/risk/portfolioRiskSnapshot';
import { usePortfolioSelector } from '../store/portfolioStore';
import type { PortfolioState } from '../types/portfolio';
import { normalizeInstrumentIdentity } from '../services/marketDataContracts';
import type { MarketHistoryResult } from '../services/marketDataContracts';
import { marketHistoryProviderRegistry } from '../services/marketHistoryProviders';
import { applyMarketHistoryCorrectionsToResult } from '../services/marketHistoryCorrections';
import { getAppLanguage, translateText } from '../services/i18n';
import { DeskPageHeader } from './DeskPageHeader';
import { DataQualityNotice } from './DataQualityNotice';
import { OperationActivityIndicator } from './OperationActivityIndicator';
import { TableScrollRegion } from './TableScrollRegion';
import { useQuoteRefreshInterval } from '../ui/useQuoteRefreshInterval';
import { DEFAULT_ADMIN_REFRESH_INTERVAL_MS } from '../services/portfolioAutoRefresh';

type RiskSource = Pick<PortfolioState, 'positions' | 'cashCushion' | 'balance' | 'brokerAccountInfo' | 'marketHistoryCorrections'>;
type RiskHistoryRecord = {
  ticker: string;
  currency: string;
  exchange: string | null;
  assetType: string | null;
  series: RiskHistoricalSeriesInput;
  provider: string;
  correctionStatus: 'none' | 'applied' | 'review_required';
  receivedAt: number | null;
};
const EMPTY_CORRECTIONS: NonNullable<PortfolioState['marketHistoryCorrections']> = [];

function selectRiskSource(state: PortfolioState): RiskSource {
  return {
    positions: state.positions,
    cashCushion: state.cashCushion,
    balance: state.balance,
    brokerAccountInfo: state.brokerAccountInfo,
    marketHistoryCorrections: state.marketHistoryCorrections || EMPTY_CORRECTIONS
  };
}

function areRiskSourcesEqual(previous: RiskSource, next: RiskSource): boolean {
  return previous.positions === next.positions &&
    previous.cashCushion === next.cashCushion &&
    previous.balance === next.balance &&
    previous.brokerAccountInfo === next.brokerAccountInfo &&
    previous.marketHistoryCorrections === next.marketHistoryCorrections;
}

function formatMoney(value: number | null | undefined, currency: string, language: 'en' | 'ru'): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  try {
    return new Intl.NumberFormat(language === 'ru' ? 'ru-RU' : 'en-US', {
      style: 'currency',
      currency,
      maximumFractionDigits: 2
    }).format(value);
  } catch {
    return value.toLocaleString(language === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: 2 }) + ' ' + currency;
  }
}

function formatRiskTimestamp(value: number | null | undefined, language: 'en' | 'ru'): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—';
  return new Intl.DateTimeFormat(language === 'ru' ? 'ru-RU' : 'en-US', {
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(new Date(value));
}

function formatPercent(value: number | null | undefined, language: 'en' | 'ru', digits = 1): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return (value * 100).toLocaleString(language === 'ru' ? 'ru-RU' : 'en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  }) + '%';
}

function formatMultiple(value: number | null | undefined, language: 'en' | 'ru'): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toLocaleString(language === 'ru' ? 'ru-RU' : 'en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }) + '×';
}

function statusLabel(status: 'current' | 'provisional' | 'unavailable', language: 'en' | 'ru'): string {
  if (status === 'current') return translateText('Current', language);
  if (status === 'provisional') return translateText('Provisional', language);
  return translateText('Unavailable', language);
}

function RiskMetric({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div class="min-w-0 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
      <div class="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{label}</div>
      <div class="mt-1 break-words text-lg font-bold tabular-nums text-slate-100">{value}</div>
      {detail && <p class="mt-1 text-[10px] leading-4 text-slate-500">{detail}</p>}
    </div>
  );
}

function ExposureBar({ label, value, percentage, currency, language }: {
  label: string;
  value: number;
  percentage: number;
  currency: string;
  language: 'en' | 'ru';
}) {
  const bounded = Number.isFinite(percentage) ? Math.max(0, Math.min(100, percentage)) : 0;
  return (
    <div class="min-w-0 space-y-1.5">
      <div class="flex items-center justify-between gap-3 text-xs">
        <span class="truncate font-semibold text-slate-200">{label}</span>
        <span class="shrink-0 font-mono tabular-nums text-slate-300">{formatMoney(value, currency, language)} · {formatPercent(percentage / 100, language)}</span>
      </div>
      <div class="h-2 overflow-hidden rounded-full bg-slate-800" aria-hidden="true">
        <div class="h-full rounded-full bg-cyan-500/80" style={{ width: bounded + '%' }} />
      </div>
    </div>
  );
}

function correlationTone(value: number | null): string {
  if (value === null) return 'bg-slate-800 text-slate-500';
  if (value >= 0.7) return 'bg-rose-950/80 text-rose-200';
  if (value >= 0.3) return 'bg-amber-950/70 text-amber-200';
  if (value <= -0.7) return 'bg-sky-950/80 text-sky-200';
  if (value <= -0.3) return 'bg-cyan-950/70 text-cyan-200';
  return 'bg-slate-800 text-slate-300';
}

function drawdownCoordinates(series: RiskHistoricalSeriesInput): string {
  const points = series.points
    .filter(point => Number.isSafeInteger(point.timestamp) && point.timestamp >= 0 && Number.isFinite(point.close) && point.close > 0)
    .sort((left, right) => left.timestamp - right.timestamp);
  if (points.length < 2) return '';
  let peak = points[0].close;
  const drawdowns = points.map(point => {
    peak = Math.max(peak, point.close);
    return Math.max(0, (peak - point.close) / peak);
  });
  const maximum = Math.max(...drawdowns);
  const height = maximum > 0 ? maximum : 0.01;
  const width = 180;
  const chartHeight = 36;
  return drawdowns.map((drawdown, index) => {
    const x = index / (drawdowns.length - 1) * width;
    const y = drawdown / height * chartHeight;
    return x.toFixed(1) + ',' + y.toFixed(1);
  }).join(' ');
}

function DrawdownSparkline({ ticker, series, language }: {
  ticker: string;
  series: RiskHistoricalSeriesInput;
  language: 'en' | 'ru';
}) {
  const coordinates = useMemo(() => drawdownCoordinates(series), [series]);
  if (!coordinates) return <span class="text-slate-500">—</span>;
  const label = translateText('Historical drawdown path for {ticker}', language).replace('{ticker}', ticker);
  return (
    <svg
      viewBox="0 0 180 40"
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
      class="h-9 w-36 text-cyan-300"
    >
      <title>{label}</title>
      <line x1="0" y1="0" x2="180" y2="0" stroke="currentColor" stroke-opacity="0.25" stroke-dasharray="3 3" />
      <polyline points={coordinates} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'name' in error && error.name === 'AbortError');
}

function getRiskHistorySeries(
  ticker: string,
  currency: string,
  result: MarketHistoryResult
): RiskHistoricalSeriesInput {
  return toRiskHistoricalSeries(ticker, currency, result);
}

function RiskConcentrationSection({ snapshot, language }: {
  snapshot: PortfolioRiskSnapshot;
  language: 'en' | 'ru';
}) {
  const calculation = useMemo(() => calculatePortfolioRiskSnapshot(snapshot), [snapshot]);
  if (calculation.status === 'unavailable') {
    return <p class="text-xs text-slate-500">{translateText('Concentration is unavailable for the current data snapshot.', language)}</p>;
  }
  const groups = calculation.value.concentrationByCurrency;
  return (
    <div class="space-y-4">
      {groups.map(group => (
        <section key={group.currency} class="space-y-3">
          <div class="flex items-center justify-between gap-2">
            <h3 class="text-xs font-bold text-slate-200">{translateText('Holdings concentration', language)} · {group.currency}</h3>
            <span class="text-[10px] text-slate-500">{translateText('{count} holdings', language).replace('{count}', String(group.value.byTicker.length))}</span>
          </div>
          {group.value.byTicker.length === 0 ? (
            <p class="text-xs text-slate-500">{translateText('No priced holdings are available for concentration analysis.', language)}</p>
          ) : (
            <div class="space-y-3">
              {group.value.byTicker.slice(0, 10).map(item => (
                <ExposureBar
                  key={group.currency + ':' + item.key}
                  label={item.key}
                  value={item.exposure}
                  percentage={item.percentage}
                  currency={group.currency}
                  language={language}
                />
              ))}
            </div>
          )}
          {group.value.bySector.some(item => item.key !== 'Unclassified') ? (
            <div class="border-t border-slate-800 pt-3">
              <h4 class="mb-2 text-[10px] font-semibold uppercase tracking-wide text-slate-500">{translateText('Sector concentration', language)}</h4>
              <div class="space-y-2">
                {group.value.bySector.slice(0, 6).map(item => (
                  <ExposureBar key={group.currency + ':sector:' + item.key} label={translateText(item.key, language)} value={item.exposure} percentage={item.percentage} currency={group.currency} language={language} />
                ))}
              </div>
            </div>
          ) : (
            <p class="text-[10px] text-slate-500">{translateText('Sector classifications are not supplied by the accepted portfolio data.', language)}</p>
          )}
          {group.value.byAssetType.some(item => item.key !== 'Unclassified') ? (
            <div class="border-t border-slate-800 pt-3">
              <h4 class="mb-2 text-[10px] font-semibold uppercase tracking-wide text-slate-500">{translateText('Asset-type concentration', language)}</h4>
              <div class="space-y-2">
                {group.value.byAssetType.slice(0, 6).map(item => (
                  <ExposureBar key={group.currency + ':asset:' + item.key} label={translateText(item.key, language)} value={item.exposure} percentage={item.percentage} currency={group.currency} language={language} />
                ))}
              </div>
            </div>
          ) : null}
        </section>
      ))}
    </div>
  );
}

export function RiskDesk() {
  const language = getAppLanguage();
  const source = usePortfolioSelector(selectRiskSource, areRiskSourcesEqual);
  const refreshIntervalMs = useQuoteRefreshInterval(DEFAULT_ADMIN_REFRESH_INTERVAL_MS, 'admin');
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const intervalId = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(intervalId);
  }, []);
  const built = useMemo(
    () => buildPortfolioRiskSnapshot(source, now, refreshIntervalMs),
    [source, now, refreshIntervalMs]
  );
  const calculation = useMemo(
    () => built.status === 'ready' ? calculatePortfolioRiskSnapshot(built.snapshot) : null,
    [built]
  );
  const snapshot = built.status === 'ready' ? built.snapshot : null;
  const report = calculation && calculation.status !== 'unavailable' ? calculation.value : null;
  const portfolioCalculation = report?.portfolio;
  const portfolio = portfolioCalculation && portfolioCalculation.status !== 'unavailable'
    ? portfolioCalculation.value
    : null;
  const historyTargets = useMemo(
    () => snapshot ? selectRiskHistoryTargets(snapshot, 8) : [],
    [snapshot]
  );
  const historySignature = historyTargets.map(item =>
    [item.ticker, item.currency, item.exchange || '', item.assetType || ''].join(':')
  ).join('|');
  const corrections = source.marketHistoryCorrections || EMPTY_CORRECTIONS;
  const correctionsSignature = JSON.stringify(corrections);
  const [historyRecords, setHistoryRecords] = useState<Record<string, RiskHistoryRecord>>({});
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const [historyUpdatedAt, setHistoryUpdatedAt] = useState<number | null>(null);
  const [historyRequestVersion, setHistoryRequestVersion] = useState(0);
  const [marketShockPercent, setMarketShockPercent] = useState('-10');
  const [tickerShocks, setTickerShocks] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!snapshot || historyTargets.length === 0) {
      setHistoryLoading(false);
      return;
    }
    const controller = new AbortController();
    const endAt = Date.now();
    const startAt = endAt - 365 * 24 * 60 * 60 * 1000;
    const nextRecords: Record<string, RiskHistoryRecord> = {};
    let failed = false;
    setHistoryLoading(true);
    setHistoryError(false);

    const loadHistory = async (target: typeof historyTargets[number]): Promise<void> => {
      const identity = normalizeInstrumentIdentity({
        symbol: target.ticker,
        exchange: target.exchange || undefined,
        assetType: target.assetType || 'UNKNOWN',
        quoteCurrency: target.currency
      }).instrument;
      if (!identity) {
        failed = true;
        return;
      }
      try {
        const sourceResult = await marketHistoryProviderRegistry.fetchDailyHistory({
          instrument: identity,
          startAt,
          endAt,
          interval: '1D',
          signal: controller.signal
        });
        if (controller.signal.aborted) return;
        const corrected = applyMarketHistoryCorrectionsToResult(
          sourceResult,
          identity.symbol,
          '1D',
          corrections
        );
        nextRecords[target.ticker] = {
          ticker: target.ticker,
          currency: target.currency,
          exchange: target.exchange,
          assetType: target.assetType,
          series: getRiskHistorySeries(target.ticker, target.currency, corrected.result),
          provider: sourceResult.provider || 'Unknown',
          correctionStatus: corrected.status,
          receivedAt: sourceResult.receivedAt ?? null
        };
      } catch (error) {
        if (!isAbortError(error)) failed = true;
      }
    };

    void Promise.all(historyTargets.map(loadHistory)).then(() => {
      if (controller.signal.aborted) return;
      setHistoryRecords(current => {
        const retained = Object.fromEntries(Object.entries(current).filter(([ticker, record]) => {
          const active = historyTargets.find(target => target.ticker === ticker);
          return Boolean(active &&
            record.currency === active.currency &&
            record.exchange === active.exchange &&
            record.assetType === active.assetType);
        }));
        return { ...retained, ...nextRecords };
      });
      setHistoryLoading(false);
      setHistoryError(failed);
      if (!failed) setHistoryUpdatedAt(Date.now());
    });

    return () => controller.abort();
  }, [historySignature, correctionsSignature, historyRequestVersion]);

  const activeHistoryTargets = new Map(historyTargets.map(item => [item.ticker, item]));
  const historicalResults = useMemo(() => Object.values(historyRecords)
    .filter(record => {
      const active = activeHistoryTargets.get(record.ticker);
      return Boolean(active &&
        record.currency === active.currency &&
        record.exchange === active.exchange &&
        record.assetType === active.assetType);
    })
    .map(record => ({
      record,
      result: calculateHistoricalRisk(record.series)
    })), [historyRecords, historySignature]);
  const validHistory = historicalResults.filter(item => item.result.status !== 'unavailable');
  const correlations = useMemo(() => {
    const pairs: Array<{
      first: string;
      second: string;
      result: ReturnType<typeof calculateHistoricalCorrelation>;
    }> = [];
    for (let firstIndex = 0; firstIndex < validHistory.length; firstIndex += 1) {
      for (let secondIndex = firstIndex + 1; secondIndex < validHistory.length; secondIndex += 1) {
        const first = validHistory[firstIndex].record;
        const second = validHistory[secondIndex].record;
        pairs.push({
          first: first.ticker,
          second: second.ticker,
          result: calculateHistoricalCorrelation(first.series, second.series)
        });
      }
    }
    return pairs;
  }, [historyRecords, historySignature]);
  const correlationValue = (first: string, second: string): number | null => {
    if (first === second) return 1;
    const pair = correlations.find(item =>
      (item.first === first && item.second === second) ||
      (item.first === second && item.second === first)
    );
    return pair && pair.result.status !== 'unavailable' ? pair.result.value.correlation : null;
  };

  const stressTickers = snapshot
    ? [...new Set(snapshot.positions.map(position => position.ticker))].sort()
    : [];
  const trackedTickerCount = snapshot
    ? new Set(snapshot.positions.map(position => position.ticker)).size
    : 0;
  const parsedMarketShock = marketShockPercent.trim() === '' ? Number.NaN : Number(marketShockPercent);
  const stressShocks = snapshot
    ? createRiskStressShocks(snapshot, parsedMarketShock, tickerShocks)
    : null;
  const stressResult = snapshot && stressShocks && stressShocks.length > 0
    ? calculateRiskStressScenario(snapshot, stressShocks)
    : null;
  const allCurrencies = report?.currencyExposure || [];
  const riskStatus = built.status !== 'ready' || !calculation || calculation.status === 'unavailable'
    ? 'unavailable'
    : calculation.status === 'provisional'
      ? 'provisional'
      : 'current';
  const formattedUpdatedAt = historyUpdatedAt
    ? new Intl.DateTimeFormat(language === 'ru' ? 'ru-RU' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(historyUpdatedAt))
    : translateText('Not loaded', language);

  return (
    <div class="min-w-0 space-y-4" data-risk-desk="true">
      <DeskPageHeader
        title={translateText('Portfolio Risk & Stress', language)}
        description={translateText('Read-only exposure, concentration, historical risk and hypothetical price-shock analysis.', language)}
        trailing={(
          <button
            type="button"
            onClick={() => setHistoryRequestVersion(value => value + 1)}
            disabled={historyLoading || historyTargets.length === 0}
            class="inline-flex min-h-10 items-center justify-center rounded-lg border border-slate-700 px-3 py-2 text-xs font-semibold text-slate-200 hover:border-cyan-700 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300"
          >
            {translateText('Refresh historical data', language)}
          </button>
        )}
      />

      <DataQualityNotice
        title={translateText('Risk data quality', language)}
        status={riskStatus === 'current' ? 'current' : riskStatus === 'provisional' ? 'provisional' : 'unavailable'}
        statusLabel={statusLabel(riskStatus, language)}
      >
        {built.status === 'unavailable' ? (
          <p class="mt-2 text-xs leading-5 text-slate-300">{translateText('Risk snapshot unavailable because required broker, balance, quote or currency evidence is missing or incomplete.', language)}</p>
        ) : (
          <div class="mt-2 space-y-1 text-[11px] leading-5 text-slate-400">
            <p>{translateText('Risk uses canonical Margin positions, cash holdings, signed account balance and free cash. Quote observation time is never inferred from receipt time.', language)}</p>
            {built.warnings.length > 0 && (
              <p>{translateText('Some broker or quote inputs are provisional. Review their source and freshness before relying on the estimates.', language)}</p>
            )}
            <p>{translateText('Broker-specific margin requirements and eligible collateral are not inferred because a verified broker account identity and collateral snapshot are not available in the current portfolio contract.', language)}</p>
          </div>
        )}
      </DataQualityNotice>

      {portfolio ? (
        <section class="space-y-3" aria-labelledby="riskMetricsTitle">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 id="riskMetricsTitle" class="text-sm font-bold text-slate-100">{translateText('Portfolio exposure & leverage', language)}</h2>
            <span class="text-[10px] font-semibold text-slate-500">{portfolio.currency} · {statusLabel(portfolioCalculation?.status === 'provisional' ? 'provisional' : 'current', language)}</span>
          </div>
          <div class="grid grid-cols-2 gap-2 xl:grid-cols-3">
            <RiskMetric label={translateText('Gross exposure', language)} value={formatMoney(portfolio.grossExposure, portfolio.currency, language)} />
            <RiskMetric label={translateText('Net exposure', language)} value={formatMoney(portfolio.netExposure, portfolio.currency, language)} />
            <RiskMetric label={translateText('Estimated equity', language)} value={formatMoney(portfolio.equity, portfolio.currency, language)} />
            <RiskMetric label={translateText('Gross leverage', language)} value={formatMultiple(portfolio.grossLeverage, language)} detail={translateText('Gross market exposure divided by calculated equity.', language)} />
            <RiskMetric label={translateText('Net leverage', language)} value={formatMultiple(portfolio.netLeverage, language)} detail={translateText('Net market exposure divided by calculated equity.', language)} />
            <RiskMetric label={translateText('Debt / gross exposure', language)} value={formatPercent(portfolio.marginUtilization, language)} detail={translateText('Tracked margin debt divided by gross exposure; not broker margin utilization.', language)} />
          </div>
        </section>
      ) : (
        <DataQualityNotice
          title={translateText('Consolidated portfolio metrics', language)}
          status="unavailable"
          statusLabel={translateText('Unavailable', language)}
        >
          <p class="mt-2 text-xs leading-5 text-slate-400">{translateText('A consolidated leverage or equity result is unavailable until all relevant cash, debt and holdings can be compared in one verified currency. Separate currency exposures remain available below.', language)}</p>
        </DataQualityNotice>
      )}

      {report && (
        <section class="space-y-3 rounded-xl border border-slate-800 bg-slate-900/30 p-3 sm:p-4" aria-labelledby="riskCurrencyTitle">
          <div>
            <h2 id="riskCurrencyTitle" class="text-sm font-bold text-slate-100">{translateText('Currency exposure', language)}</h2>
            <p class="mt-1 text-[11px] text-slate-500">{translateText('Currency buckets are reported separately. No implicit FX conversion or combined total is used.', language)}</p>
          </div>
          <div class="grid grid-cols-1 gap-2 md:grid-cols-2">
            {allCurrencies.map(item => (
              <div key={item.currency} class="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                <div class="flex items-center justify-between gap-2">
                  <strong class="text-xs text-slate-100">{item.currency}</strong>
                  <span class="text-[10px] text-slate-500">{translateText('Equity', language)}</span>
                </div>
                <div class="mt-1 text-lg font-bold tabular-nums text-slate-100">{formatMoney(item.equity, item.currency, language)}</div>
                <dl class="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-[10px]">
                  <div><dt class="text-slate-500">{translateText('Long exposure', language)}</dt><dd class="mt-0.5 font-mono text-slate-200">{formatMoney(item.longExposure, item.currency, language)}</dd></div>
                  <div><dt class="text-slate-500">{translateText('Short exposure', language)}</dt><dd class="mt-0.5 font-mono text-slate-200">{formatMoney(item.shortExposure, item.currency, language)}</dd></div>
                  <div><dt class="text-slate-500">{translateText('Cash', language)}</dt><dd class="mt-0.5 font-mono text-slate-200">{formatMoney(item.cash, item.currency, language)}</dd></div>
                  <div><dt class="text-slate-500">{translateText('Margin debt', language)}</dt><dd class="mt-0.5 font-mono text-slate-200">{formatMoney(item.debt, item.currency, language)}</dd></div>
                </dl>
              </div>
            ))}
          </div>
        </section>
      )}

      {snapshot && report && (
        <section class="space-y-3 rounded-xl border border-slate-800 bg-slate-900/30 p-3 sm:p-4" aria-labelledby="riskConcentrationTitle">
          <div>
            <h2 id="riskConcentrationTitle" class="text-sm font-bold text-slate-100">{translateText('Concentration', language)}</h2>
            <p class="mt-1 text-[11px] text-slate-500">{translateText('Top holdings are ranked within each currency bucket by absolute market exposure.', language)}</p>
          </div>
          <RiskConcentrationSection snapshot={snapshot} language={language} />
        </section>
      )}

      <section class="space-y-3 rounded-xl border border-slate-800 bg-slate-900/30 p-3 sm:p-4" aria-labelledby="riskHistoryTitle">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 id="riskHistoryTitle" class="text-sm font-bold text-slate-100">{translateText('Historical risk', language)}</h2>
            <p class="mt-1 text-[11px] leading-5 text-slate-500">{translateText('Daily history is requested only while this desk is open. Up to eight holdings, ranked within each currency bucket, are loaded for a one-year window.', language)}</p>
          </div>
          <div class="flex items-center gap-2">
            <OperationActivityIndicator visible={historyLoading} label={translateText('Loading history…', language)} size="compact" showLabel />
            <span class="text-[10px] text-slate-500">{translateText('Last successful refresh', language)} · {formattedUpdatedAt}</span>
          </div>
        </div>
        {historyError && (
          <p class="rounded-lg border border-amber-800/60 bg-amber-950/20 px-3 py-2 text-[11px] text-amber-200" role="status">
            {translateText('Some historical series could not be refreshed. Previously loaded results remain visible.', language)}
          </p>
        )}
        {historyTargets.length === 0 ? (
          <p class="text-xs text-slate-500">{translateText('Historical risk is unavailable because no holdings have a verified instrument currency.', language)}</p>
        ) : historicalResults.length === 0 && historyLoading ? (
          <p class="text-xs text-slate-500">{translateText('Retrieving daily price observations from supported providers.', language)}</p>
        ) : historicalResults.length === 0 ? (
          <p class="text-xs text-slate-500">{translateText('No historical series have been loaded yet.', language)}</p>
        ) : (
          <TableScrollRegion label={translateText('Historical risk metrics table', language)} className="risk-table-region">
            <table class="min-w-full border-collapse text-left text-xs">
              <thead class="border-b border-slate-700 text-[10px] uppercase tracking-wide text-slate-500">
                <tr>
                  <th scope="col" class="px-2 py-2">{translateText('Ticker', language)}</th>
                  <th scope="col" class="px-2 py-2">{translateText('Provider', language)}</th>
                  <th scope="col" class="px-2 py-2">{translateText('Observed at', language)}</th>
                  <th scope="col" class="px-2 py-2">{translateText('Received at', language)}</th>
                  <th scope="col" class="px-2 py-2">{translateText('Volatility', language)}</th>
                  <th scope="col" class="px-2 py-2">{translateText('Maximum drawdown', language)}</th>
                  <th scope="col" class="px-2 py-2">{translateText('Drawdown path', language)}</th>
                  <th scope="col" class="px-2 py-2">{translateText('5th percentile daily loss', language)}</th>
                  <th scope="col" class="px-2 py-2">{translateText('Data quality', language)}</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-800/70">
                {historicalResults.map(({ record, result }) => (
                  <tr key={record.ticker}>
                    <th scope="row" class="px-2 py-2 font-semibold text-slate-200">{record.ticker}</th>
                    <td class="px-2 py-2 text-slate-400">{record.provider}</td>
                    <td class="whitespace-nowrap px-2 py-2 text-slate-400">{formatRiskTimestamp(record.series.observedAt, language)}</td>
                    <td class="whitespace-nowrap px-2 py-2 text-slate-400">{formatRiskTimestamp(record.receivedAt, language)}</td>
                    {result.status === 'unavailable' ? (
                      <>
                        <td class="px-2 py-2 text-slate-500" colSpan={4}>{translateText('Insufficient or invalid history', language)}</td>
                        <td class="px-2 py-2 text-rose-300">{translateText('Unavailable', language)}</td>
                      </>
                    ) : (
                      <>
                        <td class="px-2 py-2 font-mono tabular-nums text-slate-200">{formatPercent(result.value.annualizedVolatility, language)}</td>
                        <td class="px-2 py-2 font-mono tabular-nums text-slate-200">{formatPercent(result.value.maximumDrawdown, language)}</td>
                        <td class="px-2 py-2"><DrawdownSparkline ticker={record.ticker} series={record.series} language={language} /></td>
                        <td class="px-2 py-2 font-mono tabular-nums text-slate-200">{formatPercent(result.value.historicalDownsideLoss95, language)}</td>
                        <td class="px-2 py-2 text-slate-400">
                          {record.correctionStatus === 'review_required'
                            ? translateText('Historical corrections need review', language)
                            : record.correctionStatus === 'applied'
                              ? translateText('Historical corrections applied', language)
                              : statusLabel(result.status === 'provisional' ? 'provisional' : 'current', language)}
                        </td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollRegion>
        )}
        {validHistory.length > 1 && (
          <div class="space-y-2 border-t border-slate-800 pt-3">
            <h3 class="text-xs font-bold text-slate-200">{translateText('Return correlation', language)}</h3>
            <p class="text-[10px] leading-4 text-slate-500">{translateText('Pearson correlation uses exactly aligned daily returns and a common currency. Missing dates are not interpolated.', language)}</p>
            <TableScrollRegion label={translateText('Return correlation matrix', language)} className="risk-correlation-region">
              <table class="border-separate border-spacing-1 text-center text-[10px]">
                <thead>
                  <tr>
                    <th scope="col" class="px-2 py-1 text-slate-500">{translateText('Ticker', language)}</th>
                    {validHistory.map(item => <th scope="col" key={item.record.ticker} class="min-w-14 px-2 py-1 text-slate-400">{item.record.ticker}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {validHistory.map(row => (
                    <tr key={row.record.ticker}>
                      <th scope="row" class="px-2 py-1 text-left font-semibold text-slate-300">{row.record.ticker}</th>
                      {validHistory.map(column => {
                        const value = correlationValue(row.record.ticker, column.record.ticker);
                        return (
                          <td key={column.record.ticker} class={'rounded px-2 py-2 font-mono tabular-nums ' + correlationTone(value)}>
                            {value === null ? '—' : value.toFixed(2)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScrollRegion>
            <p class="text-[10px] text-slate-500">{translateText('Unavailable cells indicate fewer than 20 exactly aligned return observations or an undefined correlation.', language)}</p>
          </div>
        )}
        {historyTargets.length > 0 && historyTargets.length < trackedTickerCount && (
          <p class="text-[10px] text-slate-500">{translateText('Historical requests are capped to eight tickers selected from the largest holdings within each currency bucket.', language)}</p>
        )}
      </section>

      <section class="space-y-3 rounded-xl border border-slate-800 bg-slate-900/30 p-3 sm:p-4" aria-labelledby="riskStressTitle">
        <div>
          <h2 id="riskStressTitle" class="text-sm font-bold text-slate-100">{translateText('Stress testing lab', language)}</h2>
          <p class="mt-1 text-[11px] leading-5 text-slate-500">{translateText('Apply hypothetical price shocks to tracked holdings. The calculation is immediate, deterministic and does not change portfolio state.', language)}</p>
        </div>
        <div class="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <label class="block rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <span class="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{translateText('Market price shock (%)', language)}</span>
            <input
              type="number"
              min="-100"
              max="1000"
              step="1"
              value={marketShockPercent}
              onInput={event => setMarketShockPercent((event.currentTarget as HTMLInputElement).value)}
              class="mt-2 min-h-10 w-full rounded border border-slate-700 bg-slate-900 px-3 text-sm font-mono text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
              aria-label={translateText('Market price shock percentage', language)}
            />
            <p class="mt-2 text-[10px] leading-4 text-slate-500">{translateText('This base shock is applied to every tracked holding unless an individual override is entered.', language)}</p>
            <div class="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={() => { setMarketShockPercent('-10'); setTickerShocks({}); }} class="min-h-9 rounded border border-slate-700 px-2.5 text-[10px] font-semibold text-slate-300 hover:border-cyan-700">{translateText('Correction −10%', language)}</button>
              <button type="button" onClick={() => { setMarketShockPercent('-25'); setTickerShocks({}); }} class="min-h-9 rounded border border-slate-700 px-2.5 text-[10px] font-semibold text-slate-300 hover:border-cyan-700">{translateText('Severe selloff −25%', language)}</button>
              <button type="button" onClick={() => { setMarketShockPercent('0'); setTickerShocks({}); }} class="min-h-9 rounded border border-slate-700 px-2.5 text-[10px] font-semibold text-slate-300 hover:border-cyan-700">{translateText('Reset shocks', language)}</button>
            </div>
          </label>
          <div class="min-w-0 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <h3 class="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{translateText('Individual holding overrides', language)}</h3>
            <div class="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
              {stressTickers.map(ticker => (
                <label key={ticker} class="flex min-w-0 items-center justify-between gap-2 rounded border border-slate-800 px-2.5 py-2">
                  <span class="truncate text-xs font-semibold text-slate-200">{ticker}</span>
                  <span class="flex shrink-0 items-center gap-1 text-[10px] text-slate-500">
                    <input
                      type="number"
                      min="-100"
                      max="1000"
                      step="1"
                      value={tickerShocks[ticker] ?? ''}
                      placeholder={marketShockPercent}
                      onInput={event => {
                        const value = (event.currentTarget as HTMLInputElement).value;
                        setTickerShocks(current => ({ ...current, [ticker]: value }));
                      }}
                      class="min-h-9 w-20 rounded border border-slate-700 bg-slate-900 px-2 text-right font-mono text-xs text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
                      aria-label={translateText('Shock override for {ticker}', language).replace('{ticker}', ticker)}
                    />
                    %
                  </span>
                </label>
              ))}
            </div>
            {Object.keys(tickerShocks).length > 0 && (
              <button type="button" onClick={() => setTickerShocks({})} class="mt-3 min-h-9 text-[10px] font-semibold text-cyan-300 hover:text-cyan-100">{translateText('Clear individual overrides', language)}</button>
            )}
          </div>
        </div>
        {stressResult && stressResult.status !== 'unavailable' ? (
          <div class="space-y-3 rounded-lg border border-cyan-900/60 bg-cyan-950/15 p-3">
            <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <RiskMetric label={translateText('Current calculated equity', language)} value={formatMoney(stressResult.value.currentEquity, stressResult.value.currency, language)} />
              <RiskMetric label={translateText('Estimated shock impact', language)} value={formatMoney(stressResult.value.totalPnlImpact, stressResult.value.currency, language)} />
              <RiskMetric label={translateText('Stressed equity', language)} value={formatMoney(stressResult.value.stressedEquity, stressResult.value.currency, language)} />
            </div>
            <div class="space-y-2">
              <h3 class="text-xs font-bold text-slate-200">{translateText('Scenario drivers', language)}</h3>
              {stressResult.value.drivers.map(driver => (
                <div key={driver.ticker} class="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span class="font-semibold text-slate-300">{driver.ticker} · {formatPercent(driver.priceShock, language)}</span>
                  <span class={'font-mono tabular-nums ' + (driver.pnlImpact < 0 ? 'text-rose-300' : driver.pnlImpact > 0 ? 'text-emerald-300' : 'text-slate-300')}>{formatMoney(driver.pnlImpact, stressResult.value.currency, language)}</span>
                </div>
              ))}
            </div>
            <p class="text-[10px] leading-4 text-slate-400">{translateText('Cash and debt are held constant. Trading costs, taxes, liquidity slippage and forced liquidation are not modeled.', language)}</p>
          </div>
        ) : (
          <DataQualityNotice
            title={translateText('Stress scenario unavailable', language)}
            status="unavailable"
            statusLabel={translateText('Unavailable', language)}
          >
            <p class="mt-2 text-xs leading-5 text-slate-400">
              {snapshot && stressShocks === null
                ? translateText('Enter price shocks between −100% and +1,000% to calculate a scenario.', language)
                : translateText('Stress testing requires priced holdings in one currency. Mixed-currency shocks require an explicit, timestamped FX conversion contract.', language)}
            </p>
          </DataQualityNotice>
        )}
        <p class="text-[10px] leading-4 text-slate-500">{translateText('Arithmetic stress scenario only. It is not a probability estimate, forecast, broker liquidation price or portfolio-state mutation.', language)}</p>
      </section>

      <section class="rounded-xl border border-slate-800 bg-slate-950/40 p-3">
        <h2 class="text-xs font-bold text-slate-200">{translateText('Risk methodology & limitations', language)}</h2>
        <ul class="mt-2 list-disc space-y-1 pl-4 text-[10px] leading-5 text-slate-500">
          <li>{translateText('Positions and cash holdings come from the canonical portfolio state; broker aggregates do not replace app-owned quantities or cost basis.', language)}</li>
          <li>{translateText('Currencies are never combined without an explicit, timestamped FX conversion contract.', language)}</li>
          <li>{translateText('Historical risk requires at least 20 valid daily returns. Partial or stale series remain provisional.', language)}</li>
          <li>{translateText('Debt divided by gross exposure is an app-side ratio, not broker margin utilization or buying power.', language)}</li>
          <li>{translateText('Broker-specific maintenance, concentration add-ons, eligible collateral and stop-out requirements are not inferred or guaranteed.', language)}</li>
        </ul>
      </section>
    </div>
  );
}
