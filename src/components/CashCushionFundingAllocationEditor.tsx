import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';
import type { ActiveTrancheMix, ActiveTrancheType } from '../types/portfolio';
import { getAppLanguage, translateText } from '../services/i18n';
export interface ActiveTrancheAllocationDraft {
 type:ActiveTrancheType;cash:string;margin:string;quantity:number;baseType:ActiveTrancheType;baseCash:number;baseMargin:number;
}
interface CashCushionFundingAllocationEditorProps {
 id:string;ticker:string;draft:ActiveTrancheAllocationDraft;quantity:number;validMix:ActiveTrancheMix|null;
 canSave:boolean;error:string|null;onChooseType:(type:ActiveTrancheType)=>void;
 onCashChange:(value:string)=>void;onMarginChange:(value:string)=>void;onSave:()=>void;onCancel:()=>void;
}
/** One lot's local editor; its caller owns the broker-event boundary. */
export function CashCushionFundingAllocationEditor({
 id,ticker,draft,quantity,validMix,canSave,error,onChooseType,onCashChange,onMarginChange,onSave,onCancel
}:CashCushionFundingAllocationEditorProps) {
 const locale=getAppLanguage()==='ru'?'ru-RU':'en-US';
 const qty=(value:number)=>value.toLocaleString(locale,{maximumFractionDigits:4});
 return (
                              <section id={id} data-allocation-editor={ticker} class="rounded-lg border border-slate-700/80 bg-slate-900/70 p-3">
                                <div class="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
                                  <div>
                                    <h3 class="text-xs font-bold text-slate-100">{translateText('Funding allocation', getAppLanguage())} · {ticker}</h3>
                                    <p class="mt-1 text-[10px] text-slate-400">{translateText('Choose how this purchase lot is funded. Its share allocations must equal the lot quantity.', getAppLanguage())}</p>
                                  </div>
                                  <span class="text-[10px] font-semibold tabular-nums text-slate-300">{qty(quantity)} {translateText('total shares', getAppLanguage())}</span>
                                </div>
                                <div class="mt-3 grid grid-cols-1 items-end gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto]">
                                  <div class="space-y-1">
                                    <p class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{translateText('Funding type', getAppLanguage())}</p>
                                    <div class="funding-choice-group inline-flex w-full rounded-md border border-slate-700 p-0.5" role="group" aria-label={translateText('Operation type', getAppLanguage()) + ': ' + tranche.ticker}>
                                      <button type="button" aria-pressed={draft.type === 'cash'} onClick={() => onChooseType('cash')} class={'inline-flex min-h-11 min-w-11 flex-1 items-center justify-center rounded px-2 py-1 text-[10px] font-bold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400 ' + (draft.type === 'cash' ? 'bg-cyan-950 text-cyan-300' : 'text-slate-500 hover:text-slate-300')}>{translateText('Cash', getAppLanguage())}</button>
                                      <button type="button" aria-pressed={draft.type === 'margin'} onClick={() => onChooseType('margin')} class={'inline-flex min-h-11 min-w-11 flex-1 items-center justify-center rounded px-2 py-1 text-[10px] font-bold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-400 ' + (draft.type === 'margin' ? 'bg-amber-950 text-amber-300' : 'text-slate-500 hover:text-slate-300')}>{translateText('Margin', getAppLanguage())}</button>
                                      <button type="button" aria-pressed={draft.type === 'mix'} onClick={() => onChooseType('mix')} class={'inline-flex min-h-11 min-w-11 flex-1 items-center justify-center rounded px-2 py-1 text-[10px] font-bold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-400 ' + (draft.type === 'mix' ? 'bg-violet-950 text-violet-300' : 'text-slate-500 hover:text-slate-300')}>{translateText('Split', getAppLanguage())}</button>
                                    </div>
                                  </div>
                                  {draft.type === 'mix' ? (
                                    <div class="grid grid-cols-2 gap-2">
                                      <label class="space-y-1 text-[10px] font-semibold text-cyan-300">
                                        <span>{translateText('Cash shares', getAppLanguage())}</span>
                                        <input aria-label={translateText('Cash shares', getAppLanguage()) + ': ' + tranche.ticker} type="number" inputMode="decimal" min="0" max={quantity} step="any" value={draft.cash}
                                          onInput={(event) => onCashChange((event.currentTarget as HTMLInputElement).value)}
                                          class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-2 py-2 text-right text-xs text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"  {...nonAuthFieldProps}/>
                                      </label>
                                      <label class="space-y-1 text-[10px] font-semibold text-amber-300">
                                        <span>{translateText('Margin shares', getAppLanguage())}</span>
                                        <input aria-label={translateText('Margin shares', getAppLanguage()) + ': ' + tranche.ticker} type="number" inputMode="decimal" min="0" max={quantity} step="any" value={draft.margin}
                                          onInput={(event) => onMarginChange((event.currentTarget as HTMLInputElement).value)}
                                          class="min-h-11 w-full rounded border border-slate-700 bg-slate-950 px-2 py-2 text-right text-xs text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-400"  {...nonAuthFieldProps}/>
                                      </label>
                                      <p class="col-span-2 text-right text-[10px] tabular-nums text-slate-400">{translateText('Total', getAppLanguage())}: {validMix ? qty(validMix.cash + validMix.margin) : '—'} / {qty(quantity)} {translateText('total shares', getAppLanguage())}</p>
                                    </div>
                                  ) : (
                                    <p class="rounded-md border border-slate-800 bg-slate-950/60 px-3 py-3 text-[10px] text-slate-300 sm:min-h-11">
                                      {translateText('All {count} shares will be assigned to {type}.', getAppLanguage()).replace('{count}', qty(quantity)).replace('{type}', translateText(draft.type === 'cash' ? 'Cash' : 'Margin', getAppLanguage()))}
                                    </p>
                                  )}
                                  <div class="flex items-center justify-end gap-2 sm:flex-col">
                                    <button type="button" disabled={!canSave} onClick={onSave}
                                      class="inline-flex min-h-11 min-w-20 items-center justify-center rounded bg-blue-600 px-3 py-2 text-xs font-bold text-white hover:bg-blue-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-300 disabled:cursor-not-allowed disabled:opacity-40">{translateText('Save allocation', getAppLanguage())}</button>
                                    <button type="button" onClick={onCancel}
                                      class="inline-flex min-h-11 min-w-20 items-center justify-center rounded border border-slate-600 px-3 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-slate-300">{translateText('Cancel', getAppLanguage())}</button>
                                  </div>
                                </div>
                                {error && <p role="status" aria-live="polite" class="mt-2 text-[10px] font-semibold text-amber-300">{error}</p>}
                              </section>
 );
}
