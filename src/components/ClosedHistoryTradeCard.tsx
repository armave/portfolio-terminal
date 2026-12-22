import { formatUSD } from '../utils/formatters';
import {
  formatClosedTradeDate,
  formatClosedTradeDuration,
  formatClosedTradeMoney,
  formatClosedTradePrice,
  formatClosedTradeQuantity,
  formatClosedTradeTimestamp,
  getClosedTradeDate,
  getClosedTradeDurationDays
} from '../features/trades/closedHistoryFormatting';
import { formatRelativeTime } from '../utils/relativeTime';
import { getAppLanguage, translateText } from '../services/i18n';
import { ClosedHistoryAllocationControls, type ClosedHistoryAllocationSaveHandler } from './ClosedHistoryAllocationControls';
import type { AuthUser } from '../services/api';
import type { ClosedTradeRecord } from '../features/trades/closedHistoryRows';
import type { ClosedTradeAllocation } from '../types/portfolio';
interface ClosedHistoryTradeCardProps {
  row: ClosedTradeRecord;
  rowIndex: number;
  allocationKey: string;
  guestUsers: AuthUser[];
  guestNameById: Map<string, string>;
  savedAllocation?: Partial<ClosedTradeAllocation>;
  onSaveAllocation: ClosedHistoryAllocationSaveHandler;
}
export function ClosedHistoryTradeCard({
  row, rowIndex, allocationKey, guestUsers, guestNameById, savedAllocation, onSaveAllocation
}: ClosedHistoryTradeCardProps) {

          const trade = row.trade;
          const closedDate = getClosedTradeDate(trade);
          const durationDays = getClosedTradeDurationDays(trade);
          const profit = typeof row.profit === 'number' && Number.isFinite(row.profit) ? row.profit : null;
          const profitText = profit === null
            ? '—'
            : (row.profitIsUpperBound === true ? '≤ ' : '') + (profit >= 0 ? '+' : '−') + formatUSD(Math.abs(profit));
          const profitTone = profit === null || row.profitIsUpperBound === true
            ? 'text-amber-300'
            : profit >= 0 ? 'text-emerald-400' : 'text-rose-400';
          const profitAccent = profit === null || row.profitIsUpperBound === true || profit === 0
            ? 'border-l-2 border-l-slate-700'
            : profit > 0 ? 'border-l-2 border-l-emerald-500/80' : 'border-l-2 border-l-rose-500/80';
          const grossProfit = typeof row.grossProfit === 'number' && Number.isFinite(row.grossProfit)
            ? row.grossProfit
            : null;
          const sourceLabel = row.source === 'tradenet' ? 'TradeNet' : translateText('App records', getAppLanguage());
          const saleExecutions = row.saleExecutions ?? [];
  return (
            <article key={allocationKey} class={`min-w-0 rounded-lg border border-slate-800 bg-slate-950/60 p-3 ${profitAccent}`}>
              <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                  <h2 class="font-semibold text-white">{String(trade.ticker || '—').replace('.US', '')}</h2>
                  <p class="mt-0.5 text-[10px] text-slate-500">{formatClosedTradeDate(closedDate)} · {sourceLabel}</p>
                  {closedDate && <p class="mt-0.5 text-[10px] text-slate-500">{formatRelativeTime(closedDate)}</p>}
                </div>
                <div class="shrink-0 text-right">
                  <p class="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{translateText('Net P&L', getAppLanguage())}</p>
                  <p class={`mt-0.5 font-mono text-base font-bold tabular-nums ${profitTone}`}>{profitText}</p>
                   {row.profitIsUpperBound === true
                     ? <p class="mt-1 max-w-56 text-[10px] leading-relaxed text-amber-300">{translateText('Upper bound: some fee or commission inputs are missing; actual net P&L may be lower.', getAppLanguage())}</p>
                     : profit === null
                       ? <p class="mt-1 max-w-56 text-[10px] leading-relaxed text-slate-500">{translateText('Net P&L unavailable because required trade or cost-basis data is incomplete.', getAppLanguage())}</p>
                       : null}
                </div>
              </div>
              <div class="mt-3 grid grid-cols-2 gap-2 border-t border-slate-800 pt-3 text-xs">
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Shares', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{trade.shares ?? '—'}</p></div>
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Duration', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeDuration(durationDays)}</p></div>
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Avg. entry', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradePrice(row.entryPrice, row.priceCurrency)}</p></div>
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Avg. exit', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradePrice(row.exitPrice, row.priceCurrency)}</p></div>
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Gross P&L', getAppLanguage())}</p><p class={grossProfit === null ? 'mt-0.5 font-mono text-slate-500' : grossProfit >= 0 ? 'mt-0.5 font-mono text-emerald-400' : 'mt-0.5 font-mono text-rose-400'}>{grossProfit === null ? '—' : (grossProfit >= 0 ? '+' : '−') + formatUSD(Math.abs(grossProfit))}</p></div>
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Fees', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{row.fees == null ? '—' : formatUSD(Number(row.fees))}</p></div>
                <div><p class="text-[11px] uppercase tracking-wide text-slate-400">{translateText('Commissions', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{row.commissionsKnown === false ? '—' : row.commissionsComplete === false ? '≥' : ''}{row.commissionsKnown === false ? '' : formatUSD(Number(row.commissions ?? 0))}</p></div>
              </div>
              {saleExecutions.length > 0 && (
                <details class="mt-3 border-t border-slate-800 pt-2" data-testid="closed-trade-execution-details">
                  <summary class="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 text-xs font-semibold text-slate-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400">
                    <span>{translateText('Execution and FIFO details', getAppLanguage())}</span>
                    <span class="shrink-0 text-[10px] font-normal text-slate-500">
                      {translateText('Sell executions ({count})', getAppLanguage()).replace('{count}', String(saleExecutions.length))}
                    </span>
                  </summary>
                  <div class="mt-2 space-y-3">
                    <p class="text-[10px] leading-relaxed text-slate-500">
                      {translateText('These details show source executions and the existing FIFO matches; they do not change accounting.', getAppLanguage())}
                    </p>
                    {saleExecutions.map((execution) => (
                      <section key={execution.executionId} class="min-w-0 rounded-md border border-slate-800 bg-slate-900/50 p-2.5">
                        <div class="flex min-w-0 flex-wrap items-start justify-between gap-2">
                          <div class="min-w-0">
                            <p class="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{translateText('Execution ID', getAppLanguage())}</p>
                            <code class="mt-1 block break-all text-[10px] text-slate-300">{execution.executionId || '—'}</code>
                          </div>
                          <div class="shrink-0 text-right">
                            <p class="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{translateText('Executed at', getAppLanguage())}</p>
                            <p class="mt-1 text-[10px] text-slate-300">{formatClosedTradeTimestamp(execution.executedAt)}</p>
                          </div>
                        </div>
                        <div class="mt-2 grid grid-cols-2 gap-2 text-[10px] sm:grid-cols-3">
                          <div><p class="text-slate-500">{translateText('Sold shares', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeQuantity(execution.quantity)}</p></div>
                          <div><p class="text-slate-500">{translateText('Sell price', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(execution.price, execution.currency)}</p></div>
                          <div><p class="text-slate-500">{translateText('Broker-reported gross P&L', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(execution.brokerReportedGrossProfit, execution.currency)}</p></div>
                          <div><p class="text-slate-500">{translateText('Sell commission', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(execution.sellCommission, execution.sellCommissionCurrency)}</p></div>
                          <div><p class="text-slate-500">{translateText('Allocated buy commission', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{execution.allocatedBuyCommission === null ? '—' : formatUSD(execution.allocatedBuyCommission)}</p></div>
                          <div><p class="text-slate-500">{translateText('Allocated financing', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{execution.allocatedFinancingFee === null ? '—' : formatUSD(execution.allocatedFinancingFee)}</p></div>
                        </div>
                        <div class="mt-3 border-t border-slate-800 pt-2">
                          <h4 class="text-[10px] font-semibold uppercase tracking-wide text-slate-400">{translateText('FIFO-matched purchase lots', getAppLanguage())}</h4>
                          {Array.isArray(execution.matchedLots) && execution.matchedLots.length > 0 ? (
                            <div class="mt-2 space-y-2">
                              {execution.matchedLots.map((lot) => (
                                <div key={lot.sourceExecutionId} class="grid min-w-0 grid-cols-2 gap-x-3 gap-y-1 rounded bg-slate-950/60 p-2 text-[10px] sm:grid-cols-3">
                                  <div class="col-span-2 min-w-0 sm:col-span-3">
                                    <p class="text-slate-500">{translateText('Purchase execution', getAppLanguage())}</p>
                                    <code class="mt-0.5 block break-all text-slate-300">{lot.sourceExecutionId || '—'}</code>
                                  </div>
                                  <div><p class="text-slate-500">{translateText('Purchased at', getAppLanguage())}</p><p class="mt-0.5 text-slate-200">{formatClosedTradeTimestamp(lot.purchasedAt)}</p></div>
                                  <div><p class="text-slate-500">{translateText('Shares matched', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeQuantity(lot.quantity)}</p></div>
                                  <div><p class="text-slate-500">{translateText('Purchase price', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(lot.purchasePrice, lot.currency)}</p></div>
                                  <div><p class="text-slate-500">{translateText('Funding', getAppLanguage())}</p><p class="mt-0.5 text-slate-200">{translateText(lot.fundingType, getAppLanguage())}</p></div>
                                  <div class="col-span-2 sm:col-span-2"><p class="text-slate-500">{translateText('Cash / margin shares', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeQuantity(lot.cashQuantity)} / {formatClosedTradeQuantity(lot.marginQuantity)}</p></div>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <p class="mt-2 text-[10px] text-slate-500">{translateText('No FIFO purchase lots are available in the loaded history.', getAppLanguage())}</p>
                          )}
                          {typeof execution.unmatchedQuantity === 'number' && Number.isFinite(execution.unmatchedQuantity) && execution.unmatchedQuantity > 0 && (
                            <p class="mt-2 text-[10px] text-amber-300" role="status">
                              {translateText('Unmatched shares', getAppLanguage())}: {formatClosedTradeQuantity(execution.unmatchedQuantity)}
                            </p>
                          )}
                        </div>
                      </section>
                    ))}
                  </div>
                </details>
              )}
              <details class="mt-3 border-t border-slate-800 pt-2">
                <summary class="cursor-pointer list-none text-xs font-semibold text-slate-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400">
                  {translateText('Funding and guest allocation', getAppLanguage())}
                </summary>
                <div class="mt-2">
                  <ClosedHistoryAllocationControls
                    row={row}
                    rowIndex={rowIndex}
                    guestUsers={guestUsers}
                    guestNameById={guestNameById}
                    savedAllocation={savedAllocation}
                    onSaveAllocation={onSaveAllocation}
                    compact
                  />
                </div>
              </details>
            </article>
  );
}
