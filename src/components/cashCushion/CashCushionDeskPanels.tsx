import { OperationActivityIndicator } from '../OperationActivityIndicator';
import { nonAuthTextFieldProps } from '../../ui/nonAuthFieldProps';
import { formatUSD } from '../../utils/formatters';
import { getAppLanguage, translateText } from '../../services/i18n';
import type { CashCushionDeskViewModel } from './useCashCushionDeskViewModel';

interface CashCushionDeskPanelProps {
  vm: CashCushionDeskViewModel;
}

/** Shared header activity indicators for broker balance and execution-history reads. */
export function CashCushionDeskActivityIndicators({ vm }: CashCushionDeskPanelProps) {
  const { showBalanceRefreshIndicator, showExecutionHistoryIndicator, brokerExecutionHistory } = vm;
  return (showBalanceRefreshIndicator || showExecutionHistoryIndicator) && (
    <div class="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 md:justify-end">
      <OperationActivityIndicator
        visible={showBalanceRefreshIndicator}
        label={translateText('Refreshing balance…', getAppLanguage())}
        ariaLabel={translateText('Refreshing balance…', getAppLanguage())}
        tone="cyan"
        size="inline"
      />
      <OperationActivityIndicator
        visible={showExecutionHistoryIndicator}
        label={translateText(
          brokerExecutionHistory.status === 'loading'
            ? 'Loading TradeNet execution history…'
            : 'Refreshing history…',
          getAppLanguage()
        )}
        ariaLabel={translateText(
          brokerExecutionHistory.status === 'loading'
            ? 'Loading TradeNet execution history…'
            : 'Refreshing TradeNet execution history…',
          getAppLanguage()
        )}
        tone="purple"
        size="inline"
      />
    </div>
  );
}

