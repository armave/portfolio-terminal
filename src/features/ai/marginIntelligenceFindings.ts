import { getNumberFormatter } from '../../utils/intlFormatters';

type MarginReviewFindingCategory =
  | 'allocated-position-risk-elevated'
  | 'stop-out-estimate-breach'
  | 'maintenance-estimate-breach'
  | 'broker-quantity-discrepancy'
  | 'entry-lot-quantity-discrepancy'
  | 'unpriced-holdings'
  | 'account-equity-unavailable';

type MarginReviewFindingPriority = 'high' | 'medium';

interface MarginReviewFindingEvidence {
  ref: string;
  label: string;
  value: string;
}

export interface MarginReviewFinding {
  id: string;
  category: MarginReviewFindingCategory;
  ticker: string;
  priority: MarginReviewFindingPriority;
  title: string;
  detail: string;
  evidenceRefs: string[];
  evidence: MarginReviewFindingEvidence[];
  nextCheck: string;
}

type Translate = (message: string) => string;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function formatNumber(value: number, maximumFractionDigits = 2): string {
  return getNumberFormatter('en-US', {
    maximumFractionDigits,
    minimumFractionDigits: maximumFractionDigits === 2 ? 2 : 0
  }).format(value);
}

function numberEvidence(
  ref: string,
  label: string,
  value: unknown,
  unit: 'money' | 'shares' | 'percent' | 'count',
  translate: Translate
): MarginReviewFindingEvidence | null {
  const numeric = finiteNumber(value);
  if (numeric === null) return null;
  const formatted = unit === 'money'
    ? formatNumber(numeric, 2) + ' USD'
    : unit === 'shares'
      ? formatNumber(numeric, 4) + ' ' + translate('shares')
      : unit === 'percent'
        ? formatNumber(numeric, 1) + '%'
        : formatNumber(numeric, 0);
  return { ref, label: translate(label), value: formatted };
}

function booleanEvidence(
  ref: string,
  label: string,
  value: unknown,
  translate: Translate
): MarginReviewFindingEvidence | null {
  if (typeof value !== 'boolean') return null;
  return { ref, label: translate(label), value: translate(value ? 'Yes' : 'No') };
}

function textEvidence(
  ref: string,
  label: string,
  value: unknown,
  translate: Translate
): MarginReviewFindingEvidence | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  return { ref, label: translate(label), value: translate(value) };
}

function positionRecords(context: Record<string, unknown>): Array<Record<string, unknown>> {
  const requestedTicker = typeof context.focusTicker === 'string'
    ? context.focusTicker.trim().toUpperCase()
    : '';
  if (requestedTicker) {
    const focusPosition = asRecord(context.focusPosition);
    return focusPosition ? [focusPosition] : [];
  }
  const positions = [
    asRecord(context.focusPosition),
    ...(Array.isArray(context.otherOpenPositions) ? context.otherOpenPositions.map(asRecord) : [])
  ].filter((item): item is Record<string, unknown> => item !== null);
  const byTicker = new Map<string, Record<string, unknown>>();
  for (const position of positions) {
    const ticker = typeof position.ticker === 'string' ? position.ticker.trim().toUpperCase() : '';
    if (ticker && !byTicker.has(ticker)) byTicker.set(ticker, position);
  }
  return [...byTicker.values()].sort((a, b) =>
    String(a.ticker).localeCompare(String(b.ticker))
  );
}

function finding(
  input: Omit<MarginReviewFinding, 'evidenceRefs' | 'evidence'> & {
    evidence: Array<MarginReviewFindingEvidence | null>
  }
): MarginReviewFinding {
  const evidence = input.evidence.filter((item): item is MarginReviewFindingEvidence => item !== null);
  return {
    id: input.id,
    category: input.category,
    ticker: input.ticker,
    priority: input.priority,
    title: input.title,
    detail: input.detail,
    evidenceRefs: evidence.map(item => item.ref),
    evidence,
    nextCheck: input.nextCheck
  };
}

