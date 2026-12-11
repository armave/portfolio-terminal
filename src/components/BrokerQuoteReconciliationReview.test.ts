import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./BrokerQuoteReconciliationReview.tsx', import.meta.url), 'utf8');

describe('Broker quote reconciliation time disclosure', () => {
  it('shows application and broker receipt times, not provider observation timestamps', () => {
    expect(source).toContain("translate('Broker last fetched')");
    expect(source).toContain("translate('App last fetched')");
    expect(source).toContain('finding.appReceivedAt');
    expect(source).toContain('finding.brokerReceivedAt');
    expect(source).not.toContain('formatTimestamp(report.observedAt)');
    expect(source).not.toContain('finding.appObservedAt');
    expect(source).not.toContain('finding.brokerObservedAt');
  });
});
