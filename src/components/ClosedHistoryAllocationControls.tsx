import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';
import { resolveActiveTrancheMixInput } from '../domain/freedomPortfolio';
import { formatClosedTradeQuantity } from '../features/trades/closedHistoryFormatting';
import { getAppLanguage, translateText } from '../services/i18n';
import type { AuthUser } from '../services/api';
import type { ClosedTradeRecord } from '../features/trades/closedHistoryRows';
import type { ClosedTradeAllocation } from '../types/portfolio';

export type ClosedHistoryAllocationSaveHandler = (
  rowId: string,
  allocation: {
    fundingType: 'cash' | 'margin' | 'mix';
    cashQuantity: number;
    marginQuantity: number;
    guestId: string;
  }
) => void;

export function ClosedHistoryAllocationControls({
  row,
  rowIndex,
  guestUsers,
  guestNameById,
  savedAllocation,
  onSaveAllocation,
  compact = false
}: {
  row: ClosedTradeRecord;
  rowIndex: number;
  guestUsers: AuthUser[];
  guestNameById: Map<string, string>;
  savedAllocation?: Partial<ClosedTradeAllocation>;
  onSaveAllocation: ClosedHistoryAllocationSaveHandler;
  compact?: boolean;
}) {
  const trade = row.trade;
  const allocationType = row.allocationType || 'margin';
  const assignedGuests: Array<{ guestId: string; quantity: number }> = row.guestAllocations || [];
  const allocationKey = String(row.allocationKey || ((row.source || 'trade') + ':' + String(trade.id || rowIndex)));
  const rawRowQuantity = trade.shares;
  const parsedRowQuantity = rawRowQuantity === null || rawRowQuantity === undefined
    ? Number.NaN
    : Number(rawRowQuantity);
  const hasKnownQuantity = Number.isFinite(parsedRowQuantity) && parsedRowQuantity >= 0;
  const rowQuantity = hasKnownQuantity ? parsedRowQuantity : 0;
  const ticker = String(trade.ticker || 'Trade');
  if (!hasKnownQuantity) {
    return (
      <div class={`flex flex-col gap-1.5 text-[10px] ${compact ? 'items-stretch' : 'items-center'}`} role="status">
        <span class="text-amber-300">
          {translateText('Funding allocation cannot be changed because the trade quantity is unknown.', getAppLanguage())}
        </span>
        {assignedGuests.length > 0 && assignedGuests.map((assignment) => (
          <span key={assignment.guestId} class="text-[10px] text-cyan-300">
            {guestNameById.get(assignment.guestId) || assignment.guestId.slice(0, 8)} · {formatClosedTradeQuantity(assignment.quantity)}
          </span>
        ))}
      </div>
    );
  }
  const selectedGuestId = savedAllocation
    ? String(savedAllocation.guestId || '')
    : assignedGuests.length === 1 ? assignedGuests[0].guestId : '';
  const persistAllocation = (fundingType: 'cash' | 'margin' | 'mix', cashValue: number, guestId = selectedGuestId) => {
    const cashQuantity = fundingType === 'cash' ? rowQuantity
      : fundingType === 'margin' ? 0
        : Math.min(rowQuantity, Math.max(0, Number(cashValue) || 0));
    onSaveAllocation(allocationKey, {
      fundingType,
      cashQuantity,
      marginQuantity: Math.max(0, rowQuantity - cashQuantity),
      guestId: fundingType === 'margin' ? '' : guestId
    });
  };
  const updateMixCash = (value: string) => persistAllocation(
    'mix',
    resolveActiveTrancheMixInput(value, rowQuantity, row.cashQuantity)
  );
  const updateMixMargin = (value: string) => persistAllocation(
    'mix',
    rowQuantity - resolveActiveTrancheMixInput(value, rowQuantity, row.marginQuantity)
  );
  const buttonBase = compact
    ? 'inline-flex min-h-11 flex-1 items-center justify-center rounded px-2 py-1 text-[10px] font-bold'
    : 'inline-flex min-h-11 min-w-11 items-center justify-center rounded px-2 py-1 text-[10px] font-bold';
  const groupClass = compact
    ? 'flex w-full rounded-md border border-slate-700 p-0.5'
    : 'inline-flex rounded-md border border-slate-700 p-0.5';

  return (
    <div class={`flex flex-col gap-1.5 ${compact ? 'items-stretch' : 'items-center'}`}>
      <div class={groupClass} role="group" aria-label={translateText('Funding type for trade', getAppLanguage()) + ' ' + ticker}>
        <button type="button" aria-pressed={allocationType === 'cash'} onClick={() => persistAllocation('cash', rowQuantity)} class={buttonBase + (allocationType === 'cash' ? ' bg-cyan-950 text-cyan-300' : ' text-slate-500 hover:text-slate-300')}>{translateText('Cash', getAppLanguage())}</button>
        <button type="button" aria-pressed={allocationType === 'margin'} onClick={() => persistAllocation('margin', 0, '')} class={buttonBase + (allocationType === 'margin' ? ' bg-amber-950 text-amber-300' : ' text-slate-500 hover:text-slate-300')}>{translateText('Margin', getAppLanguage())}</button>
        <button type="button" aria-pressed={allocationType === 'mix'} onClick={() => persistAllocation('mix', allocationType === 'cash' ? rowQuantity : row.cashQuantity)} class={buttonBase + (allocationType === 'mix' ? ' bg-violet-950 text-violet-300' : ' text-slate-500 hover:text-slate-300')}>{translateText('Mix', getAppLanguage())}</button>
      </div>
      {allocationType === 'mix' && (
        <div class={`flex items-center justify-center gap-2 rounded border border-slate-800 bg-slate-950/70 p-1.5 font-sans ${compact ? 'w-full flex-wrap' : ''}`}>
          <label class="inline-flex items-center gap-1 text-[10px] font-semibold text-cyan-300">
            {translateText('Cash shares', getAppLanguage())}
            <input aria-label={ticker + ' ' + translateText('cash shares', getAppLanguage())} type="number" min="0" max={rowQuantity} step="any" value={row.cashQuantity} onBlur={(event) => updateMixCash((event.currentTarget as HTMLInputElement).value)} class="w-16 rounded border border-slate-700 bg-slate-950 px-1 py-1 text-right text-[10px] text-slate-100"  {...nonAuthFieldProps}/>
          </label>
          <label class="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-300">
            {translateText('Margin shares', getAppLanguage())}
            <input aria-label={ticker + ' ' + translateText('margin shares', getAppLanguage())} type="number" min="0" max={rowQuantity} step="any" value={row.marginQuantity} onBlur={(event) => updateMixMargin((event.currentTarget as HTMLInputElement).value)} class="w-16 rounded border border-slate-700 bg-slate-950 px-1 py-1 text-right text-[10px] text-slate-100"  {...nonAuthFieldProps}/>
          </label>
        </div>
      )}
      {row.cashQuantity > 0 ? (
        <select aria-label={translateText('Guest for cash shares', getAppLanguage()) + ' ' + ticker} value={selectedGuestId} onChange={(event) => persistAllocation(allocationType, row.cashQuantity, (event.currentTarget as HTMLSelectElement).value)} class={`max-w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-center text-[10px] text-slate-200 ${compact ? 'w-full' : 'max-w-[11rem]'}`} {...nonAuthFieldProps}>
          <option value="">{translateText('Unassigned', getAppLanguage())}</option>
          {selectedGuestId && !guestUsers.some((user) => user.id === selectedGuestId) && <option value={selectedGuestId}>{translateText('Guest unavailable', getAppLanguage())}</option>}
          {guestUsers.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
        </select>
      ) : <span class="text-[10px] text-slate-400">{translateText('No cash allocation', getAppLanguage())}</span>}
      {assignedGuests.length > 0 && !savedAllocation && assignedGuests.map((assignment) => (
        <span key={assignment.guestId} class="text-[10px] text-cyan-300">
          {guestNameById.get(assignment.guestId) || assignment.guestId.slice(0, 8)} · {Number(assignment.quantity).toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', { maximumFractionDigits: 4 })}
        </span>
      ))}
    </div>
  );
}
