import type { PortfolioState } from '../../types/portfolio';

export interface TradesDeskPortfolioSelection {
  brokerExecutedTrades: PortfolioState['brokerExecutedTrades'];
  /** Positions are an allocator input only before broker executions exist. */
  positionsForAllocation: PortfolioState['positions'] | null;
  cashflows: PortfolioState['cashflows'];
  closedTrades: PortfolioState['closedTrades'];
  activeTrancheTypes: PortfolioState['activeTrancheTypes'];
  activeTrancheMixes: PortfolioState['activeTrancheMixes'];
  activeTrancheGuestAssignments: PortfolioState['activeTrancheGuestAssignments'];
  activeTrancheGuestAssignmentDetails: PortfolioState['activeTrancheGuestAssignmentDetails'];
  closedTradeAllocations: PortfolioState['closedTradeAllocations'];
}

/**
 * Select only the records used by the main Trades desk. Once broker executions
 * are authoritative, live position/quote updates are not an input to this view.
 */
export function selectTradesDeskPortfolioState(state: PortfolioState): TradesDeskPortfolioSelection {
  const hasBrokerExecutions = Array.isArray(state.brokerExecutedTrades) && state.brokerExecutedTrades.length > 0;
  return {
    brokerExecutedTrades: state.brokerExecutedTrades,
    positionsForAllocation: state.positions,
    cashflows: state.cashflows,
    closedTrades: state.closedTrades,
    activeTrancheTypes: state.activeTrancheTypes,
    activeTrancheMixes: state.activeTrancheMixes,
    activeTrancheGuestAssignments: state.activeTrancheGuestAssignments,
    activeTrancheGuestAssignmentDetails: state.activeTrancheGuestAssignmentDetails,
    closedTradeAllocations: state.closedTradeAllocations
  };
}

export function areTradesDeskPortfolioSelectionsEqual(
  previous: TradesDeskPortfolioSelection,
  next: TradesDeskPortfolioSelection
): boolean {
  const brokerExecutionsAreAuthoritative = Boolean(previous.brokerExecutedTrades?.length) &&
    Boolean(next.brokerExecutedTrades?.length);
  return previous.brokerExecutedTrades === next.brokerExecutedTrades &&
    (brokerExecutionsAreAuthoritative || previous.positionsForAllocation === next.positionsForAllocation) &&
    previous.cashflows === next.cashflows &&
    previous.closedTrades === next.closedTrades &&
    previous.activeTrancheTypes === next.activeTrancheTypes &&
    previous.activeTrancheMixes === next.activeTrancheMixes &&
    previous.activeTrancheGuestAssignments === next.activeTrancheGuestAssignments &&
    previous.activeTrancheGuestAssignmentDetails === next.activeTrancheGuestAssignmentDetails &&
    previous.closedTradeAllocations === next.closedTradeAllocations;
}

export interface BrokerReconciliationPortfolioSelection {
  cashflows: PortfolioState['cashflows'];
  transactionEvents: PortfolioState['transactionEvents'];
  closedTrades: PortfolioState['closedTrades'];
  positions: PortfolioState['positions'];
  cashCushion: PortfolioState['cashCushion'];
  brokerAccountInfo: PortfolioState['brokerAccountInfo'];
}

/** Live reconciliation inputs are selected only while its on-demand panel is mounted. */
export function selectBrokerReconciliationPortfolioState(
  state: PortfolioState
): BrokerReconciliationPortfolioSelection {
  return {
    cashflows: state.cashflows,
    transactionEvents: state.transactionEvents,
    closedTrades: state.closedTrades,
    positions: state.positions,
    cashCushion: state.cashCushion,
    brokerAccountInfo: state.brokerAccountInfo
  };
}

export function areBrokerReconciliationPortfolioSelectionsEqual(
  previous: BrokerReconciliationPortfolioSelection,
  next: BrokerReconciliationPortfolioSelection
): boolean {
  return previous.cashflows === next.cashflows &&
    previous.transactionEvents === next.transactionEvents &&
    previous.closedTrades === next.closedTrades &&
    previous.positions === next.positions &&
    previous.cashCushion === next.cashCushion &&
    previous.brokerAccountInfo === next.brokerAccountInfo;
}
