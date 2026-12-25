import { addBrokerEventListener, type BrokerEventPayloads } from './brokerEventBus';
import type { AuthUser, GuestPortfolioPublication } from './api';
import { getActiveTranchesFromTrades } from '../domain/freedomPortfolio';
import { createGuestTrancheAssignmentId } from '../domain/guestTrancheAssignmentIds';
import type {
  ActiveBrokerTranche,
  ActiveTrancheGuestAssignmentDetail,
  PortfolioState
} from '../types/portfolio';
import {
  buildClosedTradeAllocationUpdate,
  buildClosedTradeGuestLedgerUpsertsForState,
  buildGuestPortfolioPublications,
  getActiveTrancheGuestCashQuantity,
  normalizeLegacyActiveTrancheGuestAssignments
} from './guestPortfolioAssignmentHelpers';

export interface GuestPortfolioAssignmentRuntimeDependencies {
  getAccountRole: () => 'admin' | 'guest' | null;
  requireAdmin: (action: string) => Promise<boolean>;
  getState: () => PortfolioState;
  setState: (updates: Partial<PortfolioState>) => void;
  persistState: (state: PortfolioState) => void;
  pushState: () => void | Promise<unknown>;
  listUsers: () => Promise<AuthUser[]>;
  publishBatch: (publications: GuestPortfolioPublication[]) => Promise<void>;
  renderBoard: () => void;
  showToast: (message: string, tone?: 'error') => void;
  logError: (message: string, error: unknown) => void;
  logAppMessage: (message: string) => void;
  now?: () => number;
  getActiveTranches?: typeof getActiveTranchesFromTrades;
}

export interface GuestPortfolioAssignmentRuntime {
  bind: () => () => void;
  setBrokerTradeHistoryLoaded: (loaded: boolean) => void;
  publishGuestPortfolioSnapshots: () => Promise<void>;
  handleSetClosedTradeAllocation: (detail: BrokerEventPayloads['broker:set-closed-trade-allocation']) => Promise<void>;
  handleAssignActiveTrancheGuest: (detail: BrokerEventPayloads['broker:assign-active-tranche-guest']) => Promise<void>;
}

/**
 * Coordinates administrator guest-assignment commands and serialized projection
 * publication. Portfolio state remains owned by the application store; all
 * persistence, authorization, and API operations are injected.
 */
