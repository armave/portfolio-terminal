import { nonAuthTextFieldProps } from '../ui/nonAuthFieldProps';
import { useState } from 'preact/hooks';
import { lazy, Suspense } from 'preact/compat';
import { usePortfolioSelector } from '../store/portfolioStore';
import {
  areBrokerReconciliationPortfolioSelectionsEqual,
  selectBrokerReconciliationPortfolioState
} from '../features/trades/tradesDeskStateSelectors';
import type { BrokerCashflow, BrokerExecution } from '../types/broker';
import type { CashStockHolding, ClosedTrade, PositionRecord } from '../types/portfolio';
import type { PortfolioTransactionEvent } from '../types/portfolioTransaction';
import { reconcileBrokerActivity, type ReconciliationFeedStatus } from '../domain/brokerTransactionReconciliation';
import { inspectPortfolioTransactionJournalReplayCoverage } from '../domain/portfolioTransactionJournal';
import { verifyPortfolioTransactionLotParity, type PortfolioLotParityResult } from '../domain/portfolioLotJournal';
import { getAppLanguage } from '../services/i18n';
import { getDateTimeFormatter, getNumberFormatter } from '../utils/intlFormatters';
import { BROKER_RECONCILIATION_RU_COPY } from '../features/trades/brokerReconciliationCopy';
import {
  reconcileBrokerQuotePrices,
  type AppQuoteHolding,
  type BrokerQuoteSnapshot,
  type BrokerQuoteReconciliationStatus
} from '../domain/brokerQuoteReconciliation';

const LazyBrokerQuoteReconciliationReview = lazy(() =>
  import('./BrokerQuoteReconciliationReview').then(({ BrokerQuoteReconciliationReview }) => ({
    default: BrokerQuoteReconciliationReview
  }))
);

export type BrokerReconciliationReviewSection = 'activity' | 'quote';
type RecordBrokerReconciliationReview = (
  section: BrokerReconciliationReviewSection,
  findingId: string,
  findingType: string,
  subject: string,
  reason: string
) => boolean;

export function getBrokerReconciliationReviewIdempotencyKey(
  section: BrokerReconciliationReviewSection,
  findingId: string
): string {
  const id = typeof findingId === 'string' ? findingId.trim() : '';
  if (!id || id.length > 160) return '';
  return `reconciliation-review:${section}:${id}`;
}

export function findBrokerReconciliationReview(
  events: readonly PortfolioTransactionEvent[],
  section: BrokerReconciliationReviewSection,
  findingId: string
): PortfolioTransactionEvent | undefined {
  const key = getBrokerReconciliationReviewIdempotencyKey(section, findingId);
  if (!key) return undefined;
  return events.find((event) =>
    event.type === 'portfolio.reconciliation' &&
    event.actor.type === 'user' &&
    event.source === 'broker-reconciliation-review' &&
    event.idempotencyKey === key &&
    Boolean(event.requestFingerprint?.trim()) &&
    Boolean(event.note?.trim()) &&
    event.positionQuantityDelta === undefined &&
    event.cashHoldingQuantityDelta === undefined &&
    event.cashDelta === undefined &&
    event.marginDebtDelta === undefined
  );
}

const LOT_PARITY_DISCREPANCY_LABELS: Record<PortfolioLotParityResult['discrepancies'][number]['field'], string> = {
  'open-lot-missing': 'Open lot missing',
  'open-lot-quantity': 'Open lot quantity differs',
  'open-lot-cost': 'Open lot cost basis differs',
  'open-lot-acquisition-date': 'Open lot acquisition date differs',
  'open-lot-buy-commission': 'Open lot buy commission differs',
  'cash-holding-lot-missing': 'Cash-holding lot missing',
  'cash-holding-lot-quantity': 'Cash-holding lot quantity differs',
  'cash-holding-lot-cost': 'Cash-holding lot cost basis differs',
  'cash-holding-lot-acquisition-date': 'Cash-holding lot acquisition date differs',
  'cash-holding-lot-buy-commission': 'Cash-holding lot buy commission differs',
  'position-lot-quantity': 'Position lot quantity differs',
  'position-buy-commission': 'Position buy commission differs',
  'closed-trade-missing': 'Closed trade missing',
  'closed-trade-duplicate': 'Duplicate closed trade link',
  'closed-trade-ticker': 'Closed trade ticker differs',
  'closed-trade-quantity': 'Closed trade quantity differs',
  'closed-trade-cost': 'Closed trade cost basis differs',
  'closed-trade-price': 'Closed trade sale price differs',
  'closed-trade-gross-profit': 'Closed trade gross profit differs',
  'closed-trade-commissions': 'Closed trade commissions differ',
  'closed-trade-financing': 'Closed trade financing differs',
  'closed-trade-net-profit': 'Closed trade net profit differs'
};

export function translateBrokerReconciliationCopy(value: string, language = getAppLanguage()): string {
  return language === 'ru' ? BROKER_RECONCILIATION_RU_COPY[value] || value : value;
}

export function getPortfolioLotParityHeadline(
  status: PortfolioLotParityResult['status'],
  discrepancyCount: number
): string {
  if (status === 'unsupported') return 'Unsupported';
  if (status === 'incomplete') return 'Incomplete';
  return discrepancyCount > 0 ? 'Differences found' : 'Matched within supported history';
}

export function getPortfolioLotParityDiscrepancyLabel(
  field: PortfolioLotParityResult['discrepancies'][number]['field']
): string {
  return LOT_PARITY_DISCREPANCY_LABELS[field];
}

