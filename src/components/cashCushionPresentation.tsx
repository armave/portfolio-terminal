import { formatUSD } from '../utils/formatters';
import { getAppLanguage, translateText } from '../services/i18n';
import type { QuoteDetails } from '../types/portfolio';
export interface GuestAnalystTarget { status: 'loading' | 'available' | 'unavailable'; targetPrice?: number; analystCount?: number; }
/** Display-only quote movement/range text shared by cash-holding presentations. */
export function renderDailyQuoteSubtext(details?: QuoteDetails | null) {
  if (!details || typeof details !== 'object') return null;
  const hasChange = Number.isFinite(details.change) && Number.isFinite(details.changePercent);
  const hasRange = Number.isFinite(details.high) && Number.isFinite(details.low);
  if (!hasChange && !hasRange) return null;
  const parts: string[] = [];
  let colorClass = 'text-slate-400';
  if (hasChange && details.change !== undefined && details.changePercent !== undefined) {
    const sign = details.change >= 0 ? '+' : '−';
    parts.push(`${sign}${formatUSD(Math.abs(details.change))}`);
    colorClass = details.change > 0 ? 'text-emerald-400' : details.change < 0 ? 'text-rose-400' : 'text-slate-400';
  }
  if (hasRange) parts.push(`${translateText('High', getAppLanguage())} ${formatUSD(details.high)} / ${translateText('Low', getAppLanguage())} ${formatUSD(details.low)}`);
  return <span class={`mt-0.5 block text-[10px] font-normal tabular-nums ${colorClass}`}>{translateText('Day:', getAppLanguage())} {parts.join(' · ')}</span>;
}
