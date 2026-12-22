import { useState } from 'preact/hooks';
import type { BrokerAssumptions } from '../types/portfolio';
import { getAppLanguage, translateText } from '../services/i18n';
import { InfoTooltip } from './InfoTooltip';
import { MarginRiskOverviewModal } from './MarginRiskOverviewModal';
import { translateMarginText } from './marginCopy';
import { ACCOUNT_EQUITY_HEALTH_REFERENCE } from '../domain/marginRisk';
import type { MarginRiskDisplay } from './summaryMetricsPresentation';

export function MarginRiskGaugeCard({ equityPct, risk, equityText, collateralText, rules, valuationStatus = 'current', accountBalanceAvailable = true, unpricedHoldings = 0, scope, healthReferenceRatio, inputUnavailableReason }: {
  equityPct: number;
  risk: MarginRiskDisplay;
  equityText: string;
  collateralText: string;
  rules: BrokerAssumptions;
  valuationStatus?: 'current' | 'provisional' | 'incomplete';
  accountBalanceAvailable?: boolean;
  unpricedHoldings?: number;
  scope: 'account' | 'allocated-ticker';
  healthReferenceRatio?: number;
  inputUnavailableReason?: string;
}) {
  const language = getAppLanguage();
  const isAllocatedTicker = scope === 'allocated-ticker';
  const scopeTitle = isAllocatedTicker ? 'ALLOCATED POSITION RISK' : 'ACCOUNT EQUITY HEALTH';
  const [overviewOpen, setOverviewOpen] = useState(false);
  const openOverview = () => setOverviewOpen(true);
  const closeOverview = () => setOverviewOpen(false);
  const overviewModal = overviewOpen ? (
    <MarginRiskOverviewModal
      onClose={closeOverview}
      assumptions={rules}
      scope={scope}
      riskSnapshot={risk.snapshot}
      equityText={equityText}
      equityPct={equityPct}
      collateralText={collateralText}
      riskLabel={risk.summaryText.split(' · ')[0]}
      riskStatus={risk.status}
      valuationStatus={valuationStatus}
      maintenanceThresholdPct={rules.maintenanceEquityRatio * 100}
      marginCallBufferPct={Number.isFinite(risk.marginCallBufferPct)
        ? risk.marginCallBufferPct
        : risk.baseMaintenanceBufferPct}
      stopOutBufferPct={risk.stopOutBufferPct}
      warnings={risk.warnings}
      riskReason={inputUnavailableReason || risk.reason}
    />
  ) : null;

  const isProvisionalEstimate = risk.status === 'provisional' || valuationStatus === 'provisional';

  if (valuationStatus === 'incomplete' || risk.status === 'unavailable') {
    return (
      <>
        <section class="margin-risk-gauge-card" aria-label={translateMarginText(scopeTitle, language)}>
          <div class="margin-risk-gauge-heading">
            <div><span class="margin-risk-label">{translateMarginText(scopeTitle, language)}</span><strong class="margin-risk-equity">—</strong></div>
            <button
              type="button" class="margin-risk-overview-trigger"
              onClick={openOverview}
              aria-haspopup="dialog"
              aria-label={translateText('Open margin risk overview', language)}
              title={translateText('Click to view margin risk overview', language)}
            >
              <span class="margin-risk-status elevated">
                {isAllocatedTicker ? translateText('View risk details', language) : translateText(valuationStatus === 'incomplete' ? 'Market valuation incomplete' : 'Margin inputs unavailable', language)}
              </span>
            </button>
          </div>
          <p class="mt-2 text-xs leading-relaxed text-amber-200">
            {inputUnavailableReason
              ? translateMarginText(inputUnavailableReason, language)
              : risk.reason?.includes('position integrity')
              ? translateText('Margin risk is unavailable because broker position direction or execution history needs review.', language)
              : risk.status === 'unavailable' && valuationStatus !== 'incomplete'
                ? translateText('Margin risk estimate unavailable because required collateral or broker inputs are missing.', language)
                : translateText('Margin risk estimate unavailable until the account balance and every holding can be valued.', language)}
          </p>
          {!accountBalanceAvailable && (
            <p class="mt-1 text-[10px] text-slate-300">{translateText('Account balance unavailable', language)}</p>
          )}
          {unpricedHoldings > 0 && (
            <p class="mt-1 text-[10px] text-slate-400">
              {translateText('Unpriced holdings', language)}: {unpricedHoldings}
            </p>
          )}
          <p class="mt-1 text-[10px] text-slate-400">
            {translateText('Scenario interpretation may be incomplete because the current account balance or one or more holding prices are unavailable.', language)}
          </p>
        </section>
        {overviewModal}
      </>
    );
  }

  const riskStatusClass = risk.riskLevel === 'Margin-call level' || risk.riskLevel === 'Stop-out level'
    ? 'margin-risk-status danger'
    : isProvisionalEstimate
      ? 'margin-risk-status elevated'
      : risk.riskLevel === 'Healthy' || risk.riskLevel === 'No margin debt'
        ? 'margin-risk-status healthy'
        : 'margin-risk-status elevated';
  const stopOutTitle = translateText(
    isAllocatedTicker
      ? 'Configured stop-out threshold and allocated cash are used as assumptions for this estimate; actual broker requirements may differ.'
      : 'Configured stop-out threshold and account cash are used as assumptions for this estimate; actual broker requirements may differ.',
    language
  ).replace('{threshold}', (rules.stopOutRatio * 100).toFixed(2));
  const equity = Number.isFinite(equityPct) ? equityPct : 0;
  const equityWidth = Math.max(0, Math.min(100, equity));
  const referenceRatio = typeof healthReferenceRatio === 'number' && Number.isFinite(healthReferenceRatio) && healthReferenceRatio >= 0.01 && healthReferenceRatio <= 1
    ? healthReferenceRatio
    : ACCOUNT_EQUITY_HEALTH_REFERENCE;
  const referencePercent = (referenceRatio * 100).toFixed(0);
  return (
    <>
      <section class="margin-risk-gauge-card" aria-label={translateMarginText(scopeTitle, language)}>
        <div class="margin-risk-gauge-heading">
          <div><span class="margin-risk-label">{translateMarginText(scopeTitle, language)}</span><strong class="margin-risk-equity">{equityText}</strong></div>
          <button
            type="button" class="margin-risk-overview-trigger"
            onClick={openOverview}
            aria-haspopup="dialog"
            aria-label={translateText('Open margin risk overview', language)}
            title={translateText('Click to view margin risk overview', language)}
          >
            <span class={riskStatusClass}>
              {isAllocatedTicker ? translateText('View risk details', language) : risk.summaryText.split(' · ')[0]}
            </span>
          </button>
        </div>
        <div class="margin-risk-meter" role="progressbar" aria-label={translateText(isAllocatedTicker ? 'Allocated equity ratio' : 'Account equity percentage', language)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={equityWidth} aria-valuetext={equityWidth.toFixed(1) + '% ' + translateText(isAllocatedTicker ? 'Allocated equity' : 'Account equity', language)}>
          <span class="margin-risk-segment-floor" style={{ width: Math.min(100, Math.max(0, rules.maintenanceEquityRatio * 100)) + '%' }}></span><span class="margin-risk-segment-buffer" style={{ width: Math.max(0, referenceRatio * 100 - Math.min(100, Math.max(0, rules.maintenanceEquityRatio * 100))) + '%' }}></span><span class="margin-risk-segment-capacity"></span>
          <span class="margin-risk-marker" style={{ left: equityWidth + '%' }}></span>
        </div>
        <div class="margin-risk-legend"><span>{(rules.maintenanceEquityRatio * 100).toFixed(1)}% {translateText('maintenance', language)}</span><span>{translateText('{value}% reference', language).replace('{value}', referencePercent)}</span><span>{translateText('100% assets', language)}</span></div>
        <div class="margin-risk-buffer-summary">
          <div class="margin-risk-buffer-stat">
            <span class="margin-risk-label">{translateText('MARGIN-CALL BUFFER', language)}</span>
            <strong>{Number.isFinite(risk.marginCallBufferPct)
              ? risk.marginCallBufferPct.toFixed(1) + '%'
              : Number.isFinite(risk.baseMaintenanceBufferPct) ? risk.baseMaintenanceBufferPct.toFixed(1) + '%' : '—'}</strong>
            {risk.showMarginCall && <span class="margin-risk-buffer-trigger">{risk.marginCallText}</span>}
          </div>
          <div class="margin-risk-buffer-stat">
            <span class="margin-risk-label inline-flex items-center gap-1">
              {translateText('STOP-OUT BUFFER', language)}
              <InfoTooltip label={translateText('STOP-OUT BUFFER', language)}>{stopOutTitle}</InfoTooltip>
            </span>
            <strong>{Number.isFinite(risk.stopOutBufferPct) ? risk.stopOutBufferPct.toFixed(1) + '%' : '—'}</strong>
            {risk.showStopOut && <span class="margin-risk-buffer-trigger">{risk.stopOutText}</span>}
          </div>
        </div>

        {risk.stopOutState === 'unknown' && (
          <p class="mt-1 text-[10px] text-amber-200">
            {translateText('Short-position stop-out buffer unavailable until broker-specific requirements are verified.', language)}
          </p>
        )}
        {risk.hasShortExposure && (
          <p class="mt-1 text-[10px] text-amber-200">
            {translateText('Short borrow fees and availability costs are not included because broker data is unavailable.', language)}
          </p>
        )}


      </section>
      {overviewModal}
    </>
  );
}
