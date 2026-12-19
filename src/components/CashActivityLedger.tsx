import { nonAuthFieldProps, nonAuthTextFieldProps } from '../ui/nonAuthFieldProps';
import { useEffect, useMemo, useRef } from 'preact/hooks';
import { usePortfolioSelector } from '../store/portfolioStore';
import type { PortfolioState } from '../types/portfolio';
import type { CashflowCategory, PortfolioTransactionEvent } from '../types/portfolioTransaction';
import { classifyCashflow, hasKnownCashflowDirection, normalizeClassifiedCashflowAmount } from '../domain/cashflowClassification';
import {
  hasConflictingCashflowDirectionEvidence,
  hasExplicitSignedCashflowAmount,
  hasLegacyTradeCashDirectionEvidence,
  parseFreedomCashflowDate
} from '../domain/freedomCashflows';
import { getAppLanguage, translateText } from '../services/i18n';
import { getWorkspaceDisclosurePreference, saveWorkspaceDisclosurePreference } from '../services/storage';
import { formatUSD } from '../utils/formatters';
import { filterAndSummarizeCashActivityRows, type CashActivityViewSummaryRow } from '../domain/cashActivityViewSummary';
import { resolveCashActivityMovementEligibility, type CashActivityMovementExclusionReason } from '../domain/cashActivityCurrencySummary';
import {
  buildAppCashActivityEvidence,
  buildBrokerCashActivityEvidence,
  type CashActivityEvidenceField
} from '../domain/cashActivityEvidence';
import { TablePagination } from './TablePagination';
import { SearchClearButton } from './SearchClearButton';
import { TableScrollRegion } from './TableScrollRegion';
import { InfoTooltip } from './InfoTooltip';
import {
  getTablePaginationRange,
  normalizeTablePageSize,
  readTablePageSize,
  sliceTablePage,
  writeTablePageSize,
  type TablePageSize
} from '../ui/useTablePagination';
import { getDateTimeFormatter, getNumberFormatter } from '../utils/intlFormatters';

interface CashActivitySnapshot {
  cashflows: PortfolioState['cashflows'];
  transactionEvents: PortfolioState['transactionEvents'];
  cashCushion: PortfolioState['cashCushion'];
  balance: PortfolioState['balance'];
}

interface CashActivityRow extends CashActivityViewSummaryRow {
  id: string;
  dateOnly?: boolean;
  category: CashflowCategory;
  description: string;
  reportedAmount?: number | null;
  providerReference?: string;
  identityQuality?: 'provider' | 'fallback' | 'app';
  source: 'TradeNet' | 'App';
  legacyManual?: boolean;
  evidenceFields: CashActivityEvidenceField[];
}

type SearchableCashActivityRow = CashActivityRow & { searchText: string };

export type CashActivityCategoryFilter = 'all' | CashflowCategory;
export type CashActivityPeriodFilter = 'all' | '30' | '90' | 'year';
export type CashActivitySourceFilter = 'all' | 'TradeNet' | 'App';
export type CashActivityQualityFilter = 'all' | 'verified' | 'provisional' | 'unclassified';

export interface CashActivityLedgerViewState {
  search: string;
  categoryFilter: CashActivityCategoryFilter;
  periodFilter: CashActivityPeriodFilter;
  sourceFilter: CashActivitySourceFilter;
  qualityFilter: CashActivityQualityFilter;
  filtersExpanded: boolean;
  page: number;
  pageSize: TablePageSize;
}

export interface CashActivityLedgerProps {
  viewState: CashActivityLedgerViewState;
  onViewStateChange: (patch: Partial<CashActivityLedgerViewState>) => void;
}

/** Create presentation-only state in the account/session-scoped Trades owner. */
export function createInitialCashActivityLedgerViewState(): CashActivityLedgerViewState {
  return {
    search: '',
    categoryFilter: 'all',
    periodFilter: 'all',
    sourceFilter: 'all',
    qualityFilter: 'all',
    filtersExpanded: getWorkspaceDisclosurePreference(
      'cash-activity.filters',
      typeof window === 'undefined' || typeof window.matchMedia !== 'function' ||
        window.matchMedia('(min-width: 640px)').matches
    ),
    page: 1,
    pageSize: readTablePageSize('cash-activity', 10)
  };
}

const selectCashActivity = (state: PortfolioState): CashActivitySnapshot => ({
  cashflows: state.cashflows,
  transactionEvents: state.transactionEvents,
  cashCushion: state.cashCushion,
  balance: state.balance
});

function equalSnapshot(left: CashActivitySnapshot, right: CashActivitySnapshot): boolean {
  return left.cashflows === right.cashflows &&
    left.transactionEvents === right.transactionEvents &&
    left.cashCushion === right.cashCushion &&
    left.balance === right.balance;
}

function categoryFromEvent(event: PortfolioTransactionEvent): CashflowCategory {
  if (event.cashflowCategory) return event.cashflowCategory;
  switch (event.type) {
    case 'cash.deposit': return 'deposit';
    case 'cash.withdrawal': return 'withdrawal';
    case 'dividend': return 'dividend';
    case 'interest.income': return 'interest_income';
    case 'margin.interest': return 'margin_interest';
    case 'fee': return 'fee';
    case 'cash.transfer': return 'transfer';
    case 'cash.adjustment':
    case 'margin.adjustment': return 'adjustment';
    case 'corporate-action': return 'corporate_action';
    default: return 'unclassified';
  }
}

function categoryLabel(category: CashflowCategory): string {
  const labels: Record<CashflowCategory, string> = {
    deposit: 'Deposit',
    withdrawal: 'Withdrawal',
    dividend: 'Dividend',
    interest_income: 'Interest income',
    commission: 'Commission',
    fee: 'Fee',
    tax: 'Tax',
    margin_interest: 'Margin interest',
    trade: 'Trade settlement',
    order_reservation: 'Order reservation',
    transfer: 'Transfer',
    adjustment: 'Adjustment',
    correction: 'Correction',
    corporate_action: 'Corporate action',
    unclassified: 'Unclassified'
  };
  return translateText(labels[category], getAppLanguage());
}