export function translatePortfolioLotParityIssueReason(
  reason: string,
  language = getAppLanguage()
): string {
  if (language !== 'ru') return reason;
  const exact = BROKER_RECONCILIATION_RU_COPY[reason];
  if (exact) return exact;

  let match = reason.match(/^Canonical (.+) position has no acquisition lots\.$/);
  if (match) return 'В позиции ' + match[1] + ' отсутствуют лоты приобретения.';
  match = reason.match(/^Canonical (.+) contains a legacy lot without stable identity; it was not assigned a synthetic ID\.$/);
  if (match) return 'Позиция ' + match[1] + ' содержит старый лот без стабильного идентификатора; синтетический ID не назначался.';
  match = reason.match(/^Canonical snapshot reuses acquisition lot ID (.+)\.$/);
  if (match) return 'В каноническом снимке повторно используется ID лота приобретения ' + match[1] + '.';
  match = reason.match(/^Canonical (.+) position has a lot whose remaining buy commission cannot be replayed\.$/);
  if (match) return 'Для лота позиции ' + match[1] + ' невозможно воспроизвести оставшуюся комиссию покупки.';
  match = reason.match(/^Canonical lot (.+) cannot be checked against a source acquisition date\.$/);
  if (match) return 'Лот ' + match[1] + ' невозможно проверить по исходной дате приобретения.';
  match = reason.match(/^Canonical lot (.+) does not expose its remaining buy commission\.$/);
  if (match) return 'Для канонического лота ' + match[1] + ' не указана оставшаяся комиссия покупки.';
  match = reason.match(/^Replay cannot verify remaining buy commission for lot (.+)\.$/);
  if (match) return 'Воспроизведение не может проверить оставшуюся комиссию покупки для лота ' + match[1] + '.';
  match = reason.match(/^Canonical cash holding (.+) has no app-recorded acquisition lots; broker average prices were not converted into synthetic lots\.$/);
  if (match) return 'Для денежного актива ' + match[1] + ' нет записанных приложением лотов приобретения; средние цены брокера не преобразовывались в синтетические лоты.';
  match = reason.match(/^Canonical cash holding (.+) contains an invalid or incomplete acquisition lot\.$/);
  if (match) return 'Денежный актив ' + match[1] + ' содержит некорректный или неполный лот приобретения.';
  match = reason.match(/^Canonical portfolio reuses acquisition lot ID (.+)\.$/);
  if (match) return 'В каноническом портфеле повторно используется ID лота приобретения ' + match[1] + '.';
  match = reason.match(/^Canonical cash holding (.+) has (.+) shares but only (.+) shares with app-recorded cost basis; remaining quantity is unmapped\.$/);
  if (match) return 'Для денежного актива ' + match[1] + ' указано ' + match[2] + ' акций, но себестоимость известна только для ' + match[3] + '; оставшееся количество не сопоставлено.';
  match = reason.match(/^Legacy closed trade (.+) has no source sale-event link\.$/);
  if (match) return 'Для старой закрытой сделки ' + match[1] + ' отсутствует ссылка на исходное событие продажи.';
  match = reason.match(/^Closed trade links to sale event (.+), but that event has no complete stable-lot replay projection\.$/);
  if (match) return 'Закрытая сделка ссылается на событие продажи ' + match[1] + ', но для него нет полного воспроизведения по стабильным лотам.';
  match = reason.match(/^Closed trade linked to (.+) has no recorded average entry price\.$/);
  if (match) return 'Для закрытой сделки, связанной с ' + match[1] + ', не записана средняя цена входа.';
  match = reason.match(/^Closed trade linked to (.+) has no recorded sale price\.$/);
  if (match) return 'Для закрытой сделки, связанной с ' + match[1] + ', не записана цена продажи.';
  match = reason.match(/^Closed trade linked to (.+) lacks (.+) data\.$/);
  if (match) {
    const fieldLabels: Record<string, string> = {
      'gross-profit': 'валовой прибыли',
      'commissions': 'комиссий',
      'financing': 'расходов на финансирование',
      'net-profit': 'чистой прибыли'
    };
    return 'Для закрытой сделки, связанной с ' + match[1] + ', отсутствуют данные: ' + (fieldLabels[match[2]] || match[2]) + '.';
  }
  return 'Описание замечания воспроизведения лотов недоступно на русском языке.';
}

export function getBrokerReconciliationHeadline(
  status: 'matched' | 'differences' | 'partial' | 'unavailable',
  findingCount: number
): string {
  if (status === 'unavailable') return 'History unavailable';
  if (status === 'partial') return 'Provisional review';
  return findingCount > 0 ? 'Differences found' : 'Matched';
}

export function getBrokerReconciliationCountLabel(
  status: 'matched' | 'differences' | 'partial' | 'unavailable'
): string {
  return status === 'partial' || status === 'unavailable' ? 'provisional items' : 'findings';
}

export function getBrokerReconciliationEmptyMessage(
  status: 'matched' | 'differences' | 'partial' | 'unavailable'
): string {
  if (status === 'partial') return 'No confirmed differences were found in the available records; incomplete coverage prevents a full match confirmation.';
  if (status === 'unavailable') return 'Broker history is unavailable; no transaction-level comparison could be confirmed.';
  return 'No transaction-level differences were found in the available records.';
}



