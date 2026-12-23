import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getHeaderBreakevenValue, getMarginTrancheQuantity, getMarginTrancheQuantities, getUsableMarketPrice } from './SummaryMetricsGrid';

import { translateMarginText } from './marginCopy';
import {
  getHeaderRiskDetail,
  getHeaderRiskValueClass,
  type MarginRiskDisplay
} from './summaryMetricsPresentation';

function readSummaryComponentSources(): string {
  return [
    'SummaryMetricsGrid.tsx',
    'SummaryMarginRiskGaugeCard.tsx',
    'SummaryHealthColumns.tsx',
    'summaryMetricsPresentation.ts'
  ].map((file) => readFileSync(new URL('./' + file, import.meta.url), 'utf8')).join('\\n');
}


const marginMarketToolsSource = readFileSync(new URL('./MarginMarketTools.tsx', import.meta.url), 'utf8');
const quoteHeaderSource = readFileSync(new URL('./MarginQuoteHeaderMeta.tsx', import.meta.url), 'utf8');
const sectionNavigationSource = readFileSync(new URL('./MarginSectionNavigation.tsx', import.meta.url), 'utf8');
const scenarioOutlookSource = readFileSync(new URL('./MarginScenarioOutlook.tsx', import.meta.url), 'utf8');
const healthColumnsSource = readFileSync(new URL('./SummaryHealthColumns.tsx', import.meta.url), 'utf8');
const combinedHealthColumnSource = healthColumnsSource.slice(
  healthColumnsSource.indexOf('export function SummaryCombinedHealthColumns'),
  healthColumnsSource.indexOf('interface SummaryPositionHealthColumnsProps')
);
const selectedPositionHealthColumnSource = healthColumnsSource.slice(
  healthColumnsSource.indexOf('export function SummaryPositionHealthColumns')
);
const headerMetricSource = readFileSync(new URL('./PortfolioHeaderMetric.tsx', import.meta.url), 'utf8');

describe('Margin-only Russian copy localization', () => {
  it('keeps selected ticker copy localized within the lazy Margin feature', () => {
    const labels = ["Margin section navigation","Summary","Chart","Risk","Tools","Plan","Ideas","Overview","Actions","Projections","Research","Quote provenance","Margin input quality","Position basis","Allocation basis","Selected quote","Complete","Available","Position risk estimate","Allocated equity","Allocated equity ratio","Allocated cash / collateral","Allocated cash balance","Allocated margin debt","Allocated long exposure","Allocated short exposure","Allocated eligible collateral","Allocated equity unavailable","ALLOCATED POSITION RISK","View risk details","Time to balance floor","Target-sale scenario","At configured target prices, after modeled sell commission and daily margin interest.","This is a target-sale scenario horizon, not current margin risk or net-P&L breakeven.","Selected position cost basis is unavailable because its open lots are missing or do not match the recorded shares.","Position allocations require complete, quantity-matched open lots across all Margin positions.","Allocated position risk is unavailable because complete, quantity-matched cost basis is required for every open Margin position.","Allocated initial margin requirement","Allocated maintenance requirement","Allocated concentration add-on","Allocated total maintenance requirement","Allocated base maintenance buffer (before concentration add-on)","Allocated total maintenance buffer","Allocated configured stop-out cushion","Estimated allocated annual financing","Estimated allocated daily financing","Configured stop-out threshold and allocated cash are used as assumptions for this estimate; actual broker requirements may differ.","Estimated time until target-sale balance breaches the configured floor","Quote source","Provider observation","Client receipt","Source unavailable","Observation time unavailable","Receipt time unavailable"];
    for (const label of labels) {
      expect(translateMarginText(label, 'ru'), label).not.toBe(label);
    }
  });
});

describe('Margin risk confidence and scope disclosures', () => {
  it('does not collapse malformed cash or signed balance in single-ticker risk allocations', () => {
    const riskInputs = readFileSync(new URL('../domain/allocatedPositionMarginRisk.ts', import.meta.url), 'utf8');
    expect(riskInputs).toContain('if (!isValidFreeCashInput(freeCashInput)) return Number.NaN;');
    expect(riskInputs).toContain('isValidSignedAccountBalance(state.balance)');
    expect(riskInputs).not.toContain('Math.max(0, Number(state.cashCushion?.freeCash) || 0)');
    expect(riskInputs).not.toContain('Math.max(0, -(Number(state.balance) || 0))');
  });
  it('shares strict financial-input and broker-freshness policy across ticker risk consumers', () => {
    const source = readSummaryComponentSources();
    const riskInputs = readFileSync(new URL('../domain/allocatedPositionMarginRisk.ts', import.meta.url), 'utf8');
    expect(source.split('isBrokerAccountBalanceProvisional(')).toHaveLength(2);
    expect(source).toContain('buildAllocatedPositionMarginRiskInput(');
    expect(riskInputs).toContain('isBrokerAccountBalanceProvisional({');
    expect(riskInputs).toContain('getPortfolioValuationReliability({');
    expect(riskInputs).toContain('const freeCashAvailable = isValidFreeCashInput(freeCashInput);');
    expect(source).toContain('freeCashAvailable: valuation.freeCashAvailable');
    expect(riskInputs).toContain('    freeCashAvailable,');
    expect(source).toContain('const freeCashInput = state.cashCushion?.freeCash === undefined');
    expect(source).toContain("translateText('Account balance or free cash unavailable'");
  });
  it('keeps provisional risk styling while avoiding redundant status and period labels', () => {
    const source = readSummaryComponentSources();
    expect(source).toContain("const isProvisionalEstimate = risk.status === 'provisional' || valuationStatus === 'provisional';");
    expect(source).not.toContain("translateText('Provisional estimate', language)");
    expect(source).not.toContain("translateText('Position to date', getAppLanguage())");
    expect(source).toContain("const marginChargedText = Number.isFinite(posMarginCharged) ? formatUSD(posMarginCharged) : '—';");
    expect(source).toContain('scope="account"');
    expect(source).toContain('scope="allocated-ticker"');
    expect(source).not.toContain('margin-risk-scope-note');
    expect(source).toContain("risk.summaryText.split(' · ')[0]");
  });

  it('connects the overview to explicit dollar buffers and bounded stress sensitivity', () => {
    const modal = readFileSync(new URL('./MarginRiskOverviewModal.tsx', import.meta.url), 'utf8');
    expect(modal).toContain('riskSnapshot.baseMaintenanceBuffer');
    expect(modal).toContain('riskSnapshot.maintenanceBuffer');
    expect(modal).toContain('riskSnapshot.stopOutBuffer');
    expect(modal).toContain('calculateMarginRiskStressScenarios(riskSnapshot, assumptions)');
    expect(modal).toContain("translateText('Price shock sensitivity', language)");
    expect(modal).toContain('broker call price or liquidation forecast');
    expect(modal).toContain("riskLabel === 'Stop-out level' || riskLabel === 'Margin-call level'");
  });
});

describe('Margin hardcode centralization', () => {
  it('uses shared margin-risk and broker-timezone constants instead of duplicate literals', () => {
    const source = readSummaryComponentSources();

    expect(source).toContain('referenceRatio * 100');
    expect(source).not.toMatch(/40\s*-\s*Math\.min/);
    expect(source).not.toContain("'Asia/Yerevan'");
    expect(source).toContain('FREEDOM_BROKER_TIME_ZONE');
    expect(source).not.toContain('showRiskTriggers');
    expect(source).not.toContain('summaryText.startsWith');
  });

  it('localizes visible Margin risk labels and accessible text', () => {
    const source = readSummaryComponentSources();

    expect(source).toContain("translateText('STOP-OUT BUFFER', language)");
    expect(source).toContain("translateText(isAllocatedTicker ? 'Allocated equity ratio' : 'Account equity percentage', language)");
    expect(source).toContain("translateText('Across {count} assets', getAppLanguage())");
    expect(source).toContain("translateText('View {count} tranches', getAppLanguage())");
  });
});