/** Balance freshness and data-quality panels; all displayed values stay source-owned. */
export function CashCushionDeskStatusPanels({ vm }: CashCushionDeskPanelProps) {
  const {
    isLoading: _isLoading,
    balanceSync,
    retryBalance,
    positionIntegrityIssues,
    positionIntegrityMessage,
    shouldReadBrokerHistory,
    brokerExecutionHistory,
    retryExecutedTrades,
    unpricedHoldingCount,
    unpricedOnly,
    setUnpricedOnly,
    cashHoldingsPagination
  } = vm;
  const isAdmin = true;
  return (
    <>
{isAdmin && (balanceSync.status === 'stale' || balanceSync.status === 'error') && (
        <div role="alert" aria-live="polite" class="flex flex-col gap-2 rounded-lg border border-amber-800/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-200 sm:flex-row sm:items-center sm:justify-between">
          <span>{balanceSync.hasSnapshot
            ? translateText('Balance refresh failed. Showing the last saved broker snapshot.', getAppLanguage())
            : translateText('Unable to load the broker balance. Please retry.', getAppLanguage())}</span>
          <button type="button" onClick={retryBalance} aria-label={translateText('Retry balance refresh', getAppLanguage())} class="self-start inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-amber-700/70 px-2.5 py-1.5 font-semibold text-amber-100 transition hover:bg-amber-900/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300 sm:self-auto">{translateText('Retry', getAppLanguage())}</button>
        </div>
      )}

      {isAdmin && positionIntegrityIssues.length > 0 && (
        <div role="alert" aria-live="polite" class="flex flex-col gap-2 rounded-lg border border-amber-800/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-200">
          <div class="font-semibold">{translateText('Some broker positions need review', getAppLanguage())}</div>
          <p>{translateText('The app retained the last accepted tracked values and did not guess long/short direction from unverified broker data.', getAppLanguage())}</p>
          <ul class="list-disc space-y-1 pl-5">
            {positionIntegrityIssues.map((issue, index) => (
              <li key={`${issue.ticker}-${issue.code}-${issue.source}-${index}`}>
                <span class="font-semibold">{issue.ticker || translateText('Unknown instrument', getAppLanguage())}:</span> {positionIntegrityMessage(issue.code)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {shouldReadBrokerHistory && (brokerExecutionHistory.status === 'stale' || brokerExecutionHistory.status === 'error') && (
        <div
          role="alert"
          aria-live="polite"
          class="flex flex-col gap-2 rounded-lg border border-amber-800/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-200 sm:flex-row sm:items-center sm:justify-between"
        >
          <span>
            {translateText(brokerExecutionHistory.status === 'stale'
              ? 'TradeNet refresh failed. Showing saved history, which may be out of date.'
              : 'Unable to load TradeNet history. Please retry.', getAppLanguage())}
          </span>
          <button
            type="button"
            onClick={retryExecutedTrades}
            aria-label={translateText('Retry TradeNet history', getAppLanguage())}
            class="self-start inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-amber-700/70 px-2.5 py-1.5 font-semibold text-amber-100 transition hover:bg-amber-900/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300 sm:self-auto"
          >{translateText('Retry', getAppLanguage())}</button>
        </div>
      )}

      {isAdmin && unpricedHoldingCount > 0 && (
        <div role="status" class="flex flex-col gap-1 rounded-lg border border-amber-800/60 bg-amber-950/20 px-3 py-2 text-xs text-amber-200 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <span class="font-semibold">{translateText('Unpriced holdings', getAppLanguage())}: {unpricedHoldingCount}</span>
            <p class="mt-0.5">{translateText('Their market value and allocation are unavailable until a valid quote is received.', getAppLanguage())}</p>
          </div>
          <button
            type="button"
            aria-pressed={unpricedOnly}
            onClick={() => {
              setUnpricedOnly((current) => !current);
              cashHoldingsPagination.setPage(1);
            }}
            class="inline-flex min-h-11 shrink-0 items-center justify-center rounded border border-amber-700/70 px-3 py-2 font-semibold text-amber-100 transition hover:bg-amber-900/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300"
          >
            {translateText(unpricedOnly ? 'Show all holdings' : 'Show unpriced holdings', getAppLanguage())}
          </button>
        </div>
      )}
    </>
  );
}

/** Immutable reversal workflow for user-entered cash and margin adjustments. */
export function CashCushionBalanceAdjustments({ vm }: CashCushionDeskPanelProps) {
  const {
    reversibleBalanceAdjustments,
    balanceAdjustmentNotice,
    balanceAdjustmentReasons,
    setBalanceAdjustmentReasons,
    pendingBalanceAdjustmentId,
    setPendingBalanceAdjustmentId,
    submitBalanceAdjustmentReversal
  } = vm;
  const isAdmin = true;
  const guestUserId = undefined;
  return (
{isAdmin && !guestUserId && (reversibleBalanceAdjustments.length > 0 || balanceAdjustmentNotice) && (
          <section
            class="mt-4 space-y-3 rounded-lg border border-slate-800 bg-slate-950/40 p-3"
            aria-labelledby="balanceAdjustmentHistoryHeading"
          >
            <div class="space-y-1">
              <h3 id="balanceAdjustmentHistoryHeading" class="text-sm font-black uppercase tracking-wide text-cyan-300">
                {translateText('Recent balance adjustments', getAppLanguage())}
              </h3>
              <p class="text-[11px] text-slate-400">
                {translateText('Review and reverse eligible manual cash or margin adjustments.', getAppLanguage())}
              </p>
              <p class="text-[10px] text-slate-500">
                {translateText('A reversal appends an immutable correction event. It is blocked when available cash or debt has already been used.', getAppLanguage())}
              </p>
            </div>
            {balanceAdjustmentNotice && (
              <p role="status" aria-live="polite" class="rounded border border-slate-700 bg-slate-900/70 px-3 py-2 text-xs text-cyan-200">
                {translateText(balanceAdjustmentNotice, getAppLanguage())}
              </p>
            )}
            {reversibleBalanceAdjustments.map((event) => {
              const label = event.type === 'cash.adjustment' ? 'Cash adjustment' : 'Margin adjustment';
              const cashDelta = typeof event.cashDelta === 'number' ? event.cashDelta : null;
              const debtDelta = typeof event.marginDebtDelta === 'number' ? event.marginDebtDelta : null;
              const recordedAt = new Date(event.recordedAt).toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US');
              const reasonId = `balance-adjustment-reason-${event.id}`;
              return (
                <article
                  key={event.id}
                  data-balance-adjustment-event-id={event.id}
                  class="space-y-2 rounded border border-slate-800 px-3 py-2"
                >
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <strong class="text-xs text-slate-200">{translateText(label, getAppLanguage())}</strong>
                    <span class="text-[10px] text-slate-500">{recordedAt}</span>
                  </div>
                  <div class="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-slate-300">
                    {cashDelta !== null && (
                      <span>{translateText('Cash change', getAppLanguage())}: {formatUSD(cashDelta)}</span>
                    )}
                    {debtDelta !== null && (
                      <span>{translateText('Margin debt change', getAppLanguage())}: {formatUSD(debtDelta)}</span>
                    )}
                  </div>
                  {event.note && <p class="text-[10px] text-slate-500">{event.note}</p>}
                  <div class="flex flex-col gap-2 sm:flex-row sm:items-end">
                    <label class="flex-1 space-y-1 text-[10px] text-slate-400" for={reasonId}>
                      <span>{translateText('Reason for reversal', getAppLanguage())}</span>
                      <input
                        id={reasonId}
                        type="text"
                        maxLength={500}
                        value={balanceAdjustmentReasons[event.id] || ''}
                        onInput={(inputEvent) => setBalanceAdjustmentReasons((current) => ({
                          ...current,
                          [event.id]: inputEvent.currentTarget.value
                        }))}
                        placeholder={translateText('Enter why this adjustment should be reversed', getAppLanguage())}
                        class="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-slate-100 placeholder:text-slate-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
                       {...nonAuthTextFieldProps}/>
                    </label>
                    {pendingBalanceAdjustmentId === event.id ? (
                      <div class="flex flex-col gap-2 rounded border border-amber-800/50 bg-amber-950/20 p-2 sm:flex-row sm:items-center" role="group" aria-label={translateText('Confirm balance reversal', getAppLanguage())}>
                        <span class="flex-1 text-[10px] text-amber-100">
                          {translateText('Confirm this balance change. The original event remains in history.', getAppLanguage())}
                        </span>
                        <button
                          type="button"
                          onClick={() => submitBalanceAdjustmentReversal(event.id)}
                          class="rounded border border-amber-700 px-3 py-2 text-xs font-bold text-amber-100 hover:bg-amber-900/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300"
                        >
                          {translateText('Confirm reversal', getAppLanguage())}
                        </button>
                        <button
                          type="button"
                          onClick={() => setPendingBalanceAdjustmentId(null)}
                          class="rounded border border-slate-700 px-3 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-slate-300"
                        >
                          {translateText('Cancel', getAppLanguage())}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={!(balanceAdjustmentReasons[event.id] || '').trim()}
                        onClick={() => setPendingBalanceAdjustmentId(event.id)}
                        class="rounded border border-amber-800/70 px-3 py-2 text-xs font-bold text-amber-200 hover:bg-amber-950/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {translateText('Review reversal', getAppLanguage())}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </section>
        )}
  );
}
