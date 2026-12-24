import { describe, expect, it, vi } from 'vitest';
import { createNavigationController, createPortfolioViewSelectionController } from './navigationController';

describe('navigation controller', () => {
  it('fails closed for guest Margin navigation and refreshes when redirected into Balance', async () => {
    let activeView = 'SETTINGS';
    const setActiveView = vi.fn((view: string) => { activeView = view; });
    const refreshLivePrices = vi.fn(async () => undefined);
    const controller = createNavigationController({
      getAccountRole: () => 'guest',
      getActiveView: () => activeView,
      setActiveView,
      refreshLivePrices,
      scrollWorkspace: vi.fn()
    });

    await expect(controller.navigate('COMBINED')).resolves.toBe('BALANCE');
    expect(setActiveView).toHaveBeenCalledWith('BALANCE');
    expect(refreshLivePrices).toHaveBeenCalledTimes(1);
    await expect(controller.navigate('GUEST_HISTORY')).resolves.toBe('GUEST_HISTORY');
  });

  it('refreshes when an administrator changes Margin sections, but not on a repeated selection', async () => {
    let activeView = 'COMBINED';
    const setActiveView = vi.fn((view: string) => { activeView = view; });
    const refreshLivePrices = vi.fn(async () => undefined);
    const controller = createNavigationController({
      getAccountRole: () => 'admin',
      getActiveView: () => activeView,
      setActiveView,
      refreshLivePrices,
      scrollWorkspace: vi.fn()
    });

    await controller.navigate('AAPL');
    await controller.navigate('AAPL');
    expect(setActiveView).toHaveBeenCalledTimes(2);
    expect(refreshLivePrices).toHaveBeenCalledTimes(1);
    expect(controller.getActiveView()).toBe('AAPL');
  });

  it('refreshes when an administrator enters Balance from a Margin desk', async () => {
    let activeView = 'AAPL';
    const refreshLivePrices = vi.fn(async () => undefined);
    const controller = createNavigationController({
      getAccountRole: () => 'admin',
      getActiveView: () => activeView,
      setActiveView: (view) => { activeView = view; },
      refreshLivePrices,
      scrollWorkspace: vi.fn()
    });

    await controller.navigate('BALANCE');
    await controller.navigate('CASH_CUSHION');
    expect(refreshLivePrices).toHaveBeenCalledTimes(1);
  });

  it('resolves PWA shortcuts through the active account role', () => {
    let role: 'admin' | 'guest' | null = 'admin';
    const controller = createNavigationController({
      getAccountRole: () => role,
      getActiveView: () => 'COMBINED',
      setActiveView: vi.fn(),
      refreshLivePrices: vi.fn(async () => undefined),
      scrollWorkspace: vi.fn()
    });

    expect(controller.resolveShortcut('activity')).toBe('CLOSED_HISTORY');
    role = 'guest';
    expect(controller.resolveShortcut('activity')).toBe('GUEST_HISTORY');
    expect(controller.resolveShortcut('overview')).toBe('BALANCE');
    role = null;
    expect(controller.resolveShortcut('settings')).toBeNull();
  });

  it('delegates workspace scrolling to the runtime adapter', () => {
    const scrollWorkspace = vi.fn();
    const controller = createNavigationController({
      getAccountRole: () => 'admin',
      getActiveView: () => 'COMBINED',
      setActiveView: vi.fn(),
      refreshLivePrices: vi.fn(async () => undefined),
      scrollWorkspace
    });

    controller.scrollWorkspace();
    expect(scrollWorkspace).toHaveBeenCalledOnce();
  });
  it('normalizes Balance view selection into the local Cash Cushion preference', () => {
    const setView = vi.fn();
    const renderBoard = vi.fn();
    const controller = createPortfolioViewSelectionController({ setView, renderBoard });

    controller.setActiveView('BALANCE');
    expect(setView).toHaveBeenCalledWith('CASH_CUSHION');
    expect(renderBoard).toHaveBeenCalledOnce();
  });
});