describe('broker margin fee metric visibility', () => {
  it('removes the incorrect Open Broker Margin Fees row from combined and single-ticker views while retaining accrued interest', () => {
    const source = readSummaryComponentSources();

    expect(source).not.toContain("translateText('Open Broker Margin Fees'");
    expect(source).not.toContain('boardBrokerMarginFee');
    expect(source).not.toContain('totalBrokerMarginFees');
    expect(source).toContain("translateText('Accrued Margin Interest', getAppLanguage())");
    expect(source).toContain('boardMarginCharged');
  });
});

describe('broker history adapter boundary', () => {
  it('normalizes saved executions through the provider adapter', () => {
    const source = readSummaryComponentSources();
    expect(source).toContain("import { brokerAdapterRegistry } from '../services/brokerAdapters/registry';");
    expect(source).toContain("freedomBrokerAdapter.normalizeExecutions(loadSavedHistory().brokerExecutedTrades, { source: 'cache' }).data");
    expect(source).not.toContain('normalizeFreedomTrades');
  });
});

describe('usable margin market prices', () => {
  it('accepts only finite positive prices', () => {
    expect(getUsableMarketPrice(123.45)).toBe(123.45);
    expect(getUsableMarketPrice('123.45')).toBe(123.45);
    expect(getUsableMarketPrice(0)).toBeNull();
    expect(getUsableMarketPrice(-1)).toBeNull();
    expect(getUsableMarketPrice(Number.NaN)).toBeNull();
    expect(getUsableMarketPrice(Number.POSITIVE_INFINITY)).toBeNull();
    expect(getUsableMarketPrice(null)).toBeNull();
    expect(getUsableMarketPrice(undefined)).toBeNull();
    expect(getUsableMarketPrice('')).toBeNull();
  });
});

