import type { BrokerQuoteReconciliationReport } from '../domain/brokerQuoteReconciliation';

export type QuoteReviewControl = (
  section: 'quote',
  findingId: string,
  findingType: string,
  subject: string
) => unknown;

interface Props {
  report: BrokerQuoteReconciliationReport;
  translate: (value: string) => string;
  formatValue: (value: number | null, currency?: string) => string;
  formatTimestamp: (timestamp: number) => string;
  getHeadline: (status: BrokerQuoteReconciliationReport['status']) => string;
  renderReviewControl: QuoteReviewControl;
}

export function BrokerQuoteReconciliationReview({
  report,
  translate,
  formatValue,
  formatTimestamp,
  getHeadline,
  renderReviewControl
}: Props) {
  return (
    <section class="mt-4 space-y-3 border-t border-slate-800 pt-3" aria-label={translate('Broker market prices')}>
      <div class="space-y-1">
        <h3 class="font-semibold text-slate-200">{translate('Broker market prices')}</h3>
        <p class="text-slate-400">{translate('Read-only comparison of app quote observations with broker-reported position prices. No portfolio data is changed.')}</p>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <strong class={report.status === 'matched' ? 'text-emerald-300' : report.status === 'differences' ? 'text-amber-300' : 'text-slate-300'}>
          {translate(getHeadline(report.status))}
        </strong>
        <span class="text-slate-500">{translate('Compared quote pairs')}: {report.matchedCount}</span>
      </div>
      <div class="flex flex-wrap gap-x-4 gap-y-1 font-mono text-slate-400">
        {report.provider && <span>{translate('Broker quote source')}: {report.provider}{report.source ? ' · ' + report.source : ''}</span>}
        {report.observedAt && <span>{translate('Broker observation')}: {formatTimestamp(report.observedAt)}</span>}
        {report.receivedAt && <span>{translate('Received')}: {formatTimestamp(report.receivedAt)}</span>}
      </div>
      {report.warnings.length > 0 && (
        <ul class="list-disc space-y-1 pl-4 text-amber-200">
          {report.warnings.map(warning => <li key={warning}>{translate(warning)}</li>)}
        </ul>
      )}
      {report.findings.length > 0 ? (
        <div class="space-y-2">
          {report.findings.map(finding => {
            const title = finding.type === 'price_mismatch'
              ? 'Price mismatch'
              : finding.type === 'currency_mismatch'
                ? 'Quote currency mismatch'
                : finding.type === 'ambiguous_app_quote'
                  ? 'Conflicting app quotes'
                  : finding.type === 'ambiguous_broker_quote'
                    ? 'Conflicting broker prices'
                    : 'Unclassified quote';
            return (
              <article key={finding.id} class="rounded border border-slate-800 px-2.5 py-2">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <strong>{translate(title)} · {finding.ticker}</strong>
                  <span class={finding.confidence === 'confirmed' ? 'text-emerald-300' : 'text-amber-300'}>
                    {translate(finding.confidence === 'confirmed' ? 'Confirmed' : 'Provisional')}
                  </span>
                </div>
                <p class="mt-1 text-slate-400">{translate(finding.explanation)}</p>
                <div class="mt-1 flex flex-wrap gap-x-4 gap-y-1 font-mono text-slate-300">
                  <span>{translate('App quote')}: {formatValue(finding.appValue, finding.appCurrency || finding.currency)}</span>
                  <span>{translate('Broker quote')}: {formatValue(finding.brokerValue, finding.brokerCurrency || finding.currency)}</span>
                  {finding.appCurrency && <span>{translate('App currency')}: {finding.appCurrency}</span>}
                  {finding.brokerCurrency && <span>{translate('Broker currency')}: {finding.brokerCurrency}</span>}
                  {finding.appProvider && <span>{translate('App quote source')}: {finding.appProvider}</span>}
                  {finding.brokerProvider && <span>{translate('Broker quote source')}: {finding.brokerProvider}</span>}
                  {finding.appObservedAt && <span>{translate('App observation')}: {formatTimestamp(finding.appObservedAt)}</span>}
                  {finding.appReceivedAt && <span>{translate('App received')}: {formatTimestamp(finding.appReceivedAt)}</span>}
                  {finding.brokerObservedAt && <span>{translate('Broker observation')}: {formatTimestamp(finding.brokerObservedAt)}</span>}
                  {finding.brokerReceivedAt && <span>{translate('Broker received')}: {formatTimestamp(finding.brokerReceivedAt)}</span>}
                </div>
                {renderReviewControl('quote', finding.id, finding.type, finding.ticker)}
              </article>
            );
          })}
        </div>
      ) : report.status === 'matched' ? (
        <p class="text-emerald-300">{translate('Prices matched')}</p>
      ) : (
        <p class="text-slate-400">{translate(getHeadline(report.status))}</p>
      )}
    </section>
  );
}
