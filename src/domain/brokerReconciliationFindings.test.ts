import { describe, expect, it } from 'vitest';
import {
  assembleBrokerActivityReconciliationReport,
  classifyReconciliationStatus,
  makeFinding
} from './brokerReconciliationFindings';

describe('broker reconciliation finding and report stage', () => {
  it('keeps finding identity and values while applying the stage confidence', () => {
    const finding = makeFinding({
      id: 'execution-price:fill-1:app-1',
      type: 'execution_price_mismatch',
      subject: 'AAPL BUY',
      currency: 'USD',
      brokerValue: 101,
      appValue: 100,
      difference: 1,
      brokerReferences: ['fill-1'],
      appEventIds: ['app-1'],
      explanation: 'The broker execution price differs from the app transaction price.'
    }, 'provisional');

    expect(finding).toMatchObject({
      id: 'execution-price:fill-1:app-1',
      type: 'execution_price_mismatch',
      brokerValue: 101,
      appValue: 100,
      difference: 1,
      confidence: 'provisional'
    });
  });

  it('preserves unavailable and partial status precedence before differences', () => {
    expect(classifyReconciliationStatus({
      executionStatus: 'unavailable',
      cashflowStatus: 'unavailable',
      appHistoryStatus: 'complete',
      sourceDataIncomplete: false,
      hasFindings: true
    })).toBe('unavailable');

    expect(classifyReconciliationStatus({
      executionStatus: 'complete',
      cashflowStatus: 'complete',
      appHistoryStatus: 'partial',
      sourceDataIncomplete: false,
      hasFindings: true
    })).toBe('partial');
  });

  it('assembles the stable summary shape and deduplicates warnings in encounter order', () => {
    const report = assembleBrokerActivityReconciliationReport({
      comparedAt: 123,
      executionStatus: 'complete',
      cashflowStatus: 'complete',
      appHistoryStatus: 'complete',
      sourceDataIncomplete: false,
      brokerExecutionCount: 2,
      appExecutionCount: 1,
      brokerCashflowCount: 3,
      appCashflowCount: 2,
      matchedExecutionCount: 1,
      legacyClosedSaleCount: 0,
      matchedLegacyClosedSaleCount: 0,
      matchedLegacyExecutionCount: 0,
      matchedCashflowCount: 2,
      findings: [],
      warnings: ['feed incomplete', 'feed incomplete', 'manual review']
    });

    expect(report).toEqual({
      status: 'matched',
      comparedAt: 123,
      brokerExecutionCount: 2,
      appExecutionCount: 1,
      brokerCashflowCount: 3,
      appCashflowCount: 2,
      matchedExecutionCount: 1,
      legacyClosedSaleCount: 0,
      matchedLegacyClosedSaleCount: 0,
      matchedLegacyExecutionCount: 0,
      matchedCashflowCount: 2,
      findings: [],
      warnings: ['feed incomplete', 'manual review']
    });
  });
});
