import { formatUSD, formatQuoteMetadata, formatQuoteProviderName } from '../utils/formatters';
import { calculateTargetUpsidePercent } from '../features/quotes/sentiment';
import type { ActiveBrokerTranche, ActiveTrancheMix, ActiveTrancheType } from '../types/portfolio';
import type { GuestCashHolding } from '../domain/guestPortfolio';
import { getAssignableActiveTrancheCashQuantity } from '../domain/activeTrancheGuestAssignment';
import { getGuestHoldingValuation } from '../domain/guestPortfolio';
import { normalizeActiveTrancheMix } from '../domain/freedomPortfolio';
import { getAppLanguage, translateText } from '../services/i18n';
import { QuoteVolumeBadge } from './QuoteVolumeBadge';
import { renderDailyQuoteSubtext, type GuestAnalystTarget } from './cashCushionPresentation';
interface CashCushionGuestStocksProps {
  guestHoldings: GuestCashHolding[]; guestUserId: string; hasGuestPortfolioSnapshot: boolean;
  guestSyncStatus: { status: string }; activeTranches: ActiveBrokerTranche[];
  activeTrancheGuestAssignments: Record<string,string>; activeTrancheTypes: Record<string,ActiveTrancheType>;
  activeTrancheMixes: Record<string,ActiveTrancheMix>; guestAnalystTargets: Record<string,GuestAnalystTarget>;
  refreshIntervalMs: number; isAdmin: boolean;
}
/** Guest stock cards; values/funding quantities remain domain-derived. */
export function CashCushionGuestStocks({
 guestHoldings,guestUserId,hasGuestPortfolioSnapshot,guestSyncStatus,activeTranches,
 activeTrancheGuestAssignments,activeTrancheTypes,activeTrancheMixes,guestAnalystTargets,refreshIntervalMs,isAdmin
}: CashCushionGuestStocksProps) {
 return (
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-2" aria-label={translateText('Your active stock cards', getAppLanguage())}>
            {guestHoldings.length === 0 ? (
              <div class="col-span-full rounded-lg border border-dashed border-slate-700 p-6 text-center text-sm text-slate-400" role={guestSyncStatus.status === 'error' ? 'alert' : 'status'} aria-live="polite">
                {!hasGuestPortfolioSnapshot ? (
                  <>
                    <p class="font-semibold text-slate-200">{translateText(guestSyncStatus.status === 'error' ? 'Unable to load My Stocks.' : 'Checking your stocks…', getAppLanguage())}</p>
                    <p class="mt-2 text-xs leading-relaxed text-slate-500">{translateText(guestSyncStatus.status === 'error' ? 'Your stock list is temporarily unavailable. The next automatic update will retry.' : 'Your stock list is loading.', getAppLanguage())}</p>
                  </>
                ) : (
                  <>
                    <p class="font-semibold text-slate-200">{translateText('You do not have any stocks yet.', getAppLanguage())}</p>
                    <p class="mt-2 text-xs leading-relaxed text-slate-500">{translateText('Your stocks will appear here when your portfolio is updated.', getAppLanguage())}</p>
                  </>
                )}
              </div>
            ) : guestHoldings.map((holding) => {
              const {
                shares,
                currentPrice: price,
                marketValue,
                averagePrice,
                unrealizedPnl: pnl,
                unrealizedPnlPercent: pnlPercent
              } = getGuestHoldingValuation(holding);
              const hasMarketPrice = price !== null;
              const hasCost = averagePrice !== null;
              const change = holding.quoteDetails?.changePercent;
              const relatedTranches = activeTranches
                .filter((tranche) => activeTrancheGuestAssignments?.[tranche.id] === guestUserId && tranche.ticker.toUpperCase() === holding.ticker)
                .map((tranche) => {
                  const trancheType = activeTrancheTypes?.[tranche.id] || activeTrancheTypes?.[holding.ticker] || 'cash';
                  const mix = normalizeActiveTrancheMix(
                    tranche.quantity,
                    activeTrancheMixes?.[tranche.id] || activeTrancheMixes?.[holding.ticker]
                  );
                  const assignedShares = getAssignableActiveTrancheCashQuantity(trancheType, tranche.quantity, mix);
                  return { ...tranche, trancheType, mix, assignedShares };
                })
                .filter((tranche) => tranche.assignedShares > 0)
                .sort((a, b) => (b.purchasedAt ?? 0) - (a.purchasedAt ?? 0));

              return (
                <article
                  key={holding.ticker}
                  class={'guest-stock-card-enter rounded-xl border border-slate-800 bg-slate-950/60 p-3 shadow-sm ' + (guestHoldings.length === 1 ? 'sm:col-span-2 sm:mx-auto sm:w-full sm:max-w-2xl' : '')}
                >
                  <div class="flex items-start justify-between gap-3">
                    <div>
                      <div class="flex items-center gap-2">
                        <h3 class="text-lg font-black tracking-wide text-cyan-300">{holding.ticker}</h3>
                      </div>
                    </div>
                    <div class="flex flex-wrap items-center justify-end gap-1.5">
                      {Number.isFinite(change) && <span class={`rounded-full border px-2 py-1 text-[10px] font-bold ${Number(change) >= 0 ? 'border-emerald-900 bg-emerald-950/40 text-emerald-300' : 'border-rose-900 bg-rose-950/40 text-rose-300'}`}>{Number(change) > 0 ? '+' : ''}{Number(change).toFixed(2)}%</span>}
                      <QuoteVolumeBadge volumeValue={holding.quoteDetails?.volumeValue} currency={holding.quoteDetails?.currency} lastTradeTime={holding.quoteDetails?.lastTradeTime} serverTime={holding.quoteDetails?.serverTime} isAdmin={isAdmin} />
                    </div>
                  </div>
                  <div class="instrument-target-section guest-stock-value-section mt-3">
                    <div class="instrument-target-segment guest-stock-market-value">
                      <div>
                        <p class="instrument-target-label">{translateText('Current market value', getAppLanguage())}</p>
                        <p class="mt-1 text-2xl font-black tabular-nums text-white">{marketValue !== null ? formatUSD(marketValue) : '—'}</p>
                        {!hasMarketPrice && <p class="mt-1 text-[10px] leading-relaxed text-amber-300" role="status">{translateText('Market quote unavailable. Market value and unrealized P/L will appear when a valid quote is received.', getAppLanguage())}</p>}
                        {renderDailyQuoteSubtext(holding.quoteDetails)}
                        <p class="mt-1 text-[11px] text-slate-400">{isAdmin ? formatQuoteMetadata(holding, refreshIntervalMs) : formatQuoteProviderName(holding)}</p>
                      </div>
                    </div>
                    {(() => {
                      const analystTarget = guestAnalystTargets[holding.ticker] || { status: 'loading' as const };
                      const upside = analystTarget.status === 'available' && analystTarget.targetPrice
                        ? calculateTargetUpsidePercent(analystTarget.targetPrice, price ?? Number.NaN)
                        : undefined;
                      return (
                        <div class="instrument-target-segment guest-stock-analyst-target">
                          <div class="min-w-0">
                            <div class="flex items-center justify-between gap-2">
                              <p class="instrument-target-label">{translateText('Analyst target', getAppLanguage())}</p>
                              <span class="text-[10px] font-semibold text-slate-400">Yahoo</span>
                            </div>
                            {analystTarget.status === 'available' && analystTarget.targetPrice ? (
                              <>
                                <div class="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                  <strong class="instrument-target-value">{formatUSD(analystTarget.targetPrice)}</strong>
                                  <span class={"instrument-target-return " + (upside === undefined ? 'text-slate-400' : upside > 0 ? 'text-emerald-400' : upside < 0 ? 'text-rose-400' : 'text-slate-400')}>
                                    {upside === undefined
                                      ? translateText('Current price unavailable', getAppLanguage())
                                      : upside > 0
                                        ? '+' + upside.toFixed(1) + '% ' + translateText('upside to target', getAppLanguage())
                                        : upside < 0
                                          ? Math.abs(upside).toFixed(1) + '% ' + translateText('below current price', getAppLanguage())
                                          : translateText('At current price', getAppLanguage())}
                                  </span>
                                </div>
                                {typeof analystTarget.analystCount === 'number' && Number.isFinite(analystTarget.analystCount) && analystTarget.analystCount > 0 && (
                                  <p class="mt-1 text-[11px] text-slate-400">{translateText('Analysts', getAppLanguage())}: {analystTarget.analystCount.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US')}</p>
                                )}
                              </>
                            ) : (
                              <p class="mt-1 text-xs font-semibold text-slate-400">
                                {analystTarget.status === 'loading' ? translateText('Loading analyst target…', getAppLanguage()) : translateText('Analyst target unavailable', getAppLanguage())}
                              </p>
                            )}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                  <div class="guest-stock-metrics-grid mt-3 grid grid-cols-2 gap-2.5 border-t border-slate-800 pt-3">
                    <div><p class="text-[10px] text-slate-500">{translateText('Total shares', getAppLanguage())}</p><p class="mt-1 font-mono text-lg font-bold text-slate-200">{shares.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: 3 })}</p></div>
                    <div><p class="text-[10px] text-slate-500">{translateText('Price · share', getAppLanguage())}</p><p class="mt-1 font-mono text-sm font-bold text-emerald-300">{price !== null ? formatUSD(price) : '—'}</p></div>
                    <div><p class="text-[10px] text-slate-500">{translateText('Avg. entry', getAppLanguage())}</p><p class="mt-1 font-mono text-sm text-slate-300">{hasCost ? formatUSD(averagePrice) : '—'}</p></div>
                    <div><p class="text-[10px] text-slate-500">{translateText('Unrealized P/L', getAppLanguage())}</p><p class={`mt-1 font-mono text-sm font-bold ${pnl === null ? 'text-slate-500' : pnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>{pnl === null ? '—' : `${pnl >= 0 ? '+' : '−'}${formatUSD(Math.abs(pnl))}`}{pnlPercent !== null ? <span class="block text-[10px] font-normal">{pnlPercent >= 0 ? '+' : ''}{pnlPercent.toFixed(2)}%</span> : null}</p></div>
                  </div>
                  <div class="mt-3 border-t border-slate-800 pt-2">
                    {relatedTranches.length === 0 ? (
                      <p class="text-[10px] text-slate-500">{translateText('No active tranche details available.', getAppLanguage())}</p>
                    ) : (
                      <details class="guest-tranche-details">
                        <summary class="flex min-h-11 list-none cursor-pointer items-center justify-between gap-2 rounded px-1 py-1 text-xs font-semibold text-slate-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
                          <span class="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-300">{relatedTranches.length} {relatedTranches.length === 1 ? translateText('tranche', getAppLanguage()) : translateText('tranches', getAppLanguage())}</span>
                          <span class="text-cyan-300">{translateText('Details', getAppLanguage())} <span class="details-symbol" aria-hidden="true">⌄</span></span>
                        </summary>
                        <div class="mt-2 space-y-2">
                          {relatedTranches.map((tranche) => {
                            const trancheDate = tranche.purchasedAt !== null
                              ? new Date(tranche.purchasedAt).toLocaleDateString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US')
                              : translateText('Date unavailable', getAppLanguage());
                            return (
                              <div key={tranche.id} class="rounded-lg border border-slate-800/80 bg-slate-900/60 p-2.5">
                                <div class="flex flex-wrap items-center justify-between gap-2">
                                  <span class="text-[10px] font-semibold text-slate-200">{trancheDate}</span>
                                </div>
                                <div class="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5">
                                  <div><p class="text-[11px] text-slate-400">Shares</p><p class="font-mono text-[11px] font-semibold text-slate-200">{tranche.assignedShares.toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: 3 })}</p></div>
                                  <div><p class="text-[11px] text-slate-400">Entry price</p><p class="font-mono text-[11px] text-slate-200">{tranche.averagePrice !== null ? formatUSD(tranche.averagePrice) : '—'}</p></div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </details>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
 );
}
