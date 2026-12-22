import { h } from 'preact';
import { formatUSD } from '../utils/formatters';
import {
  formatClosedTradeDate,
  formatClosedTradeDuration,
  formatClosedTradePrice,
  getClosedTradeDate,
  getClosedTradeDurationDays
} from '../features/trades/closedHistoryFormatting';
import { getAppLanguage, translateText } from '../services/i18n';
import { ClosedHistoryComparisonDetails } from './ClosedHistoryComparisonDetails';
import type { ClosedTradeRecord } from '../features/trades/closedHistoryRows';
interface ClosedHistoryTableRowProps {
  row: ClosedTradeRecord;
  rowIndex: number;
}
export function ClosedHistoryTableRow({ row, rowIndex }: ClosedHistoryTableRowProps) {

                  const trade = row.trade;
                  const closedDate = getClosedTradeDate(trade);
                  const durationDays = getClosedTradeDurationDays(trade);
                  const profit = typeof row.profit === 'number' && Number.isFinite(row.profit) ? row.profit : null;
                  const profitText = profit === null ? '—' : (row.profitIsUpperBound === true ? '≤ ' : '') + (profit >= 0 ? '+' : '−') + formatUSD(Math.abs(profit));
                  const profitTone = profit === null || row.profitIsUpperBound === true ? 'text-amber-300' : profit >= 0 ? 'text-emerald-400' : 'text-rose-400';
                  const grossProfit = typeof row.grossProfit === 'number' && Number.isFinite(row.grossProfit) ? row.grossProfit : null;
                  const allocationKey = String(row.allocationKey || ((row.source || 'trade') + ':' + String(trade.id || rowIndex)));
                  const saleExecutions = row.saleExecutions ?? [];
                  const netTone = profit === null || row.profitIsUpperBound === true ? profitTone : profit >= 0 ? 'text-emerald-400' : 'text-rose-400';
                  const detailRow = saleExecutions.length > 0
                    ? h('tr', null, h('td', { colSpan: 9, className: 'bg-slate-950/70 px-3 py-2' }, h(ClosedHistoryComparisonDetails, { saleExecutions })))
                    : null;
                  return h('tbody', { key: allocationKey, className: 'divide-y divide-slate-800/80' }, [
                    h('tr', { className: 'align-top transition-colors hover:bg-slate-900/50' }, [
                      h('td', { className: 'min-w-[9rem] px-3 py-2.5 font-semibold text-slate-100' }, String(trade.ticker || '—').replace('.US', '')),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-slate-400' }, formatClosedTradeDate(closedDate)),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-slate-200' }, trade.shares ?? '—'),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right text-slate-300' }, formatClosedTradeDuration(durationDays)),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-slate-200' }, formatClosedTradePrice(row.entryPrice, row.priceCurrency)),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-slate-200' }, formatClosedTradePrice(row.exitPrice, row.priceCurrency)),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums ' + (grossProfit === null ? 'text-slate-500' : grossProfit >= 0 ? 'text-emerald-300' : 'text-rose-300') }, grossProfit === null ? '—' : (grossProfit >= 0 ? '+' : '−') + formatUSD(Math.abs(grossProfit))),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums text-slate-300' }, [
                        h('div', null, translateText('Fees', getAppLanguage()) + ': ' + (row.fees == null ? '—' : formatUSD(Number(row.fees)))),
                        h('div', null, translateText('Commissions', getAppLanguage()) + ': ' + (row.commissionsKnown === false ? '—' : row.commissionsComplete === false ? '≥' : '') + (row.commissionsKnown === false ? '' : formatUSD(Number(row.commissions ?? 0))))
                      ]),
                      h('td', { className: 'whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums ' + netTone }, profitText)
                    ]),
                    detailRow
                  ]);
}
