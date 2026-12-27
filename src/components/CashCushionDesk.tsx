import { emitBrokerEvent } from '../services/brokerEventBus';
import { emitUiEvent } from '../ui/uiEventBus';
import {
  CashCushionGuestStocks,
  CashCushionHoldingsSummary,
  CashCushionHoldingsTable,
  CashCushionPurchaseLots
} from '../features/cashCushion';
import { GuestPortfolioOverview } from './GuestPortfolioOverview';
import { DeskLoading } from './DeskLoading';
import { DeskPageHeader } from './DeskPageHeader';
import { getAppLanguage, translateText } from '../services/i18n';
import { brokerAdapterRegistry } from '../services/brokerAdapters/registry';
import {
  useCashCushionDeskViewModel
} from './cashCushion/useCashCushionDeskViewModel';
import {
  CashCushionDeskActivityIndicators,
  CashCushionDeskBalanceAdjustments,
  CashCushionDeskStatusPanels
} from './cashCushion/CashCushionDeskPanels';

const freedomBrokerAdapter = brokerAdapterRegistry.get('freedom-tradenet');

export function CashCushionDesk({ showActiveTranches = false, isAdmin = false, guestUserId, isActive = true }: { showActiveTranches?: boolean; isAdmin?: boolean; guestUserId?: string; isActive?: boolean } = {}) {
  const vm = useCashCushionDeskViewModel({
    showActiveTranches,
    isAdmin,
    guestUserId,
    isActive,
    freedomBrokerAdapter
  });

  if (vm.isLoading) {
    return <DeskLoading
      title={translateText('Preparing balance', getAppLanguage())}
      message={translateText('Loading the latest broker account snapshot…', getAppLanguage())}
      accent="cyan"
    />;
  }

  return (
    <div class="desk-page-content min-w-0">
      <style>{`
        @keyframes guest-stock-card-enter {
          from { opacity: 0; transform: translateY(6px); }
          to { opacity: 1; transform: translateY(0); }
        }
        .guest-stock-card-enter {
          animation: guest-stock-card-enter 180ms ease-out both;
        }
        @media (prefers-reduced-motion: reduce) {
          .guest-stock-card-enter { animation: none; }
        }
      `}</style>
      <DeskPageHeader
        title={translateText(guestUserId ? 'MY STOCKS' : isAdmin ? 'Holdings' : 'BALANCE', getAppLanguage())}
        trailing={<CashCushionDeskActivityIndicators vm={vm} />}
      />

      {guestUserId && vm.guestHoldings.length > 1 && (
        <GuestPortfolioOverview holdings={vm.guestHoldings} />
      )}

      <CashCushionDeskStatusPanels vm={vm} />

      {isAdmin && <CashCushionHoldingsSummary
        holdings={vm.holdings}
        pricedHoldingCount={vm.pricedHoldingCount}
        unpricedHoldingCount={vm.unpricedHoldingCount}
        stocksTotal={vm.stocksTotal}
        balanceSync={vm.balanceSync}
        fundingSummary={vm.fundingSummary}
        showActiveTranches={showActiveTranches}
        brokerExecutionHistory={vm.brokerExecutionHistory}
        executedTradesCount={vm.executedTrades.length}
        activeTrancheCount={vm.activeTranches.length}
      />}

      <div class="space-y-2">
        {guestUserId ? (
          <CashCushionGuestStocks
            guestCards={vm.guestStockCards}
            hasGuestPortfolioSnapshot={Boolean(vm.state.guestPortfolioSnapshot)}
            guestSyncStatus={vm.guestSyncStatus}
            refreshIntervalMs={vm.refreshIntervalMs}
            isAdmin={isAdmin}
          />
        ) : (
          <CashCushionHoldingsTable
            isAdmin={isAdmin}
            guestUserId={guestUserId}
            holdings={vm.holdings}
            displayHoldingRows={vm.displayHoldingRows}
            filteredDisplayHoldingRows={vm.filteredDisplayHoldingRows}
            visibleDisplayTableRows={vm.cashHoldingTableRows}
            cashHoldingsPagination={vm.cashHoldingsPagination}
            holdingSearchInputRef={vm.holdingSearchInputRef}
            holdingSearchQuery={vm.holdingSearchQuery}
            holdingSortKey={vm.holdingSortKey}
            holdingSortDirection={vm.holdingSortDirection}
            unpricedOnly={vm.unpricedOnly}
            hasActiveHoldingFilters={vm.hasActiveHoldingFilters}
            stocksTotal={vm.stocksTotal}
            pricedHoldingCount={vm.pricedHoldingCount}
            unpricedHoldingCount={vm.unpricedHoldingCount}
            marketDepthAvailable={vm.marketDepthAvailable}
            onSearchQueryChange={vm.setHoldingSearchQuery}
            onSortKeyChange={vm.setHoldingSortKey}
            onToggleSortDirection={() => vm.setHoldingSortDirection((current) => current === 'asc' ? 'desc' : 'asc')}
            onToggleUnpricedOnly={() => vm.setUnpricedOnly((current) => !current)}
            onResetFilters={vm.resetHoldingFilters}
            onMarketDepthRequest={(ticker) => emitUiEvent('market:depth-request', { ticker })}
          />
        )}

        <CashCushionDeskBalanceAdjustments vm={vm} />

        {showActiveTranches && <CashCushionPurchaseLots
          activeTranches={vm.activeTranches}
          rows={vm.purchaseLotRows}
          activeTranchePagination={vm.activeTranchePagination}
          activeTranchesExpanded={vm.activeTranchesExpanded}
          onToggleExpanded={() => vm.setActiveTranchesExpanded(!vm.activeTranchesExpanded)}
          brokerAccountStatus={vm.state.brokerAccountInfo?.status}
          brokerAccountLoaded={vm.state.brokerAccountInfo?.loaded === true}
          executedTradesCount={vm.executedTrades.length}
          guestUsers={vm.guestUsers}
          guestUsersLoading={vm.guestUsersLoading}
          guestDirectoryStatus={vm.guestDirectory.status}
          guestDirectoryError={vm.guestDirectory.error}
          onRetryGuestUsers={vm.retryGuestUsers}
          onAssignGuest={(trancheId, guestId) => emitBrokerEvent('broker:assign-active-tranche-guest', { trancheId, guestId })}
        />}
      </div>
    </div>
  );
}