/**
 * Build the only findings eligible for presentation. Eligibility, priorities and
 * all financial wording are application-owned; the model can only add a bounded
 * explanation to one of these stable finding IDs.
 */
export function buildMarginReviewFindings(
  portfolioContext: unknown,
  translate: Translate = message => message
): MarginReviewFinding[] {
  const context = asRecord(portfolioContext);
  if (!context) return [];
  const findings: MarginReviewFinding[] = [];
  const account = asRecord(context.account);
  const valuation = asRecord(account?.valuation);
  const marginRisk = asRecord(account?.marginRisk);
  const positions = positionRecords(context);
  const requestedTicker = typeof context.focusTicker === 'string'
    ? context.focusTicker.trim()
    : '';
  const focusPosition = asRecord(context.focusPosition);
  const focusTicker = typeof focusPosition?.ticker === 'string' && focusPosition.ticker.trim()
    ? focusPosition.ticker.trim().toUpperCase()
    : requestedTicker.toUpperCase();
  const allocatedPositionRisk = asRecord(context.allocatedPositionRisk);
  if (
    focusTicker &&
    allocatedPositionRisk &&
    (allocatedPositionRisk.status === 'available' || allocatedPositionRisk.status === 'provisional') &&
    allocatedPositionRisk.riskLevel === 'Elevated'
  ) {
    findings.push(finding({
      id: 'allocated-position-risk-elevated:' + focusTicker,
      category: 'allocated-position-risk-elevated',
      ticker: focusTicker,
      priority: 'medium',
      title: translate('Allocated position risk estimate is elevated'),
      detail: translate("The application's existing allocated-position risk model classifies this estimate as Elevated. It allocates account-level cash and debt using the existing invested-cost weight and configured assumptions; it is not broker-reported per-position margin or a broker liquidation assessment."),
      evidence: [
        textEvidence('allocatedPositionRisk.riskLevel', 'Allocated position risk level', allocatedPositionRisk.riskLevel, translate),
        textEvidence('allocatedPositionRisk.quality', 'Allocated risk estimate quality', allocatedPositionRisk.quality, translate),
        numberEvidence('allocatedPositionRisk.equityRatioPct', 'Allocated position equity ratio', allocatedPositionRisk.equityRatioPct, 'percent', translate),
        textEvidence('allocatedPositionRisk.eligibleCollateralSource', 'Eligible collateral source', allocatedPositionRisk.eligibleCollateralSource, translate)
      ],
      nextCheck: translate('Verify the account cash and debt inputs, the complete position-lot allocation basis, and current broker margin requirements before relying on this estimate.')
    }));
  }

  if (marginRisk && (marginRisk.status === 'available' || marginRisk.status === 'provisional') && marginRisk.stopOutState === 'stop-out-breach') {
    findings.push(finding({
      id: 'stop-out-estimate-breach:PORTFOLIO',
      category: 'stop-out-estimate-breach',
      ticker: 'PORTFOLIO',
      priority: marginRisk.status === 'available' && marginRisk.quality === 'current' ? 'high' : 'medium',
      title: translate('Modeled stop-out buffer is breached'),
      detail: translate('The existing margin-risk calculation reports a stop-out breach from the supplied snapshot and assumptions. This is an application estimate, not a broker liquidation result.'),
      evidence: [
        textEvidence('account.marginRisk.stopOutState', 'Modeled stop-out state', marginRisk.stopOutState, translate),
        numberEvidence('account.marginRisk.stopOutBuffer', 'Modeled stop-out buffer', marginRisk.stopOutBuffer, 'money', translate),
        textEvidence('account.marginRisk.quality', 'Margin-risk data quality', marginRisk.quality, translate),
        textEvidence('account.marginRisk.eligibleCollateralSource', 'Eligible collateral source', marginRisk.eligibleCollateralSource, translate)
      ],
      nextCheck: translate('Verify current account equity and broker-reported margin requirements directly with the broker.')
    }));
  }

  if (marginRisk && (marginRisk.status === 'available' || marginRisk.status === 'provisional') && marginRisk.maintenanceState === 'maintenance-breach') {
    findings.push(finding({
      id: 'maintenance-estimate-breach:PORTFOLIO',
      category: 'maintenance-estimate-breach',
      ticker: 'PORTFOLIO',
      priority: marginRisk.status === 'available' && marginRisk.quality === 'current' ? 'high' : 'medium',
      title: translate('Modeled maintenance buffer is breached'),
      detail: translate('The existing margin-risk calculation reports a maintenance breach from the supplied snapshot and assumptions. This is an application estimate, not a broker margin-call or liquidation determination.'),
      evidence: [
        textEvidence('account.marginRisk.maintenanceState', 'Modeled maintenance state', marginRisk.maintenanceState, translate),
        numberEvidence('account.marginRisk.maintenanceBuffer', 'Modeled maintenance buffer', marginRisk.maintenanceBuffer, 'money', translate),
        textEvidence('account.marginRisk.quality', 'Margin-risk data quality', marginRisk.quality, translate),
        textEvidence('account.marginRisk.eligibleCollateralSource', 'Eligible collateral source', marginRisk.eligibleCollateralSource, translate)
      ],
      nextCheck: translate('Verify current account equity and broker-reported maintenance requirements directly with the broker.')
    }));
  }

  for (const position of positions) {
    const ticker = String(position.ticker).trim().toUpperCase();
    const reconciliation = asRecord(position.quantityReconciliation);
    if (
      reconciliation?.appMarginSharesMatchEntryLots === false &&
      finiteNumber(position.appMarginShares) !== null &&
      finiteNumber(position.entryLotShares) !== null
    ) {
      findings.push(finding({
        id: 'entry-lot-quantity-discrepancy:' + ticker,
        category: 'entry-lot-quantity-discrepancy',
        ticker,
        priority: 'medium',
        title: translate('Recorded margin quantity differs from open entry lots'),
        detail: translate('The app-recorded margin quantity does not reconcile to the available open entry-lot quantities. No cost-basis or position data has been changed.'),
        evidence: [
          numberEvidence('positions:' + ticker + '.appMarginShares', 'App margin shares', position.appMarginShares, 'shares', translate),
          numberEvidence('positions:' + ticker + '.entryLotShares', 'Open entry-lot shares', position.entryLotShares, 'shares', translate),
          booleanEvidence('positions:' + ticker + '.quantityReconciliation.appMarginSharesMatchEntryLots', 'Margin quantity matches entry lots', reconciliation.appMarginSharesMatchEntryLots, translate)
        ],
        nextCheck: translate('Reconcile the position quantity against its open entry lots and execution history.')
      }));
    }

    if (
      account?.brokerSnapshotCompleteness === 'complete' &&
      reconciliation?.appTotalSharesMatchBroker === false &&
      finiteNumber(position.appTotalShares) !== null &&
      finiteNumber(position.brokerReportedShares) !== null
    ) {
      findings.push(finding({
        id: 'broker-quantity-discrepancy:' + ticker,
        category: 'broker-quantity-discrepancy',
        ticker,
        priority: 'medium',
        title: translate('Complete broker snapshot differs from app total shares'),
        detail: translate('The complete current broker snapshot reports a different account-wide quantity than the app margin plus cash holdings.'),
        evidence: [
          numberEvidence('positions:' + ticker + '.appTotalShares', 'Total app shares', position.appTotalShares, 'shares', translate),
          numberEvidence('positions:' + ticker + '.brokerReportedShares', 'Broker-reported shares', position.brokerReportedShares, 'shares', translate),
          booleanEvidence('positions:' + ticker + '.quantityReconciliation.appTotalSharesMatchBroker', 'App total matches broker', reconciliation.appTotalSharesMatchBroker, translate)
        ],
        nextCheck: translate('Compare the current broker position rows with the app margin and cash holdings before changing any records.')
      }));
    }
  }

  const unpricedHoldings = finiteNumber(valuation?.unpricedHoldings);
  if (unpricedHoldings !== null && unpricedHoldings > 0) {
    const unpricedTickers = Array.isArray(valuation?.unpricedHoldingTickers)
      ? valuation.unpricedHoldingTickers.filter((value): value is string =>
        typeof value === 'string' && /^[A-Z0-9.^=-]{1,20}$/.test(value)
      )
      : [];
    findings.push(finding({
      id: 'unpriced-holdings:PORTFOLIO',
      category: 'unpriced-holdings',
      ticker: 'PORTFOLIO',
      priority: 'medium',
      title: translate('Unpriced holdings prevent complete portfolio exposure'),
      detail: translate('The snapshot contains positive-quantity holdings without usable market prices. Total holdings exposure and account equity are withheld rather than presented as complete.') +
        (unpricedTickers.length ? ' ' + translate('Affected tickers') + ': ' + [...new Set(unpricedTickers)].sort().join(', ') + '.' : ''),
      evidence: [
        numberEvidence('account.valuation.unpricedHoldings', 'Unpriced holdings', valuation?.unpricedHoldings, 'count', translate),
        numberEvidence('account.valuation.pricedHoldings', 'Priced holdings', valuation?.pricedHoldings, 'count', translate),
        textEvidence('account.valuation.portfolioExposureCompleteness', 'Portfolio exposure completeness', valuation?.portfolioExposureCompleteness, translate)
      ],
      nextCheck: translate('Restore valid market prices for the unpriced holdings, then refresh the portfolio snapshot.')
    }));
  } else if (
    valuation && (
      valuation.accountBalanceAvailable === false ||
      valuation.freeCashAvailable === false ||
      valuation.portfolioExposureCompleteness === 'incomplete'
    )
  ) {
    findings.push(finding({
      id: 'account-equity-unavailable:PORTFOLIO',
      category: 'account-equity-unavailable',
      ticker: 'PORTFOLIO',
      priority: 'medium',
      title: translate('Account equity or portfolio exposure is unavailable'),
      detail: translate('A required balance or holding-valuation input is missing, invalid, or incomplete, so the application cannot verify complete account equity and portfolio exposure from this snapshot.'),
      evidence: [
        booleanEvidence('account.valuation.accountBalanceAvailable', 'Account balance available', valuation.accountBalanceAvailable, translate),
        booleanEvidence('account.valuation.freeCashAvailable', 'Free cash input valid', valuation.freeCashAvailable, translate),
        textEvidence('account.valuation.portfolioExposureCompleteness', 'Portfolio exposure completeness', valuation.portfolioExposureCompleteness, translate),
        textEvidence('account.valuation.reliability', 'Valuation reliability', valuation.reliability, translate)
      ],
      nextCheck: translate('Refresh the broker account balances and holding prices, and verify the app free-cash input before relying on account equity.')
    }));
  }

  const categoryOrder: Record<MarginReviewFindingCategory, number> = {
    'allocated-position-risk-elevated': 2,
    'stop-out-estimate-breach': 0,
    'maintenance-estimate-breach': 1,
    'broker-quantity-discrepancy': 3,
    'entry-lot-quantity-discrepancy': 4,
    'unpriced-holdings': 5,
    'account-equity-unavailable': 6
  };
  const priorityOrder: Record<MarginReviewFindingPriority, number> = { high: 0, medium: 1 };
  return findings
    .sort((a, b) =>
      priorityOrder[a.priority] - priorityOrder[b.priority] ||
      categoryOrder[a.category] - categoryOrder[b.category] ||
      a.ticker.localeCompare(b.ticker) ||
      a.id.localeCompare(b.id)
    )
    .slice(0, 3);
}
