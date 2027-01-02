import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const historySource = readFileSync(new URL('./GuestTrancheHistory.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('guest History presentation', () => {
  it('uses History terminology and keeps the history table semantically labelled', () => {
    expect(historySource).toContain("translateText('History', getAppLanguage())");
    expect(historySource).toContain("translateText('Closed assignments', getAppLanguage())");
    expect(historySource).toContain("closed: 'Closed assignment'");
    expect(historySource).toContain("active: 'Active assignment'");
    expect(historySource).toContain("translateText(statusLabel, getAppLanguage())");
    expect(historySource).toContain("translateText('Open cost basis', getAppLanguage())");
    expect(historySource).toContain("translateText('Open market value', getAppLanguage())");
    expect(historySource).toContain("translateText('Date', getAppLanguage())");
    expect(historySource).toContain("translateText('Source', getAppLanguage())");
    expect(historySource).toContain("translateText('Value', getAppLanguage())");
    expect(historySource).toContain("translateText('Net P&L', getAppLanguage())");
    expect(historySource).toContain("translateText('Stock history table', getAppLanguage())");
    expect(historySource).toContain("translateText('records', getAppLanguage())");
    expect(historySource).toContain("translateText('· Some open holdings have no current quote', getAppLanguage())");
    expect(historySource).toContain("getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US'");
    expect(historySource).toContain("{translateText('Shares', getAppLanguage())}</th>");
    expect(historySource).toContain("data-label={translateText('Shares', getAppLanguage())}");
    expect(historySource).toContain("data-label={translateText('Remaining shares', getAppLanguage())}");
    expect(historySource).not.toContain('My stocks history table');
    expect(historySource).not.toContain('Assignment History');
  });

  it('offers one-tap date ranges and editable bounded custom dates', () => {
    expect(historySource).toContain('getHistoryDateRangeForPreset');
    expect(historySource).toContain("label: 'All time'");
    expect(historySource).toContain("label: '7 days'");
    expect(historySource).toContain("label: '30 days'");
    expect(historySource).toContain("label: '90 days'");
    expect(historySource).toContain("label: 'This month'");
    expect(historySource).toContain('aria-pressed={datePreset === value}');
    expect(historySource).toContain('max={toDate || undefined}');
    expect(historySource).toContain('min={fromDate || undefined}');
    expect(historySource).toContain('updateCustomDateRange');
    expect(historySource).toContain('min-h-11');
    expect(historySource).toContain('aria-pressed={datePreset === value}');
    expect(historySource).toContain('hidden sm:block space-y-2');
    expect(historySource).toContain('details class="sm:hidden');
  });

  it('renders compact labelled cards on mobile while retaining the desktop table', () => {
    expect(historySource).toContain('id="guestTrancheHistoryMobileCards"');
    expect(historySource).toContain('class="sm:hidden space-y-2"');
    expect(historySource).toContain('class="hidden sm:block"');
    expect(historySource).toContain('id="guestTrancheHistoryTableBody"');
    expect(historySource).toContain('sticky left-0 z-20 bg-slate-950/95');
    expect(historySource).toContain('sticky left-0 z-10 bg-slate-950/95');
    expect(historySource).toContain('currentOrExitPnl');
    expect(historySource).toContain("translateText('Assigned shares', getAppLanguage())");
    expect(historySource).toContain("translateText('Entry price', getAppLanguage())");
  });

  it('keeps compact desktop status segments and the full mobile status selector', () => {
    expect(historySource).toContain('aria-pressed={statusFilter === value}');
    expect(historySource).toContain("{ value: 'all', label: 'All' }");
    expect(historySource).toContain("{ value: 'active', label: 'Active' }");
    expect(historySource).toContain("{ value: 'closed', label: 'Closed' }");
    expect(historySource).toContain("label === 'Closed' && getAppLanguage() === 'ru' ? 'Closed assignments' : label");
    expect(historySource).toContain("aria-pressed={statusFilter === 'unassigned'}");
    expect(historySource).toContain("value=\"unassigned\">{translateText('Removed'");
    expect(historySource).toContain('min-h-11 rounded border');
    expect(historySource).toContain('class="sm:hidden rounded-lg border');
    expect(historySource).not.toContain('guest-history-date-preset');
  });


  it('makes ticker, lifecycle and date filters individually removable and resets pagination', () => {
    expect(historySource).toContain('const activeFilters: Array<{ key: string; label: string; remove: () => void }> = [];');
    expect(historySource).toContain("key: 'ticker'");
    expect(historySource).toContain("key: 'status'");
    expect(historySource).toContain("key: 'date'");
    expect(historySource).toContain("remove: () => { setTickerFilter(''); pagination.setPage(1); }");
    expect(historySource).toContain("remove: () => { setStatusFilter('all'); pagination.setPage(1); }");
    expect(historySource).toContain("setFromDate('');");
    expect(historySource).toContain("setToDate('');");
    expect(historySource).toContain('pagination.setPage(1);');
    expect(historySource).toContain('onClick={clearAllFilters}');
    expect(historySource).toContain("translateText('Clear all', getAppLanguage())");
    expect(historySource).toContain("translateText('Remove filter', getAppLanguage())");
  });

  it('resets pagination when preset/custom dates change and distinguishes empty source from no matches', () => {
    const preset = historySource.slice(historySource.indexOf('const applyDatePreset'), historySource.indexOf('const updateCustomDateRange'));
    const custom = historySource.slice(historySource.indexOf('const updateCustomDateRange'), historySource.indexOf('const filteredRecords'));
    expect(preset).toContain('pagination.setPage(1);');
    expect(custom).toContain('pagination.setPage(1);');
    expect(historySource).toContain('records.length === 0 ?');
    expect(historySource).toContain('filteredRecords.length === 0 ?');
    expect(historySource).toContain('onClick={clearAllFilters}');
  });

  it('explains guest assignment history and keeps active values separate from closed proceeds', () => {
    expect(historySource).toContain('Assignment history is not the same as current holdings. Active assignment values and closed sale proceeds are reported separately.');
    expect(historySource).toContain('These figures reflect the current filters. Open cost basis and market value include active assignments only; closed proceeds and net profit remain separate.');
    expect(historySource).toContain("status === 'active' ? 'Current market value' : status === 'closed' ? 'Sale proceeds' : 'Value'");
    expect(historySource).toContain("status === 'active' ? 'Unrealized P/L' : status === 'closed' ? 'Net P&L' : 'P&L unavailable'");
    expect(historySource).toContain('currentOrExitPnl');
  });

  it('keeps filter-clear recovery actions at the 44px touch-target minimum', () => {
    expect(historySource).toContain('onClick={clearAllFilters}\n            class="min-h-11 rounded border border-slate-700');
    expect(historySource).toContain('onClick={clearAllFilters} class="mt-3 min-h-11 rounded border border-slate-700');
  });

  it('uses stock-focused empty and removed states', () => {
    expect(historySource).toContain('No stock history yet.');
    expect(historySource).toContain('No stocks match these filters.');
    expect(historySource).toContain("unassigned: 'Removed'");
    expect(historySource).not.toContain('No assignment history');
    expect(historySource).not.toContain('unassigned</span>');
  });
});
