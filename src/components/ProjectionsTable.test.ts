import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./ProjectionsTable.tsx', import.meta.url), 'utf8');

describe('Projection Table account balance', () => {
  it('projects the signed account balance at the position PT after selling', () => {
    expect(source).toContain('calculateProjectedAccountBalanceAfterSale');
    expect(source).toContain('getPortfolioNetSaleProceeds(');
    expect(source).toContain('calculatePostSaleBalanceFloorHorizon');
    expect(source).toContain('MAX_POST_SALE_BALANCE_FLOOR_SEARCH_DAYS');
    expect(source).toContain('getPortfolioNetSaleProceeds');
    expect(source).toContain('projectionState');
    expect(source).toContain('liquidatedTickers');
    expect(source).toContain("'balance-floor'");
    expect(source).toContain('signedBalance, freeCash, netSaleProceeds, dailyRate, daysFromToday');
    expect(source).toContain("projectedAccountBalance === null ? '—' : formatUSD(projectedAccountBalance)");
  });

  it('renders content-sized financial columns and a constrained spanning entry description', () => {
    expect(source).toContain('projection-date-cell');
    expect(source).toContain('projection-number-cell');
    expect(source).toContain('projection-entry-cell');
    expect(source).toContain('projection-entry-description');
    expect(source).toContain('tabular-nums');
    expect(source).not.toContain('marginFee');
  });
});


describe('Projection Table calculation subscriptions', () => {
  it('does not subscribe to the complete portfolio state or recalculate on quote-only changes', () => {
    expect(source).toContain('usePortfolioSelector');
    expect(source).toContain('areProjectionStoreSlicesEqual');
    expect(source).toContain('arePortfolioPositionsFinanciallyEqual');
    expect(source).not.toContain('usePortfolio()');
    expect(source).toContain('const calculationClock = useSharedUiClock(60_000);');
  });
});

describe('Projection Table cost-basis availability', () => {
  it('guards NET and fee projections when the canonical open-lot ledger is incomplete', () => {
    expect(source).toContain('getPortfolioProjectionBasisStatus(projectionState)');
    expect(source).toContain('hasCompleteProjectionBasis');
    expect(source).toContain("net === null ? '—'");
    expect(source).toContain("feesAndCommissions === null || dailyFee === null");
    expect(source).toContain('PROJECTION_BASIS_UNAVAILABLE_COPY');
    expect(source).toContain('calculateProjectedAccountBalanceAfterSale');
  });
});

describe('mobile projection table scroll readability', () => {
  it('keeps the identifying date column legible while numeric columns remain right-aligned', () => {
    expect(source).toContain('sticky left-0 z-10 border-r border-slate-800/80 bg-slate-950/95');
    expect(source).toContain('projection-date-cell shadow-md');
    expect(source).toContain('whitespace-nowrap text-[10px] text-slate-500 font-mono');
    expect(source).toContain('class="whitespace-nowrap">{dateFormatted}</span>');
    expect(source).toContain('projection-number-cell py-1 px-1 text-right tabular-nums');
  });
});
