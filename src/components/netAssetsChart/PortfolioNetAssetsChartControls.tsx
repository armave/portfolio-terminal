import { PortfolioNetAssetsPeriodControls } from '../PortfolioNetAssetsPeriodControls';
import type { NetAssetsChartViewModel } from './usePortfolioNetAssetsChart';

export interface PortfolioNetAssetsChartControlsProps {
  viewModel: NetAssetsChartViewModel;
  label: (value: string) => string;
}

export function PortfolioNetAssetsChartControls({
  viewModel,
  label
}: PortfolioNetAssetsChartControlsProps) {
  return (
    <PortfolioNetAssetsPeriodControls
      periodPreference={viewModel.periodPreference}
      label={label}
      onPreferenceChange={viewModel.updatePeriodPreference}
    />
  );
}
