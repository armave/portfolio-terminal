import { memo } from 'preact/compat';
import { useEffect, useState } from 'preact/hooks';
import { TablePagination } from './TablePagination';
import { sliceTablePage, useTablePagination } from '../ui/useTablePagination';
import {
  calculateAccruedFees,
  calculatePostSaleBalanceFloorHorizon,
  calculateProjectedAccountBalanceAfterSale,
  calculateProjectedDebt,
  MAX_POST_SALE_BALANCE_FLOOR_SEARCH_DAYS
} from '../domain/portfolio';
import { getUsEquityProjectionDates } from '../domain/tradingCalendar';
import { formatUSD } from '../utils/formatters';
import { useActiveView, usePortfolioSelector } from '../store/portfolioStore';
import { arePortfolioPositionsFinanciallyEqual, getPortfolioNetSaleProceeds, getPortfolioProjectionBasisStatus, getPortfolioProjectionInputs, getPortfolioProjectionTickers } from '../domain/portfolioSelectors';
import { getAppLanguage, translateText } from '../services/i18n';
import { normalizePortfolioSettings } from '../domain/portfolioSettings';
import { isValidFreeCashInput, isValidSignedAccountBalance } from '../domain/portfolioValuation';
import type { BoardState, PortfolioState } from '../types/portfolio';

const PROJECTION_BASIS_UNAVAILABLE_COPY = 'NET and fee projections are unavailable because open lots are incomplete or do not match saved position quantities. Reconcile cost basis before relying on projected returns.';

type ProjectionStoreSlice = Pick<
  PortfolioState,
  | 'positions'
  | 'balance'
  | 'cashBalance'
  | 'brokerAssumptions'
  | 'portfolioSettings'
  | 'realizedMarginCharged'
  | 'startDate'
> & {
  freeCash: PortfolioState['cashCushion']['freeCash'] | undefined;
};

function selectProjectionStoreSlice(state: PortfolioState): ProjectionStoreSlice {
  return {
    positions: state.positions,
    balance: state.balance,
    cashBalance: state.cashBalance,
    brokerAssumptions: state.brokerAssumptions,
    portfolioSettings: state.portfolioSettings,
    realizedMarginCharged: state.realizedMarginCharged,
    startDate: state.startDate,
    freeCash: state.cashCushion?.freeCash
  };
}

function areProjectionStoreSlicesEqual(
  previous: ProjectionStoreSlice,
  next: ProjectionStoreSlice
): boolean {
  return arePortfolioPositionsFinanciallyEqual(previous.positions, next.positions) &&
    previous.balance === next.balance &&
    previous.cashBalance === next.cashBalance &&
    previous.brokerAssumptions === next.brokerAssumptions &&
    previous.portfolioSettings === next.portfolioSettings &&
    previous.realizedMarginCharged === next.realizedMarginCharged &&
    previous.startDate === next.startDate &&
    previous.freeCash === next.freeCash;
}

