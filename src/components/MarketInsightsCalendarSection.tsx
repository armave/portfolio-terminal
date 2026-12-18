import { nonAuthFieldProps, nonAuthTextFieldProps } from '../ui/nonAuthFieldProps';
import { getAppLanguage, translateText } from '../services/i18n';
import { formatRelativeTime } from '../utils/relativeTime';
import { InfoTooltip } from './InfoTooltip';
import {
  formatMarketEventDate,
  marketEventLabel,
  marketEventTimingLabel
} from '../features/quotes/marketEventPresentation';
import type {
  MarketInsightsCalendarViewModel,
  MarketInsightsHistoryCorrectionDraft
} from './marketInsightsPresentation';
import type { MarketHistoryCorrectionEvent } from '../types/marketHistory';
import type { PortfolioCorporateActionEvent } from '../types/corporateAction';

interface MarketInsightsCalendarSectionProps {
  viewModel: MarketInsightsCalendarViewModel;
  marketHistoryCorrections: readonly MarketHistoryCorrectionEvent[];
  corporateActionHistory: readonly PortfolioCorporateActionEvent[];
  corporateActionFeedback: { sourceId: string; message: string } | null;
  historyCorrectionDraft: MarketInsightsHistoryCorrectionDraft | null;
  historyCorrectionFeedback: { timestamp: number; message: string } | null;
  onRefreshEvents: () => void;
  onRefreshHistory: () => void;
  onStartHistoryCorrection: (point: MarketInsightsCalendarViewModel['latestHistory'][number]) => void;
  onCorrectionPriceChange: (value: string) => void;
  onCorrectionReasonChange: (value: string) => void;
  onSaveHistoryCorrection: () => void;
  onCancelHistoryCorrection: () => void;
  onCorporateActionAction: (event: MarketInsightsCalendarViewModel['corporateActions'][number]) => void;
}