export function getBrokerQuoteReconciliationHeadline(status: BrokerQuoteReconciliationStatus): string {
  if (status === 'unavailable') return 'Broker quote data unavailable';
  if (status === 'stale') return 'Stale broker quote snapshot';
  if (status === 'partial') return 'Provisional price comparison';
  return status === 'differences' ? 'Price differences found' : 'Prices matched';
}

interface BrokerTransactionReconciliationProps {
  executions: readonly BrokerExecution[];
  cashflows: readonly BrokerCashflow[];
  appEvents: readonly PortfolioTransactionEvent[];
  executionStatus: ReconciliationFeedStatus;
  cashflowStatus: ReconciliationFeedStatus;
  appHistoryStatus?: ReconciliationFeedStatus;
  legacyClosedTrades?: readonly ClosedTrade[];
  /** Optional app-owned quotes and broker snapshot for read-only price comparison. */
  appQuotes?: readonly AppQuoteHolding[];
  /** Passing null explicitly renders an unavailable broker-price state. */
  brokerQuoteSnapshot?: BrokerQuoteSnapshot | null;
  /** Canonical snapshot inputs used only for read-only lot and closed-trade parity. */
  positions: Record<string, Pick<PositionRecord, 'shares' | 'commBuy' | 'tranches'>>;
  cashHoldings: readonly Pick<CashStockHolding, 'ticker' | 'shares' | 'lots'>[];
  /** Records an audit-only note; must not mutate financial data. */
  onRecordReview?: RecordBrokerReconciliationReview;
}

const FINDING_LABELS: Record<string, string> = {
  duplicate_broker_execution: 'Duplicate broker execution',
  execution_revision_conflict: 'Broker execution revision conflict',
  execution_match_ambiguous: 'Ambiguous broker order match',
  execution_data_incomplete: 'Execution evidence incomplete',
  execution_currency_mismatch: 'Execution currency differs',
  execution_unclassified: 'Unclassified broker execution',
  duplicate_broker_cashflow: 'Duplicate broker cashflow',
  cashflow_revision_conflict: 'Broker cashflow revision conflict',
  cashflow_unclassified: 'Unclassified broker cashflow',
  cashflow_direction_mismatch: 'Cashflow direction differs',
  cashflow_match_ambiguous: 'Ambiguous broker cashflow match',
  execution_missing_in_app: 'Execution not found in app journal',
  execution_missing_in_broker: 'App trade not found in broker history',
  execution_quantity_mismatch: 'Execution quantity differs',
  execution_price_mismatch: 'Execution price differs',
  execution_fee_mismatch: 'Commission differs',
  execution_fee_currency_mismatch: 'Commission currency differs',
  execution_timing_difference: 'Execution timestamp differs',
  cashflow_missing_in_app: 'Cashflow not found in app journal',
  cashflow_missing_in_broker: 'App cashflow not found in broker history',
  cashflow_amount_mismatch: 'Cashflow amount differs',
  cashflow_currency_mismatch: 'Cashflow currency differs',
  cashflow_type_mismatch: 'Cashflow classification differs'
};

const FINDING_REVIEW_SUGGESTIONS: Record<string, string> = {
  'duplicate_broker_execution': 'Compare the repeated broker fill ID and source facts. Do not treat the duplicate as a second economic fill.',
  'execution_revision_conflict': 'Refresh broker history and inspect the provider revision chain for this fill ID. No version is selected automatically.',
  'execution_match_ambiguous': 'Review the listed fill IDs and parent order references. Group partial fills only when a shared broker order ID is verified.',
  'execution_data_incomplete': 'Verify the listed missing fields against a complete source fill. Keep this comparison provisional until the evidence is available.',
  'execution_currency_mismatch': 'Verify both execution currency codes against the broker fill details. No FX conversion or cross-currency price comparison is performed.',
  'execution_unclassified': 'Check the provider row for a usable ticker, supported side and positive quantity. Do not infer a trade from incomplete data.',
  'execution_missing_in_app': 'Compare the broker fill ID with the app journal and confirm the account and date scope. Do not create a trade from this absence finding alone.',
  'execution_missing_in_broker': 'Check broker history coverage, account and date range before treating the app event as unmatched. Do not delete the app event.',
  'execution_quantity_mismatch': 'Review the fill quantity and any verified partial-fill group before considering a correction. Positions and lots are not changed here.',
  'execution_price_mismatch': 'Compare the source fill price and quote currency. Do not replace the app execution price or cost basis from this review.',
  'execution_fee_mismatch': 'Compare the broker commission with the app fee field and confirm they represent the same fee components. Do not reallocate historical fees from this finding alone.',
  'execution_fee_currency_mismatch': 'Verify the commission currency on both records. No FX conversion is attempted.',
  'execution_timing_difference': 'Check the broker execution timestamp, app effective time and timezone basis before considering a date correction.',
  'duplicate_broker_cashflow': 'Verify the repeated provider cashflow ID and source facts. Treat the repeated ID as one source operation; do not post a second cash movement.',
  'cashflow_revision_conflict': 'Inspect the provider correction history for this stable cashflow ID. No revision is selected automatically.',
  'cashflow_unclassified': 'Review the provider operation category, description and stable reference. Do not infer an adjustment, interest or fee category.',
  'cashflow_direction_mismatch': 'Check whether the provider reports a signed movement or a positive magnitude. Do not reverse the recorded amount automatically.',
  'cashflow_match_ambiguous': 'Review the listed provider reference and app-event candidates. No candidate is selected automatically.',
  'cashflow_missing_in_app': 'Check app journal coverage, account, value date and provider reference. Do not post a cash adjustment from an absence finding alone.',
  'cashflow_missing_in_broker': 'Check broker history completeness and the date overlap for late corrections before treating the app event as missing. Do not remove the app event.',
  'cashflow_amount_mismatch': 'Compare the source amount, currency, operation details and value date. Do not adjust a balance from the amount difference alone.',
  'cashflow_currency_mismatch': 'Verify the broker subaccount and currency code against the app event. No FX conversion is attempted.',
  'cashflow_type_mismatch': 'Compare the provider operation label and category with the app event type. Do not reclassify from amount or timing alone.',
};

