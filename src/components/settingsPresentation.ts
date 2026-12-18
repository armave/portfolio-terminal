import { normalizePortfolioSettings, type PortfolioSettings } from '../domain/portfolioSettings';
import type { BrokerAssumptions } from '../types/portfolio';
import type { AuthUser } from '../services/api';
import type { ManualPortfolioSyncResult } from '../services/manualPortfolioSync';
import { getAppLanguage, translateText, type AppLanguage } from '../services/i18n';
import { getDateTimeFormatter } from '../utils/intlFormatters';

export type PortfolioSettingsFormValues = {
  breakevenMinimumRemainingBalanceUsd: string;
  buyMoreMinimumEquityPercent: string;
  buyMoreMaintenanceReservePercent: string;
  accountEquityHealthReferencePercent: string;
  defaultMarginTargetUpsidePercent: string;
  defaultActiveTrancheType: 'cash' | 'margin';
};

export function toPortfolioSettingsFormValues(value: unknown): PortfolioSettingsFormValues {
  const settings = normalizePortfolioSettings(value);
  return {
    breakevenMinimumRemainingBalanceUsd: String(settings.breakevenMinimumRemainingBalanceUsd),
    buyMoreMinimumEquityPercent: String(settings.buyMoreMinimumEquityRatio * 100),
    buyMoreMaintenanceReservePercent: String(settings.buyMoreMaintenanceReserveRatio * 100),
    accountEquityHealthReferencePercent: String(settings.accountEquityHealthReferenceRatio * 100),
    defaultMarginTargetUpsidePercent: String(settings.defaultMarginTargetUpsideRatio * 100),
    defaultActiveTrancheType: settings.defaultActiveTrancheType
  };
}

export function toPortfolioSettings(value: PortfolioSettingsFormValues): PortfolioSettings {
  return normalizePortfolioSettings({
    breakevenMinimumRemainingBalanceUsd: Number(value.breakevenMinimumRemainingBalanceUsd),
    buyMoreMinimumEquityRatio: Number(value.buyMoreMinimumEquityPercent) / 100,
    buyMoreMaintenanceReserveRatio: Number(value.buyMoreMaintenanceReservePercent) / 100,
    accountEquityHealthReferenceRatio: Number(value.accountEquityHealthReferencePercent) / 100,
    defaultMarginTargetUpsideRatio: Number(value.defaultMarginTargetUpsidePercent) / 100,
    defaultActiveTrancheType: value.defaultActiveTrancheType
  });
}

export interface BrokerRulesFormValues {
  annualRate: string;
  dayCountBasis: string;
  maintenanceMargin: string;
  stopOutRatio: string;
  rolloverTime: string;
  commPerShare: string;
  commVolumePct: string;
  minCommOrder: string;
}

/** Converts persisted numeric rules into the strings controlled form inputs require. */
/** Reads the values the user actually submitted, falling back only when a control is absent. */
export function readBrokerRulesFormValues(
  form: HTMLFormElement,
  fallback: BrokerRulesFormValues
): BrokerRulesFormValues {
  const read = (id: string, defaultValue: string): string =>
    form.querySelector<HTMLInputElement | HTMLSelectElement>(`#${id}`)?.value ?? defaultValue;

  return {
    annualRate: read('annualMarginRateInput', fallback.annualRate),
    dayCountBasis: read('interestDayCountInput', fallback.dayCountBasis),
    maintenanceMargin: read('maintenanceMarginInput', fallback.maintenanceMargin),
    stopOutRatio: read('stopOutRatioInput', fallback.stopOutRatio),
    rolloverTime: read('rolloverTimeInput', fallback.rolloverTime),
    commPerShare: read('commissionPerShareInput', fallback.commPerShare),
    commVolumePct: read('commissionVolumeInput', fallback.commVolumePct),
    minCommOrder: read('minimumCommissionInput', fallback.minCommOrder)
  };
}

export function toBrokerRulesFormValues(rules: BrokerAssumptions): BrokerRulesFormValues {
  const hours = String(rules.rolloverHour ?? 4).padStart(2, '0');
  const minutes = String(rules.rolloverMinute ?? 0).padStart(2, '0');

  return {
    annualRate: (rules.annualBorrowRate * 100).toFixed(2),
    dayCountBasis: String(rules.dayCountBasis),
    maintenanceMargin: (rules.maintenanceEquityRatio * 100).toFixed(2),
    stopOutRatio: (rules.stopOutRatio * 100).toFixed(2),
    rolloverTime: `${hours}:${minutes}`,
    commPerShare: String(rules.commissionPerShare),
    commVolumePct: (rules.commissionRatePct * 100).toFixed(2),
    minCommOrder: rules.commissionMin.toFixed(2)
  };
}

export function formatSettingsTimestamp(timestamp: number | null | undefined): string {
  if (!timestamp) return translateText('Never confirmed');
  return getDateTimeFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(new Date(timestamp));
}

export function getManualSyncSourceResults(result: ManualPortfolioSyncResult): Array<{ label: string; succeeded: boolean }> {
  if (result.role === 'admin') {
    return [
      { label: 'Broker account', succeeded: result.brokerAccount === true },
      { label: 'Executed trades', succeeded: result.executedTrades === true },
      { label: 'Active orders', succeeded: result.activeOrders === true },
      { label: 'Market quotes', succeeded: result.quotes },
      { label: 'Closed history', succeeded: result.cloudHistory === true },
      { label: 'Cloud portfolio', succeeded: result.cloud === true }
    ];
  }
  if (result.role === 'guest') {
    return [
      { label: 'Assigned portfolio', succeeded: result.guestSnapshot === true },
      { label: 'Market quotes', succeeded: result.quotes }
    ];
  }
  return [{ label: 'Portfolio sync', succeeded: result.success }];
}

export function isUserEditDirty(
  user: AuthUser,
  values: { name: string; role: 'guest' | 'admin'; language: AppLanguage; password: string } | undefined
): boolean {
  return Boolean(values && (
    values.name !== user.name ||
    values.role !== user.role ||
    values.language !== (user.language ?? 'en') ||
    values.password.length > 0
  ));
}

export type SettingsUserEditValues = {
  name: string;
  role: 'guest' | 'admin';
  language: AppLanguage;
  password: string;
};

export type SettingsUsersPagination = {
  currentPage: number;
  pageCount: number;
  pageSize: number;
  start: number;
  end: number;
  setPage: (page: number) => void;
  setPageSize: (pageSize: number) => void;
};