describe('portfolio metric quote updates', () => {
  it('updates the displayed quote without remounting or animating its metric element', () => {
    const source = readSummaryComponentSources();
    const priceMetricStart = source.indexOf('id="boardPrice"');
    const priceMetricEnd = source.indexOf('>', priceMetricStart);
    const priceMetric = source.slice(priceMetricStart, priceMetricEnd);

    expect(priceMetricStart).toBeGreaterThan(-1);
    expect(priceMetric).not.toContain('key=');
    expect(priceMetric).not.toContain('quote-flash');
    expect(source).not.toContain('previousPricesRef');
  });

  it('keeps quote freshness compact without the expandable source and timestamp disclosure', () => {
    const source = readSummaryComponentSources();

    expect(source).not.toContain('QuoteProvenanceList');
    expect(source).not.toContain('Quote sources and observation times');
    expect(source).toContain('formatQuoteFreshnessSummary(quoteSummary)');
    expect(source).toContain('quoteMetaText');
  });

  it('keeps combined quote context and moves selected-ticker quote metadata beside the title', () => {
    const source = readSummaryComponentSources();
    const selectedRiskSummary = selectedPositionHealthColumnSource;
    const styles = readFileSync(new URL('../../style.css', import.meta.url), 'utf8');

    expect(source).toContain('Ticker market context');
    expect(quoteHeaderSource).toContain('<QuoteVolumeBadge');
    expect(quoteHeaderSource).toContain('export function MarginQuoteHeaderMeta');
    expect(source).toContain('formatQuoteMetadata(position, refreshIntervalMs)');
    expect(quoteHeaderSource).toContain('export function MarginQuoteProvenancePopover');
    expect(quoteHeaderSource).toContain('id="marginQuoteProvenancePopover"');
    expect(quoteHeaderSource).toContain('hidden={!open}');
    expect(quoteHeaderSource).toContain('role="tooltip"');
    expect(quoteHeaderSource).toContain('formatQuoteLastFetched(position)');
    expect(selectedRiskSummary).not.toContain("translateText('Quote status'");
    expect(selectedRiskSummary).not.toContain('id="boardQuoteMeta"');
    expect(selectedRiskSummary).not.toContain('id="boardDailyQuote"');
    expect(selectedRiskSummary).toContain('portfolio-micro-summary--basis-only');
    expect(source).not.toContain("detail={translateText(quoteFreshness, getAppLanguage())}");
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    expect(app).toContain('board-ticker-identity justify-center');
    expect(app).not.toContain('board-ticker-identity md:justify-start justify-center');
    expect(styles).toMatch(/\.board-ticker-identity--compact-quote\s*\{[^}]*justify-content:\s*center/s);
    expect(styles).toContain('.portfolio-micro-summary--basis-only');
    expect(styles).toMatch(/\.portfolio-health-summary-column>\.portfolio-micro-summary--redesigned\.portfolio-micro-summary--basis-only\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);
    expect(styles).toMatch(/\.portfolio-micro-summary--redesigned\.portfolio-micro-summary--basis-only>\.portfolio-micro-basis\s*\{[^}]*grid-template-areas:[^;]*tranches invested/s);
    expect(styles).toMatch(/@container portfolio-health-summary\s*\(max-width:\s*30rem\)[\s\S]*?portfolio-micro-summary--basis-only[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(source).not.toContain('formatQuoteVolume');
  });
});

describe('shared data-quality notice integration', () => {
  it('routes aggregate valuation quality through the reusable notice without changing the quality decision', () => {
    const source = readSummaryComponentSources();
    expect(source).toContain('<DataQualityNotice');
    expect(source).toContain('status={dataQualityStatus}');
    expect(source).toContain("const dataQualityStatus = valuationStatus === 'incomplete'");
    expect(source).toContain("risk.status === 'unavailable'");
    expect(source).toContain('Missing or stale inputs are not treated as zero.');
  });
});

describe('margin tranche quantity display', () => {
  it('uses canonical qty first and supports legacy shares and broker quantity fields', () => {
    expect(getMarginTrancheQuantity({ qty: 5, shares: 9, quantity: 12 })).toBe(5);
    expect(getMarginTrancheQuantity({ shares: 9 })).toBe(9);
    expect(getMarginTrancheQuantity({ quantity: 12 })).toBe(12);
  });

  it('falls through empty canonical placeholders to valid legacy quantity fields', () => {
    expect(getMarginTrancheQuantity({ qty: 0, shares: 5 })).toBe(5);
    expect(getMarginTrancheQuantity({ qty: '', quantity: 14 })).toBe(14);
    expect(getMarginTrancheQuantity({ qty: 'invalid', shares: 10 })).toBe(10);
  });

  it('returns null for missing, invalid, or non-positive quantities', () => {
    expect(getMarginTrancheQuantity({})).toBeNull();
    expect(getMarginTrancheQuantity({ qty: 'invalid' })).toBeNull();
    expect(getMarginTrancheQuantity({ qty: 0, shares: 0 })).toBeNull();
  });

  it('recovers a missing persisted lot quantity from one exact broker execution-log match', () => {
    const purchasedAt = Date.parse('2026-10-22T09:30:00.000Z');
    const brokerLots = [{
      id: 'GOOGL:lot-1',
      ticker: 'GOOGL',
      name: 'GOOGL',
      quantity: 10,
      marketPrice: 423,
      averagePrice: 328,
      marketValue: 4230,
      purchasedAt
    }];
    expect(getMarginTrancheQuantity({
      price: 328,
      date: '2026-10-22'
    }, brokerLots, 'GOOGL')).toBe(10);
  });

  it('does not guess when broker execution matches are ambiguous or mismatched', () => {
    const brokerLots = [{
      id: 'GOOGL:lot-1',
      ticker: 'GOOGL',
      name: 'GOOGL',
      quantity: 10,
      marketPrice: 423,
      averagePrice: 328,
      marketValue: 4230,
      purchasedAt: Date.parse('2026-10-22T09:30:00.000Z')
    }];
    expect(getMarginTrancheQuantity({ price: 328, date: '2026-10-22' }, [...brokerLots, ...brokerLots], 'GOOGL')).toBeNull();
    expect(getMarginTrancheQuantity({ price: 328, date: '2026-10-22' }, brokerLots, 'AAPL')).toBeNull();
    expect(getMarginTrancheQuantity({ price: 329, date: '2026-10-22' }, brokerLots, 'GOOGL')).toBeNull();
  });

  it('matches broker UTC timestamps against the TradeNet Armenia calendar date', () => {
    const brokerLots = [{
      id: 'GOOGL:late-utc-buy',
      ticker: 'GOOGL',
      name: 'GOOGL',
      quantity: 5,
      marketPrice: 423,
      averagePrice: 282,
      marketValue: 2115,
      // 01:00 on 29 Oct in Armenia is still 28 Oct in UTC.
      purchasedAt: Date.parse('2026-10-28T21:00:00.000Z')
    }];

    expect(getMarginTrancheQuantities([
      { price: 282, date: '2026-10-29' }
    ], brokerLots, 'GOOGL')).toEqual([5]);
  });

  it('pairs repeated GOOGL price/date rows one-to-one with matching broker open lots', () => {
    const tranches = [
      { price: 282, date: '2026-10-29' },
      { price: 282, date: '2026-10-29' },
      { price: 328, date: '2026-10-22' },
      { price: 336.3, date: '2026-10-21' },
      { price: 341.4, date: '2026-10-20' }
    ];
    const lot = (quantity: number, averagePrice: number, date: string, id: string) => ({
      id,
      ticker: 'GOOGL',
      name: 'GOOGL',
      quantity,
      marketPrice: 423,
      averagePrice,
      marketValue: quantity * 423,
      purchasedAt: Date.parse(date + 'T09:30:00.000Z')
    });
    const brokerLots = [
      lot(5, 282, '2026-10-29', 'lot-1'),
      lot(14, 282, '2026-10-29', 'lot-2'),
      lot(10, 328, '2026-10-22', 'lot-3'),
      lot(20, 336.3, '2026-10-21', 'lot-4'),
      lot(20, 341.4, '2026-10-20', 'lot-5')
    ];

    expect(getMarginTrancheQuantities(tranches, brokerLots, 'GOOGL')).toEqual([5, 14, 10, 20, 20]);
  });
});

describe('daily quote context localization', () => {
  it('localizes the day, high and low labels in margin quote context', () => {
    const source = readSummaryComponentSources();
    expect(source).toContain("translateText('Day:', getAppLanguage())");
    expect(source).toContain("translateText('High', getAppLanguage())");
    expect(source).toContain("translateText('Low', getAppLanguage())");
    expect(source).not.toContain('text: `Day:');
  });
});

describe('canonical margin risk integration', () => {
  it('routes combined and single-ticker dashboard risk through the same risk snapshot', () => {
    const source = readSummaryComponentSources();
    const allocatedRiskInputs = readFileSync(new URL('../domain/allocatedPositionMarginRisk.ts', import.meta.url), 'utf8');
    expect(source).toContain('calculateMarginRiskSnapshot');
    expect(source).toContain('hasUnresolvedBrokerPositionIntegrity(state.brokerAccountInfo)');
    expect(source).toContain('positionIntegrityComplete');
    expect(source).toContain('longExposure: valuation.totalHoldingsValue');
    expect(source).toContain('cashBalance: valuation.cashBalance');
    expect(allocatedRiskInputs).toContain('longExposure: allocatedLongExposure');
    expect(source).not.toContain('calculateMarginRiskMetrics(');
  });

  it('passes the complete risk snapshot into the overview instead of dropping source details', () => {
    const source = readSummaryComponentSources();
    const modal = readFileSync(new URL('./MarginRiskOverviewModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain('snapshot: metrics');
    expect(source).toContain('riskSnapshot={risk.snapshot}');
    expect(modal).toContain('riskSnapshot.receivedAt');
    expect(modal).toContain('riskSnapshot.freshness');
    expect(modal).toContain('riskSnapshot.eligibleCollateralSource');
    expect(modal).toContain('riskSnapshot.initialMarginRequirement.source');
    expect(modal).toContain('riskSnapshot.maintenanceMarginRequirement.source');
    expect(modal).toContain("translateText('Configured maintenance threshold', language)");
    expect(modal).toContain("translateText('Configured stop-out buffer', language)");
  });

  it('keeps cash-cushion securities out of assumed cash collateral', () => {
    const source = readSummaryComponentSources();
    const allocatedRiskInputs = readFileSync(new URL('../domain/allocatedPositionMarginRisk.ts', import.meta.url), 'utf8');
    expect(allocatedRiskInputs).toContain("eligibleCollateralSource: 'configured-assumption'");
    expect(allocatedRiskInputs).toContain('eligibleCollateral: allocatedCashBalance');
    expect(source).toContain('eligibleCollateral: valuation.cashBalance');
    expect(allocatedRiskInputs).toContain('allocatedCashHoldingsValue');
  });

  it('preserves unknown margin inputs and their explicit percentage mappings without implying a complete broker buffer', () => {
    const source = readSummaryComponentSources();
    expect(source).toContain("risk.status === 'unavailable'");
    expect(source).toContain('maintenanceState: metrics.maintenanceState');
    expect(source).toContain('stopOutState: metrics.stopOutState');
    expect(source).toContain('baseMaintenanceBufferPct: metrics.baseMaintenanceBufferPct ?? Number.NaN');
    expect(source).toContain('marginCallBufferPct: metrics.marginCallBufferPct ?? Number.NaN');
    expect(source).toContain('stopOutBufferPct: metrics.stopOutBufferPctOfLongExposure ?? Number.NaN');
  });
});

describe('Margin Intelligence risk context integration', () => {
  it('uses the canonical risk calculation and carries its provenance into the AI snapshot', () => {
    const source = readFileSync(new URL('../features/ai/marginIntelligenceContext.ts', import.meta.url), 'utf8');
    expect(source).toContain('calculateMarginRiskSnapshot');
    expect(source).toContain('hasUnresolvedBrokerPositionIntegrity(snapshot.brokerAccountInfo)');
    expect(source).toContain('positionIntegrityComplete');
    expect(source).toContain('eligibleCollateralSource: \'configured-assumption\'');
    expect(source).toContain('observedAt: marginRisk.value.observedAt');
    expect(source).toContain('freshness: marginRisk.value.freshness');
    expect(source).toContain('initialMarginRequirement: marginRisk.value.initialMarginRequirement');
    expect(source).not.toContain('calculateMarginRiskMetrics(');
  });
});


describe('margin-call buffer presentation', () => {
  it('always labels the buffer as margin-call buffer and displays a percentage without bottom captions', () => {
    const source = readSummaryComponentSources();
    expect(source).toContain("translateText('MARGIN-CALL BUFFER', language)");
    expect(source).not.toContain("'BASE MAINTENANCE BUFFER'");
    expect(source).toContain("Number.isFinite(risk.marginCallBufferPct)");
    expect(source).toContain("Number.isFinite(risk.baseMaintenanceBufferPct) ? risk.baseMaintenanceBufferPct.toFixed(1) + '%' : '—'");
    expect(source).not.toContain('formatUSD(risk.baseMaintenanceBuffer)');
    expect(source).not.toContain("translateText('Before concentration add-on', language)");
    expect(source).not.toContain('Complete maintenance buffer unavailable because the concentration add-on was not reported.');
    expect(source).not.toContain('Margin risk is provisional because some collateral or broker margin requirements are assumed or unavailable.');
    expect(source).toContain('baseMaintenanceBufferPct: metrics.baseMaintenanceBufferPct ?? Number.NaN');
  });
});


describe('accessible Margin Health overview action', () => {
  it('opens the risk overview from native, translated buttons rather than clickable sections', () => {
    const source = readSummaryComponentSources();
    const modal = readFileSync(new URL('./MarginRiskOverviewModal.tsx', import.meta.url), 'utf8');
    expect(source).toContain('margin-risk-overview-trigger');
    expect(source.match(/class="margin-risk-overview-trigger"/g)).toHaveLength(2);
    expect(source).toContain('onClick={openOverview}');
    expect(source).toContain('aria-haspopup="dialog"');
    expect(source).toContain("translateText('Open margin risk overview', language)");
    expect(source).not.toContain('role="button"');
    expect(source).not.toContain('onKeyDown={cardKeyDown}');
    expect(modal).toContain('<ModalFrame');
    expect(modal).toContain('ariaLabelledBy="marginRiskOverviewTitle"');
    expect(modal).toContain('onEscape: requestClose');
    expect(modal).not.toContain('role="tablist"');
    expect(modal).not.toContain('MarginRiskModalTab');
  });
});


describe('header carry-break-even formatting', () => {
  it('removes only the legacy internal prefix while preserving status and date text', () => {
    expect(getHeaderBreakevenValue('Post-sale floor: 94 days (Feb 20, 2027)')).toBe('94 days (Feb 20, 2027)');
    expect(getHeaderBreakevenValue('Post-sale floor: Already below floor')).toBe('Already below floor');
    expect(getHeaderBreakevenValue('Post-sale floor: —')).toBe('—');
    expect(getHeaderBreakevenValue('')).toBe('—');
  });
});

describe('cross-device financial header hierarchy', () => {
  const source = readSummaryComponentSources();
  const styles = readFileSync(new URL('../../style.css', import.meta.url), 'utf8');

  it('keeps decision KPIs and stacks the compact financial summary above Account Equity Health', () => {
    expect(headerMetricSource).toContain('data-header-metric={metric}');
    const combinedView = source.slice(source.indexOf('if (isCombined)'), source.indexOf('// Single Ticker View'));
    const headline = combinedView.slice(combinedView.indexOf('class="portfolio-header-kpis'), combinedView.indexOf('</section>'));
    expect(headline).toContain('metric="account-equity"');
    expect(headline).toContain('metric="margin-market-value"');
    expect(headline).toContain('metric="gross-unrealized-pnl"');
    expect(headline).toContain('metric="margin-debt"');
    expect(headline).toContain('metric="margin-risk"');
    expect(headline).not.toContain('metric="net-target-return"');
    expect(headline).not.toContain('metric="carry-break-even"');
    expect(combinedView).toContain('class="portfolio-scenario-outlook"');
    expect(combinedView).toContain('metric="net-target-return"');
    expect(combinedView).toContain('metric="carry-break-even"');
    expect(combinedView.indexOf('class="portfolio-header-kpis"')).toBeLessThan(
      combinedView.indexOf('class="portfolio-risk-tools-row"')
    );
    const healthColumn = combinedHealthColumnSource;
    expect(combinedView.indexOf('<SummaryCombinedHealthColumns')).toBeLessThan(
      combinedView.indexOf('<MarginRiskGaugeCard')
    );
    expect(healthColumn).toContain(`role="group" aria-label={translateText('POSITION BASIS', getAppLanguage())}`);
    expect(healthColumn).toContain(`role="group" aria-label={translateText('MARKET VALUATION', getAppLanguage())}`);
    expect(healthColumn).toContain(`role="group" aria-label={translateText('Fees & accrued interest', getAppLanguage())}`);
    const combinedTranchesPanel = healthColumn.slice(
      healthColumn.indexOf('class="portfolio-micro-column portfolio-micro-basis"'),
      healthColumn.indexOf('<MarginRiskGaugeCard')
    );
    expect(combinedTranchesPanel).toContain('class="portfolio-micro-costs"');
    expect(combinedTranchesPanel).toContain('id="boardComms"');
    expect(combinedTranchesPanel).toContain('id="boardMarginCharged"');
    expect(healthColumn).not.toContain('class="portfolio-micro-column portfolio-micro-costs"');
    expect(styles).toContain('.portfolio-health-summary-column .portfolio-micro-column {');
    expect(styles).toContain('.portfolio-health-summary-column .portfolio-micro-row .portfolio-metric-value {');
    expect(source).not.toContain('class="portfolio-micro-heading"');
    expect(headerMetricSource).toContain('id={valueId}');
    expect(combinedView).toContain('valueId="boardNetTargetReturn"');
    expect(combinedView).toContain('valueId="daysToBreakeven"');
    expect(combinedView).toContain('valueId="boardMargin"');
  });

  it('prioritizes selected position facts and separates allocated account estimates', () => {
    const singleTickerView = source.slice(source.indexOf('// Single Ticker View'));
    const positionStart = singleTickerView.indexOf('class="ticker-position-overview');
    const accountContextStart = singleTickerView.indexOf('class="ticker-account-context"');
    const riskToolsStart = singleTickerView.indexOf('id="tickerRiskTools"');
    const scenarioOutlook = scenarioOutlookSource;
    const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    const summaryMount = appSource.indexOf('<MemoSummaryMetricsGrid');
    const scenarioMount = appSource.indexOf('<MemoMarginScenarioOutlook');
    const projectionsMount = appSource.indexOf('<MemoProjectionsTable');
    expect(positionStart).toBeGreaterThan(-1);
    expect(accountContextStart).toBeGreaterThan(positionStart);
    expect(riskToolsStart).toBeGreaterThan(accountContextStart);
    expect(summaryMount).toBeGreaterThan(-1);
    expect(scenarioMount).toBeGreaterThan(summaryMount);
    expect(projectionsMount).toBeGreaterThan(scenarioMount);
    expect(scenarioOutlook).toContain('class="ticker-scenario-outlook"');

    const positionOverview = singleTickerView.slice(positionStart, accountContextStart);
    expect(positionOverview).toContain('metric="position-open-shares"');
    expect(positionOverview).toContain('metric="position-last-price"');
    expect(positionOverview).toContain('metric="position-market-value"');
    expect(positionOverview).toContain('metric="position-gross-unrealized-pnl"');
    expect(positionOverview).toContain("value={usableMarketPrice !== null ? formatUSD(currentMktVal) : '—'}");
    expect(positionOverview).toContain('value={unrealizedText}');
    expect(positionOverview).toContain('Gross unrealized P&L is before commissions and financing.');
    expect(singleTickerView).toContain('const unrealizedValueAvailable = unrealized !== null && Number.isFinite(unrealized)');

    expect(scenarioOutlook).toContain('metric="carry-break-even"');
    expect(scenarioOutlook).toContain("translateMarginText('Time to balance floor', language)");
    expect(scenarioOutlook).toContain("translateMarginText('Target-sale scenario', language)");

    const accountContext = singleTickerView.slice(accountContextStart, riskToolsStart);
    expect(accountContext).not.toContain('metric="carry-break-even"');
    expect(accountContext).toContain('metric="allocated-equity"');
    expect(accountContext).toContain('metric="margin-debt"');
    expect(accountContext).toContain('Number.isFinite(allocatedDebt)');
    expect(accountContext).toContain("valueClass={!Number.isFinite(allocatedDebt) ? 'is-muted'");
    expect(accountContext).toContain('metric="margin-risk"');
    expect(accountContext).toContain("translateMarginText('Position risk estimate', getAppLanguage())");
    expect(accountContext).toContain("translateMarginText('Allocated margin debt', getAppLanguage())");
    expect(accountContext).toContain('Single-ticker figures allocate account-level cash and debt by invested-cost weight. They are estimates, not broker-reported per-position margin.');
    expect(singleTickerView).toContain('resolveMarginPositionCostBasis(pos)');
    expect(singleTickerView).toContain('resolveMarginPositionAllocationBasis(state.positions, selectedTicker)');
    const allocatedRiskInputs = readFileSync(new URL('../domain/allocatedPositionMarginRisk.ts', import.meta.url), 'utf8');
    expect(singleTickerView).toContain('const riskValuationStatus = allocatedRiskInput.quality;');
    expect(allocatedRiskInputs).toContain('const freeCashAvailable = isValidFreeCashInput(freeCashInput);');
    expect(singleTickerView).not.toContain('ticker-data-quality');
    expect(singleTickerView).toContain('inputUnavailableReason={inputUnavailableReason}');
    expect(source).toContain('translateMarginText(scopeTitle, language)');
    expect(source).toContain('translateMarginText(inputUnavailableReason, language)');
    expect(source).toContain('Allocated position risk is unavailable because complete, quantity-matched cost basis is required for every open Margin position.');
    expect(singleTickerView).not.toContain('detail={translateText(quoteFreshness, getAppLanguage())}');
    expect(quoteHeaderSource).toContain('export function MarginQuoteHeaderMeta');
    expect(quoteHeaderSource).toContain("aria-label={translateText('Ticker market data', getAppLanguage())}");
    expect(source).toContain('state.brokerAccountInfo?.loaded ? [state.brokerAccountInfo.receivedAt] : []');
    expect(quoteHeaderSource).toContain('export function MarginQuoteProvenancePopover');
    expect(quoteHeaderSource).toContain('data-freshness={freshness}');
    expect(singleTickerView).toContain('id="tickerMarketTools"');
    expect(singleTickerView).toContain('id="tickerRiskTools"');
    expect(sectionNavigationSource).toContain('class="margin-section-nav"');

    const healthColumn = selectedPositionHealthColumnSource;
    expect(healthColumn).not.toContain("aria-label={translateText('Quote context', getAppLanguage())}");
    expect(healthColumn).not.toContain('{quoteMetaText}');
    expect(healthColumn).not.toContain('<QuoteVolumeBadge');
    expect(healthColumn).toContain('portfolio-micro-summary--basis-only');
    expect(healthColumn).toContain(`role="group" aria-label={translateText('POSITION BASIS', getAppLanguage())}`);
    expect(healthColumn).toContain('class="portfolio-micro-costs"');
    expect(healthColumn).toContain('id="boardComms"');
    expect(healthColumn).toContain('id="boardMarginCharged"');
    expect(healthColumn).not.toContain('Share Price / Market Value');

    expect(singleTickerView).toContain('data-tranche-details-trigger');
    expect(singleTickerView).toContain('<TrancheDetailsModal');
    expect(singleTickerView).toContain('scope="allocated-ticker"');
    expect(singleTickerView).toContain('inputUnavailableReason={inputUnavailableReason}');
    expect(singleTickerView).toContain("const allocatedDebt = Number.isFinite(totalAccountDebt) && Number.isFinite(weight) ? totalAccountDebt * weight : Number.NaN");
    expect(singleTickerView).toContain("const investedText = selectedCostBasis.status === 'complete' ?");
  });

  it('keeps the financial summary and Account Equity Health in the first column beside Market Tools', () => {
    expect(source).toContain('<div class="portfolio-risk-tools-row">');
    expect(source).toContain('<div class="portfolio-health-summary-column">');
    expect(source).toContain('<MarginRiskGaugeCard');
    expect(source).toContain('<MarginMarketTools');
    expect(styles).toContain('.portfolio-health-summary-column {');
    expect(styles.replaceAll(' ', '').replaceAll(String.fromCharCode(10), '')).toContain('.portfolio-health-summary-column>.margin-risk-gauge-card{');
    expect(styles.replaceAll(' ', '').replaceAll(String.fromCharCode(10), '')).toContain('.portfolio-risk-tools-row>.portfolio-market-tools-row');
    expect(styles).toContain('@media (min-width: 768px)');
    expect(styles).toContain('grid-template-columns: minmax(0, 1.2fr) minmax(18rem, 0.95fr)');
    expect(styles).toContain('@media (max-width: 767px)');
    expect(styles).toContain('grid-template-columns: minmax(0, 1fr)');
  });

  it('keeps ticker Market Tools grouped into responsive Scenario Planning and Market Intelligence grids', () => {
    const toolsComponent = marginMarketToolsSource;
    const scenarioSection = toolsComponent.indexOf('class="market-tools-section market-tools-section--scenario"');
    const intelligenceSection = toolsComponent.indexOf('market-tools-section--intelligence');
    const externalResearch = toolsComponent.indexOf('market-tools-external');

    expect(toolsComponent).toContain('Portfolio actions');
    expect(toolsComponent).toContain("translateText('MARKET TOOLS', language)");
    expect(scenarioSection).toBeGreaterThan(-1);
    expect(intelligenceSection).toBeGreaterThan(scenarioSection);
    expect(externalResearch).toBeGreaterThan(intelligenceSection);
    expect(toolsComponent).toContain("translateText('SCENARIO PLANNING', language)");
    expect(toolsComponent).toContain("translateText('MARKET INTELLIGENCE', language)");
    expect(toolsComponent).toContain('const marketToolsGridClass = (twoUp: boolean): string =>');
    expect(toolsComponent).toContain('class={marketToolsGridClass(true)}');
    expect(toolsComponent).toContain('class={marketToolsGridClass(hasMarketDepthAction)}');
    expect(toolsComponent).toContain('const hasMarketDepthAction = Boolean(ticker && isAdmin);');
    expect(toolsComponent).toContain('disabled={!marketDepthEnabled}');
    expect(toolsComponent).toContain('if (!marketDepthEnabled) return;');
    expect(toolsComponent).toContain("'Checking market…'");
    expect(toolsComponent).toContain("'Market Closed'");
    expect(toolsComponent).toContain("'Market status unavailable'");
    expect(toolsComponent).toContain('getMarketDepthAvailability()');
    expect(toolsComponent).toContain("emitUiEvent('market:depth-request', { ticker })");
    expect(toolsComponent).toContain("const reviewLabel = ticker ? 'AI Risk Review' : 'AI Portfolio Review';");
    expect(toolsComponent).toContain("translateText('Simulate Buy', language)");
    expect(toolsComponent).toContain("translateText('Compare Exits', language)");
    expect(toolsComponent).toContain("translateText('Live Order Book', language)");
    expect(toolsComponent).toContain('market-tools-section--single-action');
    expect(toolsComponent).not.toContain('class="grid grid-cols-2 gap-2 sm:grid-cols-4');
    expect(styles).toContain('.market-tools-grid--two-up {');
    expect(styles).toContain('.market-tools-grid--two-up .market-tool-card');
    expect(styles).toContain('.market-tool-card:focus-visible {');
    expect(styles).toContain('.market-tools-section--portfolio .market-tools-grid {');
    expect(styles).toContain('@container portfolio-market-tools (max-width: 15rem)');
    expect(styles).toContain('@media (max-width: 767px)');
  });

  it('keeps External Research at the bottom of Market Tools, not in the health column', () => {
    const singleTickerView = source.slice(source.indexOf('// Single Ticker View'));
    const healthColumn = singleTickerView.slice(
      singleTickerView.indexOf('class="portfolio-health-summary-column"'),
      singleTickerView.indexOf('<div class="portfolio-market-tools-row">')
    );
    const toolsComponent = marginMarketToolsSource;
    expect(toolsComponent.indexOf("translateText('MARKET INTELLIGENCE', language)")).toBeGreaterThan(-1);
    expect(toolsComponent.indexOf('market-tools-external')).toBeGreaterThan(
      toolsComponent.indexOf("translateText('MARKET INTELLIGENCE', language)")
    );
    expect(toolsComponent).toContain("translateText('EXTERNAL RESEARCH', language)");
    expect(toolsComponent).toContain('<BoardExternalLinks />');
    expect(healthColumn).not.toContain('market-tools-external');
  });

  it('aligns the ticker Tranches control and prevents narrow-column overflow', () => {
    const singleTickerView = source.slice(source.indexOf('// Single Ticker View'));
    expect(singleTickerView).toContain('id="boardTranches" class="portfolio-metric-value portfolio-tranches-value');
    expect(styles.replaceAll(' ', '').replaceAll(String.fromCharCode(10), '')).toContain('.portfolio-micro-basis>.portfolio-micro-row{');
    expect(styles).toContain('.portfolio-micro-basis .portfolio-tranches-value {');
    expect(styles).toContain('align-items: flex-end;');
    expect(styles).toContain('align-items: center;');
    expect(styles).toMatch(/\.portfolio-micro-basis\s*\.portfolio-tranches-value\s*>button\s*\{[^}]*max-width:\s*100%;[^}]*min-width:\s*0;[^}]*white-space:\s*normal;/s);
    expect(styles).toMatch(/\.portfolio-micro-tranches-row\s*>\s*#boardTranches\s*>\s*\.tranche-details-trigger\s*\{[^}]*flex:\s*0\s+1\s+auto;[^}]*max-width:\s*100%;[^}]*min-width:\s*0;[^}]*white-space:\s*normal;/s);
    expect(styles).toMatch(/\.portfolio-micro-basis\s*\.tranche-details-trigger\s*>\s*span:first-child\s*\{[^}]*overflow-wrap:\s*anywhere;/s);
    expect(styles).toMatch(/\.portfolio-micro-basis\s*\.tranche-details-trigger\s*>\s*\.tranche-details-trigger-icon\s*\{[^}]*flex:\s*0\s+0\s+auto;/s);
  });


  it('keeps the Combined view summary as text and provides a ticker-only Tranches action', () => {
    const combinedView = source.slice(source.indexOf('if (isCombined)'), source.indexOf('// Single Ticker View'));
    const singleTickerView = source.slice(source.indexOf('// Single Ticker View'));
    expect(combinedView).toContain('{tranchesText}');
    expect(combinedView).not.toContain('data-tranche-details-trigger');
    expect(singleTickerView).toContain('data-tranche-details-trigger');
    expect(singleTickerView).toContain('aria-haspopup="dialog"');
    expect(singleTickerView).toContain('onOpenTranches={() => setTrancheModalOpen(true)}');
    expect(singleTickerView).toContain('onClick={onOpenTranches}');
  });

  it('opens all ticker purchase lots in the lazy tranche details dialog instead of expanding inline', () => {
    const singleTickerView = source.slice(source.indexOf('// Single Ticker View'));
    expect(singleTickerView).toContain('data-tranche-details-trigger');
    expect(singleTickerView).toContain('aria-haspopup="dialog"');
    expect(singleTickerView).toContain('<TrancheDetailsModal');
    const trancheModalProps = singleTickerView.slice(singleTickerView.indexOf('<TrancheDetailsModal'));
    expect(trancheModalProps).not.toContain('positionShares=');
    expect(trancheModalProps).not.toContain('totalInvested=');
    expect(trancheModalProps).not.toContain('averageEntry=');
    expect(singleTickerView).not.toContain('boardTranchesOverflow');
    expect(singleTickerView).not.toContain('expandedTrancheTicker');
  });

describe('Combined Margin data quality and position comparison', () => {
  it('shows input quality and adds a separate position comparison surface', () => {
    const source = readSummaryComponentSources();
    expect(source).toContain('className="portfolio-data-quality-summary"');
    expect(source).toContain('status={dataQualityStatus}');
    expect(source).toContain('statusLabel={translateText(dataQualityLabel, getAppLanguage())}');
    const noticeSource = readFileSync(new URL('./DataQualityNotice.tsx', import.meta.url), 'utf8');
    expect(noticeSource).toContain('data-valuation-quality={statusLabel}');
    expect(source).toContain('marginQuoteIssueTickers.map');
    expect(source).toContain("applicationRuntime.navigation.navigate('BALANCE')");
    expect(source).toContain("translateText('Missing or stale inputs are not treated as zero.'");
    expect(source).toContain('<CombinedPositionsTable');
    const positionsSource = readFileSync(new URL('./CombinedPositionsTable.tsx', import.meta.url), 'utf8');
    expect(positionsSource).toContain('getMarginPositionMarketSummaries(positions)');
  });
});

});


describe('Combined admin dashboard calculation efficiency', () => {
  const source = readSummaryComponentSources();

  it('keeps live rendering subscribed to a scoped slice and memoizes quote-independent calculations', () => {
    expect(source).toContain('usePortfolioSelector');
    expect(source).toContain('areCombinedCalculationStoreSlicesEqual');
    expect(source).toContain('arePortfolioPositionsFinanciallyEqual');
    expect(source).toContain('const combinedMetrics = useMemo(');
    expect(source).toContain('combinedMetrics.totalMarginCharged');
    expect(source).not.toContain('const openMarginCharged = calculateMarginInterest(tranchesForCombined');
  });
});


describe('selected Margin navigation and progressive disclosure', () => {
  const marginSource = readSummaryComponentSources();
  const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const browserSmokeSource = readFileSync(new URL('../../scripts/browser-smoke.mjs', import.meta.url), 'utf8');

  it('keeps all six internal destinations active and synchronized with scrolling', () => {
    const navStart = sectionNavigationSource.indexOf('<nav');
    const navEnd = sectionNavigationSource.indexOf('</nav>', navStart) + '</nav>'.length;
    const navigation = sectionNavigationSource.slice(navStart, navEnd);
    const destinations = [
      '#tickerPositionOverview',
      '#tickerAccountContext',
      '#tickerMarketTools',
      '#portfolioPerformanceHistory',
      '#tickerProjectionsSection',
      '#marketInsightsPanel'
    ];
    for (const destination of destinations) expect(navigation).toContain(`href="${destination}"`);
    expect(navigation).toContain('aria-current=');
    expect(navigation).toContain('setActiveMarginSection');
    expect(sectionNavigationSource).toContain("window.addEventListener('scroll', updateActiveSection, { passive: true })");
    expect(sectionNavigationSource).toContain("document.addEventListener('scroll', updateActiveSection, true)");
    expect(sectionNavigationSource).toContain("window.addEventListener('resize', updateActiveSection)");
    expect(sectionNavigationSource).toContain('const activationTop = Math.max(80, navBottom + 48);');
    expect(sectionNavigationSource).toContain("window.removeEventListener('scroll', updateActiveSection)");
    expect(sectionNavigationSource).toContain("document.removeEventListener('scroll', updateActiveSection, true)");
    expect(sectionNavigationSource).toContain('window.cancelAnimationFrame(pendingFrame)');
    expect(sectionNavigationSource).toContain("'portfolioPerformanceHistory' | 'tickerProjectionsSection' | 'marketInsightsPanel' | null");
    expect(sectionNavigationSource).toContain('onOpenPortfolioChart();');
    expect(browserSmokeSource).toContain("const expectsPortfolioChartNavigation = true;");
    expect(browserSmokeSource).toContain("...(expectsPortfolioChartNavigation ? ['#portfolioPerformanceHistory'] : [])");
    expect(browserSmokeSource).toContain('if (expectsPortfolioChartNavigation) {');
    expect(appSource).toContain('id="portfolioPerformanceHistory"');
    expect(appSource).toContain("updateWorkspaceDisclosurePreference('performanceOpen', true)");
    expect(sectionNavigationSource).toContain("section.bottom > 0 && section.top < window.innerHeight");
    expect(sectionNavigationSource).toContain("Math.abs(left.top - activationTop) - Math.abs(right.top - activationTop)");
    expect(sectionNavigationSource).toContain("Math.abs(projections.top - research.top) < 24");
    expect(sectionNavigationSource).toContain("projections.bottom > 0 && research.bottom > 0");
    expect(sectionNavigationSource).toContain("if (peersShareRow && !hasVisiblePreference &&");
    expect(sectionNavigationSource).toContain("projections!.top <= activationTop && research!.top <= activationTop");
    expect(sectionNavigationSource).toContain("nextActiveSection = 'tickerProjectionsSection'");
    expect(sectionNavigationSource).toContain("activeSectionPreferenceRef.current = 'marketInsightsPanel'");
    expect(sectionNavigationSource).toContain("activeSectionPreferenceRef.current = 'tickerProjectionsSection'");
    expect(sectionNavigationSource).toContain("const nearestDistance = nearestSection");
    expect(sectionNavigationSource).toContain("Math.abs(preferredSection.top - activationTop) <= nearestDistance + 48");
    expect(sectionNavigationSource).toContain("const hasVisiblePreference = Boolean(preferredSection");
    expect(sectionNavigationSource).toContain("const crossedSections = sectionPositions.filter(section =>");
    expect(sectionNavigationSource).toContain("section.top <= activationTop && section.bottom > activationTop");
    expect(sectionNavigationSource).toContain("let nextActiveSection: typeof sectionIds[number] = hasVisiblePreference");
    expect(sectionNavigationSource).toContain("crossedSections[crossedSections.length - 1]?.id ?? nearestSection?.id");
    expect(sectionNavigationSource).toContain("if (!hasVisiblePreference) activeSectionPreferenceRef.current = null");
    expect(sectionNavigationSource).toContain("activeSectionPreferenceRef.current = null;");
    expect(sectionNavigationSource).toContain("activeSectionPreferenceRef.current = null;");
    expect(sectionNavigationSource).toContain("activeSectionPreferenceRef.current = null;");
    expect(sectionNavigationSource).toContain('nav.scrollTo({');
    expect(appSource.indexOf('<MemoMarginSectionNavigation')).toBeLessThan(
      appSource.indexOf('id="portfolioMetricsGrid"')
    );
    expect(appSource).toContain("activeDeskView !== 'COMBINED'");
  });

  it('omits the standalone input-quality panel while retaining quote freshness and risk warnings', () => {
    expect(marginSource).not.toContain('class="ticker-data-quality"');
    expect(marginSource).not.toContain('ticker-data-quality__provenance');
    expect(marginSource).not.toContain('quoteSourceText');
    expect(quoteHeaderSource).toContain('data-freshness={freshness}');
    expect(quoteHeaderSource).toContain("translateText(freshnessLabel, language)");
    expect(marginSource).toContain('riskReason={inputUnavailableReason || risk.reason}');
    expect(marginSource).toContain("const inputUnavailableReason = allocationBasis.status !== 'complete'");
  });

  it('places the target-sale horizon before the projection table, not in the position overview', () => {
    const summaryView = marginSource.slice(marginSource.indexOf('function SummaryMetricsGridView'));
    const projectionPanelStart = appSource.indexOf('id="tickerProjectionsSection"');
    const researchPanelStart = appSource.indexOf('data-workspace-panel="research"', projectionPanelStart);
    const projectionPanel = appSource.slice(projectionPanelStart, researchPanelStart);
    expect(summaryView).not.toContain('id="tickerScenarioOutlook"');
    expect(projectionPanel).toContain('<MemoMarginScenarioOutlook />');
    expect(projectionPanel.indexOf('<MemoMarginScenarioOutlook />')).toBeLessThan(
      projectionPanel.indexOf('<TableScrollRegion')
    );
    expect(projectionPanel).toContain('id="tickerProjectionsSection"');
    expect(scenarioOutlookSource).toContain('export function MarginScenarioOutlook()');
  });

  it('removes the repeated share-count badge from the selected ticker header', () => {
    expect(appSource).not.toContain('ticker-share-count');
    expect(appSource).not.toContain('shareCount, dailyMovePercent');
  });
});

describe('Margin navigation interaction latency', () => {
  it('uses immediate tab feedback and immediate active-item reveal while preserving visible focus', () => {
    const source = sectionNavigationSource;
    const styles = readFileSync(new URL('../../style.css', import.meta.url), 'utf8');
    const navStart = styles.indexOf('.margin-section-nav {');
    const navEnd = styles.indexOf('.ticker-scenario-outlook__header>p', navStart);
    const navStyles = styles.slice(navStart, navEnd);

    expect(navStyles).toContain('backdrop-filter: none;');
    expect(navStyles).toContain('box-shadow: none;');
    expect(navStyles).toContain('transition: none;');
    expect(navStyles).toContain('.margin-section-nav a:active');
    expect(navStyles).toContain('.margin-section-nav a:focus-visible');
    expect(navStyles).toContain('outline: 2px solid var(--border-focus);');
    expect(source).toContain("behavior: 'auto'");
  });

describe('selected ticker quote header disclosure', () => {
  it('keeps turnover visible while quote source and freshness are disclosed on demand', () => {
    const componentSource = quoteHeaderSource;
    const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
    const styles = readFileSync(new URL('../../style.css', import.meta.url), 'utf8');

    expect(appSource).toContain('aria-expanded={quoteProviderDetailsOpen}');
    expect(appSource).toContain('open={quoteProviderDetailsOpen}');
    expect(appSource).toContain("aria-describedby={quoteProviderDetailsOpen ? 'marginQuoteProvenancePopover' : undefined}");
    expect(appSource).toContain("dailyMoveUsdText ? ' / ' + dailyMoveUsdText : ''");
    expect(componentSource).toContain('<QuoteVolumeBadge');
    expect(componentSource).toContain('export function MarginQuoteProvenancePopover');
    expect(componentSource).toContain('hidden={!open}');
    expect(componentSource).toContain('role="tooltip"');
    expect(componentSource).toContain('id="marginQuoteProvenancePopover"');
    expect(componentSource).toContain("aria-label={translateText('Ticker market data', getAppLanguage())}");
    expect(componentSource).toContain("translateText('Provider', language)");
    expect(componentSource).toContain("translateText('Freshness', language)");
    expect(componentSource).toContain('formatQuoteLastFetched(position)');
    expect(componentSource).toContain("position.quoteSource === 'Manual' || position.quoteSource === 'Trade input'");
    expect(componentSource).toContain("translateText('Manual / trade price', language)");
    expect(componentSource).toContain("translateText('Last fetched time unavailable', language)");
    expect(appSource).toContain("document.addEventListener('pointerdown', closeOnOutsidePointer)");
    expect(appSource).toContain("document.addEventListener('keydown', closeOnEscape)");
    expect(appSource).toContain("event.key !== 'Escape'");
    expect(appSource).toContain('<MemoMarginQuoteProvenancePopover');
    expect(appSource).toContain('<MemoMarginQuoteHeaderMeta key={activeDeskView} ticker={activeDeskView} />');
    expect(styles).toContain('.ticker-quote-disclosure-anchor');
    expect(styles).toMatch(/\.ticker-daily-move\s*\{\s*gap:\s*0\.35rem;\s*\}/);
    expect(styles).toContain('.ticker-quote-header-meta__popover[hidden] {\n  display: none;\n}');
    expect(styles).toMatch(/\.board-target-section\s*\{[^}]*overflow:\s*visible;/s);
    const anchorStart = appSource.indexOf('<div ref={quoteProviderDisclosureRef}');
    const anchorEnd = appSource.indexOf('</div>', anchorStart);
    const disclosureAnchor = appSource.slice(anchorStart, anchorEnd);
    expect(disclosureAnchor).toContain('<MemoMarginQuoteProvenancePopover');
    expect(disclosureAnchor).not.toContain('<MemoMarginQuoteHeaderMeta');
    expect(appSource).toContain('<MemoMarginQuoteHeaderMeta key={activeDeskView} ticker={activeDeskView} />');
    const riskModalSource = readFileSync(new URL('./MarginRiskOverviewModal.tsx', import.meta.url), 'utf8');
    expect(riskModalSource).toContain('lastFetchedText(riskSnapshot.receivedAt, language)');
    expect(riskModalSource).not.toContain('riskSnapshot.observedAt');
    const exitModalSource = readFileSync(new URL('./ExitComparisonModal.tsx', import.meta.url), 'utf8');
    expect(exitModalSource).not.toContain('position?.quoteDetails?.sourceTimestamp');
    expect(exitModalSource).toContain('formatQuoteLastFetched(position)');
  });
});

});


describe('Combined overview responsive hierarchy', () => {
  it('keeps account equity prominent above a balanced two-by-two grid of existing secondary metrics', () => {
    const componentSource = readSummaryComponentSources();
    const start = componentSource.indexOf('<section class="portfolio-header-kpis');
    const end = componentSource.indexOf('<section class="portfolio-scenario-outlook"', start);
    const overview = componentSource.slice(start, end);

    expect(overview).toContain('grid min-w-0 w-full grid-cols-2 gap-x-2 gap-y-1.5');
    expect(overview).toContain('col-span-2 min-w-0');
    expect(overview).toContain('metric="account-equity"');
    expect(overview.indexOf('metric="account-equity"')).toBeLessThan(
      overview.indexOf('metric="margin-market-value"')
    );
    for (const metric of ['margin-market-value', 'gross-unrealized-pnl', 'margin-debt', 'margin-risk']) {
      expect(overview).toContain('metric="' + metric + '"');
    }
  });

  it('preserves all existing metric IDs, tabular numerals, and non-animated quote updates', () => {
    const componentSource = [
      readSummaryComponentSources(),
      scenarioOutlookSource,
      quoteHeaderSource
    ].join('\n');
    const styles = readFileSync(new URL('../../style.css', import.meta.url), 'utf8');
    const ids = [
      'boardPrice',
      'boardDailyQuote',
      'boardQuoteMeta',
      'boardTranches',
      'boardInvested',
      'boardComms',
      'boardMarginCharged',
      'tickerPositionOverview',
      'tickerAccountContext',
      'tickerRiskTools',
      'tickerMarketTools',
      'tickerScenarioOutlook',
      'marginQuoteProvenancePopover'
    ];

    for (const id of ids) expect(componentSource).toContain('id="' + id + '"');
    expect(styles).toMatch(/\.portfolio-header-metric-value\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/s);
    expect(componentSource).not.toContain('quote-flash');
  });

  it('keeps all single-ticker Market Tools actions grouped into touch-sized responsive grids', () => {
    const tools = marginMarketToolsSource;
    expect(tools).toContain('const marketToolsGridClass = (twoUp: boolean): string =>');
    expect(tools).toContain('class={marketToolsGridClass(true)}');
    expect(tools).toContain('class={marketToolsGridClass(hasMarketDepthAction)}');
    expect(tools).toContain('class="market-tools-section market-tools-section--scenario"');
    expect(tools).toContain('class={`market-tools-section market-tools-section--intelligence');
    expect(tools).toContain('const hasMarketDepthAction = Boolean(ticker && isAdmin);');
    expect(tools).toContain('disabled={!marketDepthEnabled}');
    expect(tools).toContain('if (!marketDepthEnabled) return;');
    expect(tools).toContain('class="market-tool-card market-tool-card--exit"');
    expect(tools).toContain('class="market-tool-card market-tool-card--buy"');
    expect(tools).toContain('class="market-tool-card market-tool-card--depth"');
    expect(tools).toContain('class="market-tool-card market-tool-card--ai"');
    expect(tools).not.toContain('col-span-2 sm:col-span-2');

    const styles = readFileSync(new URL('../../style.css', import.meta.url), 'utf8');
    expect(styles).toContain('min-height: 5.15rem;');
    expect(styles).toContain('.market-tools-grid--two-up {');
    expect(styles).toContain('.market-tools-grid--two-up .market-tool-card');
    expect(styles).toContain('@container portfolio-market-tools (max-width: 22rem)');
  });
});

describe('portfolio and Margin responsive financial hierarchy', () => {
  it('keeps account equity visually first and spreads supporting risk indicators across wide layouts', () => {
    const source = readSummaryComponentSources();
    const combinedKpis = source.slice(source.indexOf("aria-label={translateText('Portfolio key indicators'"), source.indexOf('<section class="portfolio-scenario-outlook"'));
    expect(combinedKpis).toContain('metric="account-equity"');
    expect(combinedKpis).toContain('xl:grid-cols-4');
    expect(combinedKpis).toContain('xl:col-span-4');
    expect(source).toContain('data-testid="ticker-position-facts"');
    expect(source).toContain('Risk & financing estimates');
    expect(source).toContain('Single-ticker figures allocate account-level cash and debt by invested-cost weight.');
    expect(source).toContain('tabular-nums');
    expect(headerMetricSource).toContain('break-words');
  });
});

describe('compact mobile Margin metric presentation', () => {
  it('reduces secondary metric spacing without changing metric values or risk ownership', () => {
    const source = readSummaryComponentSources();
    expect(source).toContain('gap-x-2 gap-y-1.5 sm:gap-x-3 sm:gap-y-2 xl:grid-cols-4');
    expect(headerMetricSource).toContain('portfolio-header-metric min-w-0 gap-0.5');
    expect(source).toContain('metric="account-equity"');
    expect(source).toContain('metric="margin-risk"');
    expect(source).toContain('Gross unrealized P&L is before commissions and financing.');
    expect(source).toContain('Single-ticker figures allocate account-level cash and debt by invested-cost weight.');
    expect(source).toContain("risk.status !== 'available'");
  });
});

describe('extracted summary presentation helpers', () => {
  const provisionalRisk: MarginRiskDisplay = {
    status: 'provisional',
    snapshot: null,
    warnings: [],
    riskLevel: 'Elevated',
    summaryText: 'Elevated · 32.0% equity',
    summaryClass: '',
    showMarginCall: false,
    marginCallText: '',
    showStopOut: false,
    stopOutText: '',
    marginCallBufferPct: Number.NaN,
    stopOutBufferPct: Number.NaN,
    baseMaintenanceBuffer: Number.NaN,
    baseMaintenanceBufferPct: Number.NaN,
    maintenanceState: 'unknown',
    stopOutState: 'unknown',
    hasShortExposure: false
  };

  it('keeps provisional and unavailable labels distinct from available risk styling', () => {
    expect(getHeaderRiskDetail(provisionalRisk)).toBe('Provisional estimate');
    expect(getHeaderRiskValueClass(provisionalRisk)).toBe('is-warning');
    expect(getHeaderRiskDetail({ ...provisionalRisk, status: 'unavailable' })).toBe('');
    expect(getHeaderRiskValueClass({ ...provisionalRisk, status: 'available', riskLevel: 'Healthy' })).toBe('is-positive');
  });
});
