import { formatUSD, formatRiskTrigger } from '../utils/formatters';
import type { QuoteDetails } from '../types/portfolio';
import { getAppLanguage, translateText } from '../services/i18n';
import { calculateMarginRiskSnapshot, type MarginRiskInput, type MarginRiskSnapshot } from '../domain/marginRisk';

export function getDailyQuoteMeta(details?: QuoteDetails | null): { text: string; className: string } | null {
  if (!details || typeof details !== 'object') return null;
  const hasChange = Number.isFinite(details.change) && Number.isFinite(details.changePercent);
  const hasRange = Number.isFinite(details.high) && Number.isFinite(details.low);
  if (!hasChange && !hasRange) return null;

  const parts: string[] = [];
  let colorClass = 'text-slate-400';

  if (hasChange && details.change !== undefined && details.changePercent !== undefined) {
    const sign = details.change >= 0 ? '+' : '−';
    parts.push(
      `${sign}${formatUSD(Math.abs(details.change))} (${sign}${Math.abs(
        details.changePercent
      ).toFixed(2)}%)`
    );
    colorClass =
      details.change > 0
        ? 'text-emerald-400'
        : details.change < 0
          ? 'text-rose-400'
          : 'text-slate-400';
  }

  if (hasRange) {
    parts.push(`${translateText('High', getAppLanguage())} ${formatUSD(details.high)} / ${translateText('Low', getAppLanguage())} ${formatUSD(details.low)}`);
  }

  return {
    text: `${translateText('Day:', getAppLanguage())} ${parts.join(' · ')}`,
    className: `mt-0.5 block text-[10px] font-normal tabular-nums text-right ${colorClass}`
  };
}

export interface MarginRiskDisplay {
  status: 'available' | 'provisional' | 'unavailable';
  reason?: string;
  snapshot: MarginRiskSnapshot | null;
  warnings: string[];
  riskLevel: string;
  summaryText: string;
  summaryClass: string;
  showMarginCall: boolean;
  marginCallText: string;
  showStopOut: boolean;
  stopOutText: string;
  marginCallBufferPct: number;
  stopOutBufferPct: number;
  baseMaintenanceBuffer: number;
  baseMaintenanceBufferPct: number;
  maintenanceState: 'above-maintenance' | 'maintenance-breach' | 'unknown';
  stopOutState: 'above-stop-out' | 'stop-out-breach' | 'unknown';
  hasShortExposure: boolean;
}

export function computeMarginRiskDisplay(input: MarginRiskInput): MarginRiskDisplay {
  const language = getAppLanguage();
  const result = calculateMarginRiskSnapshot(input);
  if (result.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: result.reason,
      snapshot: null,
      warnings: result.warnings,
      riskLevel: 'Unavailable',
      summaryText: translateText('Margin risk estimate unavailable', language),
      summaryClass: 'text-amber-300 font-bold font-mono',
      showMarginCall: false,
      marginCallText: '',
      showStopOut: false,
      stopOutText: '',
      marginCallBufferPct: Number.NaN,
      stopOutBufferPct: Number.NaN,
      baseMaintenanceBuffer: Number.NaN,
      baseMaintenanceBufferPct: Number.NaN,
      maintenanceState: 'unknown',
      stopOutState: 'unknown',
      hasShortExposure: false
    };
  }

  const metrics = result.value;
  const riskLevel = input.marginDebt <= 0 && input.shortExposure <= 0 ? 'No margin debt' : metrics.riskLevel;
  const riskClass = riskLevel === 'Healthy' || riskLevel === 'No margin debt'
    ? 'text-emerald-400'
    : riskLevel === 'Elevated'
      ? 'text-amber-400'
      : 'text-rose-400';
  const equitySummary = metrics.equityRatio !== null && Number.isFinite(metrics.equityRatio)
    ? `${(metrics.equityRatio * 100).toFixed(1)}% ${translateText('equity', language)}`
    : translateText('Equity ratio unavailable', language);
  const summaryText = `${translateText(riskLevel, language)} · ${equitySummary}`;
  return {
    status: result.status,
    snapshot: metrics,
    warnings: result.warnings,
    riskLevel,
    summaryText,
    summaryClass: `${riskClass} font-bold font-mono`,
    showMarginCall: metrics.showMarginCall,
    marginCallText: metrics.marginCallValue !== null && metrics.marginCallValue > 0
      ? formatRiskTrigger(metrics.marginCallValue, input.longExposure)
      : '',
    showStopOut: metrics.showStopOut,
    stopOutText: metrics.stopOutValue !== null && metrics.stopOutValue > 0
      ? formatRiskTrigger(metrics.stopOutValue, input.longExposure)
      : '',
    marginCallBufferPct: metrics.marginCallBufferPct ?? Number.NaN,
    stopOutBufferPct: metrics.stopOutBufferPctOfLongExposure ?? Number.NaN,
    baseMaintenanceBuffer: metrics.baseMaintenanceBuffer ?? Number.NaN,
    baseMaintenanceBufferPct: metrics.baseMaintenanceBufferPct ?? Number.NaN,
    maintenanceState: metrics.maintenanceState,
    stopOutState: metrics.stopOutState,
    hasShortExposure: input.shortExposure > 0
  };
}

export function getHeaderRiskDetail(risk: MarginRiskDisplay): string {
  if (risk.status === 'provisional') return translateText('Provisional estimate', getAppLanguage());
  if (risk.status === 'unavailable') return '';
  return risk.summaryText.split(' · ').slice(1).join(' · ');
}

export function getHeaderRiskValueClass(risk: MarginRiskDisplay): string {
  if (risk.status !== 'available' || risk.riskLevel === 'Elevated') return 'is-warning';
  if (risk.riskLevel === 'Healthy' || risk.riskLevel === 'No margin debt') return 'is-positive';
  return 'is-negative';
}
