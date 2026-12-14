import { useEffect, useMemo, useState } from 'preact/hooks';
import { usePortfolioSelector } from '../store/portfolioStore';
import type { PortfolioState } from '../types/portfolio';
import { calculatePortfolioRiskSnapshot } from '../domain/portfolioRisk';
import { buildPortfolioRiskSnapshot } from '../features/risk/portfolioRiskSnapshot';
import { getAppLanguage, translateText } from '../services/i18n';
import { useQuoteRefreshInterval } from '../ui/useQuoteRefreshInterval';
import { DEFAULT_ADMIN_REFRESH_INTERVAL_MS } from '../services/portfolioAutoRefresh';

type RiskSource = Pick<PortfolioState, 'positions' | 'cashCushion' | 'balance' | 'brokerAccountInfo' | 'marketHistoryCorrections'>;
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

function RiskMetric({ label, value }: { label: string; value: string }) {
  return (
    <div class="min-w-0 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
      <div class="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{label}</div>
      <div class="mt-1 break-words text-lg font-bold tabular-nums text-slate-100">{value}</div>
    </div>
  );
}

export function PortfolioRiskPreview({ onOpen }: { onOpen: () => void }) {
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
  const portfolio = calculation && calculation.status !== 'unavailable' &&
    calculation.value.portfolio.status !== 'unavailable'
    ? calculation.value.portfolio.value
    : null;
  const currency = portfolio?.currency ||
    (built.status === 'ready' ? built.snapshot.capital[0]?.currency : undefined) ||
    'USD';
  const quality = built.status !== 'ready' || !calculation || calculation.status === 'unavailable'
    ? 'unavailable'
    : calculation.status === 'provisional' || calculation.value.portfolio.status === 'provisional'
      ? 'provisional'
      : 'current';

  return (
    <section class="space-y-3 rounded-xl border border-slate-800 bg-slate-900/30 p-3 sm:p-4" aria-labelledby="portfolioRiskPreviewTitle" data-portfolio-risk-preview="true">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="min-w-0">
          <h2 id="portfolioRiskPreviewTitle" class="text-sm font-bold text-slate-100">{translateText('Portfolio risk', language)}</h2>
          <p class="mt-1 text-[11px] leading-5 text-slate-400">{translateText('Exposure, leverage, concentration and hypothetical stress scenarios. Read-only analytics.', language)}</p>
        </div>
        <span class={'rounded-full border px-2 py-1 text-[10px] font-semibold ' + (quality === 'current' ? 'border-emerald-800 text-emerald-300' : quality === 'provisional' ? 'border-amber-800 text-amber-200' : 'border-slate-700 text-slate-400')}>
          {statusLabel(quality, language)}
        </span>
      </div>
      <div class="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <RiskMetric label={translateText('Gross exposure', language)} value={formatMoney(portfolio?.grossExposure, currency, language)} />
        <RiskMetric label={translateText('Net exposure', language)} value={formatMoney(portfolio?.netExposure, currency, language)} />
        <RiskMetric label={translateText('Estimated equity', language)} value={formatMoney(portfolio?.equity, currency, language)} />
        <RiskMetric label={translateText('Gross leverage', language)} value={formatMultiple(portfolio?.grossLeverage, language)} />
      </div>
      {built.status === 'unavailable' && (
        <p class="text-[11px] text-amber-200">{translateText('Risk snapshot unavailable because required broker, balance, quote or currency evidence is missing or incomplete.', language)}</p>
      )}
      {!portfolio && built.status === 'ready' && (
        <p class="text-[11px] text-amber-200">{translateText('A single-currency consolidated view is unavailable. Review the separate currency exposures in Risk.', language)}</p>
      )}
      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3">
        <p class="text-[10px] leading-4 text-slate-500">{translateText('Broker-specific margin requirements and eligible collateral are not inferred.', language)}</p>
        <button
          type="button"
          onClick={onOpen}
          class="inline-flex min-h-10 items-center justify-center rounded-lg border border-cyan-700/70 bg-cyan-950/40 px-3 py-2 text-xs font-semibold text-cyan-100 hover:bg-cyan-900/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300"
        >
          {translateText('Open Risk & Stress', language)}
        </button>
      </div>
    </section>
  );
}
