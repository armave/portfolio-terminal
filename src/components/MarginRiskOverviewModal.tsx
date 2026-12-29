import { createPortal } from 'preact/compat';
import { useRef } from 'preact/hooks';
import { useDialogFocus } from '../ui/dialogFocus';
import { ModalFrame } from './ModalFrame';
import { InfoDisclosure } from './InfoDisclosure';
import { InfoTooltip } from './InfoTooltip';
import { getAppLanguage, translateText } from '../services/i18n';
import { translateMarginText } from './marginCopy';
import type { AppLanguage } from '../services/i18n';
import { calculateMarginRiskStressScenarios, type MarginRiskSnapshot } from '../domain/marginRisk';
import type { BrokerAssumptions } from '../types/portfolio';
import { getDateTimeFormatter, getNumberFormatter } from '../utils/intlFormatters';

function formatPercentage(value: number): string {
  return Number.isFinite(value) ? `${value.toFixed(1)}%` : '—';
}

function formatMoney(value: number | null, currency: string, language: AppLanguage): string {
  if (value === null || !Number.isFinite(value)) return translateText('Not reported', language);
  const locale = language === 'ru' ? 'ru-RU' : 'en-US';
  try {
    return getNumberFormatter(locale, {
      style: 'currency',
      currency,
      maximumFractionDigits: 2
    }).format(value);
  } catch {
    return `${getNumberFormatter(locale, { maximumFractionDigits: 2 }).format(value)} ${currency}`;
  }
}

function sourceLabel(source: 'broker' | 'configured-assumption' | 'unknown' | 'unavailable', language: AppLanguage): string {
  const label = source === 'broker'
    ? 'Broker reported'
    : source === 'configured-assumption'
      ? 'Configured assumption'
      : source === 'unavailable'
        ? 'Not reported'
        : 'Source unknown';
  return translateText(label, language);
}

function sourcedMoneyText(
  amount: number | null,
  source: 'broker' | 'configured-assumption' | 'unknown' | 'unavailable',
  currency: string,
  language: AppLanguage
): string {
  if (amount === null) return translateText('Not reported', language);
  return `${formatMoney(amount, currency, language)} · ${sourceLabel(source, language)}`;
}

