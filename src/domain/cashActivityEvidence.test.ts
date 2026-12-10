import { describe, expect, it } from 'vitest';
import { buildAppCashActivityEvidence, buildBrokerCashActivityEvidence } from './cashActivityEvidence';

describe('Cash Activity source evidence disclosure', () => {
  it('shows only whitelisted broker identity, classification and amount fields', () => {
    const fields = buildBrokerCashActivityEvidence({
      providerReference: 'operation-17',
      identityQuality: 'provider',
      raw: {
        type_code: 'trade',
        type_code_name: 'Trade settlement',
        sum: '-120.50',
        sumRaw: '-119.75',
        amount: '120.50',
        debit: '120.50',
        credit: '',
        account_id: 'must-not-display',
        session_token: 'must-not-display',
        raw_description: 'must-not-display'
      }
    });
    expect(fields).toEqual([
      { kind: 'label', label: 'Provider operation ID', value: 'operation-17' },
      { kind: 'label', label: 'Source identity', value: 'Provider ID' },
      { kind: 'raw', label: 'type_code', value: 'trade' },
      { kind: 'raw', label: 'type_code_name', value: 'Trade settlement' },
      { kind: 'raw', label: 'sum', value: '-120.50' },
      { kind: 'raw', label: 'sumRaw', value: '-119.75' },
      { kind: 'raw', label: 'amount', value: '120.50' },
      { kind: 'raw', label: 'debit', value: '120.50' }
    ]);
    expect(JSON.stringify(fields)).not.toContain('must-not-display');
  });

  it('does not present fallback IDs as provider operation IDs', () => {
    expect(buildBrokerCashActivityEvidence({ identityQuality: 'fallback', raw: {} })).toEqual([
      { kind: 'label', label: 'Source identity', value: 'Fallback identity' }
    ]);
  });

  it('shows app journal origin and safe references without exposing actor IDs', () => {
    expect(buildAppCashActivityEvidence({
      id: 'event-1',
      source: 'manual-cash-adjustment',
      actorType: 'user',
      externalReferenceId: 'broker-execution-9',
      externalOrderReferenceId: 'broker-order-4',
      relatedEventId: 'event-0'
    })).toEqual([
      { kind: 'label', label: 'Event ID', value: 'event-1' },
      { kind: 'label', label: 'Event source', value: 'manual-cash-adjustment' },
      { kind: 'label', label: 'Actor type', value: 'user' },
      { kind: 'label', label: 'External reference', value: 'broker-execution-9' },
      { kind: 'label', label: 'Parent order reference', value: 'broker-order-4' },
      { kind: 'label', label: 'Related event ID', value: 'event-0' }
    ]);
  });
});
