import { describe, expect, it } from 'vitest';
import { getMobileWorkspaceNavigationViews, getWorkspaceNavigationViews, isBalanceDeskView, isMarginDeskView, isMarginWorkspaceView, isNonMarginDeskView, isTickerMarginDeskView, resolveMobileWorkspaceNavigationView, resolveTabNavigationIndex, shouldRefreshQuotesOnNavigation, shouldRefreshQuotesWhenEnteringBalance, shouldShowPortfolioPerformanceHistory } from './tabNavigation';

describe('workspace destination ordering', () => {
  it('keeps administrator destinations after zero, one, or many ticker choices', () => {
    expect(getWorkspaceNavigationViews([], true, false))
      .toEqual(['COMBINED', 'BALANCE', 'CLOSED_HISTORY', 'SETTINGS']);
    expect(getWorkspaceNavigationViews(['AAPL'], true, false))
      .toEqual(['AAPL', 'BALANCE', 'CLOSED_HISTORY', 'SETTINGS']);
    expect(getWorkspaceNavigationViews(['AAPL', 'MSFT'], true, false))
      .toEqual(['COMBINED', 'AAPL', 'MSFT', 'BALANCE', 'CLOSED_HISTORY', 'SETTINGS']);
  });

  it('keeps guest destinations limited to Balance, History, and Settings', () => {
    expect(getWorkspaceNavigationViews(['AAPL'], false, true))
      .toEqual(['BALANCE', 'GUEST_HISTORY', 'SETTINGS']);
    expect(getWorkspaceNavigationViews(['AAPL'], false, false))
      .toEqual(['BALANCE', 'SETTINGS']);
  });
});

describe('administrator performance history visibility', () => {
  it('shows Net Assets on Combined and the sole ticker desk', () => {
    expect(shouldShowPortfolioPerformanceHistory('COMBINED', [], true)).toBe(true);
    expect(shouldShowPortfolioPerformanceHistory('COMBINED', ['AAPL'], true)).toBe(true);
    expect(shouldShowPortfolioPerformanceHistory('AAPL', ['AAPL'], true)).toBe(true);
  });

  it('does not expose individual ticker desks in multi-ticker workspaces or guests', () => {
    expect(shouldShowPortfolioPerformanceHistory('AAPL', ['AAPL', 'MSFT'], true)).toBe(false);
    expect(shouldShowPortfolioPerformanceHistory('MSFT', ['AAPL'], true)).toBe(false);
    expect(shouldShowPortfolioPerformanceHistory('AAPL', ['AAPL'], false)).toBe(false);
    expect(shouldShowPortfolioPerformanceHistory('COMBINED', ['AAPL'], false)).toBe(false);
  });
});

describe('mobile workspace destination ordering', () => {
  it('keeps the administrator Portfolio destination and role-authorized destinations in the phone dock', () => {
    expect(getMobileWorkspaceNavigationViews(true, false))
      .toEqual(['COMBINED', 'BALANCE', 'CLOSED_HISTORY', 'SETTINGS']);
  });

  it('shows only Balance, assigned guest History, and Settings to guests', () => {
    expect(getMobileWorkspaceNavigationViews(false, true))
      .toEqual(['BALANCE', 'GUEST_HISTORY', 'SETTINGS']);
    expect(getMobileWorkspaceNavigationViews(false, false))
      .toEqual(['BALANCE', 'SETTINGS']);
  });

  it('resolves phone Portfolio to the sole ticker, otherwise to Combined Portfolio', () => {
    expect(resolveMobileWorkspaceNavigationView('COMBINED', ['AAPL'], true)).toBe('AAPL');
    expect(resolveMobileWorkspaceNavigationView('COMBINED', ['AAPL', 'MSFT'], true)).toBe('COMBINED');
    expect(resolveMobileWorkspaceNavigationView('COMBINED', [], true)).toBe('COMBINED');
    expect(resolveMobileWorkspaceNavigationView('COMBINED', ['AAPL'], false)).toBe('COMBINED');
    expect(resolveMobileWorkspaceNavigationView('BALANCE', ['AAPL'], true)).toBe('BALANCE');
  });
});

