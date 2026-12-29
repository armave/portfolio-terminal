import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatBuyMoreTableAmount, resultsMatch } from './BuyMoreModal';
import type { BuyMoreSavedResult } from '../features/scenarios/buyMorePreferences';

describe('Buy More blocked preview presentation', () => {
  it('does not show a previously saved comparison while the current scenario is blocked', () => {
    const source = readFileSync(new URL('./BuyMoreModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain('const displayedResult = resultError ? null : resultData ?? savedResult;');
    expect(source).toContain('const marginLimitError = typeof preview?.maxSafeShares === \'number\'');
    expect(source).toContain('translateText(\'Maximum additional shares at this price\', language)');
    expect(source).toContain('setSharesInput(String(preview.maxSafeShares!))');
    expect(source).toContain("const displayedSummary = resultError ? ''");
    expect(source).toContain('const isSavedFallback = !resultError && !resultData && Boolean(savedResult);');
    expect(source).toContain("translateText('Projected target price', language)");
    expect(source).toContain('projectionPrice: projectionPriceInput');
    expect(source).toContain('previewBuyMoreScenario(ticker, shares, purchasePrice, projectionPrice)');
    expect(source).toContain("['Net P&L', 'Fees & comm.', 'Balance', 'Net P&L', 'Fees & comm.', 'Balance']");
    expect(source).not.toContain('Remaining cash');
    expect(source).toContain('colSpan={3}');
    expect(source).not.toContain("translateText('Margin fee', language)");
  });
});


describe('Buy More broker-capacity disclosure', () => {
  it('shows the shared notice without changing scenario calculations', () => {
    const source = readFileSync(new URL('./BuyMoreModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain("import { BrokerScenarioCapacityNotice } from './BrokerScenarioCapacityNotice';");
    expect(source).toContain('<BrokerScenarioCapacityNotice />');
    expect(source).toContain('previewBuyMoreScenario(ticker, shares, purchasePrice, projectionPrice)');
  });
});

describe('Buy More table amount formatting', () => {
  it('groups positive and negative balance amounts in English', () => {
    expect(formatBuyMoreTableAmount('-$22363.64', 'en')).toBe('-$22,363.64');
    expect(formatBuyMoreTableAmount('−$74287.83', 'en')).toBe('−$74,287.83');
    expect(formatBuyMoreTableAmount('+$5895.20', 'en')).toBe('+$5,895.20');
  });

  it('uses narrow no-break spaces for Russian thousands grouping', () => {
    expect(formatBuyMoreTableAmount('-$22363.64', 'ru')).toBe('-$22\u202f363.64');
  });

  it('preserves dates, smaller values, and already grouped balances', () => {
    expect(formatBuyMoreTableAmount('2026-11-10', 'en')).toBe('2026-11-10');
    expect(formatBuyMoreTableAmount('169.77 (9.19)', 'en')).toBe('169.77 (9.19)');
    expect(formatBuyMoreTableAmount('$12345.67 {$12.34/day}', 'en')).toBe('$12,345.67 {$12.34/day}');
    expect(formatBuyMoreTableAmount('-$22,363.64', 'en')).toBe('-$22,363.64');
  });
});


describe('Buy More explanation disclosure', () => {
  it('keeps the scenario summary collapsed by default and does not persist explanatory state', () => {
    const source = readFileSync(new URL('./BuyMoreModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain('<InfoDisclosure label={translateText(\'Scenario summary\', language)}>');
    expect(source).toContain('<InfoDisclosure label={translateText(\'Estimate assumptions\', language)}>');
    expect(source).not.toContain('useDeviceDisclosure');
    expect(source).not.toContain('scenarioSummaryOpen');
  });
});

describe('mobile Buy More modal ergonomics', () => {
  it('uses safe-area viewport height and keeps every control in the scrollable dialog body', () => {
    const source = readFileSync(new URL('./BuyMoreModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain('max-h-[calc(100dvh_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom)_-_1.5rem)]');
    expect(source).toContain('min-h-0 space-y-3 overflow-y-auto overscroll-contain');
    expect(source).toContain('useDialogFocus');
    expect(source).toContain('<BrokerScenarioCapacityNotice />');
    expect(source).toContain("aria-label={translateText('Buy More Scenario', language)}");
  });
});


describe('Buy More saved-result structural equality', () => {
  const result: BuyMoreSavedResult = {
    savedAt: 1_000,
    columns: ['Metric', 'Value'],
    rows: [{ label: 'Net P&L', values: ['$10.00', '10%'], kind: 'result' }],
    note: 'Scenario note',
    summary: 'Scenario summary'
  };

  it('keeps secondary position and purchase metrics collapsed until requested', () => {
    const source = readFileSync(new URL('./BuyMoreModal.tsx', import.meta.url), 'utf8');
    expect(source.match(/<details class="buy-more-secondary-metrics">/g) ?? []).toHaveLength(2);
    expect(source).toContain("<summary>{translateText('Market quote', language)} · {translateText('Target price', language)}</summary>");
    expect(source).toContain("<summary>{translateText('Purchase value · excl fees', language)} · {translateText('Projection price', language)}</summary>");
    expect(source).not.toContain('<details class="buy-more-secondary-metrics" open>');
  });

  it('compares columns, rows, note and summary without serializing objects', () => {
    expect(resultsMatch(result, { ...result, savedAt: 2_000 })).toBe(true);
    expect(resultsMatch(result, { ...result, columns: ['Metric', 'Price'] })).toBe(false);
    expect(resultsMatch(result, { ...result, rows: [{ ...result.rows[0], values: ['$11.00', '10%'] }] })).toBe(false);
    expect(resultsMatch(result, { ...result, rows: [{ ...result.rows[0], label: 'Balance' }] })).toBe(false);
    expect(resultsMatch(result, { ...result, rows: [{ ...result.rows[0], kind: 'fee' }] })).toBe(false);
    expect(resultsMatch(result, { ...result, note: 'Updated note' })).toBe(false);
    expect(resultsMatch(result, { ...result, summary: 'Updated summary' })).toBe(false);
  });
});
