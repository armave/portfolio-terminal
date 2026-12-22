import type { PortfolioState } from '../../types/portfolio';
import type { CashflowCategory, PortfolioTransactionEvent } from '../../types/portfolioTransaction';
import {
  classifyCashflow,
  hasKnownCashflowDirection,
  normalizeClassifiedCashflowAmount
} from '../../domain/cashflowClassification';
import {
  hasConflictingCashflowDirectionEvidence,
  hasExplicitSignedCashflowAmount,
  hasLegacyTradeCashDirectionEvidence,
  parseFreedomCashflowDate
} from '../../domain/freedomCashflows';
import { getAppLanguage, translateText, type AppLanguage } from '../../services/i18n';
import type { CashActivityViewSummaryRow } from '../../domain/cashActivityViewSummary';
import {
  buildAppCashActivityEvidence,
  buildBrokerCashActivityEvidence,
  type CashActivityEvidenceField
} from '../../domain/cashActivityEvidence';

export type CashActivityRowsInput = Pick<PortfolioState, 'cashflows' | 'transactionEvents'>;

export interface CashActivityRow extends CashActivityViewSummaryRow {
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

export type SearchableCashActivityRow = CashActivityRow & { searchText: string };

const DISPLAYABLE_EVENT_TYPES = new Set<PortfolioTransactionEvent['type']>([
  'cash.deposit', 'cash.withdrawal', 'cash.transfer', 'cash.adjustment', 'margin.adjustment',
  'dividend', 'interest.income', 'fee', 'margin.interest', 'corporate-action'
]);

const CATEGORY_LABELS: Record<CashflowCategory, string> = {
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

export function categoryLabel(category: CashflowCategory, language: AppLanguage = getAppLanguage()): string {
  return translateText(CATEGORY_LABELS[category], language);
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

/**
 * Build the read-only row projection for Cash Activity.
 *
 * The caller supplies the canonical broker history / app journal snapshot and
 * language. This helper deliberately owns no subscription, persistence,
 * filtering, pagination, request lifecycle, or account/session state.
 */
export function buildCashActivityRows(
  snapshot: CashActivityRowsInput,
  language: AppLanguage = getAppLanguage()
): SearchableCashActivityRow[] {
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
      description: description || translateText('Broker cashflow', language),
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

  for (const event of snapshot.transactionEvents || []) {
    if (!event || event.actor.type === 'broker' || !DISPLAYABLE_EVENT_TYPES.has(event.type)) continue;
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
      description: event.note || categoryLabel(category, language),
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
      row.id, row.description, categoryLabel(row.category, language), row.currency || '',
      row.source, row.quality, row.providerReference || '',
      ...row.evidenceFields.flatMap(field => [field.label, field.value]),
      row.legacyManual ? 'historical manual entry' : ''
    ].join(' ').toLowerCase()
  }));
}
