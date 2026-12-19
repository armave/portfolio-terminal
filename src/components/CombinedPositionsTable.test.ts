import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./CombinedPositionsTable.tsx', import.meta.url), 'utf8');

describe('Combined positions table', () => {
  it('supports sorting by ticker, market value, gross P&L, return and weight', () => {
    for (const key of ['ticker', 'marketValue', 'unrealizedPnl', 'unrealizedPnlPct', 'weight']) {
      expect(source).toContain("case '" + key + "'");
      expect(source).toContain("sortButton('" + key + "'");
    }
    expect(source).toContain('aria-sort=');
  });

  it('uses domain position values and leaves incomplete inputs unavailable', () => {
    expect(source).toContain('getMarginPositionMarketSummaries(positions)');
    expect(source).toContain('row.marketPrice === null');
    expect(source).toContain('money(row.marketValue)');
    expect(source).not.toContain('marketValue || 0');
    expect(source).not.toContain('unrealizedPnl || 0');
  });

  it('offers keyboard-scrollable desktop table and labelled mobile cards', () => {
    expect(source).toContain('<TableScrollRegion');
    expect(source).toContain('className="combined-positions-table-region hidden sm:block"');
    expect(source).toContain('sticky left-0 z-10 bg-slate-950/95');
    expect(source).toContain('class="sm:hidden space-y-2"');
    expect(source).toContain('min-h-11');
    expect(source).toContain('tabular-nums');
    expect(source).toContain("details.currency?.trim().toUpperCase() !== 'USD'");
    expect(source).toContain('row.shares * details.change');
    expect(source).toContain('signedMoney(dailyPnlValue)');
    expect(source).toContain('signedMoney(row.unrealizedPnl)');
    expect(source).toContain("emitUiEvent('portfolio:set-active-view', { view: ticker })");
  });
});

describe('Combined positions mobile sorting', () => {
  it('exposes all existing sort keys through a touch-sized phone control using the same sorted rows', () => {
    expect(source).toContain('data-testid="combined-positions-mobile-sort"');
    expect(source).toContain('value={sortKey}');
    expect(source).toContain('onChange={(event) => changeMobileSort(event.currentTarget.value as SortKey)}');
    expect(source).toContain("setSortDirection(key === 'ticker' ? 'asc' : 'desc')");
    expect(source).toContain('min-h-11 w-full');
    expect(source).toContain('toggleSortDirection');
    expect(source).toContain('sortedRows.map(row => {');
    for (const key of ['ticker', 'marketValue', 'unrealizedPnl', 'unrealizedPnlPct', 'weight']) {
      expect(source).toContain('<option value="' + key + '"');
    }
  });
});
