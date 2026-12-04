export function validateReleaseAcceptance(environment = process.env) {
  const booleans = [
    ['LIVE_BROKER_ACCEPTED', 'authenticated live broker evidence'],
    ['LIVE_MARKET_DEPTH_ACCEPTED', 'live Market Depth evidence'],
    ['CSP_PRODUCTION_ACCEPTED', 'production CSP response-header evidence'],
    ['ACCOUNT_SWITCH_ACCEPTED', 'authenticated account-switch browser evidence'],
    ['ACCOUNT_DELETION_ACCEPTED', 'account-deletion browser evidence']
  ];
  const failures = [];
  for (const [key, label] of booleans) {
    if (environment[key] !== '1') failures.push(`${label} not recorded`);
  }
  return { accepted: failures.length === 0, failures };
}
