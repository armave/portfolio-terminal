import { useState } from 'preact/hooks';
import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';
import { formatUSD } from '../utils/formatters';
import { useDeviceDisclosure } from '../ui/useDeviceDisclosure';
import { useTablePagination, sliceTablePage } from '../ui/useTablePagination';
import type { ActiveBrokerTranche, ActiveTrancheMix, ActiveTrancheType } from '../types/portfolio';
import type { AuthUser } from '../services/api';
import { getActiveTrancheType, normalizeActiveTrancheMix } from '../domain/freedomPortfolio';
import { getAssignableActiveTrancheCashQuantity } from '../domain/activeTrancheGuestAssignment';
import { validateActiveTrancheMixDraft } from '../features/cash/cashCushionModel';
import { getAppLanguage, translateText } from '../services/i18n';
import { TablePagination } from './TablePagination';
import { TableScrollRegion } from './TableScrollRegion';
import { CashCushionFundingAllocationEditor, type ActiveTrancheAllocationDraft } from './CashCushionFundingAllocationEditor';
interface CashCushionPurchaseLotsProps {
 visible:boolean;activeTranches:ActiveBrokerTranche[];activeTrancheGuestAssignments:Record<string,string>;
 activeTrancheTypes:Record<string,ActiveTrancheType>;activeTrancheMixes:Record<string,ActiveTrancheMix>;
 defaultActiveTrancheType?: 'cash' | 'margin';brokerAccountStatus?:string;brokerAccountLoaded:boolean;
 executedTradesCount:number;guestUsers:AuthUser[];guestUsersLoading:boolean;guestDirectoryStatus:string;guestDirectoryError:string;
 onRetryGuestUsers:()=>void;onAssignGuest:(trancheId:string,guestId:string)=>void;
 setActiveTrancheType:(ticker:string,type:ActiveTrancheType,mix?:{cash:number;margin:number})=>void;
}
/** Purchase lots own only the local editor draft, disclosure and page preference. */
export function CashCushionPurchaseLots({
 visible,activeTranches,activeTrancheGuestAssignments,activeTrancheTypes,activeTrancheMixes,
 defaultActiveTrancheType,brokerAccountStatus,brokerAccountLoaded,executedTradesCount,guestUsers,guestUsersLoading,
 guestDirectoryStatus,guestDirectoryError,onRetryGuestUsers,onAssignGuest,setActiveTrancheType
}:CashCushionPurchaseLotsProps) {
 const [expandedAllocationTranches, setExpandedAllocationTranches] = useState<Set<string>>(() => new Set());
 const [allocationDrafts, setAllocationDrafts] = useState<Record<string, ActiveTrancheAllocationDraft>>({});
 const [activeTranchesExpanded, setActiveTranchesExpanded] = useDeviceDisclosure('balance.active-tranches', true);
 const activeTranchePagination = useTablePagination('active-tranches', activeTranches.length, 10);
 const visibleActiveTranches = sliceTablePage(activeTranches, activeTranchePagination.currentPage, activeTranchePagination.pageSize);
 if (!visible) return null;
 return (
<section class="rounded-lg border border-slate-800 bg-slate-950/40 p-3 space-y-2" id="activeTranches" aria-labelledby="activeTranchesHeading">
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
            <div>
              <h2 id="activeTranchesHeading" class="text-sm font-black uppercase tracking-wide text-cyan-300">{translateText('Open purchase lots', getAppLanguage())} ({activeTranches.length})</h2>
              <p class="mt-0.5 text-[10px] text-slate-500">{translateText('Individual purchase records from Freedom trade history. Review funding and guest assignments here.', getAppLanguage())}</p>
            </div>
            <div class="flex items-center gap-2">
              <span class={`text-[10px] font-bold uppercase tracking-wide ${brokerAccountStatus === 'stale' ? 'text-amber-400' : brokerAccountLoaded ? 'text-emerald-400' : 'text-slate-500'}`}>
                {translateText(brokerAccountStatus === 'stale' ? 'Broker data stale' : executedTradesCount ? 'Trades synced' : 'Waiting for trade history', getAppLanguage())}
              </span>
              <button type="button" aria-expanded={activeTranchesExpanded} aria-controls="activeTranchesPanel" onClick={() => setActiveTranchesExpanded(!activeTranchesExpanded)} class="inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-slate-700 px-2 py-1 text-[10px] font-bold text-cyan-300 hover:bg-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
                {translateText(activeTranchesExpanded ? 'Collapse' : 'Expand', getAppLanguage())}
              </button>
            </div>
          </div>
          {(guestDirectoryStatus === 'stale' || guestDirectoryStatus === 'error' || guestDirectoryStatus === 'refreshing') && (
            <div
              role={guestDirectoryStatus === 'refreshing' ? 'status' : 'alert'}
              aria-live="polite"
              class="flex flex-col gap-2 rounded-lg border border-amber-800/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-200 sm:flex-row sm:items-center sm:justify-between"
            >
              <span>
                {guestDirectoryStatus === 'refreshing'
                  ? translateText('Refreshing guest accounts…', getAppLanguage())
                  : guestUsers.length > 0
                    ? translateText('Guest account refresh failed. Existing assignments are still shown.', getAppLanguage())
                    : translateText('Could not load guest accounts. Retry to restore guest assignments.', getAppLanguage())}
              </span>
              <button
                type="button"
                disabled={guestDirectoryStatus === 'refreshing'}
                onClick={onRetryGuestUsers}
                aria-label={translateText('Retry guest account list', getAppLanguage())}
                class="self-start inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-amber-700/70 px-2.5 py-1.5 font-semibold text-amber-100 transition hover:bg-amber-900/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300 disabled:cursor-wait disabled:opacity-60 sm:self-auto"
              >{translateText(guestDirectoryStatus === 'refreshing' ? 'Retrying…' : 'Retry', getAppLanguage())}</button>
            </div>
          )}
          <div
            id="activeTranchesPanel"
            class={`expandable-motion ${activeTranchesExpanded ? 'is-expanded' : ''}`}
            aria-hidden={!activeTranchesExpanded}
          >
            <div class="expandable-motion__inner">
              <TableScrollRegion label={translateText('Open purchase lots and funding allocations', getAppLanguage())} className="table-scroll-wrapper" tabIndex={activeTranchesExpanded ? 0 : -1}>
                <table id="activeTranchesTable" class="active-tranches-table w-full min-w-[900px] text-left text-xs border-collapse">
                  <caption class="sr-only">{translateText('Open purchase lots and funding allocations', getAppLanguage())}</caption>
                  <thead class="active-tranches-head sticky top-0 z-10 bg-slate-950/95 backdrop-blur-sm">
                    <tr class="border-b border-slate-800 text-slate-500">
                      <th scope="col" class="sticky left-0 z-20 bg-slate-950/95 py-2 px-2">{translateText('Ticker', getAppLanguage())}</th>
                      <th scope="col" class="py-2 px-2">{translateText('Purchase date', getAppLanguage())}</th>
                      <th scope="col" class="py-2 px-2 text-right">{translateText('Shares', getAppLanguage())}</th>
                      <th scope="col" class="py-2 px-2 text-right">{translateText('Avg. Cost', getAppLanguage())}</th>
                      <th scope="col" class="py-2 px-2 text-right">{translateText('Market value', getAppLanguage())}</th>
                      <th scope="col" class="py-2 px-2 text-center">{translateText('Funding', getAppLanguage())}</th>
                      <th scope="col" class="py-2 px-2 text-center">{translateText('Guest assignment', getAppLanguage())}</th>
                    </tr>
                  </thead>
                  <tbody id="activeTranchesTableBody" class="active-tranches-body divide-y divide-slate-800/60 font-mono">
                    {activeTranches.length === 0 ? (
                      <tr class="active-tranche-empty-row"><td colSpan={7} class="py-4 px-2 text-center font-sans text-slate-500 italic">
                        {translateText(executedTradesCount ? 'No open purchase lots.' : 'Open purchase lots will appear after Freedom trade history loads.', getAppLanguage())}
                      </td></tr>
                    ) : visibleActiveTranches.flatMap((tranche) => {
                      const type = getActiveTrancheType(activeTrancheTypes, tranche.id, tranche.ticker, defaultActiveTrancheType);
                      const mix = normalizeActiveTrancheMix(tranche.quantity, activeTrancheMixes[tranche.id] || activeTrancheMixes[tranche.ticker]);
                      const cashQuantity = getAssignableActiveTrancheCashQuantity(type, tranche.quantity, mix);
                      const assignedGuestId = activeTrancheGuestAssignments[tranche.id] || '';
                      const draft = allocationDrafts[tranche.id];
                      const editing = expandedAllocationTranches.has(tranche.id) && Boolean(draft);
                      const locale = getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US';
                      const qty = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 4 });
                      const initialDraft: ActiveTrancheAllocationDraft = {
                        type,
                        cash: String(type === 'cash' ? tranche.quantity : type === 'mix' ? mix.cash : 0),
                        margin: String(type === 'margin' ? tranche.quantity : type === 'mix' ? mix.margin : 0),
                        quantity: tranche.quantity,
                        baseType: type,
                        baseCash: mix.cash,
                        baseMargin: mix.margin
                      };
                      const openEditor = () => {
                        setAllocationDrafts((current) => ({ ...current, [tranche.id]: initialDraft }));
                        setExpandedAllocationTranches(new Set([tranche.id]));
                      };
                      const closeEditor = () => {
                        setAllocationDrafts((current) => {
                          const next = { ...current };
                          delete next[tranche.id];
                          return next;
                        });
                        setExpandedAllocationTranches((current) => {
                          const next = new Set(current);
                          next.delete(tranche.id);
                          return next;
                        });
                      };
                      const chooseType = (nextType: ActiveTrancheType) => setAllocationDrafts((current) => {
                        const base = current[tranche.id] || initialDraft;
                        return { ...current, [tranche.id]: {
                          ...base,
                          type: nextType,
                          cash: nextType === 'cash' ? String(tranche.quantity) : nextType === 'margin' ? '0' : base.cash,
                          margin: nextType === 'margin' ? String(tranche.quantity) : nextType === 'cash' ? '0' : base.margin
                        } };
                      });
                      const validMix = draft?.type === 'mix'
                        ? validateActiveTrancheMixDraft(draft.cash, draft.margin, tranche.quantity)
                        : null;
                      const allocationChanged = Boolean(draft && (
                        draft.baseType !== type ||
                        draft.baseCash !== mix.cash ||
                        draft.baseMargin !== mix.margin
                      ));
                      const error = draft && draft.quantity !== tranche.quantity
                        ? translateText('Purchase lot quantity changed. Close and reopen this editor.', getAppLanguage())
                        : allocationChanged
                          ? translateText('Funding allocation changed. Close and reopen this editor before saving.', getAppLanguage())
                          : draft?.type === 'mix' && !validMix
                            ? translateText('Cash and margin shares must add up to {count}.', getAppLanguage()).replace('{count}', qty(tranche.quantity))
                            : null;
                      const canSave = Boolean(draft && draft.quantity === tranche.quantity && !allocationChanged && (draft.type !== 'mix' || validMix));
                      const save = () => {
                        const current = allocationDrafts[tranche.id];
                        if (!current || current.quantity !== tranche.quantity ||
                          current.baseType !== type || current.baseCash !== mix.cash || current.baseMargin !== mix.margin) return;
                        if (current.type === 'mix') {
                          const value = validateActiveTrancheMixDraft(current.cash, current.margin, tranche.quantity);
                          if (!value) return;
                          setActiveTrancheType(tranche.id, 'mix', value);
                        } else {
                          setActiveTrancheType(tranche.id, current.type);
                        }
                        closeEditor();
                      };
                      const fundingText = type === 'cash'
                        ? translateText('Cash · {count} shares', getAppLanguage()).replace('{count}', qty(tranche.quantity))
                        : type === 'margin'
                          ? translateText('Margin · {count} shares', getAppLanguage()).replace('{count}', qty(tranche.quantity))
                          : translateText('Split · {cash} cash / {margin} margin', getAppLanguage()).replace('{cash}', qty(mix.cash)).replace('{margin}', qty(mix.margin));
                      const tone = type === 'cash' ? 'border-cyan-800/70 bg-cyan-950/40 text-cyan-300'
                        : type === 'margin' ? 'border-amber-800/70 bg-amber-950/40 text-amber-300'
                          : 'border-violet-800/70 bg-violet-950/40 text-violet-300';
                      const editorId = 'funding-allocation-editor-' + tranche.id;
                      return [
                        <tr key={tranche.id} class="active-tranche-row hover:bg-slate-900/50">
                          <td data-label={translateText('Ticker', getAppLanguage())} class="sticky left-0 z-10 bg-slate-950/95 py-2 px-2 font-bold text-cyan-300">{tranche.ticker}</td>
                          <td data-label={translateText('Purchase date', getAppLanguage())} class="py-2 px-2 text-slate-400 tabular-nums whitespace-nowrap">{tranche.purchasedAt !== null ? new Date(tranche.purchasedAt).toLocaleString(locale, { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '—'}</td>
                          <td data-label={translateText('Shares', getAppLanguage())} class="py-2 px-2 text-right text-slate-200 tabular-nums">{qty(tranche.quantity)}</td>
                          <td data-label={translateText('Avg. Cost', getAppLanguage())} class="py-2 px-2 text-right text-slate-300 tabular-nums">{tranche.averagePrice !== null ? formatUSD(tranche.averagePrice) : '—'}</td>
                          <td data-label={translateText('Market value', getAppLanguage())} class="py-2 px-2 text-right text-slate-200 tabular-nums">{tranche.marketValue !== null ? formatUSD(tranche.marketValue) : '—'}</td>
                          <td data-label={translateText('Funding', getAppLanguage())} class="py-2 px-2 text-center">
                            <div class="flex flex-col items-center gap-1.5">
                              <span class={'funding-summary max-w-full rounded-full border px-2 py-1 text-[10px] font-bold ' + tone}>{fundingText}</span>
                              <button type="button" aria-expanded={editing} aria-controls={editorId} onClick={editing ? closeEditor : openEditor}
                                class="inline-flex min-h-11 items-center justify-center rounded border border-slate-700 px-2.5 py-1 text-[10px] font-semibold text-cyan-300 hover:bg-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
                                {translateText(editing ? 'Close editor' : 'Edit allocation', getAppLanguage())}
                              </button>
                            </div>
                          </td>
                          <td data-label={translateText('Guest assignment', getAppLanguage())} class="py-2 px-2 text-center">
                            {cashQuantity > 0 ? (
                              <div class="flex flex-col items-center gap-1">
                                <select aria-label={translateText('Guest assignment', getAppLanguage()) + ': ' + tranche.ticker} value={assignedGuestId}
                                  onChange={(event) => onAssignGuest(tranche.id, (event.currentTarget as HTMLSelectElement).value)}
                                  class="max-w-[11rem] rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[10px] text-slate-200" {...nonAuthFieldProps}>
                                  <option value="">{translateText('Unassigned', getAppLanguage())}</option>
                                  {assignedGuestId && !guestUsers.some((user) => user.id === assignedGuestId) && <option value={assignedGuestId}>{translateText('Guest unavailable', getAppLanguage())}</option>}
                                  {guestUsers.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
                                </select>
                                <span class="text-[10px] tabular-nums text-slate-400">{qty(cashQuantity)} {translateText('cash shares', getAppLanguage())}</span>
                                {!guestUsersLoading && guestUsers.length === 0 && !guestDirectoryError && <span class="text-[10px] text-slate-400">{translateText('No guest accounts', getAppLanguage())}</span>}
                              </div>
                            ) : <span class="text-[10px] text-slate-600">{translateText('No cash allocation', getAppLanguage())}</span>}
                          </td>
                        </tr>,
                        ...(editing && draft ? [
                          <tr key={'allocation-' + tranche.id} class="active-tranche-allocation-row">
                            <td colSpan={7} class="px-3 py-3">
                              <CashCushionFundingAllocationEditor
                                id={editorId} ticker={tranche.ticker} draft={draft} quantity={tranche.quantity}
                                validMix={validMix} canSave={canSave} error={error}
                                onChooseType={chooseType}
                                onCashChange={(value) => setAllocationDrafts((current) => ({ ...current, [tranche.id]: { ...(current[tranche.id] || draft), cash: value } }))}
                                onMarginChange={(value) => setAllocationDrafts((current) => ({ ...current, [tranche.id]: { ...(current[tranche.id] || draft), margin: value } }))}
                                onSave={save} onCancel={closeEditor}
                              />
                            </td>
                          </tr>
                        ] : [])
                      ];
                    })}
                  </tbody>
                  {activeTranches.length > 0 && <tfoot class="border-t border-slate-700"><tr>
                    <td colSpan={7} class="px-2 py-2 text-[10px] text-slate-500">{translateText('{count} open purchase lots · same-ticker purchases within 5 minutes are grouped', getAppLanguage()).replace('{count}', String(activeTranches.length))}</td>
                  </tr></tfoot>}
                </table>
              </TableScrollRegion>
              <TablePagination
                tableLabel={translateText('Open purchase lots and funding allocations', getAppLanguage())}
                page={activeTranchePagination.currentPage}
                pageCount={activeTranchePagination.pageCount}
                pageSize={activeTranchePagination.pageSize}
                start={activeTranchePagination.start}
                end={activeTranchePagination.end}
                total={activeTranches.length}
                onPageChange={activeTranchePagination.setPage}
                onPageSizeChange={activeTranchePagination.setPageSize}
                controlsId="activeTranchesTableBody"
              />
            </div>
          </div>
        </section>
 );
}
