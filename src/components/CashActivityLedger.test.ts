import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(): string {
  return readFileSync(new URL('./CashActivityLedger.tsx', import.meta.url), 'utf8');
}

function readRowsSource(): string {
  return readFileSync(new URL('../features/trades/cashActivityRows.ts', import.meta.url), 'utf8');
}

function readViewSummarySource(): string {
  return readFileSync(new URL('../domain/cashActivityViewSummary.ts', import.meta.url), 'utf8');
}

describe('Cash Activity read-only ledger', () => {
  it('uses stacked mobile cards and retains the desktop semantic table and pagination', () => {
    const source = readSource();

    expect(source).toContain('getTablePaginationRange(filteredRows.length, page, pageSize)');
    expect(source).toContain('sliceTablePage(filteredRows, paginationRange.page, pageSize)');
    expect(source).toContain('<div class="mt-3 space-y-2 sm:hidden">');
    expect(source).toContain('<article key={row.id}');
    expect(source).toContain('<details class="mt-1 text-[11px] text-slate-500">');
    expect(source).toContain('<div class="hidden sm:block">');
    expect(source).toContain('<TableScrollRegion');
    expect(source).toContain('<table class="min-w-[62rem] w-full border-collapse text-left text-xs">');
    expect(source).toContain('<thead');
    expect(source).toContain('<tbody id="cashActivityTable"');
    expect(source).toContain('visibleRows.map(row => {');
    const desktopTable = source.slice(source.indexOf('<div class="hidden sm:block">'), source.indexOf('<TablePagination'));
    expect(desktopTable).not.toContain("translateText('Currency', getAppLanguage())");
    expect(source).toContain('<tr key={row.id}');
    expect(source).toContain('<TablePagination');
  });

  it('shows an expandable evidence and summary-treatment disclosure on mobile and desktop', () => {
    const source = readSource();
    const rows = readRowsSource();
    const evidence = readFileSync(new URL('../domain/cashActivityEvidence.ts', import.meta.url), 'utf8');

    expect(source).toContain("translateText('Evidence details'");
    expect(source).toContain('<CashActivityEvidenceDisclosure row={row} />');
    expect(source).toContain("translateText('Summary treatment'");
    expect(source).toContain('row.evidenceFields.map');
    expect(rows).toContain('buildBrokerCashActivityEvidence');
    expect(rows).toContain('buildAppCashActivityEvidence');
    expect(rows).toContain('row.evidenceFields.flatMap');
    expect(evidence).toContain('typecodename');
    expect(source).toContain('resolveCashActivityMovementEligibility(row)');
    expect(source).not.toContain('JSON.stringify(row.raw)');
  });

  it('keeps Cash Activity filters collapsible on narrow screens and preserves active filter context', () => {
    const source = readSource();
    expect(source).toContain('history-filter-disclosure');
    expect(source).toContain('open={filtersExpanded}');
    expect(source).toContain("window.matchMedia('(min-width: 640px)').matches");
    expect(source).toContain('activeFilters.map(filter =>');
    expect(source).toContain("if (qualityFilter !== 'all')");
    expect(source).toContain("qualityFilter === 'verified'");
    expect(source).toContain("qualityFilter === 'provisional'");
    expect(source).toContain("translateText(qualityLabel, language)");
    expect(source).toContain("translateText('{count} active filters'");
  });

  it('renders trade settlements as signed cash legs and order holds as non-settled reservations', () => {
    const source = readSource();
    const rows = readRowsSource();
    expect(rows).toContain("trade: 'Trade settlement'");
    expect(rows).toContain("order_reservation: 'Order reservation'");
    expect(source).toContain("row.category === 'order_reservation'");
    expect(source).toContain("translateText('Reservation only · no settled cash impact'");
    expect(source).toContain("translateText('order reservations / releases'");
    expect(rows).toContain('typeCode: raw.type_code');
    expect(rows).toContain('category: classification.category');
    expect(rows).toContain('hasKnownCashflowDirection(classification.category)');
    expect(source).toContain("or because they are not settled cash movements.");
  });

  it('does not expose a manual cash posting form or store mutation', () => {
    const source = readSource();
    expect(source).not.toContain('<form');
    expect(source).not.toContain('postCashActivity');
    expect(source).not.toContain('ManualCashActivity');
    expect(source).not.toContain('Record manual cash activity');
    expect(source).not.toContain('portfolioStore.');
    expect(source).not.toContain('setFreeCash');
    expect(source).not.toContain('setCashBalance');
    expect(source).not.toContain('setMarginDebt');
  });

  it('filters by search, category, period, source and data quality, and can clear filters', () => {
    const source = readSource();
    expect(readRowsSource()).toContain('row.id, row.description');
    expect(source).toContain('sourceFilter');
    expect(source).toContain('qualityFilter');
    expect(source).toContain("translateText('All sources'");
    expect(source).toContain("translateText('All qualities'");
    expect(source).toContain('page: 1');
    expect(source).toContain('onViewStateChange({ categoryFilter:');
    expect(source).toContain('onViewStateChange({ periodFilter:');
    expect(source).toContain('onViewStateChange({ sourceFilter:');
    expect(source).toContain('onViewStateChange({ qualityFilter:');
    expect(source).toContain("translateText('Clear filters'");
  });

  it('keeps review filters and pagination in the parent Trades session owner', () => {
    const source = readSource();
    expect(source).toContain('viewState: CashActivityLedgerViewState');
    expect(source).not.toContain('useState(');
    expect(source).toContain("readTablePageSize('cash-activity', 10)");
    expect(source).toContain("writeTablePageSize('cash-activity', nextPageSize)");
    expect(source).toContain('onViewStateChange({ page: paginationRange.page })');
  });

  it('makes active filters individually removable and keeps recovery actions visible', () => {
    const source = readSource();
    expect(source).toContain("translateText('Remove filter', language)");
    expect(source).toContain("translateText('Clear all', language)");
    expect(source).toContain("translateText('Remove a filter or clear all filters to see more activity.', language)");
    expect(source).toContain('onClick={filter.remove}');
    expect(source).toContain('onClick={clearFilters}');
    expect(source).toContain('rows.length > 0 ?');
  });

  it('pins a live filtered-row and native-currency inflow/outflow/net summary above the table', () => {
    const source = readSource();
    expect(source).toContain('role="status"');
    expect(source).toContain('aria-live="polite"');
    expect(source).toContain('class="sticky top-0 z-20 -mx-3');
    expect(source).toContain("{filteredRows.length} {translateText('records match filters'");
    expect(source).toContain('allVerifiedCurrencySummaries');
    expect(source).toContain('verifiedCurrencySummaries.map(currencySummary =>');
    expect(source).toContain("translateText('Inflows'");
    expect(source).toContain("translateText('Outflows'");
    expect(source).toContain("translateText('Net movement'");
    expect(source).toContain('tabular-nums');
    expect(source).toContain("hasVerifiedUsdCashActivity ? currencyAmount(knownInflows) : '—'");
    expect(source).toContain("hasVerifiedUsdCashActivity ? currencyAmount(knownOutflows) : '—'");
    expect(source).toContain('signedAmountText(currencySummary.netMovement, currencySummary.currency)');
    const summaryIndex = source.indexOf("aria-label={translateText('Filtered cash activity summary'");
    const emptyStateIndex = source.indexOf('{filteredRows.length === 0 ? (');
    expect(summaryIndex).toBeGreaterThanOrEqual(0);
    expect(summaryIndex).toBeLessThan(emptyStateIndex);
  });

  it('keeps account balances separate from filtered, verified USD cashflow summaries', () => {
    const source = readSource();
    expect(source).toContain("translateText('Current available USD cash'");
    expect(source).toContain("translateText('Current margin debt'");
    expect(source).toContain("translateText('Net cash result · USD'");
    expect(source).toContain("translateText('Verified inflows less outflows across the current filters · not realized trading P&L'");
    expect(source).not.toContain("translateText('Filtered verified inflows · USD'");
    expect(source).not.toContain("translateText('Filtered verified outflows · USD'");
    expect(source).toContain('Math.max(0, -snapshot.balance)');
    expect(readViewSummarySource()).toContain('resolveCashActivityMovementEligibility(row)');
  });


  it('labels current account snapshots separately from filtered historical movement scope', () => {
    const source = readSource();
    expect(source).toContain("translateText('Current cash and margin debt are account-state snapshots; history filters do not change them.'");
    expect(source).toContain("translateText('Historical movement across all matching rows, not a full-account lifetime total.'");
    expect(source).toContain("translateText('Net cash result · USD'");
    expect(source).toContain("translateText('Verified inflows less outflows across the current filters · not realized trading P&L'");
  });

  it('uses the shared broker date parser and preserves date-only display precision', () => {
    const source = readSource();
    const rows = readRowsSource();
    expect(rows).toContain('parseFreedomCashflowDate(row.date)');
    expect(rows).toContain('dateOnly: parsedDate?.dateOnly ?? false');
    expect(source).toContain('formatDate(row.timestamp, row.dateOnly)');
    expect(source).toContain("timeZone: 'UTC'");
    expect(source).toContain("{ dateStyle: 'short', timeZone: 'UTC' }");
    expect(source).toContain("{ dateStyle: 'short', timeStyle: 'short' }");
    expect(source).toContain('const periodStartDate = startAt === null ? null : new Date(startAt)');
    expect(source).toContain('row.dateOnly && periodStartDate');
  });

  it('shows signed broker-reported amounts without inventing classified cash impact', () => {
    const source = readSource();
    const rows = readRowsSource();
    expect(rows).toContain('reportedAmount: amount');
    expect(rows).toContain('hasExplicitSignedCashAmount || hasLegacyTradeSignedCashEvidence');
    expect(rows).toContain(': normalizeClassifiedCashflowAmount(classification.category, amount, classificationText)');
    expect(rows).toContain('hasExplicitSignedCashflowAmount(raw)');
    expect(rows).toContain('hasLegacyTradeCashDirectionEvidence({');
    expect(rows).toContain("row.identityQuality === 'provider'");
    expect(rows.replace(/\s+/g, ' ')).toContain("const identityQuality = fallbackIdentity ? 'fallback' : row.identityQuality === 'provider' ? 'provider' : undefined;");
    expect(rows).not.toContain("Boolean(providerReference)) ? 'provider'");
    expect(rows).toContain('id: row.id');
    expect(rows).toContain('hasConflictingCashflowDirectionEvidence(raw)');
    expect(rows).toContain("classification.category === 'trade' || classification.category === 'transfer'");
    expect(rows).toContain('cashDirectionUnverified');
    expect(source).toContain('row.signedCash === null');
    expect(source).toContain("translateText('Broker-reported amount'");
    expect(readViewSummarySource()).toContain("if (row.quality === 'unclassified') unclassifiedCount += 1;");
    expect(source).toContain("row.identityQuality === 'provider'");
    expect(source).toContain("translateText('Data quality details:'");
    expect(source).toContain("translateText('unclassified operations'");
    expect(source).toContain("translateText('provisional records'");
  });

  it('explains why provisional rows are not verified without conflating missing currency with missing identity', () => {
    const source = readSource();
    expect(source).toContain("if (row.identityQuality === 'fallback') return 'Provisional source identity';");
    expect(source).toContain("if (!row.currency) return 'Missing currency · provisional';");
    expect(source).toContain("if (row.timestamp === null) return 'Missing date · provisional';");
    expect(source).toContain("return 'Provisional record';");
    expect(readViewSummarySource()).toContain("if (row.quality === 'provisional') provisionalCount += 1;");
    expect(readViewSummarySource()).toContain('resolveCashActivityMovementEligibility(row)');
  });

  it('uses eligible verified USD rows only and shows coverage before interpreting totals', () => {
    const source = readSource();
    expect(source).toContain('const netUsdMovement = knownInflows - knownOutflows');
    expect(source).toContain('{historyAmount(netUsdMovement, netMovementSign)}');
    expect(source).not.toContain('{historyAmount(knownInflows');
    expect(source).not.toContain('{historyAmount(knownOutflows');
    expect(source).toContain('hasVerifiedUsdCashActivity ? currencyAmount(value, sign) :');
    expect(readViewSummarySource()).toContain('movementEligibility.currency === \'USD\'');
    expect(source).toContain("translateText('verified USD cash movements included in totals.'");
    expect(source).toContain("translateText('records are excluded from verified USD totals");
    expect(source).toContain("translateText('order reservations / releases'");
    expect(source).toContain("translateText('Margin interest recorded separately'");
  });

  it('retains historical manual rows as provisional and excludes them from verified summaries', () => {
    const source = readSource();
    const rows = readRowsSource();
    expect(rows).toContain("event.source === 'manual-cash-activity'");
    expect(rows).toContain("quality: event.source === 'manual-cash-activity'");
    expect(source).toContain("'Historical manual entry · unverified'");
    expect(readViewSummarySource()).toContain("row.quality !== 'verified'");
    expect(rows).toContain("'margin.adjustment'");
    expect(source).toContain('signedDebt');
  });

  it('retains the distinction between cash movement and debt-only margin interest', () => {
    const source = readSource();
    expect(source).toContain('function cashImpact(row: CashActivityRow): number | null');
    expect(source).toContain('return row.debtOnly');
    expect(source).toContain(': row.signedCash;');
    expect(source).toContain("translateText('Debt only'");
    expect(source).toContain("translateText('Cash / debt impact'");
  });
  
  it('shows native-currency summaries from filtered verified movements without converting currencies', () => {
    const source = readSource();
    expect(readViewSummarySource()).toContain('accumulateVerifiedCashMovementCurrencySummary(currencyAccumulator, row)');
    expect(source).toContain("summary.currency !== 'USD'");
    expect(source).toContain("translateText('Verified movements in other currencies'");
    expect(source).toContain("translateText('Amounts remain in native currency; no FX conversion or cross-currency netting is applied.'");
    expect(source).toContain("formatMoney(summary.inflows, summary.currency)");
    expect(source).toContain("formatMoney(summary.outflows, summary.currency)");
    expect(source).toContain("signedAmountText(summary.netMovement, summary.currency)");
    expect(source).toContain("allVerifiedCurrencySummaries.filter(summary => summary.currency !== 'USD')");
    expect(source).toContain('verifiedCurrencySummaries.map(summary =>');
  });

describe('Cash Activity large-history projection optimization', () => {
  it('precomputes normalized search text with the localized row projection', () => {
    const source = readSource();
    expect(readRowsSource()).toContain('searchText: [');
    expect(readRowsSource()).toContain('categoryLabel(row.category, language)');
    expect(source).toContain('row.searchText.includes(query)');
    expect(source).toContain('buildCashActivityRows(snapshot, language)');
    expect(source).toContain('snapshot.cashflows, snapshot.transactionEvents, language');
  });

  it('filters and aggregates matching history in one pass, independently of table pagination', () => {
    const source = readSource();
    const summary = readViewSummarySource();
    expect(source).toContain('filterAndSummarizeCashActivityRows(rows, (row) =>');
    expect(source).toContain('getTablePaginationRange(filteredRows.length, page, pageSize)');
    expect(source).not.toContain('filteredRows.filter(');
    expect(summary).toContain('for (const row of rows)');
    expect(summary).toContain('if (!includeRow(row)) continue;');
    expect(summary).toContain('filteredRows.push(row);');
    expect(summary).toContain('accumulateVerifiedCashMovementCurrencySummary(currencyAccumulator, row)');
  });
});

});

describe('device-persisted Cash Activity disclosures', () => {
  it('shares the Trades filter disclosure preference and saves native details toggles', () => {
    const source = readFileSync(new URL('./CashActivityLedger.tsx', import.meta.url), 'utf8');
    expect(source).toContain("getWorkspaceDisclosurePreference(");
    expect(source).toContain("saveWorkspaceDisclosurePreference('cash-activity.filters', open)");
  });
});