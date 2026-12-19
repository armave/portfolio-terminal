import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('broker scenario capacity disclosure', () => {
  it('states that broker buying power and instrument quantity caps are not verified', () => {
    const source = readFileSync(new URL('./BrokerScenarioCapacityNotice.tsx', import.meta.url), 'utf8');
    expect(source).toContain('role="note"');
    expect(source).toContain("translateText('Broker capacity not verified', language)");
    expect(source).toContain('Broker account buying power and instrument buy/sell quantity limits are not connected to this preview.');
    expect(source).not.toContain('ScenarioCalculator');
    expect(source).not.toContain('proxyFetch');
  });
});
