import { describe, expect, it } from 'vitest';
import { RELEASE_ACCEPTANCE_MAX_EVIDENCE_AGE_DAYS, validateReleaseAcceptance } from './releaseAcceptance.mjs';

const candidateSha = 'a'.repeat(40);
const validationDate = new Date('2026-12-08T12:00:00.000Z');
const requiredGateIds = [
  'live-broker',
  'live-market-depth',
  'production-csp',
  'account-switch',
  'account-deletion'
];

function createManifest(overrides = {}) {
  return {
    schemaVersion: 1,
    candidateSha,
    environment: 'production',
    gates: requiredGateIds.map((id) => ({
      id,
      status: 'PASS',
      date: '2026-12-05',
      environment: 'production verification session',
      evidence: `https://github.com/armave/portfolio-terminal/actions/runs/123456789#${id}`
    })),
    ...overrides
  };
}

describe('release acceptance evidence', () => {
  it('fails closed when a candidate-bound evidence manifest is absent', () => {
    expect(validateReleaseAcceptance(null, candidateSha, validationDate)).toEqual({
      accepted: false,
      failures: ['release acceptance evidence manifest is missing or invalid']
    });
  });

  it('does not accept the legacy environment flags as evidence', () => {
    expect(validateReleaseAcceptance({
      LIVE_BROKER_ACCEPTED: '1',
      LIVE_MARKET_DEPTH_ACCEPTED: '1',
      CSP_PRODUCTION_ACCEPTED: '1',
      ACCOUNT_SWITCH_ACCEPTED: '1',
      ACCOUNT_DELETION_ACCEPTED: '1'
    }, candidateSha, validationDate).accepted).toBe(false);
  });

  it('accepts only when all evidence is dated, HTTPS-linked and bound to the exact candidate', () => {
    expect(validateReleaseAcceptance(createManifest(), candidateSha, validationDate)).toEqual({
      accepted: true,
      failures: []
    });
  });

  it('rejects candidate mismatches, non-production manifests and non-PASS gates', () => {
    const manifest = createManifest({ environment: 'staging' });
    manifest.gates[0].status = 'BLOCKED';
    const result = validateReleaseAcceptance(manifest, 'b'.repeat(40), validationDate);
    expect(result.accepted).toBe(false);
    expect(result.failures).toContain('manifest candidateSha does not match the expected release commit');
    expect(result.failures).toContain('manifest environment must be production');
    expect(result.failures).toContain('authenticated live broker evidence status must be PASS');
  });

  it('rejects missing, malformed and duplicate gate evidence', () => {
    const manifest = createManifest();
    manifest.gates[0].date = '2026-02-30';
    manifest.gates[0].evidence = 'https://user:password@example.com/evidence';
    manifest.gates[1].environment = 'staging';
    manifest.gates[2].evidence = 'https://example.com/evidence?access_token=secret';
    manifest.gates = manifest.gates.filter((gate) => gate.id !== 'account-deletion');
    manifest.gates.push({ ...manifest.gates[2] });
    const result = validateReleaseAcceptance(manifest, candidateSha, validationDate);
    expect(result.accepted).toBe(false);
    expect(result.failures).toContain('authenticated live broker evidence needs a valid YYYY-MM-DD evidence date');
    expect(result.failures).toContain('authenticated live broker evidence needs an HTTPS evidence URL without embedded credentials');
    expect(result.failures).toContain('live Market Depth evidence needs a production evidence environment');
    expect(result.failures).toContain('production CSP response-header evidence needs an HTTPS evidence URL without embedded credentials');
    expect(result.failures).toContain('account-deletion browser evidence not recorded');
    expect(result.failures).toContain('manifest contains duplicate gate entries');
  });
  it('rejects stale and future-dated production evidence', () => {
    const stale = createManifest();
    stale.gates[0].date = '2026-11-30';
    const staleResult = validateReleaseAcceptance(stale, candidateSha, validationDate);
    expect(staleResult.failures).toContain(
      'authenticated live broker evidence is older than ' + RELEASE_ACCEPTANCE_MAX_EVIDENCE_AGE_DAYS + ' days'
    );

    const future = createManifest();
    future.gates[0].date = '2026-12-09';
    const futureResult = validateReleaseAcceptance(future, candidateSha, validationDate);
    expect(futureResult.failures).toContain('authenticated live broker evidence date cannot be in the future');
  });

  it('accepts evidence exactly at the seven-day freshness boundary', () => {
    const manifest = createManifest();
    manifest.gates.forEach(gate => { gate.date = '2026-12-01'; });
    expect(validateReleaseAcceptance(manifest, candidateSha, validationDate).accepted).toBe(true);
  });

});
