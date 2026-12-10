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
      { kind: 'raw', label: 'provider_operation_id', value: 'operation-17' },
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
    const fields = buildBrokerCashActivityEvidence({ identityQuality: 'fallback', raw: {} });
    expect(fields.some(field => field.label === 'provider_operation_id')).toBe(false);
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
      { kind: 'raw', label: 'event_id', value: 'event-1' },
      { kind: 'raw', label: 'event_source', value: 'manual-cash-adjustment' },
      { kind: 'raw', label: 'actor_type', value: 'user' },
      { kind: 'raw', label: 'external_reference', value: 'broker-execution-9' },
      { kind: 'raw', label: 'parent_order_reference', value: 'broker-order-4' },
      { kind: 'raw', label: 'related_event_id', value: 'event-0' }
    ]);
  });
});