export function getBrokerReconciliationReviewSuggestion(findingType: string): string | undefined {
  return FINDING_REVIEW_SUGGESTIONS[findingType];
}

const FINDING_RESOLUTION_PROPOSALS: Record<string, string> = {
  duplicate_broker_execution: "If the provider confirms identical source facts for this stable fill ID, treat the rows as one source execution and keep the duplicate provisional; do not create a second app trade.",
  execution_revision_conflict: "Obtain the provider's authoritative revision or correction chain for this fill ID. Keep both versions unresolved until source ordering is proven; do not select the newest-looking row by array order.",
  execution_match_ambiguous: "Keep the candidate set provisional. Resolve identity only after one provider fill or verified parent order uniquely identifies the app event; do not break ties using journal order.",
  execution_data_incomplete: "Request the missing source fields from a complete provider record. Do not infer ticker, side, quantity, price, currency, fee or time from nearby rows.",
  execution_currency_mismatch: "Verify both source currency codes and the account/subaccount. Compare amounts only in the same known currency; do not apply an implicit FX conversion.",
  execution_unclassified: "Obtain the provider's documented execution classification and a complete source row. Keep the row as evidence until its type is supported.",
  execution_missing_in_app: "First confirm complete broker coverage and account/date scope. Only a verified unmatched fill may be considered for an explicitly user-confirmed, supported app transaction; this proposal creates nothing.",
  execution_missing_in_broker: "Confirm complete broker history and late-correction coverage before taking action. Preserve the app journal event; do not delete or reverse it from an absence finding.",
  execution_quantity_mismatch: "Compare the full provider fill set and verified parent-order grouping with the app quantity. Any correction requires a supported, explicit PT-02 command; this proposal changes no position or lot.",
  execution_price_mismatch: "Verify the provider execution price, instrument and currency against the app event. Do not replace acquisition cost basis or sale proceeds from quote data.",
  execution_fee_mismatch: "Reconcile the provider fee components and their scope first. Change fee history only through a supported, explicit and audited correction; do not allocate the difference automatically.",
  execution_fee_currency_mismatch: "Verify the fee currency on both source records. Keep the difference unresolved when either currency is missing or different; do not convert implicitly.",
  execution_timing_difference: "Verify provider observation time, receipt time, effective time and timezone/value-date basis. Do not use journal recordedAt as execution identity or reorder events from timestamps alone.",
  duplicate_broker_cashflow: "If the provider confirms identical operation identity and facts, count it once as source evidence. Do not post a second cash movement.",
  cashflow_revision_conflict: "Obtain the authoritative provider correction chain and value-date semantics. Leave conflicting versions unresolved until the superseding record is explicit.",
  cashflow_unclassified: "Obtain the provider's documented operation type and signed-value semantics. Keep it unclassified until source evidence supports a cash, fee or interest category.",
  cashflow_direction_mismatch: "Confirm whether the provider reports a signed balance movement or a positive magnitude. Do not flip the sign or change cash/debt automatically.",
  cashflow_match_ambiguous: "Keep all equally strong app candidates provisional. Resolve only after a stable provider reference or other source evidence identifies one unique event.",
  cashflow_missing_in_app: "Confirm complete cashflow history, account, value date, currency and stable provider reference. A supported app adjustment may be considered only after explicit user confirmation; do not post from this finding alone.",
  cashflow_missing_in_broker: "Check history completeness, date overlap and provider correction windows. Preserve the app event and do not delete it based on incomplete broker absence.",
  cashflow_amount_mismatch: "Compare signed amount, currency, fee components, operation details and value date. Any balance correction requires an explicit supported PT-02 command; no amount is applied here.",
  cashflow_currency_mismatch: "Verify the broker subaccount and both currency codes. Keep the comparison unresolved without known matching currencies or a separately sourced FX contract.",
  cashflow_type_mismatch: "Verify the provider's documented transaction category and app event semantics. Do not reclassify interest, fees, dividends or adjustments by amount or timing alone.",
};

export function getBrokerReconciliationResolutionProposal(findingType: string): string | undefined {
  return FINDING_RESOLUTION_PROPOSALS[findingType];
}

function formatValue(value: number | null, currency?: string): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const amount = getNumberFormatter(undefined, { maximumFractionDigits: 6 }).format(value);
  return currency ? `${amount} ${currency}` : amount;
}
function formatTimestamp(value?: number): string {
  if (!Number.isFinite(value)) return '—';
  const date = new Date(value as number);
  return Number.isFinite(date.getTime()) ? getDateTimeFormatter(undefined).format(date) : '—';
}