/** Earnings calendar, corporate-action evidence and opt-in price history presentation. */
export function MarketInsightsCalendarSection({
  viewModel,
  marketHistoryCorrections,
  corporateActionHistory,
  corporateActionFeedback,
  historyCorrectionDraft,
  historyCorrectionFeedback,
  onRefreshEvents,
  onRefreshHistory,
  onStartHistoryCorrection,
  onCorrectionPriceChange,
  onCorrectionReasonChange,
  onSaveHistoryCorrection,
  onCancelHistoryCorrection,
  onCorporateActionAction
}: MarketInsightsCalendarSectionProps) {
  const {
    calendar: cal,
    earningsHistory: eh,
    currentEvents,
    eventsLoading,
    currentEventsError,
    currentHistory,
    historySymbol,
    historyCorrectionApplication,
    historyLoading,
    historyError,
    upcomingEarnings,
    upcomingDividends,
    corporateActions,
    recordedCorporateActionIds,
    nextEarningsDate,
    latestHistory
  } = viewModel;
  return (
        <div class="space-y-3">
          <div class="bg-slate-900/70 p-2.5 rounded border border-slate-800/80 mb-3">
            <span class="text-[10px] text-slate-500 uppercase block">Next Earnings Date</span>
            <span class="text-purple-300 font-bold text-sm">{nextEarningsDate}</span>
          </div>

          <section class="rounded border border-slate-800/80 bg-slate-900/40 p-2.5" aria-label={marketEventLabel('Upcoming and recent events')}>
            <div class="mb-2 flex items-center justify-between gap-2">
              <h4 class="text-[10px] font-bold uppercase tracking-wide text-slate-400">{marketEventLabel('Upcoming and recent events')}</h4>
              {eventsLoading && <span class="text-[10px] text-slate-500" role="status">{marketEventLabel('Loading events…')}</span>}
            </div>
            {currentEvents?.quality === 'partial' && (
              <p class="mb-2 text-[10px] text-amber-300">{marketEventLabel('Partial provider coverage')}</p>
            )}
            {currentEventsError && !currentEvents && (
              <p role="alert" class="mb-2 text-[10px] text-slate-500">{marketEventLabel('Events unavailable')}</p>
            )}
            {currentEventsError && currentEvents && (
              <p role="alert" class="mb-2 text-[10px] text-amber-300">
                {translateText('Refresh failed; showing previously loaded events.', getAppLanguage())}
              </p>
            )}

            <div class="space-y-2">
              <div>
                <h5 class="mb-1 text-[10px] font-semibold text-slate-300">{marketEventLabel('Earnings')}</h5>
                {currentEvents?.earningsAvailable === false ? (
                  <p class="text-[10px] text-slate-500">{marketEventLabel('Earnings unavailable')}</p>
                ) : upcomingEarnings.length ? upcomingEarnings.map(event => (
                  <div key={event.id} class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/60 py-1.5 last:border-0">
                    <div>
                      <span class="text-[11px] font-semibold text-slate-200">{formatMarketEventDate(event.eventDate)}</span>
                      <span class="ml-2 text-[10px] text-slate-500">{marketEventTimingLabel(event.timing)}</span>
                    </div>
                    <div class="text-right text-[10px] text-slate-400">
                      {marketEventLabel('Estimate')}: {event.epsEstimate ?? '—'}
                      {' · '}{marketEventLabel('Actual')}: {event.epsActual ?? '—'}
                    </div>
                  </div>
                )) : currentEvents?.earningsAvailable === true && !eventsLoading ? (
                  <p class="text-[10px] text-slate-500">{marketEventLabel('No earnings events in this period.')}</p>
                ) : null}
              </div>
              <div>
                <h5 class="mb-1 text-[10px] font-semibold text-slate-300">{marketEventLabel('Dividends')}</h5>
                {currentEvents?.dividendsAvailable === false ? (
                  <p class="text-[10px] text-slate-500">{marketEventLabel('Dividends unavailable')}</p>
                ) : upcomingDividends.length ? upcomingDividends.map(event => (
                  <div key={event.id} class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/60 py-1.5 last:border-0">
                    <span class="text-[11px] font-semibold text-slate-200">{formatMarketEventDate(event.exDate)}</span>
                    <span class="text-[10px] text-slate-400">
                      {marketEventLabel('Ex-date')} · {event.amount === null
                        ? marketEventLabel('Amount unavailable')
                        : event.amount + (event.currency ? ' ' + event.currency : ' (' + marketEventLabel('Currency unknown; no conversion applied.') + ')')}
                    </span>
                  </div>
                )) : currentEvents?.dividendsAvailable === true && !eventsLoading ? (
                  <p class="text-[10px] text-slate-500">{marketEventLabel('No dividend events in this period.')}</p>
                ) : null}
              </div>
            </div>

            {currentEvents && (
              <p class="mt-2 border-t border-slate-800 pt-2 text-[9px] leading-4 text-slate-500">
                {currentEvents.provider || 'Provider'} · {marketEventLabel('Received')}: {currentEvents.receivedAt ? formatRelativeTime(currentEvents.receivedAt) : '—'}
                {' · '}{currentEvents.observedAt === null ? marketEventLabel('Observed time unavailable') : formatRelativeTime(currentEvents.observedAt)}
              </p>
            )}
            <div class="mt-2">
              <button type="button" onClick={onRefreshEvents}
                disabled={eventsLoading}
                class="min-h-11 rounded border border-slate-700 px-2 py-1 text-[10px] font-semibold text-cyan-300 disabled:opacity-50">
                {eventsLoading ? marketEventLabel('Loading events…') : marketEventLabel('Refresh')}
              </button>
            </div>
          </section>

          <section class="rounded border border-slate-800/80 bg-slate-900/40 p-2.5" aria-label={marketEventLabel('Corporate actions')}>
            <div class="mb-2">
              <div class="flex items-center gap-1">
                <h4 class="text-[10px] font-bold uppercase tracking-wide text-slate-400">{marketEventLabel('Corporate actions')}</h4>
                <InfoTooltip label={marketEventLabel('Corporate actions')}>{marketEventLabel('Dividend events are evidence only; cash is recorded when broker settlement is confirmed.')}</InfoTooltip>
              </div>
              <p class="text-[9px] text-slate-500">{marketEventLabel('Stock splits and reverse splits')} · {marketEventLabel('Dividends')}</p>
            </div>
            {currentEvents?.corporateActionsAvailable === false && (
              <p class="text-[10px] text-slate-500">{marketEventLabel('Split data unavailable')}</p>
            )}
            {currentEvents?.corporateActionsAvailable === true &&
              !corporateActions.some(event => event.kind === 'stock_split' || event.kind === 'reverse_split') &&
              !eventsLoading && (
              <p class="text-[10px] text-slate-500">{marketEventLabel('No verified split events in this period.')}</p>
            )}
            <div class="space-y-2">
              {corporateActions.map(event => {
                const alreadyRecorded = recordedCorporateActionIds.has(event.sourceId);
                const priorAction = corporateActionHistory.find(item => item.sourceId === event.sourceId);
                const isFeedback = corporateActionFeedback?.sourceId === event.sourceId;
                const isDividend = event.kind === 'cash_dividend';
                const alreadyApplied = priorAction?.status === 'applied';
                const notApplicable = priorAction?.status === 'not_applicable';
                return (
                  <div key={event.id} class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/60 py-2 last:border-0">
                    <div class="min-w-0">
                      <div class="text-[11px] font-semibold text-slate-200">{formatMarketEventDate(event.effectiveDate)}</div>
                      <div class="text-[10px] text-slate-500">
                        {isDividend ? marketEventLabel('Cash dividend') : marketEventLabel(event.kind === 'stock_split' ? 'Split' : 'Reverse split')}
                        {' · '}
                        {isDividend
                          ? (event.amountPerShare ?? '—') + (event.currency ? ' ' + event.currency : '')
                          : marketEventLabel('Share ratio') + ': ' + event.fromFactor + ':' + event.toFactor}
                      </div>
                      {priorAction && (
                        <p class="mt-1 text-[9px] text-amber-300">{marketEventLabel('Review required')}: {priorAction.note}</p>
                      )}
                      {isFeedback && (
                        <p class="mt-1 text-[9px] text-cyan-300" role="status">{corporateActionFeedback.message}</p>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={eventsLoading || (isDividend && alreadyRecorded) ||
                        (!isDividend && (alreadyApplied || notApplicable))}
                      onClick={() => onCorporateActionAction(event)}
                      class="min-h-11 rounded border border-slate-700 px-2 py-1 text-[10px] font-semibold text-cyan-300 disabled:cursor-not-allowed disabled:opacity-40">
                      {alreadyApplied ? marketEventLabel('Split already applied')
                        : notApplicable ? marketEventLabel('No adjustment needed')
                          : isDividend && alreadyRecorded ? marketEventLabel('Dividend evidence saved')
                            : isDividend ? marketEventLabel('Record dividend evidence')
                              : marketEventLabel('Apply split to eligible portfolio lots')}
                    </button>
                  </div>
                );
              })}
            </div>
          </section>

          <section class="rounded border border-slate-800/80 bg-slate-900/40 p-2.5" aria-label={marketEventLabel('Daily price history')}>
            <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h4 class="text-[10px] font-bold uppercase tracking-wide text-slate-400">{marketEventLabel('Daily price history')}</h4>
              <button type="button" onClick={onRefreshHistory}
                disabled={historyLoading}
                class="min-h-11 rounded border border-slate-700 px-2 py-1 text-[10px] font-semibold text-cyan-300 disabled:opacity-50">
                {historyLoading ? marketEventLabel('Loading history…') : marketEventLabel(currentHistory ? 'Refresh history' : 'Load daily history')}
              </button>
            </div>
            {historyError && !currentHistory && <p role="alert" class="text-[10px] text-slate-500">{marketEventLabel('Daily history unavailable')}</p>}
            {historyError && currentHistory && (
              <p role="alert" class="text-[10px] text-amber-300">
                {translateText('Refresh failed; showing previously loaded daily history.', getAppLanguage())}
              </p>
            )}
            {!currentHistory && !historyError && !historyLoading && <p class="text-[10px] text-slate-500">{marketEventLabel('No historical prices loaded.')}</p>}
            {historyLoading && !currentHistory && <p class="text-[10px] text-slate-500" role="status">{marketEventLabel('Loading history…')}</p>}
            {latestHistory.length > 0 && (
              <div class="space-y-1">
                {latestHistory.map(point => {
                  const pointCorrections = marketHistoryCorrections.filter(event =>
                    event.symbol === historySymbol &&
                    (event.interval === '1D' || event.interval === 'D') &&
                    event.timestamp === point.timestamp
                  ).sort((a, b) => a.recordedAt - b.recordedAt);
                  const correction = pointCorrections[pointCorrections.length - 1];
                  const isCorrected = currentHistory?.correctionStatus === 'applied' && !!correction;
                  const isEditing = historyCorrectionDraft?.timestamp === point.timestamp;
                  return (
                    <div key={point.timestamp} class="border-b border-slate-800/50 py-1.5 last:border-0">
                      <div class="flex flex-wrap items-center justify-between gap-2 text-[10px]">
                        <span class="text-slate-400">{new Date(point.timestamp).toLocaleDateString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US')}</span>
                        <span class="flex items-center gap-2">
                          {isCorrected && <span class="text-[9px] text-amber-300">{marketEventLabel('Corrected')}</span>}
                          <span class="font-mono text-slate-200">{point.price.toFixed(2)}</span>
                          <button type="button" disabled={!!historyCorrectionDraft}
                            onClick={() => onStartHistoryCorrection(point)}
                            class="min-h-11 rounded border border-slate-700 px-2 text-[9px] text-cyan-300 disabled:opacity-40">
                            {marketEventLabel('Correct close')}
                          </button>
                        </span>
                      </div>
                      {isCorrected && correction && (
                        <p class="mt-1 text-[9px] text-slate-500">
                          {marketEventLabel('Manual correction')} · {correction.previous?.price?.toFixed(2) ?? '—'} → {correction.corrected?.price?.toFixed(2) ?? '—'} · {correction.reason}
                        </p>
                      )}
                      {isEditing && historyCorrectionDraft && (
                        <div class="mt-2 space-y-2 rounded border border-slate-700/70 bg-slate-950/40 p-2">
                          <label class="block text-[9px] text-slate-400">
                            {marketEventLabel('New close price')}
                            <input type="number" inputMode="decimal" min="0.00000001" step="any"
                              value={historyCorrectionDraft.correctedPrice}
                              onInput={event => onCorrectionPriceChange(event.currentTarget.value)}
                              class="mt-1 min-h-9 w-full rounded border border-slate-700 bg-slate-900 px-2 text-[11px] text-slate-100"  {...nonAuthFieldProps}/>
                          </label>
                          <label class="block text-[9px] text-slate-400">
                            {marketEventLabel('Reason for correction')}
                            <textarea rows={2} maxLength={1000} value={historyCorrectionDraft.reason}
                              onInput={event => onCorrectionReasonChange(event.currentTarget.value)}
                              placeholder={marketEventLabel('Enter a corrected close and a reason.')}
                              class="mt-1 w-full rounded border border-slate-700 bg-slate-900 p-2 text-[10px] text-slate-100"  {...nonAuthTextFieldProps}/>
                          </label>
                          <div class="flex flex-wrap gap-2">
                            <button type="button"
                              disabled={!Number.isFinite(Number(historyCorrectionDraft.correctedPrice)) ||
                                Number(historyCorrectionDraft.correctedPrice) <= 0 ||
                                Number(historyCorrectionDraft.correctedPrice) === historyCorrectionDraft.previous.price ||
                                (historyCorrectionDraft.previous.high !== undefined &&
                                  Number(historyCorrectionDraft.correctedPrice) > historyCorrectionDraft.previous.high) ||
                                (historyCorrectionDraft.previous.low !== undefined &&
                                  Number(historyCorrectionDraft.correctedPrice) < historyCorrectionDraft.previous.low) ||
                                !historyCorrectionDraft.reason.trim()}
                              onClick={onSaveHistoryCorrection}
                              class="min-h-11 rounded border border-cyan-700 px-2 py-1 text-[10px] font-semibold text-cyan-300 disabled:opacity-40">
                              {marketEventLabel('Save correction')}
                            </button>
                            <button type="button" onClick={onCancelHistoryCorrection}
                              class="min-h-11 rounded border border-slate-700 px-2 py-1 text-[10px] text-slate-300">
                              {marketEventLabel('Cancel')}
                            </button>
                          </div>
                        </div>
                      )}
                      {historyCorrectionFeedback?.timestamp === point.timestamp && (
                        <p class="mt-1 text-[9px] text-cyan-300" role="status">{historyCorrectionFeedback.message}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {historyCorrectionApplication?.status === 'review_required' && (
              <p class="mt-2 text-[9px] text-amber-300">{marketEventLabel('History correction needs review; provider prices are shown unchanged.')}</p>
            )}
            {historyCorrectionApplication?.status === 'applied' && (
              <p class="mt-2 text-[9px] text-amber-300">{marketEventLabel('Manual corrections affect this history list only; saved portfolio valuations and P&L are not rewritten.')}</p>
            )}
            {currentHistory?.quality === 'partial' && (
              <p class="mt-2 text-[9px] text-amber-300">{currentHistory.issues.map((issue) => marketEventLabel(issue)).join(' · ') || marketEventLabel('Currency unknown; no conversion applied.')}</p>
            )}
            {currentHistory && (
              <p class="mt-2 border-t border-slate-800 pt-2 text-[9px] leading-4 text-slate-500">
                {currentHistory.provider || 'Provider'} · {marketEventLabel('Received')}: {currentHistory.receivedAt ? formatRelativeTime(currentHistory.receivedAt) : '—'}
                {' · '}{currentHistory.observedAt === null ? marketEventLabel('Observed time unavailable') : formatRelativeTime(currentHistory.observedAt)}
              </p>
            )}
          </section>
          <div>
            <span class="text-[10px] text-slate-500 uppercase block mb-2">
              Past Earnings Surprises
            </span>
            {eh.length > 0 ? (
              eh.map((e, idx) => (
                <div
                  key={idx}
                  class="flex justify-between items-center border-b border-slate-800/60 py-1.5 last:border-0"
                >
                  <span class="text-slate-300 font-bold">{e.quarter}</span>
                  <span class="text-[10px]">
                    <span>Est:</span> {e.epsEstimate} <span>|</span> <span>Act:</span>{' '}
                    <span
                      class={`${(e.epsDifference ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        } font-bold`}
                    >
                      {e.epsActual}
                    </span>{' '}
                    ({e.surprisePercent})
                  </span>
                </div>
              ))
            ) : (
              <div class="text-slate-500">No recent earnings history</div>
            )}
          </div>
        </div>
      
  );
}
