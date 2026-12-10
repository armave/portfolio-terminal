export interface CashActivityEvidenceField {
  kind: 'label' | 'raw';
  label: string;
  value: string;
}

export interface BrokerCashActivityEvidenceInput {
  providerReference?: string;
  identityQuality?: 'provider' | 'fallback';
  raw?: Record<string, string>;
}

export interface AppCashActivityEvidenceInput {
  id: string;
  source: string;
  actorType?: string;
  externalReferenceId?: string;
  externalOrderReferenceId?: string;
  relatedEventId?: string;
}

const RAW_PROVIDER_EVIDENCE_KEYS = new Set([
  'typecode', 'typecodename', 'sum', 'sumraw', 'amount', 'value', 'cashflow',
  'cashflowamount', 'operationamount', 'transactionamount', 'netamount', 'amt',
  'total', 'debit', 'withdrawal', 'expense', 'outflow', 'credit', 'deposit',
  'income', 'inflow'
]);

function normalizeRawKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function sourceValue(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return null;
  const text = String(value);
  return text.trim() ? text : null;
}

/** Return an audit-safe whitelist; never project the complete raw provider payload into the UI. */
export function buildBrokerCashActivityEvidence(
  input: BrokerCashActivityEvidenceInput
): CashActivityEvidenceField[] {
  const fields: CashActivityEvidenceField[] = [];
  if (input.providerReference) {
    fields.push({ kind: 'label', label: 'Provider operation ID', value: input.providerReference });
    fields.push({ kind: 'label', label: 'Source identity', value: 'Provider ID' });
  } else if (input.identityQuality === 'fallback') {
    fields.push({ kind: 'label', label: 'Source identity', value: 'Fallback identity' });
  } else if (input.identityQuality === 'provider') {
    fields.push({ kind: 'label', label: 'Source identity', value: 'Provider ID' });
  } else {
    fields.push({ kind: 'label', label: 'Source identity', value: 'Identity not recorded' });
  }
  for (const [key, value] of Object.entries(input.raw || {})) {
    if (!RAW_PROVIDER_EVIDENCE_KEYS.has(normalizeRawKey(key))) continue;
    const normalizedValue = sourceValue(value);
    if (normalizedValue !== null) fields.push({ kind: 'raw', label: key, value: normalizedValue });
  }
  return fields;
}

/** Show journal origin and safe references without exposing actor IDs or full event records. */
export function buildAppCashActivityEvidence(
  input: AppCashActivityEvidenceInput
): CashActivityEvidenceField[] {
  const fields: CashActivityEvidenceField[] = [
    { kind: 'label', label: 'Event ID', value: input.id },
    { kind: 'label', label: 'Event source', value: input.source }
  ];
  const optionalFields: Array<[string, unknown]> = [
    ['Actor type', input.actorType],
    ['External reference', input.externalReferenceId],
    ['Parent order reference', input.externalOrderReferenceId],
    ['Related event ID', input.relatedEventId]
  ];
  for (const [label, value] of optionalFields) {
    const normalizedValue = sourceValue(value);
    if (normalizedValue !== null) fields.push({ kind: 'label', label, value: normalizedValue });
  }
  return fields;
}