function lastFetchedText(timestamp: number | null, language: AppLanguage): string {
  if (timestamp === null) return translateText('Last fetched time unavailable', language);
  return getDateTimeFormatter(language === 'ru' ? 'ru-RU' : 'en-US', {
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(timestamp);
}

function OverviewItem({ label, value, tone = 'normal' }: {
  label: string;
  value: string;
  tone?: 'normal' | 'warning' | 'positive' | 'danger';
}) {
  return (
    <div class="margin-risk-overview-item">
      <span>{label}</span>
      <strong class={tone === 'warning' ? 'warning' : tone === 'positive' ? 'positive' : tone === 'danger' ? 'danger' : ''}>{value}</strong>
    </div>
  );
}

export function MarginRiskOverviewModal({
  onClose,
  assumptions,
  scope,
  riskSnapshot,
  equityText,
  equityPct,
  collateralText,
  riskLabel,
  riskStatus,
  valuationStatus,
  maintenanceThresholdPct,
  marginCallBufferPct,
  stopOutBufferPct,
  warnings,
  riskReason
}: {
  onClose: () => void;
  assumptions: BrokerAssumptions;
  scope: 'account' | 'allocated-ticker';
  riskSnapshot?: MarginRiskSnapshot | null;
  equityText: string;
  equityPct: number;
  collateralText: string;
  riskLabel: string;
  riskStatus: 'available' | 'provisional' | 'unavailable';
  valuationStatus: 'current' | 'provisional' | 'incomplete';
  maintenanceThresholdPct: number;
  marginCallBufferPct: number;
  stopOutBufferPct: number;
  warnings: string[];
  riskReason?: string;
}) {
  const language = getAppLanguage();
  const isAllocatedTicker = scope === 'allocated-ticker';
  const dialogRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const requestClose = () => { closeRef.current?.(); };
  useDialogFocus(dialogRef, { initialFocusRef: closeButtonRef, onEscape: requestClose });

  const dataQuality = riskStatus === 'unavailable' || valuationStatus === 'incomplete'
    ? 'Incomplete'
    : riskStatus === 'provisional' || valuationStatus === 'provisional'
      ? 'Provisional'
      : 'Current';
  const stressResult = riskSnapshot
    ? calculateMarginRiskStressScenarios(riskSnapshot, assumptions)
    : null;
  const totalMaintenanceSource = !riskSnapshot || riskSnapshot.totalMaintenanceRequirement === null
    ? 'unavailable'
    : riskSnapshot.maintenanceMarginRequirement.source === 'broker' && riskSnapshot.concentrationAddOn.source === 'broker'
      ? 'broker'
      : 'configured-assumption';
  const stressUnavailableReason = stressResult?.status === 'unavailable' ? stressResult.reason : null;

  return createPortal(
    <ModalFrame
      mobileMotion="sheet"
      backdropClassName="margin-risk-overview-backdrop"
      dialogClassName="margin-risk-overview-dialog"
      dialogRef={dialogRef}
      ariaLabelledBy="marginRiskOverviewTitle"
      ariaDescribedBy="marginRiskOverviewDescription"
      closeRef={closeRef}
      onClose={onClose}
    >
        <p id="marginRiskOverviewDescription" class="sr-only">{translateText('This read-only overview separates broker-reported inputs from configured assumptions and estimates.', language)}</p>
        <header class="margin-risk-overview-header">
          <div>
            <span class="margin-risk-label">{translateMarginText(isAllocatedTicker ? 'ALLOCATED POSITION RISK' : 'ACCOUNT EQUITY HEALTH', language)}</span>
            <h2 id="marginRiskOverviewTitle">{translateText('Margin risk overview', language)}</h2>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            class="margin-risk-overview-close"
            aria-label={translateText('Close', language)}
            onClick={requestClose}
          >×</button>
        </header>

        <div class="margin-risk-overview-content">
          {scope === 'allocated-ticker' && (
            <div class="margin-risk-overview-warning flex items-center gap-2">
              <span>{translateMarginText('ALLOCATED POSITION RISK', language)}</span>
              <InfoTooltip label={translateText('Margin risk overview', language)}>
                {translateText('Single-ticker figures allocate account-level cash and debt by invested-cost weight. They are estimates, not broker-reported per-position margin.', language)}
              </InfoTooltip>
            </div>
          )}
          <div class="margin-risk-overview-grid">
            <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated equity' : 'Account equity', language)} value={equityText} />
            <OverviewItem label={translateText('Risk status', language)} value={translateText(riskLabel, language)} tone={riskLabel === 'Stop-out level' || riskLabel === 'Margin-call level' ? 'danger' : dataQuality === 'Current' ? 'positive' : 'warning'} />
            <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated equity ratio' : 'Equity ratio', language)} value={formatPercentage(equityPct)} />
            <OverviewItem label={translateText('Data quality', language)} value={translateText(dataQuality, language)} tone={dataQuality === 'Current' ? 'positive' : 'warning'} />
          </div>

          {riskSnapshot && (
            <details class="margin-risk-overview-disclosure">
              <summary class="margin-risk-overview-disclosure-summary">{translateText('Margin input details', language)}</summary>
              <section class="margin-risk-overview-detail-content mt-1" aria-label={translateText('Margin input details', language)}>
                <div class="margin-risk-overview-grid">
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated cash / collateral' : 'Cash / collateral', language)} value={collateralText} />
                  <OverviewItem label={translateText('Configured maintenance threshold', language)} value={formatPercentage(maintenanceThresholdPct)} />
                  <OverviewItem label={translateText('MARGIN-CALL BUFFER', language)} value={formatPercentage(marginCallBufferPct)} tone="warning" />
                  <OverviewItem label={translateText('Configured stop-out buffer', language)} value={formatPercentage(stopOutBufferPct)} tone="warning" />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated long exposure' : 'Long exposure', language)} value={formatMoney(riskSnapshot.longExposure, riskSnapshot.currency, language)} />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated short exposure' : 'Short exposure', language)} value={formatMoney(riskSnapshot.shortExposure, riskSnapshot.currency, language)} />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated cash balance' : 'Cash balance', language)} value={formatMoney(riskSnapshot.cashBalance, riskSnapshot.currency, language)} />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated margin debt' : 'Margin debit', language)} value={formatMoney(riskSnapshot.marginDebt, riskSnapshot.currency, language)} />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated eligible collateral' : 'Eligible collateral', language)} value={`${sourcedMoneyText(riskSnapshot.eligibleCollateral, riskSnapshot.eligibleCollateralSource, riskSnapshot.currency, language)}`} />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated initial margin requirement' : 'Initial margin requirement', language)} value={sourcedMoneyText(riskSnapshot.initialMarginRequirement.amount, riskSnapshot.initialMarginRequirement.source, riskSnapshot.currency, language)} />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated maintenance requirement' : 'Broker maintenance requirement', language)} value={sourcedMoneyText(riskSnapshot.maintenanceMarginRequirement.amount, riskSnapshot.maintenanceMarginRequirement.source, riskSnapshot.currency, language)} />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated concentration add-on' : 'Concentration add-on', language)} value={sourcedMoneyText(riskSnapshot.concentrationAddOn.amount, riskSnapshot.concentrationAddOn.source, riskSnapshot.currency, language)} />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated total maintenance requirement' : 'Total maintenance requirement', language)} value={formatMoney(riskSnapshot.totalMaintenanceRequirement, riskSnapshot.currency, language)} />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated base maintenance buffer (before concentration add-on)' : 'Base maintenance buffer (before concentration add-on)', language)} value={sourcedMoneyText(riskSnapshot.baseMaintenanceBuffer, riskSnapshot.maintenanceMarginRequirement.source, riskSnapshot.currency, language)} tone={riskSnapshot.baseMaintenanceBuffer !== null && riskSnapshot.baseMaintenanceBuffer <= 0 ? 'warning' : 'normal'} />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated total maintenance buffer' : 'Total maintenance buffer', language)} value={sourcedMoneyText(riskSnapshot.maintenanceBuffer, totalMaintenanceSource, riskSnapshot.currency, language)} tone={riskSnapshot.maintenanceBuffer !== null && riskSnapshot.maintenanceBuffer <= 0 ? 'warning' : 'normal'} />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Allocated configured stop-out cushion' : 'Configured stop-out cushion', language)} value={sourcedMoneyText(riskSnapshot.stopOutBuffer, 'configured-assumption', riskSnapshot.currency, language)} tone={riskSnapshot.stopOutBuffer !== null && riskSnapshot.stopOutBuffer <= 0 ? 'warning' : 'normal'} />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Estimated allocated annual financing' : 'Estimated annual financing', language)} value={sourcedMoneyText(riskSnapshot.annualInterestCost, 'configured-assumption', riskSnapshot.currency, language)} />
                  <OverviewItem label={translateMarginText(isAllocatedTicker ? 'Estimated allocated daily financing' : 'Estimated daily financing', language)} value={sourcedMoneyText(riskSnapshot.dailyInterestCost, 'configured-assumption', riskSnapshot.currency, language)} />
                  <OverviewItem label={translateText('Input freshness', language)} value={translateText(({ fresh: 'Fresh input', stale: 'Stale', delayed: 'Delayed', indicative: 'Indicative', unknown: 'Unknown' } as const)[riskSnapshot.freshness], language)} />
                  <OverviewItem label={translateText('Last fetched', language)} value={lastFetchedText(riskSnapshot.receivedAt, language)} />
                </div>
              </section>
            </details>
          )}
          {riskSnapshot && (
            <details class="margin-risk-overview-disclosure margin-risk-stress-disclosure">
              <summary class="margin-risk-overview-disclosure-summary">{translateText('Price shock sensitivity', language)}</summary>
              <section class="margin-risk-stress mt-1" aria-label={translateText('Price shock sensitivity', language)}>
                <InfoDisclosure label={translateText('Stress scenario assumptions', language)} className="mb-2">
                  <p>{translateText('Uniform declines across tracked long holdings; cash and margin debt stay constant. Uses configured maintenance and stop-out equity ratios; excludes FX changes, short exposure, changing broker requirements and liquidation rules.', language)}</p>
                </InfoDisclosure>
                {stressResult?.status === 'available' ? (
                  <div class="margin-risk-stress-table-wrap">
                    <table class="margin-risk-stress-table">
                      <thead>
                        <tr>
                          <th scope="col">{translateText('Price decline', language)}</th>
                          <th scope="col">{translateText('Estimated equity', language)}</th>
                          <th scope="col">{translateText('Equity ratio', language)}</th>
                          <th scope="col">{translateText('Risk level', language)}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {stressResult.scenarios.map(scenario => (
                          <tr key={scenario.declinePct}>
                            <th scope="row">−{formatPercentage(scenario.declinePct * 100)}</th>
                            <td>{formatMoney(scenario.equity, riskSnapshot.currency, language)}</td>
                            <td>{formatPercentage(scenario.equityRatio === null ? Number.NaN : scenario.equityRatio * 100)}</td>
                            <td>{translateText(scenario.riskLevel, language)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p class="margin-risk-stress-note">{translateText(stressUnavailableReason || 'Stress sensitivity is unavailable.', language)}</p>
                )}
                <p class="margin-risk-stress-note">{translateText('This sensitivity is illustrative, not a broker call price or liquidation forecast.', language)}</p>
              </section>
            </details>
          )}
          {riskReason && <p class="margin-risk-overview-warning">{translateText(riskReason, language)}</p>}
          {warnings.length > 0 && (
            <div class="margin-risk-overview-warning">
              {warnings.map((warning, index) => <p key={index}>{translateText(warning, language)}</p>)}
            </div>
          )}
          <p class="margin-risk-overview-note">
            <InfoTooltip label={translateText('Data quality', language)}>
              {translateText('Estimates use configured broker thresholds and are not live broker risk indicators.', language)}
            </InfoTooltip>
          </p>
        </div>
      </ModalFrame>,
    document.body
  );
}
