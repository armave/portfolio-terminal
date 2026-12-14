import { setBoardTitle } from './uiStateStore';
export { resolvePositionEntryDate } from '../domain/portfolioSelectors';
import { formatUSD } from '../utils/formatters';
import {
  BrokerAssumptions,
  BoardState
} from '../types/portfolio';

export type {
  BoardState
};

const NON_POSITION_VIEWS = new Set(['COMBINED', 'CASH_CUSHION', 'BALANCE', 'CLOSED_HISTORY', 'GUEST_HISTORY', 'RISK', 'SETTINGS']);

function formatMarginTargetDifference(targetPrice: number, currentPrice: number): string {
  if (!Number.isFinite(targetPrice) || targetPrice <= 0 ||
      !Number.isFinite(currentPrice) || currentPrice <= 0) {
    return '';
  }

  const differencePercent = ((targetPrice - currentPrice) / currentPrice) * 100;
  if (!Number.isFinite(differencePercent)) return '';
  return `${differencePercent >= 0 ? '+' : ''}${differencePercent.toFixed(2)}%`;
}

export function resolveActiveView(state: BoardState): string {
  let currentView = state.activeView;
  if (!currentView || (!NON_POSITION_VIEWS.has(currentView) && !state.positions?.[currentView])) {
    currentView = 'COMBINED';
  }
  return currentView;
}

interface RenderSummaryCardsOptions {
  rules: BrokerAssumptions;
  onRenderAnalystConsensus?: (ticker: string) => void;
}


function renderSummaryCards(
  state: BoardState,
  options: RenderSummaryCardsOptions
): void {
  const { rules, onRenderAnalystConsensus } = options;
  if (!rules) return;

  const tickers = Object.keys(state.positions || {});
  const isCombined = state.activeView === 'COMBINED' || (tickers.length !== 1 && !state.positions?.[state.activeView || '']);

  if (isCombined) {
    setBoardTitle({
      title: tickers.length > 0
        ? `COMBINED PORTFOLIO (${tickers.length} Positions)`
        : 'NO ACTIVE MARGIN POSITIONS',
      showDailyMove: true,
      shareCount: undefined,
      dailyMovePercent: undefined,
      dailyMoveUsdText: undefined,
      marginPtValue: '',
      marginPtReturnText: '',
      marginPtTitle: ''
    });

    if (typeof onRenderAnalystConsensus === 'function' && tickers[0]) {
      onRenderAnalystConsensus(tickers[0]);
    }


  } else {
    const pos = (state.activeView ? state.positions?.[state.activeView] : undefined) || state.positions?.[tickers[0]];
    if (!pos) return;


    const dailyMoveUsdText = pos.quoteDetails?.currency?.trim().toUpperCase() === 'USD' &&
      typeof pos.quoteDetails?.change === 'number' && Number.isFinite(pos.quoteDetails.change)
      ? `${pos.quoteDetails.change > 0 ? '+' : ''}${formatUSD(pos.quoteDetails.change)}`
      : undefined;

    setBoardTitle({
      title: pos.ticker,
      showDailyMove: false,
      shareCount: pos.shares,
      dailyMovePercent: Number.isFinite(pos.quoteDetails?.changePercent)
        ? pos.quoteDetails?.changePercent
        : undefined,
      dailyMoveUsdText,
      marginPtValue: formatUSD(pos.pt),
      marginPtReturnText: formatMarginTargetDifference(pos.pt, pos.currentPrice),
      marginPtTitle: `Margin position target price: ${formatUSD(pos.pt)}.`
    });

    if (typeof onRenderAnalystConsensus === 'function') {
      onRenderAnalystConsensus(pos.ticker);
    }


  }
}

export interface RenderBoardOptions {
  rules: BrokerAssumptions;
  onRenderAnalystConsensus?: (ticker: string) => void;
  onUpdateCombinedBreakeven?: () => void;
  lastDeskView?: string | null;
  onUpdateLastDeskView?: (view: string) => void;
}

export function renderBoard(state: BoardState, options: RenderBoardOptions): void {
  const {
    rules,
    onRenderAnalystConsensus = () => { },
    onUpdateCombinedBreakeven = () => { },
    onUpdateLastDeskView = () => { }
  } = options;

  if (!rules) return;

  const tickers = Object.keys(state.positions || {});
  const currentView = resolveActiveView(state);

  const isCushionActive = currentView === 'CASH_CUSHION' || currentView === 'BALANCE';
  const isClosedHistoryActive = currentView === 'CLOSED_HISTORY';
  const isGuestHistoryActive = currentView === 'GUEST_HISTORY';
  const isRiskDeskActive = currentView === 'RISK';
  const isSettingsActive = currentView === 'SETTINGS';

  // Hidden desks do not need their derived metrics or insights panel refreshed.
  // They will be updated when the user returns to a position/combined desk.
  if (!isCushionActive && !isClosedHistoryActive && !isGuestHistoryActive && !isRiskDeskActive && !isSettingsActive) {
    onUpdateCombinedBreakeven();
  }


  if (isCushionActive) {
    
    onUpdateLastDeskView('CASH_CUSHION');
    return;
  }

  if (isClosedHistoryActive) {
    onUpdateLastDeskView('CLOSED_HISTORY');
    return;
  }

  if (isGuestHistoryActive) {
    onUpdateLastDeskView('GUEST_HISTORY');
    return;
  }

  if (isRiskDeskActive) {
    onUpdateLastDeskView('RISK');
    return;
  }

  if (isSettingsActive) {
    onUpdateLastDeskView('SETTINGS');
    return;
  }

  if (isRiskDeskActive) {
    onUpdateLastDeskView('RISK');
    return;
  }

  onUpdateLastDeskView(currentView);


  if (tickers.length === 0) return;

  renderSummaryCards(state, {
    rules,
    onRenderAnalystConsensus
  });
}