describe('resolveTabNavigationIndex', () => {
  it('wraps left and right navigation across the tab list', () => {
    expect(resolveTabNavigationIndex(0, 3, 'ArrowLeft')).toBe(2);
    expect(resolveTabNavigationIndex(2, 3, 'ArrowRight')).toBe(0);
    expect(resolveTabNavigationIndex(1, 3, 'ArrowLeft')).toBe(0);
    expect(resolveTabNavigationIndex(1, 3, 'ArrowRight')).toBe(2);
  });

  it('moves to the first or last tab with Home and End', () => {
    expect(resolveTabNavigationIndex(2, 3, 'Home')).toBe(0);
    expect(resolveTabNavigationIndex(0, 3, 'End')).toBe(2);
  });

  it('ignores unsupported keys and invalid tab indexes', () => {
    expect(resolveTabNavigationIndex(0, 3, 'ArrowDown')).toBeNull();
    expect(resolveTabNavigationIndex(-1, 3, 'ArrowRight')).toBeNull();
    expect(resolveTabNavigationIndex(3, 3, 'ArrowLeft')).toBeNull();
    expect(resolveTabNavigationIndex(0, 1, 'ArrowRight')).toBeNull();
  });
});


describe('Margin workspace view classification', () => {
  it('classifies non-Margin desks consistently for every app-shell consumer', () => {
    for (const view of ['CASH_CUSHION', 'BALANCE', 'CLOSED_HISTORY', 'GUEST_HISTORY', 'SETTINGS']) {
      expect(isNonMarginDeskView(view)).toBe(true);
      expect(isMarginWorkspaceView(view)).toBe(false);
      expect(isTickerMarginDeskView(view, true)).toBe(false);
    }
    expect(isNonMarginDeskView('COMBINED')).toBe(false);
    expect(isMarginWorkspaceView('COMBINED')).toBe(true);
    expect(isTickerMarginDeskView('COMBINED', true)).toBe(false);
    expect(isMarginWorkspaceView('AAPL')).toBe(true);
    expect(isTickerMarginDeskView('AAPL', true)).toBe(true);
    expect(isTickerMarginDeskView('AAPL', false)).toBe(false);
  });
});

describe('workspace navigation quote refresh triggers', () => {
  it('refreshes when entering or switching between administrator Margin sections', () => {
    expect(shouldRefreshQuotesOnNavigation('BALANCE', 'COMBINED', true)).toBe(true);
    expect(shouldRefreshQuotesOnNavigation('SETTINGS', 'AAPL', true)).toBe(true);
    expect(shouldRefreshQuotesOnNavigation('COMBINED', 'AAPL', true)).toBe(true);
    expect(shouldRefreshQuotesOnNavigation('AAPL', 'MSFT', true)).toBe(true);
    expect(shouldRefreshQuotesOnNavigation('AAPL', 'AAPL', true)).toBe(false);
  });

  it('refreshes only when the normalized active view transitions into Balance', () => {
    expect(isBalanceDeskView('BALANCE')).toBe(true);
    expect(isBalanceDeskView('CASH_CUSHION')).toBe(true);
    expect(isBalanceDeskView('AAPL')).toBe(false);
    expect(shouldRefreshQuotesWhenEnteringBalance('AAPL', 'CASH_CUSHION')).toBe(true);
    expect(shouldRefreshQuotesWhenEnteringBalance('SETTINGS', 'BALANCE')).toBe(true);
    expect(shouldRefreshQuotesWhenEnteringBalance('GUEST_HISTORY', 'CASH_CUSHION')).toBe(true);
    expect(shouldRefreshQuotesWhenEnteringBalance('CASH_CUSHION', 'CASH_CUSHION')).toBe(false);
    expect(shouldRefreshQuotesWhenEnteringBalance('BALANCE', 'CASH_CUSHION')).toBe(false);
    expect(shouldRefreshQuotesWhenEnteringBalance('CASH_CUSHION', 'SETTINGS')).toBe(false);
  });

  it('does not start Margin requests for guest or unknown roles', () => {
    expect(isMarginDeskView('COMBINED', false)).toBe(false);
    expect(shouldRefreshQuotesOnNavigation('BALANCE', 'COMBINED', false)).toBe(false);
    expect(isMarginDeskView('GUEST_HISTORY', true)).toBe(false);
    expect(isMarginDeskView('AAPL', true)).toBe(true);
    expect(isMarginDeskView('AAPL', false)).toBe(false);
    expect(shouldRefreshQuotesOnNavigation('BALANCE', 'GUEST_HISTORY', true)).toBe(false);
  });
});
