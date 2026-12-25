import { lazy, Suspense } from 'preact/compat';
import { AuthModal } from '../../components/AuthModal';
import { StartupOverlay } from '../../components/StartupOverlay';
import { ModalLoadingFallback } from '../../components/ModalLoadingFallback';
import { ToastViewport } from '../../components/ToastViewport';
import { PORTFOLIO_BACKUP_FILE_EXTENSION } from '../../services/portfolioBackupFile';
import { nonAuthFieldProps } from '../../ui/nonAuthFieldProps';
import type { AppShellState } from './useAppShellState';

const ExitComparisonModal = lazy(() =>
  import('../../components/ExitComparisonModal').then(({ ExitComparisonModal }) => ({ default: ExitComparisonModal }))
);
const BuyMoreModal = lazy(() =>
  import('../../components/BuyMoreModal').then(({ BuyMoreModal }) => ({ default: BuyMoreModal }))
);
const MarginIntelligenceModal = lazy(() =>
  import('../../components/MarginIntelligenceModal').then(({ MarginIntelligenceModal }) => ({ default: MarginIntelligenceModal }))
);
const MarketDepthModal = lazy(() =>
  import('../../components/MarketDepthModal').then(({ MarketDepthModal }) => ({ default: MarketDepthModal }))
);
export function AppModalHost({ shell }: { shell: AppShellState }) {
  const {
    applicationRuntime,
    authOpen,
    currentUser,
    permissions,
    backupImportInputRef,
    toasts,
    startupState,
    exitComparisonRequest,
    buyMoreRequest,
    marginIntelligence,
    marketDepthTicker,
    setMarketDepthTicker,
    closeMarginIntelligence,
    refreshMarginIntelligence,
    closeExitComparison,
    closeBuyMore
  } = shell;
  return (
    <>
      {/* Authentication is part of the application tree, not a second Preact root. */}
      <div id="auth-container" class={"auth-overlay " + (authOpen ? "auth-overlay-open" : "")}>
        <AuthModal isOpen={authOpen} onSaveSecret={(secret) => applicationRuntime.auth.saveGatewaySecret(secret)} />
      </div>
      {exitComparisonRequest && <Suspense fallback={<ModalLoadingFallback />}>
        <ExitComparisonModal
          key={`${currentUser?.id || 'local'}:${exitComparisonRequest.ticker || 'portfolio'}`}
          initialTicker={exitComparisonRequest.ticker}
          storageKey={`portfolio-terminal:exit-comparison:v1:${currentUser?.id || 'local'}`}
          onClose={closeExitComparison}
        />
      </Suspense>}
      {buyMoreRequest && <Suspense fallback={<ModalLoadingFallback />}>
        <BuyMoreModal
          key={`${currentUser?.id || 'local'}:${buyMoreRequest.ticker || 'portfolio'}`}
          initialTicker={buyMoreRequest.ticker}
          storageKey={`portfolio-terminal:buy-more:v1:${currentUser?.id || 'local'}`}
          onClose={closeBuyMore}
        />
      </Suspense>}
      {permissions.canViewMarginDesk && marginIntelligence && <Suspense fallback={<ModalLoadingFallback />}><MarginIntelligenceModal data={marginIntelligence} onClose={closeMarginIntelligence} onRefresh={refreshMarginIntelligence} /></Suspense>}
      {permissions.isAdmin && marketDepthTicker && <Suspense fallback={<ModalLoadingFallback />}><MarketDepthModal key={`${marketDepthTicker}:${currentUser?.id || ''}`} ticker={marketDepthTicker} sessionKey={`admin:${currentUser?.id || ''}`} onClose={() => setMarketDepthTicker(null)} /></Suspense>}
      <ToastViewport toasts={toasts} />
      {permissions.canManageBackups && <input
        {...nonAuthFieldProps}
        ref={backupImportInputRef}
        type="file"
        id="importFileInput"
        class="hidden"
        accept={PORTFOLIO_BACKUP_FILE_EXTENSION}
        onChange={(event: Event) => {
          const input = event.currentTarget as HTMLInputElement;
          const file = input.files?.[0];
          input.value = '';
          if (file && permissions.canManageBackups) void applicationRuntime.sync.importBackup(file);
        }}
      />}
      {startupState.visible && <StartupOverlay
        failed={startupState.failed}
        onRetry={() => { void applicationRuntime.auth.retryStartup(); }}
        onContinueOffline={() => { void applicationRuntime.auth.continueOffline(); }}
        onRepair={() => { void applicationRuntime.auth.repairBrowserCache(); }}
      />}
    </>
  );
}