function ProjectionsTableView() {
  const state = usePortfolioSelector(
    selectProjectionStoreSlice,
    areProjectionStoreSlicesEqual
  );
  const activeView = useActiveView();
  const projectionState = {
    positions: state.positions,
    balance: state.balance,
    realizedMarginCharged: state.realizedMarginCharged,
    startDate: state.startDate,
    activeView
  } as BoardState;
  const projectionBasisStatus = getPortfolioProjectionBasisStatus(projectionState);
  const hasCompleteProjectionBasis = projectionBasisStatus.status !== 'unavailable';
  const [calculationClock, setCalculationClock] = useState(() => Date.now());

  useEffect(() => {
    const intervalId = window.setInterval(() => setCalculationClock(Date.now()), 60_000);
    return () => window.clearInterval(intervalId);
  }, []);
  const { gross, totalComms, debtToUse, marginChargedToUse, entryDate, dailyRate } =
    getPortfolioProjectionInputs(projectionState, state.brokerAssumptions);
  const liquidatedTickers = getPortfolioProjectionTickers(projectionState);
  const netSaleProceeds = getPortfolioNetSaleProceeds(
    projectionState,
    state.brokerAssumptions,
    liquidatedTickers
  );
  const portfolioSettings = normalizePortfolioSettings(state.portfolioSettings);
  const freeCashInput = state.freeCash === undefined
    ? state.cashBalance
    : state.freeCash;
  const freeCash = isValidFreeCashInput(freeCashInput)
    ? Number(freeCashInput ?? 0)
    : Number.NaN;
  const signedBalance = isValidSignedAccountBalance(state.balance)
    ? Number(state.balance)
    : Number.NaN;
  const hasProjection = debtToUse > 0 || gross > 0;
  const balanceFloorHorizon = hasProjection && netSaleProceeds !== null
    ? calculatePostSaleBalanceFloorHorizon({
      signedBalance,
      freeCash,
      netSaleProceeds,
      minimumRemainingBalanceUsd: portfolioSettings.breakevenMinimumRemainingBalanceUsd
    }, dailyRate, MAX_POST_SALE_BALANCE_FLOOR_SEARCH_DAYS)
    : { status: 'unavailable' as const };
  const balanceFloorDays = balanceFloorHorizon.status === 'breach'
    ? balanceFloorHorizon.days
    : undefined;
  const projectionItems = hasProjection
    ? getUsEquityProjectionDates(new Date(calculationClock), entryDate, balanceFloorDays, 'balance-floor')
    : [];
  const pagination = useTablePagination('portfolio-projection', projectionItems.length, 10);
  const visibleItems = sliceTablePage(projectionItems, pagination.currentPage, pagination.pageSize);

  useEffect(() => {
    pagination.setPage(1);
  }, [gross, totalComms, debtToUse, marginChargedToUse, entryDate, dailyRate, state.balance, freeCash, netSaleProceeds, portfolioSettings.breakevenMinimumRemainingBalanceUsd]);

  if (!hasProjection) {
    return (
      <tr>
        <td colSpan={4} class="py-4 text-center text-slate-500 italic">
          {projectionBasisStatus.status === 'unavailable'
            ? translateText(PROJECTION_BASIS_UNAVAILABLE_COPY, getAppLanguage())
            : translateText('No active position to project.', getAppLanguage())}
        </td>
      </tr>
    );
  }

  return (
    <>
      {projectionBasisStatus.status === 'unavailable' && (
        <tr class="border-b border-amber-800/50 bg-amber-950/15">
          <td colSpan={4} class="px-2 py-2 text-left text-[10px] leading-relaxed text-amber-200">
            {translateText(PROJECTION_BASIS_UNAVAILABLE_COPY, getAppLanguage())}
          </td>
        </tr>
      )}
      {visibleItems.map((item, idx) => {
        const { date, daysFromToday, kind } = item;
        const dateFormatted = date.toLocaleDateString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
          weekday: 'short',
          month: 'short',
          day: 'numeric'
        });

        if (kind === 'entry') {
          return (
            <tr key={`entry-${daysFromToday}-${idx}`} class="projection-page-row border-b border-slate-800/50 text-slate-500">
              <td class="sticky left-0 z-10 border-r border-slate-800/80 bg-slate-950/95 py-1 px-1 text-left projection-date-cell shadow-md">
                <span class="text-[10px] font-medium text-slate-400">{translateText('Entry', getAppLanguage())}</span>
                <span class="whitespace-nowrap text-[10px] text-slate-500 font-mono">{dateFormatted}</span>
              </td>
              <td colSpan={3} class="projection-entry-cell py-1 px-1 text-[10px] italic text-center">
                <span class="projection-entry-description">
                  {translateText('Position opened', getAppLanguage())}
                </span>
              </td>
            </tr>
          );
        }

        const projectedDebt = calculateProjectedDebt(debtToUse, dailyRate, daysFromToday);
        const additionalAccrual = projectedDebt - Math.abs(debtToUse);
        const feesAndCommissions = hasCompleteProjectionBasis
          ? calculateAccruedFees(totalComms, marginChargedToUse, additionalAccrual)
          : null;
        const projectedNet = feesAndCommissions === null
          ? null
          : Number((gross - feesAndCommissions).toFixed(2));
        const net = projectedNet === null ? null : kind === 'breakeven' ? 0 : projectedNet;
        const dailyFee = hasCompleteProjectionBasis ? projectedDebt * dailyRate : null;
        const projectedAccountBalance = netSaleProceeds !== null &&
          Number.isFinite(signedBalance) &&
          Number.isFinite(freeCash)
          ? calculateProjectedAccountBalanceAfterSale(
            signedBalance, freeCash, netSaleProceeds, dailyRate, daysFromToday
          )
          : null;

        const rowClass = kind === 'today'
          ? 'bg-slate-900/80 font-bold'
          : kind === 'balance-floor'
            ? 'bg-amber-950/30 font-bold'
            : 'hover:bg-slate-900/40';
        const netClass = net === null ? 'text-slate-500' : net >= 0 ? 'text-emerald-400' : 'text-rose-400';
        const netSign = net !== null && net >= 0 ? '+' : '';

        let badgeClass = 'text-xs text-slate-500 font-mono';
        let badgeText = (item.label || `+${daysFromToday}d`).replace(/^\(|\)$/g, '');

        if (kind === 'today') {
          badgeClass = 'text-xs text-sky-400 font-mono';
          badgeText = translateText('TODAY', getAppLanguage());
        } else if (kind === 'next-trading-day' || kind === 'week-end') {
          badgeClass = 'text-xs text-slate-400 font-mono';
          const defaultTag = kind === 'week-end'
            ? translateText('EOW · +{days}d', getAppLanguage())
            : translateText('NTD · +{days}d', getAppLanguage());
          badgeText = defaultTag.replace('{days}', String(daysFromToday));
        } else if (kind === 'balance-floor') {
          badgeClass = 'text-xs text-amber-300 font-mono';
          badgeText = translateText('BALANCE FLOOR', getAppLanguage());
        }

        return (
          <tr key={`${kind}-${daysFromToday}-${idx}`} class={`${rowClass} projection-page-row`}>
            <td class="sticky left-0 z-10 border-r border-slate-800/80 bg-slate-950/95 py-1 px-1 text-slate-300 font-semibold projection-date-cell shadow-md">
              <span class="whitespace-nowrap">{dateFormatted}</span>
              <span class={badgeClass}>{badgeText}</span>
            </td>
            <td class={`projection-number-cell py-1 px-1 text-right tabular-nums ${netClass} font-semibold`}>
              {net === null ? '—' : `${netSign}${formatUSD(net)}`}
            </td>
            <td class="projection-number-cell py-1 px-1 text-right tabular-nums text-slate-200">
              {feesAndCommissions === null || dailyFee === null
                ? '—'
                : `${formatUSD(feesAndCommissions)} (${formatUSD(dailyFee)})`}
            </td>
            <td class={`projection-number-cell py-1 px-1 text-right tabular-nums ${projectedAccountBalance === null ? 'text-slate-500' : projectedAccountBalance < 0 ? 'text-rose-400' : 'text-cyan-200'}`}>
              {projectedAccountBalance === null ? '—' : formatUSD(projectedAccountBalance)}
            </td>
          </tr>
        );
      })}
      <tr class="border-t border-slate-800">
        <td colSpan={4} class="px-2 py-1.5">
          <TablePagination
            tableLabel={translateText('Portfolio projection by date', getAppLanguage())}
            page={pagination.currentPage}
            pageCount={pagination.pageCount}
            pageSize={pagination.pageSize}
            start={pagination.start}
            end={pagination.end}
            total={projectionItems.length}
            onPageChange={pagination.setPage}
            onPageSizeChange={pagination.setPageSize}
            className="border-0 px-0 py-1"
            controlsClassName="projection-pagination-controls"
            controlsId="projectionTableBody"
          />
        </td>
      </tr>
    </>
  );
}

export const ProjectionsTable = memo(ProjectionsTableView);