export function createGuestPortfolioAssignmentRuntime(
  dependencies: GuestPortfolioAssignmentRuntimeDependencies
): GuestPortfolioAssignmentRuntime {
  const getNow = dependencies.now || Date.now;
  const getActiveTranches = dependencies.getActiveTranches || getActiveTranchesFromTrades;


let guestPortfolioPublishQueue: Promise<void> = Promise.resolve();
let brokerTradeHistoryLoaded = false;

/** Publish current cash-backed holdings plus durable assignment lifecycle updates.
 * The server retains closed/unassigned rows; only a guest can read their own ledger. */
const publishGuestPortfolioSnapshots = (): Promise<void> => {
  if (dependencies.getAccountRole() !== 'admin') return Promise.resolve();
  const operation = guestPortfolioPublishQueue.then(async () => {
    if (dependencies.getAccountRole() !== 'admin') return;
    let current = dependencies.getState();
    if (!current.brokerAccountInfo?.loaded ||
      current.brokerAccountInfo.quality === 'partial' ||
      (current.brokerAccountInfo.positionIntegrityIssues?.length || 0) > 0 ||
      current.brokerAccountInfo.status === 'stale' ||
      current.brokerAccountInfo.status === 'unavailable' ||
      !Array.isArray(current.brokerAccountInfo.positions) ||
      !brokerTradeHistoryLoaded || !Array.isArray(current.brokerExecutedTrades)) return;

    const activeTranches = getActiveTranches(current.brokerExecutedTrades, current.brokerAccountInfo);
    const guests = (await dependencies.listUsers()).filter((user) => user.role === 'guest');
    const updatedAt = getNow();
    const { assignmentDetails, migrated: migratedLegacyAssignments } =
      normalizeLegacyActiveTrancheGuestAssignments(current, activeTranches, updatedAt);


    if (migratedLegacyAssignments) {
      dependencies.setState({ activeTrancheGuestAssignmentDetails: assignmentDetails });
      current = dependencies.getState();
      dependencies.persistState(current);
      void dependencies.pushState();
    }

    // Closed Trades rows can be assigned directly after the broker sale. Mirror
    // those cash-funded quantities into the same guest-only durable LOTS ledger.
    const closedTradeLedgerUpserts = buildClosedTradeGuestLedgerUpsertsForState(current, updatedAt);
    const publications = buildGuestPortfolioPublications(
      guests,
      activeTranches,
      current,
      closedTradeLedgerUpserts,
      updatedAt
    );
    await dependencies.publishBatch(publications);
  });
  guestPortfolioPublishQueue = operation.catch((error) => {
    dependencies.logError('Unable to publish guest portfolio projections:', error);
    dependencies.logAppMessage('[Guest Portfolio Sync Error]: Assigned holdings and history could not be refreshed.');
  });
  return guestPortfolioPublishQueue;
};

const handleSetClosedTradeAllocation = async (detail: BrokerEventPayloads['broker:set-closed-trade-allocation']): Promise<void> => {
  if (!(await dependencies.requireAdmin('edit closed-trade classifications'))) return;
  const rowId = String(detail?.rowId || '').trim();
  const requested = detail?.allocation;
  const fundingType = requested?.fundingType;
  if (!rowId || rowId.length > 600 ||
      (fundingType !== 'cash' && fundingType !== 'margin' && fundingType !== 'mix')) return;

  const cashInput = Number(requested?.cashQuantity);
  const marginInput = Number(requested?.marginQuantity);
  if (!Number.isFinite(cashInput) || !Number.isFinite(marginInput) || cashInput < 0 || marginInput < 0) {
    dependencies.showToast('Enter valid cash and margin share quantities.', 'error');
    return;
  }
  const cashQuantity = fundingType === 'cash' ? cashInput
    : fundingType === 'margin' ? 0 : cashInput;
  const marginQuantity = fundingType === 'cash' ? 0 : marginInput;
  const guestId = cashQuantity > 0 ? String(requested?.guestId || '').trim() : '';

  if (guestId) {
    let users;
    try {
      users = await dependencies.listUsers();
    } catch (error) {
      dependencies.logError('Could not verify guest account before updating closed-trade allocation:', error);
      dependencies.showToast('Could not verify guest account.', 'error');
      return;
    }
    if (!users.some((user) => user.id === guestId && user.role === 'guest')) {
      dependencies.showToast('Select an existing guest account.', 'error');
      return;
    }
  }

  const current = dependencies.getState();
  const closedTradeAllocations = { ...(current.closedTradeAllocations || {}) };
  closedTradeAllocations[rowId] = buildClosedTradeAllocationUpdate(
    current.closedTradeAllocations?.[rowId],
    fundingType,
    cashQuantity,
    marginQuantity,
    guestId,
    getNow()
  );
  dependencies.setState({ closedTradeAllocations });
  
  dependencies.persistState(dependencies.getState());
  void dependencies.pushState();
  void publishGuestPortfolioSnapshots();
  dependencies.renderBoard();
};

const handleAssignActiveTrancheGuest = async (detail: BrokerEventPayloads['broker:assign-active-tranche-guest']): Promise<void> => {
  if (!(await dependencies.requireAdmin('assign cash tranches to guests'))) return;
  const trancheId = String(detail?.trancheId || '').trim();
  const guestId = String(detail?.guestId || '').trim();
  if (!trancheId) return;

  const current = dependencies.getState();
  let candidateTranche: ActiveBrokerTranche | null = null;
  let candidateCashQuantity = 0;
  if (guestId) {
    const trades = Array.isArray(current.brokerExecutedTrades) ? current.brokerExecutedTrades : undefined;
    candidateTranche = getActiveTranches(trades, current.brokerAccountInfo)
      .find((item) => item.id === trancheId) || null;
    if (!candidateTranche) {
      dependencies.showToast('Only an active purchase tranche can be linked to a guest.', 'error');
      return;
    }
    candidateCashQuantity = getActiveTrancheGuestCashQuantity(candidateTranche, current);
    if (!Number.isFinite(candidateCashQuantity) || candidateCashQuantity <= 0) {
      dependencies.showToast('Only a tranche with a positive cash allocation can be linked to a guest.', 'error');
      return;
    }

    let users;
    try {
      users = await dependencies.listUsers();
    } catch (error) {
      dependencies.logError('Could not verify guest account before assigning an active tranche:', error);
      dependencies.showToast('Could not verify guest account.', 'error');
      return;
    }
    if (!users.some((user) => user.id === guestId && user.role === 'guest')) {
      dependencies.showToast('Select an existing guest account.', 'error');
      return;
    }
  }

  const assignments = { ...(current.activeTrancheGuestAssignments || {}) };
  const assignmentDetails: Record<string, ActiveTrancheGuestAssignmentDetail> = {
    ...(current.activeTrancheGuestAssignmentDetails || {})
  };
  if (guestId && candidateTranche) {
    const previous = assignmentDetails[trancheId];
    assignments[trancheId] = guestId;
    if (current.activeTrancheGuestAssignments?.[trancheId] !== guestId ||
        previous?.guestId !== guestId || !previous.assignmentId) {
      assignmentDetails[trancheId] = {
        assignmentId: createGuestTrancheAssignmentId(),
        guestId,
        assignedAt: getNow(),
        assignedQuantity: candidateCashQuantity
      };
    }
  } else {
    delete assignments[trancheId];
    delete assignmentDetails[trancheId];
  }

  dependencies.setState({
    activeTrancheGuestAssignments: assignments,
    activeTrancheGuestAssignmentDetails: assignmentDetails
  });
  
  dependencies.persistState(dependencies.getState());
  void dependencies.pushState();
  void publishGuestPortfolioSnapshots();
  dependencies.renderBoard();
};


  const bind = (): (() => void) => {
    const disposers = [
      addBrokerEventListener('broker:set-closed-trade-allocation', (detail) => {
        void handleSetClosedTradeAllocation(detail);
      }),
      addBrokerEventListener('broker:assign-active-tranche-guest', (detail) => {
        void handleAssignActiveTrancheGuest(detail);
      })
    ];
    return () => disposers.forEach((dispose) => dispose());
  };

  return {
    bind,
    setBrokerTradeHistoryLoaded: (loaded) => { brokerTradeHistoryLoaded = loaded; },
    publishGuestPortfolioSnapshots,
    handleSetClosedTradeAllocation,
    handleAssignActiveTrancheGuest
  };
}
