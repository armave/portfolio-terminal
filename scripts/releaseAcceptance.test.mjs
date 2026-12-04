import { describe, expect, it } from 'vitest';
import { validateReleaseAcceptance } from './releaseAcceptance.mjs';

describe('release acceptance evidence', () => {
  it('fails closed until all production acceptance markers are recorded', () => {
    expect(validateReleaseAcceptance({})).toEqual({
      accepted: false,
      failures: [
        'authenticated live broker evidence not recorded',
        'live Market Depth evidence not recorded',
        'production CSP response-header evidence not recorded',
        'authenticated account-switch browser evidence not recorded',
        'account-deletion browser evidence not recorded'
      ]
    });
  });

  it('accepts only when every required marker is explicit', () => {
    expect(validateReleaseAcceptance({
      LIVE_BROKER_ACCEPTED: '1',
      LIVE_MARKET_DEPTH_ACCEPTED: '1',
      CSP_PRODUCTION_ACCEPTED: '1',
      ACCOUNT_SWITCH_ACCEPTED: '1',
      ACCOUNT_DELETION_ACCEPTED: '1'
    })).toEqual({ accepted: true, failures: [] });
  });
});