function formatMoney(amount: number | null, currency?: string): string {
  if (amount === null || !Number.isFinite(amount)) return '—';
  if (currency === 'USD') return formatUSD(Math.abs(amount));
  const locale = getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US';
  if (!currency || !/^[A-Z]{3}$/.test(currency)) {
    return getNumberFormatter(locale, { maximumFractionDigits: 2 }).format(Math.abs(amount));
  }
  return getNumberFormatter(locale, { style: 'currency', currency, maximumFractionDigits: 2 }).format(Math.abs(amount));
}

function formatDate(timestamp: number | null, dateOnly = false): string {
  if (timestamp === null) return '—';
  const locale = getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US';
  const options: Intl.DateTimeFormatOptions = dateOnly
    ? { dateStyle: 'short', timeZone: 'UTC' }
    : { dateStyle: 'short', timeStyle: 'short' };
  return getDateTimeFormatter(locale, options).format(timestamp);
}

function signedAmountText(amount: number | null | undefined, currency?: string): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—';
  const prefix = amount > 0 ? '+' : amount < 0 ? '−' : '';
  return prefix + formatMoney(amount, currency);
}

function cashImpact(row: CashActivityRow): number | null {
  return row.debtOnly
    ? (row.signedDebt === null || row.signedDebt === undefined ? null : -row.signedDebt)
    : row.signedCash;
}

function qualityLabel(row: CashActivityRow): string {
  if (row.legacyManual) return 'Historical manual entry · unverified';
  if (row.quality === 'verified') return 'Provider ID / app record';
  if (row.quality === 'provisional') {
    if (row.identityQuality === 'fallback') return 'Provisional source identity';
    if (!row.currency) return 'Missing currency · provisional';
    if (row.timestamp === null) return 'Missing date · provisional';
    if (row.signedCash === null || (!hasKnownCashflowDirection(row.category) && row.category !== 'order_reservation'))
      return 'Cash impact unavailable · provisional';
    return 'Provisional record';
  }
  return row.identityQuality === 'provider'
    ? 'Unclassified · provider ID'
    : 'Unclassified · provisional ID';
}


function exclusionReasonLabel(reason: CashActivityMovementExclusionReason, row: CashActivityRow): string {
  switch (reason) {
    case 'not-verified': return qualityLabel(row);
    case 'debt-only': return 'Debt only';
    case 'currency-unavailable': return 'Missing currency · provisional';
    case 'amount-unavailable': return 'missing amounts';
    case 'date-unavailable': return 'Missing date · provisional';
    case 'cash-direction-unavailable': return 'Cash impact unavailable · provisional';
  }
}

function summaryTreatment(row: CashActivityRow, eligibility: ReturnType<typeof resolveCashActivityMovementEligibility>): string {
  if (row.category === 'order_reservation') return 'Reservation only · no settled cash impact';
  if (row.debtOnly) return 'Debt only';
  if (!eligibility.eligible) return 'Excluded from verified cash totals.';
  return eligibility.currency === 'USD'
    ? 'Included in filtered USD cash summary.'
    : 'Included in native-currency subtotal; no FX conversion.';
}

