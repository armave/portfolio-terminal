import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('OfflineStatusBanner', () => {
  it('keeps app connectivity separate from portfolio, broker and quote availability', () => {
    const source = readFileSync(new URL('./OfflineStatusBanner.tsx', import.meta.url), 'utf8');
    expect(source).toContain('createPwaConnectivityRuntime');
    expect(source).toContain('await getAuthStatus()');
    expect(source).toContain('Only the application shell is cached. Sign-in and authenticated portfolio data require a connection.');
    expect(source).toContain('Portfolio, broker and quote availability is checked separately.');
    expect(source).not.toContain('getPortfolioState');
    expect(source).not.toContain('getBrokerPositions');
  });

  it('provides a comfortable retry target without adding another status owner', () => {
    const source = readFileSync(new URL('./OfflineStatusBanner.tsx', import.meta.url), 'utf8');
    expect(source).toContain('min-h-11 min-w-11');
    expect(source).toContain('connectivityRuntime?.retry()');
    expect(source).toContain('connectivityRuntime?.subscribe(setStatus)');
  });
});