export function BrokerTransactionReconciliation({
  executions, cashflows, appEvents, executionStatus, cashflowStatus,
  appHistoryStatus = 'partial', legacyClosedTrades = [],
  positions, cashHoldings, appQuotes = [], brokerQuoteSnapshot, onRecordReview
}: BrokerTransactionReconciliationProps) {
  const [reviewReasonByKey, setReviewReasonByKey] = useState<Record<string, string>>({});
  const [reviewOpenKey, setReviewOpenKey] = useState<string | null>(null);
  const [reviewErrorByKey, setReviewErrorByKey] = useState<Record<string, string>>({});
  const report = reconcileBrokerActivity({
    brokerExecutions: executions, brokerCashflows: cashflows, appEvents,
    executionStatus, cashflowStatus, appHistoryStatus, legacyClosedTrades
  });
  const label = getBrokerReconciliationHeadline(report.status, report.findings.length);
  const countLabel = getBrokerReconciliationCountLabel(report.status);
  const emptyMessage = getBrokerReconciliationEmptyMessage(report.status);
  const emptyMessageClass = report.status === 'matched' ? 'text-emerald-300' : 'text-slate-400';
  const labelClass = report.status === 'matched' ? 'text-emerald-300' :
    report.status === 'differences' ? 'text-amber-300' : 'text-slate-300';
  const journalCoverage = inspectPortfolioTransactionJournalReplayCoverage(appEvents);
  const lotParity = verifyPortfolioTransactionLotParity(appEvents, {
    positions,
    cashHoldings,
    closedTrades: legacyClosedTrades
  });
  const lotParityHeadline = getPortfolioLotParityHeadline(lotParity.status, lotParity.discrepancies.length);
  const lotParityStatusClass = lotParity.status === 'unsupported'
    ? 'text-rose-300'
    : lotParity.status === 'incomplete' || lotParity.discrepancies.length > 0
      ? 'text-amber-300' : 'text-emerald-300';
  const replayedOpenLotCount = lotParity.replay.openLots.length + lotParity.replay.cashHoldingOpenLots.length;
  const replayedClosedSaleCount = lotParity.replay.sales.length + lotParity.replay.cashHoldingSales.length;
  const journalCoverageStatusLabel = journalCoverage.status === 'complete'
    ? 'Complete within scope'
    : journalCoverage.status === 'unsupported' ? 'Unsupported' : 'Incomplete';
  const journalCoverageStatusClass = journalCoverage.status === 'complete'
    ? 'text-emerald-300'
    : journalCoverage.status === 'unsupported' ? 'text-rose-300' : 'text-amber-300';
  const quoteReport = brokerQuoteSnapshot === undefined ? null : reconcileBrokerQuotePrices({
    brokerSnapshot: brokerQuoteSnapshot,
    appQuotes
  });

  const renderReviewControl = (
    section: BrokerReconciliationReviewSection,
    findingId: string,
    findingType: string,
    subject: string
  ) => {
    const key = getBrokerReconciliationReviewIdempotencyKey(section, findingId);
    const previousReview = findBrokerReconciliationReview(appEvents, section, findingId);
    if (previousReview) {
      return (
        <div class="mt-2 rounded border border-slate-800 bg-slate-950/40 px-2.5 py-2" role="status">
          <strong class="text-emerald-300">{translateBrokerReconciliationCopy('Reviewed · not resolved')}</strong>
          <p class="mt-1 text-slate-500">{translateBrokerReconciliationCopy('This is an audit note only. It does not resolve the finding or change portfolio data.')}</p>
          <p class="mt-1 text-slate-400">{translateBrokerReconciliationCopy('Reviewed note')}: {previousReview.note}</p>
        </div>
      );
    }
    if (!onRecordReview || !key) return null;
    const reason = reviewReasonByKey[key] || '';
    const error = reviewErrorByKey[key] || '';
    const inputId = `reconciliation-review-reason-${section}-${findingId}`;
    const submit = () => {
      const cleanReason = reason.trim();
      if (!cleanReason) {
        setReviewErrorByKey((current) => ({ ...current, [key]: 'Enter a reason to record this review.' }));
        return;
      }
      const saved = onRecordReview(section, findingId, findingType, subject, cleanReason);
      if (saved) {
        setReviewOpenKey(null);
        setReviewReasonByKey((current) => ({ ...current, [key]: '' }));
        setReviewErrorByKey((current) => ({ ...current, [key]: '' }));
      } else {
        setReviewErrorByKey((current) => ({ ...current, [key]: 'Review could not be recorded. No financial data was changed.' }));
      }
    };
    return (
      <div class="mt-2 space-y-2">
        {reviewOpenKey === key ? (
          <div class="space-y-2 rounded border border-slate-800 bg-slate-950/40 p-2">
            <label class="block space-y-1 text-[10px] text-slate-400" for={inputId}>
              <span>{translateBrokerReconciliationCopy('Reason for review')}</span>
              <textarea
                id={inputId}
                rows={2}
                maxLength={240}
                value={reason}
                onInput={(event) => setReviewReasonByKey((current) => ({ ...current, [key]: event.currentTarget.value }))}
                class="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
               {...nonAuthTextFieldProps}/>
            </label>
            <p class="text-[10px] text-slate-500">{translateBrokerReconciliationCopy('This is an audit note only. It does not resolve the finding or change portfolio data.')}</p>
            {error && <p role="alert" class="text-[10px] text-amber-300">{translateBrokerReconciliationCopy(error)}</p>}
            <div class="flex flex-wrap gap-2">
              <button type="button" disabled={!reason.trim()} onClick={submit}
                class="inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-cyan-700/70 px-2.5 py-1.5 text-[10px] font-bold text-cyan-200 hover:bg-cyan-950/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300 disabled:cursor-not-allowed disabled:opacity-40">
                {translateBrokerReconciliationCopy('Record review')}
              </button>
              <button type="button" onClick={() => { setReviewOpenKey(null); setReviewErrorByKey((current) => ({ ...current, [key]: '' })); }}
                class="inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-slate-700 px-2.5 py-1.5 text-[10px] font-semibold text-slate-300 hover:bg-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-slate-300">
                {translateBrokerReconciliationCopy('Cancel')}
              </button>
            </div>
          </div>
        ) : (
          <button type="button" onClick={() => setReviewOpenKey(key)}
            class="inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-slate-700 px-2.5 py-1.5 text-[10px] font-semibold text-slate-300 hover:border-cyan-700 hover:text-cyan-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300">
            {translateBrokerReconciliationCopy('Review item')}
          </button>
        )}
      </div>
    );
  };

  return (
    <div class="space-y-3 text-xs">
      <p class="text-slate-400">{translateBrokerReconciliationCopy('Read-only comparison of broker executions and cashflows with app-authored journal events. No portfolio data is changed.')}</p>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <strong class={labelClass}>{translateBrokerReconciliationCopy(label)}</strong>
        <span class={report.status === 'partial' || report.status === 'unavailable' ? 'text-amber-300' : 'text-slate-500'}>{report.findings.length} {translateBrokerReconciliationCopy(countLabel)}</span>
      </div>
      <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Broker executions')}</div><strong>{report.brokerExecutionCount}</strong></div>
        <div><div class="text-slate-500">{translateBrokerReconciliationCopy('App journal executions')}</div><strong>{report.appExecutionCount}</strong></div>
        <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Matched executions')}</div><strong>{report.matchedExecutionCount}</strong></div>
        <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Legacy closed sales')}</div><strong>{report.legacyClosedSaleCount}</strong></div>
        <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Matched legacy sales')}</div><strong>{report.matchedLegacyClosedSaleCount}</strong></div>
        <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Matched legacy sell fills')}</div><strong>{report.matchedLegacyExecutionCount}</strong></div>
        <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Broker cashflows')}</div><strong>{report.brokerCashflowCount}</strong></div>
        <div><div class="text-slate-500">{translateBrokerReconciliationCopy('App journal cashflows')}</div><strong>{report.appCashflowCount}</strong></div>
        <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Matched cashflows')}</div><strong>{report.matchedCashflowCount}</strong></div>
      </div>
      <section class="space-y-2 rounded border border-slate-800 bg-slate-950/30 p-3" aria-label={translateBrokerReconciliationCopy('App transaction journal coverage')}>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="font-semibold text-slate-200">{translateBrokerReconciliationCopy('App transaction journal coverage')}</h3>
          <strong class={journalCoverageStatusClass}>{translateBrokerReconciliationCopy(journalCoverageStatusLabel)}</strong>
        </div>
        <div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Replayable events')}</div><strong>{journalCoverage.replayableCount}</strong></div>
          <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Evidence-only events')}</div><strong>{journalCoverage.evidenceOnlyCount}</strong></div>
          <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Audit-only events')}</div><strong>{journalCoverage.auditOnlyCount}</strong></div>
          <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Items needing review')}</div><strong>{journalCoverage.issues.length}</strong></div>
        </div>
        <p class="text-slate-500">{translateBrokerReconciliationCopy('Coverage applies to position quantities, cash-holding quantities, free cash, margin debt and realized margin charges. It does not certify lot cost basis or closed-trade P&L reconstruction.')}</p>
        {journalCoverage.issues.length > 0 ? (
          <ul class="list-disc space-y-1 pl-4 text-amber-200">
            {journalCoverage.issues.slice(0, 5).map((finding, index) => (
              <li key={(finding.eventId || 'journal-finding') + '-' + index}>
                {translateBrokerReconciliationCopy(finding.reason)}
              </li>
            ))}
          </ul>
        ) : (
          <p class="text-emerald-300">{translateBrokerReconciliationCopy('No journal replay issues were detected for the current coverage scope.')}</p>
        )}
        {journalCoverage.issues.length > 5 && <p class="text-slate-500">{translateBrokerReconciliationCopy('Showing first 5 coverage findings')}.</p>}
      </section>
      <section class="mt-3 space-y-2 rounded border border-slate-800 bg-slate-950/30 p-3" aria-label={translateBrokerReconciliationCopy('Lot and closed-trade replay parity')}>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="font-semibold text-slate-200">{translateBrokerReconciliationCopy('Lot and closed-trade replay parity')}</h3>
          <strong class={lotParityStatusClass}>{translateBrokerReconciliationCopy(lotParityHeadline)}</strong>
        </div>
        <div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Open lots replayed')}</div><strong>{replayedOpenLotCount}</strong></div>
          <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Closed sales replayed')}</div><strong>{replayedClosedSaleCount}</strong></div>
          <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Differences')}</div><strong>{lotParity.discrepancies.length}</strong></div>
          <div><div class="text-slate-500">{translateBrokerReconciliationCopy('Items needing review')}</div><strong>{lotParity.issues.length}</strong></div>
        </div>
        <p class="text-slate-500">{translateBrokerReconciliationCopy('Compares app-owned acquisition lots, FIFO sale allocations and linked closed-trade values. Legacy or unmapped history remains incomplete; no portfolio data is changed.')}</p>
        <p class="text-slate-500">{translateBrokerReconciliationCopy('Replay and canonical values are shown only as read-only evidence.')}</p>
        {lotParity.discrepancies.length > 0 && (
          <div class="space-y-1">
            <h4 class="font-semibold text-amber-200">{translateBrokerReconciliationCopy('Differences')}</h4>
            <ul class="list-disc space-y-2 pl-4 text-amber-100">
              {lotParity.discrepancies.slice(0, 5).map((finding, index) => (
                <li key={finding.field + '-' + finding.identity + '-' + index}>
                  <div class="flex flex-wrap gap-x-2 gap-y-1">
                    <strong>{translateBrokerReconciliationCopy(getPortfolioLotParityDiscrepancyLabel(finding.field))}</strong>
                    <span class="font-mono text-slate-400">{translateBrokerReconciliationCopy('Identity')}: {finding.identity}</span>
                  </div>
                  <div class="font-mono text-xs text-slate-400">
                    {translateBrokerReconciliationCopy('Replay')}: {typeof finding.replayed === 'number' ? formatValue(finding.replayed) : finding.replayed}
                    {' · '}{translateBrokerReconciliationCopy('Canonical')}: {typeof finding.canonical === 'number' ? formatValue(finding.canonical) : finding.canonical}
                  </div>
                </li>
              ))}
            </ul>
            {lotParity.discrepancies.length > 5 && <p class="text-slate-500">{translateBrokerReconciliationCopy('Showing first 5 lot replay differences')}.</p>}
          </div>
        )}
        {lotParity.issues.length > 0 ? (
          <div class="space-y-1">
            <h4 class="font-semibold text-amber-200">{translateBrokerReconciliationCopy('Items needing review')}</h4>
            <ul class="list-disc space-y-1 pl-4 text-amber-100">
              {lotParity.issues.slice(0, 5).map((finding, index) => (
                <li key={(finding.eventId || 'lot-parity-issue') + '-' + index}>
                  <span class={finding.disposition === 'unsupported' ? 'text-rose-300' : 'text-amber-300'}>
                    {translateBrokerReconciliationCopy(finding.disposition === 'unsupported' ? 'Unsupported' : 'Incomplete')}
                  </span>
                  {' · '}{finding.eventId && <span class="font-mono text-slate-400">{finding.eventId}: </span>}
                  {translatePortfolioLotParityIssueReason(finding.reason)}
                </li>
              ))}
            </ul>
            {lotParity.issues.length > 5 && <p class="text-slate-500">{translateBrokerReconciliationCopy('Showing first 5 lot replay issues')}.</p>}
          </div>
        ) : lotParity.discrepancies.length === 0 ? (
          <p class="text-emerald-300">{translateBrokerReconciliationCopy('No lot or closed-trade replay differences were detected for the supplied history.')}</p>
        ) : null}
      </section>
      {report.legacyClosedSaleCount > 0 && (
        <p class="text-slate-500">
          {translateBrokerReconciliationCopy('Legacy closed sales are app summaries, not transaction-journal events.')} {translateBrokerReconciliationCopy('Legacy closed-sale summaries are matched only when the broker sell fills agree on ticker, date, total quantity and weighted price. They do not establish historical buy executions or cashflows.')}
        </p>
      )}
      {report.warnings.length > 0 && (
        <ul class="list-disc space-y-1 pl-4 text-amber-200">
          {report.warnings.map(warning => <li key={warning}>{translateBrokerReconciliationCopy(warning)}</li>)}
        </ul>
      )}
      {report.findings.length > 0 ? (
        <div class="space-y-2">
          {report.findings.slice(0, 30).map(finding => (
            <article key={finding.id} class="rounded border border-slate-800 px-2.5 py-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <strong>{translateBrokerReconciliationCopy(FINDING_LABELS[finding.type] || finding.type)} · {finding.subject}</strong>
                <span class={finding.confidence === 'confirmed' ? 'text-emerald-300' : 'text-amber-300'}>
                  {translateBrokerReconciliationCopy(finding.confidence === 'confirmed' ? 'Confirmed' : 'Provisional')}
                </span>
              </div>
              <p class="mt-1 text-slate-400">{translateBrokerReconciliationCopy(finding.explanation)}</p>
              {getBrokerReconciliationReviewSuggestion(finding.type) && (
                <p class="mt-1 text-slate-400">
                  <strong class="text-slate-300">{translateBrokerReconciliationCopy('Suggested review')}:</strong>{' '}
                  {translateBrokerReconciliationCopy(getBrokerReconciliationReviewSuggestion(finding.type) || '')}
                </p>
              )}
              {getBrokerReconciliationResolutionProposal(finding.type) && (
                <div class="mt-2 space-y-1 rounded border border-cyan-900/40 bg-cyan-950/10 px-2.5 py-2">
                  <strong class="text-cyan-200">{translateBrokerReconciliationCopy('Resolution proposal (read-only)')}</strong>
                  <p class="text-slate-300">{translateBrokerReconciliationCopy(getBrokerReconciliationResolutionProposal(finding.type) || '')}</p>
                  <p class="text-[10px] text-slate-500">{translateBrokerReconciliationCopy('Proposal only. No portfolio data is changed and no writeback is performed.')}</p>
                </div>
              )}
              {finding.missingFields && finding.missingFields.length > 0 && (
                <p class="mt-1 text-amber-300">
                  {translateBrokerReconciliationCopy('Missing execution evidence')}: {finding.missingFields.map(field => translateBrokerReconciliationCopy(field)).join(', ')}
                </p>
              )}
              {finding.brokerCurrency && finding.appCurrency && (
                <p class="mt-1 text-amber-300">
                  {translateBrokerReconciliationCopy('Broker currency')}: {finding.brokerCurrency} · {translateBrokerReconciliationCopy('App currency')}: {finding.appCurrency}
                </p>
              )}
              <div class="mt-1 flex flex-wrap gap-x-4 gap-y-1 font-mono text-slate-300">
                <span>{translateBrokerReconciliationCopy('Broker')}: {formatValue(finding.brokerValue, finding.currency)}</span>
                <span>{translateBrokerReconciliationCopy('App')}: {formatValue(finding.appValue, finding.currency)}</span>
                {finding.brokerReferences.length > 0 && <span>{translateBrokerReconciliationCopy('Broker ref')}: {finding.brokerReferences.join(', ')}</span>}
                {finding.appEventIds.length > 0 && <span>{translateBrokerReconciliationCopy('App event')}: {finding.appEventIds.join(', ')}</span>}
                {finding.brokerAt !== undefined && <span>{translateBrokerReconciliationCopy('Broker time')}: {formatTimestamp(finding.brokerAt)}</span>}
                {finding.appAt !== undefined && <span>{translateBrokerReconciliationCopy('App time')}: {formatTimestamp(finding.appAt)}</span>}
              </div>
              {renderReviewControl('activity', finding.id, finding.type, finding.subject)}
            </article>
          ))}
          {report.findings.length > 30 && <p class="text-slate-500">{translateBrokerReconciliationCopy('Showing first 30 findings')}.</p>}
        </div>
      ) : <p class={emptyMessageClass}>{translateBrokerReconciliationCopy(emptyMessage)}</p>}

      {quoteReport && (
        <Suspense fallback={null}>
          <LazyBrokerQuoteReconciliationReview
            report={quoteReport}
            translate={translateBrokerReconciliationCopy}
            formatValue={formatValue}
            formatTimestamp={formatTimestamp}
            getHeadline={getBrokerQuoteReconciliationHeadline}
            renderReviewControl={renderReviewControl}
          />
        </Suspense>
      )}
      <p class="border-t border-slate-800 pt-2 text-slate-500">{translateBrokerReconciliationCopy('Unmatched records remain provisional until transaction journal coverage is complete. Resolution and writeback are not available in this read-only review.')}</p>
      {onRecordReview && <p class="text-slate-500">{translateBrokerReconciliationCopy('Record a review note only; corrections and writeback remain unavailable.')}</p>}
    </div>
  );
}


