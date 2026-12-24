import { nonAuthFieldProps } from '../../../ui/nonAuthFieldProps';
import { formatUSD } from '../../../utils/formatters';
import type { ActiveBrokerTranche, ActiveTrancheMix, ActiveTrancheType } from '../../../types/portfolio';
import type { AuthUser } from '../../../services/api';
import { getAppLanguage, translateText } from '../../../services/i18n';
import { TablePagination } from '../../../components/TablePagination';
import { TableScrollRegion } from '../../../components/TableScrollRegion';
import { CashCushionFundingAllocationEditor, type ActiveTrancheAllocationDraft } from './CashCushionFundingAllocationEditor';

export interface CashCushionPurchaseLotRowViewModel {
  tranche: ActiveBrokerTranche;
  cashQuantity: number;
  assignedGuestId: string;
  draft?: ActiveTrancheAllocationDraft;
  editing: boolean;
  validMix: ActiveTrancheMix | null;
  error: string | null;
  canSave: boolean;
  fundingText: string;
  tone: string;
  editorId: string;
  onToggleEditor: () => void;
  onChooseType: (type: ActiveTrancheType) => void;
  onCashChange: (value: string) => void;
  onMarginChange: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
}
interface CashCushionPaginationState {
  currentPage: number;
  pageCount: number;
  pageSize: number;
  start: number;
  end: number;
  setPage: (page: number) => void;
  setPageSize: (size: number) => void;
}
interface CashCushionPurchaseLotsProps {
  activeTranches: ActiveBrokerTranche[];
  rows: CashCushionPurchaseLotRowViewModel[];
  activeTranchePagination: CashCushionPaginationState;
  activeTranchesExpanded: boolean;
  onToggleExpanded: () => void;
  brokerAccountStatus?: string;
  brokerAccountLoaded: boolean;
  executedTradesCount: number;
  guestUsers: AuthUser[];
  guestUsersLoading: boolean;
  guestDirectoryStatus: string;
  guestDirectoryError: string;
  onRetryGuestUsers: () => void;
  onAssignGuest: (trancheId: string, guestId: string) => void;
}
/** Open purchase lots render parent-owned funding and pagination view models. */
export function CashCushionPurchaseLots({
  activeTranches, rows, activeTranchePagination, activeTranchesExpanded, onToggleExpanded,
  brokerAccountStatus, brokerAccountLoaded, executedTradesCount, guestUsers, guestUsersLoading,
  guestDirectoryStatus, guestDirectoryError, onRetryGuestUsers, onAssignGuest
}: CashCushionPurchaseLotsProps) {
  const locale = getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US';
  const qty = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 4 });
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
              <button type="button" aria-expanded={activeTranchesExpanded} aria-controls="activeTranchesPanel" onClick={onToggleExpanded} class="inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-slate-700 px-2 py-1 text-[10px] font-bold text-cyan-300 hover:bg-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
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
                    ) : rows.flatMap((row) => {
                      const { tranche, cashQuantity, assignedGuestId, draft, editing, validMix, error, canSave, fundingText, tone, editorId } = row;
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
                              <button type="button" aria-expanded={editing} aria-controls={editorId} onClick={row.onToggleEditor}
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
                                onChooseType={row.onChooseType} onCashChange={row.onCashChange}
                                onMarginChange={row.onMarginChange} onSave={row.onSave} onCancel={row.onCancel}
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