function CashActivityEvidenceDisclosure({ row }: { row: CashActivityRow }) {
  const language = getAppLanguage();
  const eligibility = resolveCashActivityMovementEligibility(row);
  const treatment = summaryTreatment(row, eligibility);
  const reasons = row.debtOnly
    ? eligibility.reasons.filter(reason => reason !== 'debt-only')
    : eligibility.reasons;
  const showReasons = row.category !== 'order_reservation' && reasons.length > 0;
  return (
    <div class="mt-2 space-y-3 rounded-md border border-slate-800 bg-slate-950/70 p-3 text-[11px]">
      <div>
        <p class="font-semibold uppercase tracking-wide text-slate-400">{translateText('Summary treatment', language)}</p>
        <p class="mt-1 text-slate-200">{translateText(treatment, language)}</p>
        {showReasons && (
          <ul class="mt-1 list-disc space-y-1 pl-4 text-slate-400">
            {reasons.map(reason => (
              <li key={reason}>{translateText(exclusionReasonLabel(reason, row), language)}</li>
            ))}
          </ul>
        )}
      </div>
      <div>
        <p class="font-semibold uppercase tracking-wide text-slate-400">{translateText('Source / quality', language)}</p>
        {row.evidenceFields.length > 0 ? (
          <dl class="mt-2 grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
            {row.evidenceFields.map((field, index) => (
              <div key={field.label + ':' + index} class="min-w-0">
                <dt class="text-[10px] text-slate-500">
                  {field.kind === 'raw'
                    ? <code>{field.label}</code>
                    : translateText(field.label, language)}
                </dt>
                <dd class="mt-0.5 break-all font-mono text-slate-200">{field.value}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p class="mt-1 text-slate-500">{translateText('No source fields retained.', language)}</p>
        )}
      </div>
      <p class="text-[10px] leading-relaxed text-slate-500">
        {translateText('Only selected source fields are shown; full provider payload and actor IDs are hidden.', language)}
      </p>
    </div>
  );
}

function buildLedgerRows(snapshot: CashActivitySnapshot): SearchableCashActivityRow[] {
  const rows: CashActivityRow[] = [];
  for (const row of snapshot.cashflows || []) {
    const raw = row.raw || {};
    const classification = classifyCashflow({
      type: row.type,
      description: row.description,
      typeCode: raw.type_code,
      typeCodeName: raw.type_code_name,
      raw
    });
    const amount = typeof row.amount === 'number' && Number.isFinite(row.amount) ? row.amount : null;
    const description = [row.type, row.description].filter(Boolean).join(' — ');
    const classificationText = [row.type, row.description, raw.type_code, raw.type_code_name]
      .filter(Boolean).join(' ');
    const rowCurrency = typeof row.currency === 'string' && /^[A-Z]{3}$/i.test(row.currency.trim())
      ? row.currency.trim().toUpperCase()
      : undefined;
    const parsedDate = parseFreedomCashflowDate(row.date);
    const rowTimestamp = parsedDate?.timestamp ?? null;
    const hasExplicitSignedCashAmount = hasExplicitSignedCashflowAmount(raw);
    const fallbackIdentity = row.identityQuality === 'fallback' || /^freedom-\d{4}-\d{2}-\d{2}\|/i.test(row.id);
    const providerReference = !fallbackIdentity && row.id.startsWith('freedom-')
      ? row.id.slice('freedom-'.length)
      : undefined;
    // A freedom-* prefix is not enough to prove provider identity. Older
    // unmarked rows are checked against the exact trade reference by the helper.
    const identityQuality = fallbackIdentity
      ? 'fallback'
      : row.identityQuality === 'provider' ? 'provider' : undefined;
    const evidenceFields = buildBrokerCashActivityEvidence({
      providerReference: identityQuality === 'provider' ? providerReference : undefined,
      identityQuality,
      raw
    });
    const hasLegacyTradeSignedCashEvidence = classification.category === 'trade' &&
       !hasExplicitSignedCashAmount &&
      hasLegacyTradeCashDirectionEvidence({
        type: row.type,
        description: row.description,
        amount,
        currency: rowCurrency,
        identityQuality,
        id: row.id,
        raw
      });
    const cashDirectionUnverified = hasConflictingCashflowDirectionEvidence(raw) ||
      ((classification.category === 'trade' || classification.category === 'transfer') &&
        !hasExplicitSignedCashAmount && !hasLegacyTradeSignedCashEvidence);
    const signedCash = amount === null || !classification.classified ||
      !hasKnownCashflowDirection(classification.category) || cashDirectionUnverified
      ? null
      : hasExplicitSignedCashAmount || hasLegacyTradeSignedCashEvidence
        ? amount
        : normalizeClassifiedCashflowAmount(classification.category, amount, classificationText);
    rows.push({
      id: 'broker:' + row.id,
      timestamp: rowTimestamp,
      dateOnly: parsedDate?.dateOnly ?? false,
      category: classification.category,
      description: description || translateText('Broker cashflow', getAppLanguage()),
      amount: amount === null ? null : Math.abs(signedCash ?? amount),
      reportedAmount: amount,
      providerReference,
      identityQuality,
      currency: rowCurrency,
      evidenceFields,
      signedCash,
      source: 'TradeNet',
      quality: !classification.classified
        ? 'unclassified'
        : (!hasKnownCashflowDirection(classification.category) && classification.category !== 'order_reservation') ||
            fallbackIdentity || !rowCurrency || rowTimestamp === null || cashDirectionUnverified
          ? 'provisional'
          : 'verified'
    });
  }

  const displayableTypes = new Set<PortfolioTransactionEvent['type']>([
    'cash.deposit', 'cash.withdrawal', 'cash.transfer', 'cash.adjustment', 'margin.adjustment',
    'dividend', 'interest.income', 'fee', 'margin.interest', 'corporate-action'
  ]);
  for (const event of snapshot.transactionEvents || []) {
    if (!event || event.actor.type === 'broker' || !displayableTypes.has(event.type)) continue;
    const category = categoryFromEvent(event);
    const amountValue = event.grossAmount ?? event.financingCost ?? event.externalCashFlowAmount;
    const amount = typeof amountValue === 'number' && Number.isFinite(amountValue)
      ? Math.abs(amountValue)
      : null;
    const signedCash = typeof event.cashDelta === 'number' && Number.isFinite(event.cashDelta)
      ? event.cashDelta
      : event.type === 'margin.interest' ? 0 : null;
    const signedDebt = typeof event.marginDebtDelta === 'number' && Number.isFinite(event.marginDebtDelta)
      ? event.marginDebtDelta
      : event.type === 'margin.interest' && amount !== null ? amount : null;
    const eventCurrency = typeof event.currency === 'string' && /^[A-Z]{3}$/i.test(event.currency.trim())
      ? event.currency.trim().toUpperCase()
      : undefined;
    const evidenceFields = buildAppCashActivityEvidence({
      id: event.id,
      source: event.source,
      actorType: event.actor?.type,
      externalReferenceId: event.externalReferenceId,
      externalOrderReferenceId: event.externalOrderReferenceId,
      relatedEventId: event.relatedEventId
    });
    rows.push({
      id: 'app:' + event.id,
      timestamp: event.effectiveAt,
      category,
      description: event.note || categoryLabel(category),
      amount,
      currency: eventCurrency,
      signedCash,
      signedDebt,
      source: 'App',
      identityQuality: 'app',
      evidenceFields,
      legacyManual: event.source === 'manual-cash-activity' ||
        event.source === 'manual-cash-adjustment' ||
        event.source === 'manual-margin-adjustment',
      quality: event.source === 'manual-cash-activity' ||
        event.source === 'manual-cash-adjustment' ||
        event.source === 'manual-margin-adjustment' || !eventCurrency
        ? 'provisional'
        : 'verified',
      debtOnly: (event.type === 'margin.interest' && signedCash === 0) || event.type === 'margin.adjustment'
    });
  }

  return rows.sort((left, right) =>
    (right.timestamp ?? Number.NEGATIVE_INFINITY) - (left.timestamp ?? Number.NEGATIVE_INFINITY) ||
    left.id.localeCompare(right.id)
  ).map((row) => ({
    ...row,
    searchText: [
      row.id, row.description, categoryLabel(row.category), row.currency || '',
      row.source, row.quality, row.providerReference || '',
      ...row.evidenceFields.flatMap(field => [field.label, field.value]),
      row.legacyManual ? 'historical manual entry' : ''
    ].join(' ').toLowerCase()
  }));
}

export function CashActivityLedger({ viewState, onViewStateChange }: CashActivityLedgerProps) {
  const snapshot = usePortfolioSelector(selectCashActivity, equalSnapshot);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const language = getAppLanguage();
  const {
    search,
    categoryFilter,
    periodFilter,
    sourceFilter,
    qualityFilter,
    filtersExpanded,
    page,
    pageSize
  } = viewState;
  const rows = useMemo(() => buildLedgerRows(snapshot), [
    snapshot.cashflows, snapshot.transactionEvents, language
  ]);

  const filteredView = useMemo(() => {
    const now = Date.now();
    const startAt = periodFilter === '30'
      ? now - 30 * 86_400_000
      : periodFilter === '90'
        ? now - 90 * 86_400_000
        : periodFilter === 'year'
          ? new Date(new Date().getFullYear(), 0, 1).getTime()
          : null;
    const periodStartDate = startAt === null ? null : new Date(startAt);
    const query = search.trim().toLowerCase();

    return filterAndSummarizeCashActivityRows(rows, (row) => {
      if (categoryFilter !== 'all' && row.category !== categoryFilter) return false;
      if (sourceFilter !== 'all' && row.source !== sourceFilter) return false;
      if (qualityFilter !== 'all' && row.quality !== qualityFilter) return false;
      if (startAt !== null) {
        if (row.timestamp === null) return false;
        const rowPeriodStart = row.dateOnly && periodStartDate
          ? Date.UTC(periodStartDate.getFullYear(), periodStartDate.getMonth(), periodStartDate.getDate())
          : startAt;
        if (row.timestamp < rowPeriodStart) return false;
      }
      return !query || row.searchText.includes(query);
    });
  }, [rows, search, categoryFilter, periodFilter, sourceFilter, qualityFilter]);
  const { filteredRows, summary } = filteredView;
  const paginationRange = getTablePaginationRange(filteredRows.length, page, pageSize);
  useEffect(() => {
    if (page !== paginationRange.page) onViewStateChange({ page: paginationRange.page });
  }, [page, paginationRange.page, onViewStateChange]);
  const visibleRows = sliceTablePage(filteredRows, paginationRange.page, pageSize);

  const activeFilters: Array<{ key: string; label: string; remove: () => void }> = [];
  if (search.trim()) {
    activeFilters.push({
      key: 'search',
      label: translateText('Search', language) + ': ' + search.trim(),
      remove: () => onViewStateChange({ search: '', page: 1 })
    });
  }
  if (categoryFilter !== 'all') {
    activeFilters.push({
      key: 'category',
      label: categoryLabel(categoryFilter),
      remove: () => onViewStateChange({ categoryFilter: 'all', page: 1 })
    });
  }
  if (periodFilter !== 'all') {
    const periodLabel = periodFilter === '30'
      ? 'Last 30 days'
      : periodFilter === '90' ? 'Last 90 days' : 'This year';
    activeFilters.push({
      key: 'period',
      label: translateText(periodLabel, language),
      remove: () => onViewStateChange({ periodFilter: 'all', page: 1 })
    });
  }
  if (sourceFilter !== 'all') {
    activeFilters.push({
      key: 'source',
      label: translateText(sourceFilter, language),
      remove: () => onViewStateChange({ sourceFilter: 'all', page: 1 })
    });
  }
  if (qualityFilter !== 'all') {
    const qualityLabel = qualityFilter === 'verified'
      ? 'Verified'
      : qualityFilter === 'provisional' ? 'Provisional' : 'Unclassified';
    activeFilters.push({
      key: 'quality',
      label: translateText(qualityLabel, language),
      remove: () => onViewStateChange({ qualityFilter: 'all', page: 1 })
    });
  }
  const hasActiveFilters = activeFilters.length > 0;
  const clearFilters = () => onViewStateChange({
    search: '',
    categoryFilter: 'all',
    periodFilter: 'all',
    sourceFilter: 'all',
    qualityFilter: 'all',
    page: 1
  });
  const changePageSize = (value: number) => {
    const nextPageSize = normalizeTablePageSize(value);
    writeTablePageSize('cash-activity', nextPageSize);
    onViewStateChange({ pageSize: nextPageSize, page: 1 });
  };

  const {
    usdMovementCount,
    usdInflows: knownInflows,
    usdOutflows: knownOutflows,
    verifiedCurrencySummaries: allVerifiedCurrencySummaries,
    marginInterest,
    otherCurrencyCount,
    excludedCount,
    unclassifiedCount,
    provisionalCount,
    missingAmountCount,
    missingDateCount,
    missingCurrencyCount,
    orderReservationCount
  } = summary;
  const verifiedCurrencySummaries = allVerifiedCurrencySummaries.filter(summary => summary.currency !== 'USD');
  const hasVerifiedUsdCashActivity = usdMovementCount > 0;
  const netUsdMovement = knownInflows - knownOutflows;
  const netMovementTone = netUsdMovement > 0
    ? 'text-emerald-300'
    : netUsdMovement < 0 ? 'text-rose-300' : 'text-slate-100';
  const netMovementSign = netUsdMovement > 0 ? '+' : netUsdMovement < 0 ? '−' : '';
  const currentCash = typeof snapshot.cashCushion?.freeCash === 'number' &&
    Number.isFinite(snapshot.cashCushion.freeCash) ? snapshot.cashCushion.freeCash : null;
  const currentDebt = typeof snapshot.balance === 'number' && Number.isFinite(snapshot.balance)
    ? Math.max(0, -snapshot.balance) : null;

  const currencyAmount = (value: number | null, sign = '') =>
    value === null ? '—' : sign + formatMoney(value, 'USD');
  const historyAmount = (value: number, sign = '') =>
    hasVerifiedUsdCashActivity ? currencyAmount(value, sign) : '—';

  return (
    <section id="cashActivityPanel" class="space-y-4" aria-label={translateText('Cash Activity ledger', getAppLanguage())}>
      <div class="grid grid-cols-2 gap-2 md:grid-cols-3">
        <div class="rounded-lg border border-slate-800 bg-slate-950/50 p-3">
          <p class="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{translateText('Current available USD cash', getAppLanguage())}</p>
          <p class="mt-1 font-mono text-lg font-bold tabular-nums text-slate-100">{currencyAmount(currentCash)}</p>
        </div>
        <div class="rounded-lg border border-slate-800 bg-slate-950/50 p-3">
          <p class="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{translateText('Current margin debt', getAppLanguage())}</p>
          <p class="mt-1 font-mono text-lg font-bold tabular-nums text-slate-100">{currencyAmount(currentDebt)}</p>
        </div>
        <div class="col-span-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3 md:col-span-1">
          <div class="flex items-center gap-1">
            <p class="text-[10px] font-semibold uppercase tracking-wide text-slate-500">{translateText('Net cash result · USD', getAppLanguage())}</p>
            <InfoTooltip label={translateText('Net cash result · USD', getAppLanguage())}>{translateText('Verified inflows less outflows across the current filters · not realized trading P&L', getAppLanguage())}</InfoTooltip>
          </div>
          <p class={'mt-1 font-mono text-xl font-bold tabular-nums ' + netMovementTone}>{historyAmount(netUsdMovement, netMovementSign)}</p>
          <p class="mt-1 text-[10px] leading-relaxed text-slate-500">{translateText('Historical movement across all matching rows, not a full-account lifetime total.', getAppLanguage())}</p>
        </div>
      </div>
      <p class="text-[10px] leading-relaxed text-slate-500">
        {translateText('Current cash and margin debt are account-state snapshots; history filters do not change them.', getAppLanguage())}
      </p>

      {verifiedCurrencySummaries.length > 0 && (
        <section
          class="rounded-lg border border-slate-800 bg-slate-950/40 p-3"
          aria-label={translateText('Verified movements in other currencies', getAppLanguage())}
        >
          <div>
            <h3 class="text-[10px] font-semibold uppercase tracking-wide text-slate-300">
              {translateText('Verified movements in other currencies', getAppLanguage())}
            </h3>
            <p class="mt-1 text-[10px] text-slate-500">
              {translateText('Amounts remain in native currency; no FX conversion or cross-currency netting is applied.', getAppLanguage())}
            </p>
          </div>
          <div class="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {verifiedCurrencySummaries.map(summary => {
              const netTone = summary.netMovement > 0
                ? 'text-emerald-300'
                : summary.netMovement < 0 ? 'text-rose-300' : 'text-slate-100';
              return (
                <article key={summary.currency} class="rounded-md border border-slate-800 bg-slate-950/60 p-3">
                  <div class="flex items-baseline justify-between gap-2">
                    <h4 class="text-xs font-semibold text-slate-200">{summary.currency}</h4>
                    <span class="text-[10px] text-slate-500">
                      {summary.count} {translateText('verified movements', getAppLanguage())}
                    </span>
                  </div>
                  <div class="mt-2 grid grid-cols-3 gap-2 text-[10px]">
                    <div class="min-w-0">
                      <p class="text-slate-500">{translateText('Inflows', getAppLanguage())}</p>
                      <p class="mt-1 break-words font-mono tabular-nums text-slate-200">{formatMoney(summary.inflows, summary.currency)}</p>
                    </div>
                    <div class="min-w-0">
                      <p class="text-slate-500">{translateText('Outflows', getAppLanguage())}</p>
                      <p class="mt-1 break-words font-mono tabular-nums text-slate-200">{formatMoney(summary.outflows, summary.currency)}</p>
                    </div>
                    <div class="min-w-0">
                      <p class="text-slate-500">{translateText('Net movement', getAppLanguage())}</p>
                      <p class={'mt-1 break-words font-mono font-semibold tabular-nums ' + netTone}>
                        {signedAmountText(summary.netMovement, summary.currency)}
                      </p>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] text-slate-500">
        <span>{usdMovementCount} {translateText('verified USD cash movements included in totals.', getAppLanguage())}</span>
        {excludedCount > 0 && (
          <span role="status" class="text-amber-300">
            {excludedCount} {translateText('records are excluded from verified USD totals because their classification, amount, currency, date or source identity is incomplete or unverified, or because they are not settled cash movements.', getAppLanguage())}
          </span>
        )}
        {(unclassifiedCount > 0 || provisionalCount > 0 || missingAmountCount > 0 || missingDateCount > 0 || missingCurrencyCount > 0 || orderReservationCount > 0) && (
          <div class="flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-amber-200">
            <span>{translateText('Data quality details:', getAppLanguage())}</span>
            {unclassifiedCount > 0 && <span>{unclassifiedCount} {translateText('unclassified operations', getAppLanguage())}</span>}
            {provisionalCount > 0 && <span>{provisionalCount} {translateText('provisional records', getAppLanguage())}</span>}
            {missingAmountCount > 0 && <span>{missingAmountCount} {translateText('missing amounts', getAppLanguage())}</span>}
            {missingDateCount > 0 && <span>{missingDateCount} {translateText('missing dates', getAppLanguage())}</span>}
            {missingCurrencyCount > 0 && <span>{missingCurrencyCount} {translateText('missing currencies', getAppLanguage())}</span>}
            {orderReservationCount > 0 && <span>{orderReservationCount} {translateText('order reservations / releases', getAppLanguage())}</span>}
            <span>{translateText('Data-quality reason counts may overlap.', getAppLanguage())}</span>
          </div>
        )}
        {otherCurrencyCount > 0 && (
          <span>{otherCurrencyCount} {translateText('non-USD records are excluded from USD totals.', getAppLanguage())}</span>
        )}
        {Math.abs(marginInterest) > 0 && (
          <span>{translateText('Margin interest recorded separately', getAppLanguage())}: {currencyAmount(marginInterest, marginInterest > 0 ? '+' : marginInterest < 0 ? '−' : '')}</span>
        )}
      </div>

      <div class="rounded-lg border border-slate-800 bg-slate-950/40 p-3">
        <details
          class="history-filter-disclosure"
          open={filtersExpanded}
          onToggle={(event) => {
            const open = (event.currentTarget as HTMLDetailsElement).open;
            saveWorkspaceDisclosurePreference('cash-activity.filters', open);
            onViewStateChange({ filtersExpanded: open });
          }}
        >
          <summary class="history-filter-disclosure__summary">
            <span>{translateText('Filters', getAppLanguage())}</span>
            <span>{activeFilters.length
              ? translateText('{count} active filters', language).replace('{count}', String(activeFilters.length))
              : translateText('No active filters', language)}</span>
          </summary>
          <div class="history-filter-disclosure__content">
            <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
              <div class="flex min-w-0 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                <label htmlFor="cashActivitySearch">{translateText('Search activity', getAppLanguage())}</label>
                <div class="relative">
                 <input
                   id="cashActivitySearch"
                   ref={searchInputRef}
                   value={search}
                   onInput={event => onViewStateChange({ search: (event.currentTarget as HTMLInputElement).value, page: 1 })}
                   placeholder={translateText('Search description, source, ID or type', getAppLanguage())}
                   class="min-h-10 rounded border border-slate-700 bg-slate-950 px-2.5 pr-9 text-xs font-normal normal-case tracking-normal text-slate-100"  {...nonAuthTextFieldProps}/>
                 <SearchClearButton
                   value={search}
                   inputRef={searchInputRef}
                   onClear={() => onViewStateChange({ search: '', page: 1 })}
                 />
               </div>
              </div>
              <label class="flex min-w-0 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                {translateText('Category', getAppLanguage())}
                <select value={categoryFilter} onChange={event => onViewStateChange({ categoryFilter: (event.currentTarget as HTMLSelectElement).value as CashActivityCategoryFilter, page: 1 })}
                  class="min-h-10 rounded border border-slate-700 bg-slate-950 px-2.5 text-xs font-normal normal-case tracking-normal text-slate-100" {...nonAuthFieldProps}>
                  <option value="all">{translateText('All categories', getAppLanguage())}</option>
                  {Array.from(new Set(rows.map(row => row.category))).sort().map(category =>
                    <option value={category}>{categoryLabel(category)}</option>
                  )}
                </select>
              </label>
              <label class="flex min-w-0 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                {translateText('Period', getAppLanguage())}
                <select value={periodFilter} onChange={event => onViewStateChange({ periodFilter: (event.currentTarget as HTMLSelectElement).value as CashActivityPeriodFilter, page: 1 })}
                  class="min-h-10 rounded border border-slate-700 bg-slate-950 px-2.5 text-xs font-normal normal-case tracking-normal text-slate-100" {...nonAuthFieldProps}>
                  <option value="all">{translateText('All time', getAppLanguage())}</option>
                  <option value="30">{translateText('Last 30 days', getAppLanguage())}</option>
                  <option value="90">{translateText('Last 90 days', getAppLanguage())}</option>
                  <option value="year">{translateText('This year', getAppLanguage())}</option>
                </select>
              </label>
              <label class="flex min-w-0 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                {translateText('Source', getAppLanguage())}
                <select value={sourceFilter} onChange={event => onViewStateChange({ sourceFilter: (event.currentTarget as HTMLSelectElement).value as CashActivitySourceFilter, page: 1 })}
                  class="min-h-10 rounded border border-slate-700 bg-slate-950 px-2.5 text-xs font-normal normal-case tracking-normal text-slate-100" {...nonAuthFieldProps}>
                  <option value="all">{translateText('All sources', getAppLanguage())}</option>
                  <option value="TradeNet">TradeNet</option>
                  <option value="App">App</option>
                </select>
              </label>
              <label class="flex min-w-0 flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                {translateText('Data quality', getAppLanguage())}
                <select value={qualityFilter} onChange={event => onViewStateChange({ qualityFilter: (event.currentTarget as HTMLSelectElement).value as CashActivityQualityFilter, page: 1 })}
                  class="min-h-10 rounded border border-slate-700 bg-slate-950 px-2.5 text-xs font-normal normal-case tracking-normal text-slate-100" {...nonAuthFieldProps}>
                  <option value="all">{translateText('All qualities', getAppLanguage())}</option>
                  <option value="verified">{translateText('Verified', getAppLanguage())}</option>
                  <option value="provisional">{translateText('Provisional', getAppLanguage())}</option>
                  <option value="unclassified">{translateText('Unclassified', getAppLanguage())}</option>
                </select>
              </label>
            </div>

          </div>
        </details>
        {activeFilters.length > 0 && (
          <div class="history-filter-chip-list" aria-label={translateText('Active filters', language)}>
            {activeFilters.map(filter => (
              <button
                key={filter.key}
                type="button"
                class="history-filter-chip cursor-pointer transition hover:border-cyan-500/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-300"
                aria-label={translateText('Remove filter', language) + ': ' + filter.label}
                onClick={filter.remove}
              >
                <span>{filter.label}</span>
                <span class="ml-1 shrink-0" aria-hidden="true">×</span>
              </button>
            ))}
            <button
              type="button"
              onClick={clearFilters}
              class="min-h-8 rounded border border-slate-700 px-3 text-[10px] font-semibold text-slate-300 transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300"
            >
              {translateText('Clear all', language)}
            </button>
          </div>
        )}

            <div role="status" aria-live="polite" aria-label={translateText('Filtered cash activity summary', getAppLanguage())}
              class="sticky top-0 z-20 -mx-3 border-y border-slate-800 bg-slate-950/95 px-3 py-2.5 shadow-sm backdrop-blur-sm">
              <div class="flex flex-wrap items-start justify-between gap-2">
                <div class="min-w-0">
                  <div class="flex items-center gap-1">
                    <p class="text-[10px] font-semibold uppercase tracking-wide text-slate-400">{filteredRows.length} {translateText('records match filters', getAppLanguage())} · {rows.length} {translateText('total records', getAppLanguage())}</p>
                    <InfoTooltip label={translateText('records match filters', getAppLanguage())}>{translateText('Verified totals across all filtered rows; not only the current page.', getAppLanguage())}</InfoTooltip>
                  </div>
                </div>
                <div class="flex min-w-0 flex-1 flex-wrap justify-end gap-2">
                  <div class="min-w-[13rem] rounded border border-slate-800 bg-slate-900/70 px-2 py-1.5">
                    <p class="text-[10px] font-semibold text-slate-300">USD</p>
                    <div class="mt-1 grid grid-cols-3 gap-2 text-[10px]">
                      <div class="min-w-0"><p class="text-slate-500">{translateText('Inflows', getAppLanguage())}</p><p class="mt-0.5 break-words font-mono tabular-nums text-slate-200">{hasVerifiedUsdCashActivity ? currencyAmount(knownInflows) : '—'}</p></div>
                      <div class="min-w-0"><p class="text-slate-500">{translateText('Outflows', getAppLanguage())}</p><p class="mt-0.5 break-words font-mono tabular-nums text-slate-200">{hasVerifiedUsdCashActivity ? currencyAmount(knownOutflows) : '—'}</p></div>
                      <div class="min-w-0"><p class="text-slate-500">{translateText('Net movement', getAppLanguage())}</p><p class={'mt-0.5 break-words font-mono font-semibold tabular-nums ' + netMovementTone}>{historyAmount(netUsdMovement, netMovementSign)}</p></div>
                    </div>
                  </div>
                  {verifiedCurrencySummaries.map(currencySummary => {
                    const netTone = currencySummary.netMovement > 0 ? 'text-emerald-300' : currencySummary.netMovement < 0 ? 'text-rose-300' : 'text-slate-100';
                    return (
                      <div key={currencySummary.currency} class="min-w-[13rem] rounded border border-slate-800 bg-slate-900/70 px-2 py-1.5">
                        <p class="text-[10px] font-semibold text-slate-300">{currencySummary.currency}</p>
                        <div class="mt-1 grid grid-cols-3 gap-2 text-[10px]">
                          <div class="min-w-0"><p class="text-slate-500">{translateText('Inflows', getAppLanguage())}</p><p class="mt-0.5 break-words font-mono tabular-nums text-slate-200">{formatMoney(currencySummary.inflows, currencySummary.currency)}</p></div>
                          <div class="min-w-0"><p class="text-slate-500">{translateText('Outflows', getAppLanguage())}</p><p class="mt-0.5 break-words font-mono tabular-nums text-slate-200">{formatMoney(currencySummary.outflows, currencySummary.currency)}</p></div>
                          <div class="min-w-0"><p class="text-slate-500">{translateText('Net movement', getAppLanguage())}</p><p class={'mt-0.5 break-words font-mono font-semibold tabular-nums ' + netTone}>{signedAmountText(currencySummary.netMovement, currencySummary.currency)}</p></div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
        {filteredRows.length === 0 ? (
          <div class="mt-3 rounded border border-slate-800 px-3 py-8 text-center text-xs text-slate-500">
            <p role="status">{translateText(rows.length > 0 ? 'No cash activity matches these filters.' : 'No cash activity is available yet.', language)}</p>
            {hasActiveFilters && (
              <div class="mt-2 flex flex-col items-center gap-2">
                <p>{translateText('Remove a filter or clear all filters to see more activity.', language)}</p>
                <button
                  type="button"
                  onClick={clearFilters}
                  class="min-h-9 rounded border border-slate-700 px-3 text-xs font-semibold text-slate-200 transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300"
                >
                  {translateText('Clear filters', language)}
                </button>
              </div>
            )}
          </div>
        ) : (
          <>

            <div class="mt-3 space-y-2 sm:hidden">
              {visibleRows.map(row => {
                const signedDisplay = cashImpact(row);
                const amountTone = signedDisplay === null
                  ? 'text-amber-300'
                  : signedDisplay >= 0 ? 'text-emerald-300' : 'text-rose-300';
                return (
                  <article key={row.id} class="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                    <div class="flex flex-wrap items-start justify-between gap-2">
                      <span class="text-xs text-slate-400">{formatDate(row.timestamp, row.dateOnly)}</span>
                      <span class="rounded bg-slate-800/80 px-2 py-1 text-[11px] font-semibold text-slate-200">{categoryLabel(row.category)}</span>
                    </div>
                    <p class="mt-2 break-words text-sm leading-5 text-slate-200 line-clamp-2">{row.description}</p>
                    <details class="mt-1 text-[11px] text-slate-500">
                      <summary class="cursor-pointer select-none py-1">{translateText('Show full description', getAppLanguage())}</summary>
                      <p class="break-words pb-1 text-slate-300">{row.description}</p>
                    </details>
                    <details class="mt-2 text-[11px] text-slate-400" data-testid="cash-activity-evidence-details">
                      <summary class="min-h-11 cursor-pointer select-none py-2 font-semibold text-slate-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400">
                        {translateText('Evidence details', getAppLanguage())}
                      </summary>
                      <CashActivityEvidenceDisclosure row={row} />
                    </details>
                    <div class="mt-2 grid grid-cols-2 gap-3 border-t border-slate-800 pt-2 text-xs">
                      <div class="min-w-0">
                        <p class="text-[10px] uppercase tracking-wide text-slate-500">{translateText('Source / quality', getAppLanguage())}</p>
                        <p class="mt-1 text-slate-200">{row.source}</p>
                        <p class="mt-0.5 break-words text-[10px] text-slate-500">{translateText(qualityLabel(row), getAppLanguage())}</p>
                        {row.providerReference && <p class="mt-0.5 break-all font-mono text-[10px] text-slate-500">{row.providerReference}</p>}
                      </div>
                      <div>
                        <p class="text-[10px] uppercase tracking-wide text-slate-500">{translateText('Currency', getAppLanguage())}</p>
                        <p class="mt-1 text-slate-200">{row.currency || '—'}</p>
                        {row.debtOnly && <p class="mt-0.5 text-[10px] text-slate-500">{translateText('Debt only', getAppLanguage())}</p>}
                      </div>
                      {row.reportedAmount !== undefined && (
                        <div>
                          <p class="text-[10px] uppercase tracking-wide text-slate-500">{translateText('Broker-reported amount', getAppLanguage())}</p>
                          <p class="mt-1 font-mono font-semibold tabular-nums text-slate-100">{signedAmountText(row.reportedAmount, row.currency)}</p>
                        </div>
                      )}
                      <div>
                        <p class="text-[10px] uppercase tracking-wide text-slate-500">{translateText('Cash / debt impact', getAppLanguage())}</p>
                        <p class={'mt-1 font-mono font-semibold tabular-nums ' + amountTone}>{signedAmountText(signedDisplay, row.currency)}</p>
                        {row.category === 'order_reservation' && (
                          <p class="mt-0.5 text-[10px] text-slate-500">{translateText('Reservation only · no settled cash impact', getAppLanguage())}</p>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>

            <div class="hidden sm:block">
              <TableScrollRegion
                label={translateText('Cash activity records', getAppLanguage())}
                className="mt-3"
              >
                <table class="min-w-[62rem] w-full border-collapse text-left text-xs">
                <thead class="sticky top-0 z-10 bg-slate-950/95 backdrop-blur-sm text-[10px] uppercase tracking-wide text-slate-400">
                  <tr>
                    <th scope="col" class="whitespace-nowrap px-3 py-2.5 font-semibold">{translateText('Activity date', getAppLanguage())}</th>
                    <th scope="col" class="whitespace-nowrap px-3 py-2.5 font-semibold">{translateText('Category', getAppLanguage())}</th>
                    <th scope="col" class="px-3 py-2.5 font-semibold">{translateText('Description', getAppLanguage())}</th>
                    <th scope="col" class="whitespace-nowrap px-3 py-2.5 font-semibold">{translateText('Source / quality', getAppLanguage())}</th>
                    <th scope="col" class="whitespace-nowrap px-3 py-2.5 text-right font-semibold">{translateText('Broker-reported amount', getAppLanguage())}</th>
                    <th scope="col" class="whitespace-nowrap px-3 py-2.5 text-right font-semibold">{translateText('Cash / debt impact', getAppLanguage())}</th>
                  </tr>
                </thead>
                <tbody id="cashActivityTable" class="divide-y divide-slate-800/80 bg-slate-950/40">
                  {visibleRows.map(row => {
                    const signedDisplay = cashImpact(row);
                    const isInflow = signedDisplay !== null && signedDisplay >= 0;
                    const amountTone = signedDisplay === null
                      ? 'text-amber-300'
                      : isInflow ? 'text-emerald-300' : 'text-rose-300';
                    return (
                      <tr key={row.id} class="align-top transition-colors hover:bg-slate-900/40">
                        <td class="whitespace-nowrap px-3 py-3 text-slate-400">{formatDate(row.timestamp, row.dateOnly)}</td>
                        <td class="whitespace-nowrap px-3 py-3 font-semibold text-slate-200">{categoryLabel(row.category)}</td>
                        <td class="max-w-[28rem] whitespace-normal px-3 py-3 text-slate-300">
                          <p class="break-words">{row.description}</p>
                          <details class="mt-2" data-testid="cash-activity-evidence-details">
                            <summary class="min-h-9 cursor-pointer select-none py-1 text-[11px] font-semibold text-slate-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-400">
                              {translateText('Evidence details', getAppLanguage())}
                            </summary>
                            <CashActivityEvidenceDisclosure row={row} />
                          </details>
                        </td>
                        <td class="whitespace-nowrap px-3 py-3">
                          <p class="text-slate-300">{row.source}</p>
                          <p class="mt-1 text-[10px] text-slate-500">{translateText(qualityLabel(row), getAppLanguage())}</p>
                          {row.providerReference && <p class="mt-1 break-all font-mono text-[10px] text-slate-500">{row.providerReference}</p>}
                        </td>
                        <td class="whitespace-nowrap px-3 py-3 text-right font-mono text-sm font-semibold tabular-nums text-slate-200">
                          {row.reportedAmount === undefined ? '—' : signedAmountText(row.reportedAmount, row.currency)}
                        </td>
                        <td class={'whitespace-nowrap px-3 py-3 text-right font-mono text-sm font-semibold tabular-nums ' + amountTone}>
                          {signedDisplay === null ? '—' : signedAmountText(signedDisplay, row.currency)}
                          {row.category === 'order_reservation' && (
                            <p class="mt-1 text-left text-[10px] font-sans font-normal text-slate-500">{translateText('Reservation only · no settled cash impact', getAppLanguage())}</p>
                          )}
                          {row.debtOnly && <p class="mt-1 text-left text-[10px] font-sans font-normal text-slate-500">{translateText('Debt only', getAppLanguage())}</p>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                </table>
              </TableScrollRegion>
            </div>
            <TablePagination
              tableLabel={translateText('Cash Activity ledger', getAppLanguage())}
              page={paginationRange.page}
              pageCount={paginationRange.pageCount}
              pageSize={pageSize}
              start={paginationRange.start}
              end={paginationRange.end}
              total={filteredRows.length}
              onPageChange={(nextPage) => onViewStateChange({ page: nextPage })}
              onPageSizeChange={changePageSize}
              className="mt-1"
              controlsId="cashActivityTable"
            />
          </>
        )}
      </div>
    </section>
  );
}
