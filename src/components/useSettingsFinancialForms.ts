import { useEffect, useRef, useState } from 'preact/hooks';
import { normalizePortfolioSettings, type PortfolioSettings } from '../domain/portfolioSettings';
import { getStopOutValidationMessage } from '../domain/brokerRulesValidation';
import type { BrokerAssumptions } from '../types/portfolio';
import {
  toBrokerRulesFormValues,
  toPortfolioSettingsFormValues,
  type BrokerRulesFormValues,
  type PortfolioSettingsFormValues
} from './settingsPresentation';

interface UseSettingsFinancialFormsOptions {
  rules: BrokerAssumptions;
  portfolioSettings?: PortfolioSettings;
}

/**
 * Owns editable drafts for persisted broker assumptions and app-side planning settings.
 * Persistence and authorization remain in the existing runtime event handlers.
 */
export function useSettingsFinancialForms({
  rules,
  portfolioSettings
}: UseSettingsFinancialFormsOptions) {
  const [ruleValues, setRuleValues] = useState<BrokerRulesFormValues>(() =>
    toBrokerRulesFormValues(rules)
  );
  const persistedRuleValues = toBrokerRulesFormValues(rules);
  const brokerRulesDirty = (Object.keys(persistedRuleValues) as Array<keyof BrokerRulesFormValues>)
    .some((field) => ruleValues[field] !== persistedRuleValues[field]);

  const persistedPortfolioSettings = normalizePortfolioSettings(portfolioSettings);
  const [portfolioSettingValues, setPortfolioSettingValues] = useState<PortfolioSettingsFormValues>(() =>
    toPortfolioSettingsFormValues(persistedPortfolioSettings)
  );
  const persistedPortfolioSettingForm = toPortfolioSettingsFormValues(persistedPortfolioSettings);
  const portfolioSettingsDirty = (Object.keys(portfolioSettingValues) as Array<keyof PortfolioSettingsFormValues>)
    .some((field) => portfolioSettingValues[field] !== persistedPortfolioSettingForm[field]);

  useEffect(() => {
    setPortfolioSettingValues(toPortfolioSettingsFormValues(portfolioSettings));
  }, [
    portfolioSettings?.breakevenMinimumRemainingBalanceUsd,
    portfolioSettings?.buyMoreMinimumEquityRatio,
    portfolioSettings?.buyMoreMaintenanceReserveRatio,
    portfolioSettings?.accountEquityHealthReferenceRatio,
    portfolioSettings?.defaultMarginTargetUpsideRatio,
    portfolioSettings?.defaultActiveTrancheType
  ]);

  const stopOutInputRef = useRef<HTMLInputElement | null>(null);

  const updateStopOutValidity = () => {
    const stopOutInput = stopOutInputRef.current;
    const maintenanceInput = stopOutInput?.form?.querySelector<HTMLInputElement>('#maintenanceMarginInput');
    if (!stopOutInput || !maintenanceInput) return;
    stopOutInput.setCustomValidity(
      getStopOutValidationMessage(stopOutInput.value, maintenanceInput.value) || ''
    );
  };

  // Sync local broker-rule drafts when persisted values change (e.g. Restore defaults).
  useEffect(() => {
    setRuleValues(toBrokerRulesFormValues(rules));
    stopOutInputRef.current?.setCustomValidity('');
  }, [
    rules.annualBorrowRate,
    rules.dayCountBasis,
    rules.maintenanceEquityRatio,
    rules.stopOutRatio,
    rules.rolloverHour,
    rules.rolloverMinute,
    rules.commissionPerShare,
    rules.commissionRatePct,
    rules.commissionMin
  ]);

  const updateRuleValue = (field: keyof BrokerRulesFormValues, value: string) => {
    setRuleValues((current) => ({ ...current, [field]: value }));
  };

  const cancelBrokerRuleChanges = () => {
    setRuleValues(toBrokerRulesFormValues(rules));
    stopOutInputRef.current?.setCustomValidity('');
  };

  const cancelPortfolioSettingChanges = () => {
    setPortfolioSettingValues(persistedPortfolioSettingForm);
  };

  return {
    ruleValues,
    brokerRulesDirty,
    updateRuleValue,
    cancelBrokerRuleChanges,
    stopOutInputRef,
    updateStopOutValidity,
    portfolioSettingValues,
    setPortfolioSettingValues,
    portfolioSettingsDirty,
    cancelPortfolioSettingChanges
  };
}
