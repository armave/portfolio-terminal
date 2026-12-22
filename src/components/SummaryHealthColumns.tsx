import type { PortfolioState } from '../types/portfolio';
import { formatUSD, formatQuoteMetadata } from '../utils/formatters';
import { getAppLanguage, translateText } from '../services/i18n';
import { getUsableMarketPrice } from '../domain/quotePrice';
import { getDailyQuoteMeta } from './summaryMetricsPresentation';
import { QuoteVolumeBadge } from './QuoteVolumeBadge';

interface SummaryCombinedHealthColumnsProps {
  tickers: string[];
  positions: NonNullable<PortfolioState['positions']>;
  unpricedMarginPositionCount: number;
  pricedMarginPositionCount: number;
  totalMarketValue: number;
  totalUnrealized: number | null;
  unrealizedPct: number;
  unSign: string;
  quoteCoverageClass: string;
  quoteStatusLabel: string;
  quoteMetaText: string;
  tranchesText: string;
  investedText: string;
  commsText: string;
  marginChargedText: string;
  refreshIntervalMs: number;
  isAdmin: boolean;
}

export function SummaryCombinedHealthColumns({
  tickers, positions, unpricedMarginPositionCount, pricedMarginPositionCount,
  totalMarketValue, totalUnrealized, unrealizedPct, unSign, quoteCoverageClass,
  quoteStatusLabel, quoteMetaText, tranchesText, investedText, commsText,
  marginChargedText, refreshIntervalMs, isAdmin
}: SummaryCombinedHealthColumnsProps) {
  return (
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
                          const position = positions[ticker];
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
  );
}

interface SummaryPositionHealthColumnsProps {
  hiddenTrancheCount: number;
  trancheButtonRef: { current: HTMLButtonElement | null };
  onOpenTranches: () => void;
  investedText: string;
  commsText: string;
  marginChargedText: string;
}

export function SummaryPositionHealthColumns({
  hiddenTrancheCount, trancheButtonRef, onOpenTranches,
  investedText, commsText, marginChargedText
}: SummaryPositionHealthColumnsProps) {
  return (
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
                          onClick={onOpenTranches}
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
  );
}
