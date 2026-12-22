import { formatUSD } from '../utils/formatters';
import { formatClosedTradeMoney, formatClosedTradeQuantity, formatClosedTradeTimestamp } from '../features/trades/closedHistoryFormatting';
import { getAppLanguage, translateText } from '../services/i18n';
import type { ClosedTradeRecord } from '../features/trades/closedHistoryRows';

export function ClosedHistoryComparisonDetails({
  saleExecutions
}: {
  saleExecutions: ClosedTradeRecord['saleExecutions'];
}) {
  if (saleExecutions.length === 0) return null;

  return (
    <details class="rounded-md border border-slate-800 bg-slate-950/50 p-2">
      <summary class="flex min-h-9 cursor-pointer items-center justify-between gap-2 text-[11px] font-semibold text-slate-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400">
        <span>{translateText('Execution and FIFO details', getAppLanguage())}</span>
        <span class="shrink-0 font-normal text-slate-500">
          {translateText('Sell executions ({count})', getAppLanguage()).replace('{count}', String(saleExecutions.length))}
        </span>
      </summary>
      <div class="mt-2 grid grid-cols-1 gap-3 xl:grid-cols-2">
        {saleExecutions.map((execution) => (
          <section key={execution.executionId} class="min-w-0 rounded border border-slate-800 bg-slate-900/60 p-2.5">
            <div class="flex min-w-0 flex-wrap items-start justify-between gap-2">
              <div class="min-w-0">
                <p class="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{translateText('Execution ID', getAppLanguage())}</p>
                <code class="mt-1 block break-all text-[10px] text-slate-300">{execution.executionId || '—'}</code>
              </div>
              <div class="shrink-0 text-right">
                <p class="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{translateText('Executed at', getAppLanguage())}</p>
                <p class="mt-1 text-[10px] text-slate-300">{formatClosedTradeTimestamp(execution.executedAt)}</p>
              </div>
            </div>
            <div class="mt-2 grid grid-cols-2 gap-2 text-[10px] sm:grid-cols-3">
              <div><p class="text-slate-500">{translateText('Sold shares', getAppLanguage())}</p><p class="mt-0.5 font-mono tabular-nums text-slate-200">{formatClosedTradeQuantity(execution.quantity)}</p></div>
              <div><p class="text-slate-500">{translateText('Sell price', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(execution.price, execution.currency)}</p></div>
              <div><p class="text-slate-500">{translateText('Broker-reported gross P&L', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(execution.brokerReportedGrossProfit, execution.currency)}</p></div>
              <div><p class="text-slate-500">{translateText('Sell commission', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{formatClosedTradeMoney(execution.sellCommission, execution.sellCommissionCurrency)}</p></div>
              <div><p class="text-slate-500">{translateText('Allocated buy commission', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{execution.allocatedBuyCommission === null ? '—' : formatUSD(execution.allocatedBuyCommission)}</p></div>
              <div><p class="text-slate-500">{translateText('Allocated financing', getAppLanguage())}</p><p class="mt-0.5 font-mono text-slate-200">{execution.allocatedFinancingFee === null ? '—' : formatUSD(execution.allocatedFinancingFee)}</p></div>
            </div>
            <div class="mt-3 border-t border-slate-800 pt-2">
              <h4 class="text-[10px] font-semibold uppercase tracking-wide text-slate-400">{translateText('FIFO-matched purchase lots', getAppLanguage())}</h4>
              {execution.matchedLots.length > 0 ? (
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
  );
}