export interface BrokerTransactionReconciliationPanelProps {
  executions: readonly BrokerExecution[];
  executionStatus: ReconciliationFeedStatus;
  cashflowStatus: ReconciliationFeedStatus;
  onRecordReview?: RecordBrokerReconciliationReview;
}

/**
 * Mounted only while the on-demand reconciliation panel is open. Keeping its
 * live portfolio subscription here prevents quote/account/journal churn from
 * re-rendering the main Trades history view when reconciliation is closed.
 */
export function BrokerTransactionReconciliationPanel({
  executions,
  executionStatus,
  cashflowStatus,
  onRecordReview
}: BrokerTransactionReconciliationPanelProps) {
  const state = usePortfolioSelector(
    selectBrokerReconciliationPortfolioState,
    areBrokerReconciliationPortfolioSelectionsEqual
  );
  const cashflows = (state.cashflows || []).map(row => ({ ...row, raw: row.raw || {} }));
  const cashHoldings = state.cashCushion?.holdings || [];
  const positions = state.positions || {};
  const appQuotes = [
    ...Object.values(positions).map(position => ({
      ticker: position.ticker,
      price: position.currentPrice,
      quoteSource: position.quoteSource,
      quoteUpdatedAt: position.quoteUpdatedAt,
      quoteDetails: position.quoteDetails
    })),
    ...cashHoldings.map(holding => ({
      ticker: holding.ticker,
      price: holding.currentPrice,
      quoteSource: holding.quoteSource,
      quoteUpdatedAt: holding.quoteUpdatedAt,
      quoteDetails: holding.quoteDetails
    }))
  ];
  const brokerQuoteSnapshot = state.brokerAccountInfo ? {
    loaded: state.brokerAccountInfo.loaded,
    positions: state.brokerAccountInfo.positions || [],
    provider: state.brokerAccountInfo.provider,
    source: state.brokerAccountInfo.source,
    quality: state.brokerAccountInfo.quality ?? state.brokerAccountInfo.snapshotQuality ?? 'unknown',
    status: state.brokerAccountInfo.status,
    observedAt: state.brokerAccountInfo.observedAt,
    receivedAt: state.brokerAccountInfo.receivedAt,
    warnings: state.brokerAccountInfo.warnings || []
  } : null;

  return (
    <BrokerTransactionReconciliation
      executions={executions}
      cashflows={cashflows}
      appEvents={state.transactionEvents || []}
      executionStatus={executionStatus}
      cashflowStatus={cashflowStatus}
      appHistoryStatus="partial"
      legacyClosedTrades={state.closedTrades || []}
      positions={positions}
      cashHoldings={cashHoldings}
      appQuotes={appQuotes}
      brokerQuoteSnapshot={brokerQuoteSnapshot}
      onRecordReview={onRecordReview}
    />
  );
}
