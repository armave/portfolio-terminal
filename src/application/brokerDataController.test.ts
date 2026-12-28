import { describe, expect, it, vi } from 'vitest';
import { emitBrokerEvent } from '../services/brokerEventBus';
import { createBlankPortfolioState } from '../store/portfolioDefaults';
import { createBrokerDataEventController } from './brokerDataController';
import type { PortfolioState } from '../types/portfolio';

describe('broker data event controller', () => {
  it('marks an unavailable broker snapshot stale without clearing the last accepted account data', () => {
    let state = createBlankPortfolioState(1_800_000_000_000);
    state.brokerAccountInfo = {
      loaded: true,
      balances: [{ currency: 'USD', amount: 1250, forecastIn: null, forecastOut: null, t2In: null, t2Out: null }],
      positions: [],
      receivedAt: 1_799_999_000_000,
      status: 'current',
      quality: 'complete',
      snapshotQuality: 'complete'
    };
    const setState = vi.fn((partial: Partial<PortfolioState>) => {
      state = { ...state, ...partial };
      return true;
    });
    const showToast = vi.fn();
    const logAppMessage = vi.fn();
    const controller = createBrokerDataEventController({
      store: {
        getState: () => state,
        setState
      },
      getAccountRole: () => 'admin',
      getBrokerAssumptions: () => state.brokerAssumptions,
      requireAdmin: vi.fn(async () => true),
      loadSavedBrokerExecutions: () => [],
      guestAssignments: {
        setBrokerTradeHistoryLoaded: vi.fn(),
        publishGuestPortfolioSnapshots: vi.fn(async () => undefined)
      },
      pushCloudState: vi.fn(async () => true),
      saveState: vi.fn(),
      renderBoard: vi.fn(),
      showToast,
      translateText: (message) => message,
      logAppMessage,
      logDiagnostic: vi.fn()
    });
    const dispose = controller.bind();

    emitBrokerEvent('broker:account-info-error');
    emitBrokerEvent('broker:account-info-error');

    expect(setState).toHaveBeenCalledTimes(2);
    expect(state.brokerAccountInfo?.status).toBe('stale');
    expect(state.brokerAccountInfo?.balances).toEqual([{ currency: 'USD', amount: 1250, forecastIn: null, forecastOut: null, t2In: null, t2Out: null }]);
    expect(state.brokerAccountInfo?.lastRefreshIssue).toBeUndefined();
    expect(showToast).toHaveBeenCalledOnce();
    expect(showToast).toHaveBeenCalledWith(
      'Freedom account data unavailable — saved portfolio data is being retained.',
      'warning'
    );
    expect(logAppMessage).toHaveBeenCalledOnce();
    expect(logAppMessage).toHaveBeenCalledWith(
      '[Freedom Warning] Account refresh failed; retained local data and marked the last broker snapshot stale.'
    );

    emitBrokerEvent('broker:account-info', { loaded: true, balances: [], positions: [] });
    emitBrokerEvent('broker:account-info-error');
    expect(showToast).toHaveBeenCalledTimes(2);
    expect(logAppMessage.mock.calls.filter(([message]) =>
      message === '[Freedom Warning] Account refresh failed; retained local data and marked the last broker snapshot stale.'
    )).toHaveLength(2);
    dispose();
  });

  it('does not bind duplicate listeners after disposal and reactivation', () => {
    const state = createBlankPortfolioState(1_800_000_000_000);
    const setState = vi.fn(() => true);
    const showToast = vi.fn();
    const logAppMessage = vi.fn();
    const controller = createBrokerDataEventController({
      store: { getState: () => state, setState },
      getAccountRole: () => null,
      getBrokerAssumptions: () => state.brokerAssumptions,
      requireAdmin: vi.fn(async () => false),
      loadSavedBrokerExecutions: () => [],
      guestAssignments: {
        setBrokerTradeHistoryLoaded: vi.fn(),
        publishGuestPortfolioSnapshots: vi.fn(async () => undefined)
      },
      pushCloudState: vi.fn(async () => true),
      saveState: vi.fn(),
      renderBoard: vi.fn(),
      showToast,
      translateText: (message) => message,
      logAppMessage,
      logDiagnostic: vi.fn()
    });

    const dispose = controller.bind();
    dispose();
    controller.bind();
    emitBrokerEvent('broker:account-info-error');

    expect(setState).toHaveBeenCalledOnce();
    expect(showToast).toHaveBeenCalledOnce();
    expect(logAppMessage).toHaveBeenCalledOnce();
  });
});
