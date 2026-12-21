export function PortfolioHeaderMetric({
  metric,
  label,
  value,
  detail,
  valueClass = '',
  valueId,
  valueTitle
}: {
  metric: string;
  label: string;
  value: string;
  detail?: string;
  valueClass?: string;
  valueId?: string;
  valueTitle?: string;
}) {
  return (
    <div class="portfolio-header-metric min-w-0 gap-0.5" data-header-metric={metric}>
      <span class="portfolio-header-metric-label min-w-0 break-words leading-tight">{label}</span>
      <strong id={valueId} title={valueTitle} class={'portfolio-header-metric-value min-w-0 max-w-full break-words leading-tight tabular-nums ' + valueClass}>{value}</strong>
      {detail && <span class="portfolio-header-metric-detail min-w-0 break-words text-[10px] leading-snug">{detail}</span>}
    </div>
  );
}

export function getHeaderBreakevenValue(value: string): string {
  const displayValue = value.replace(/^(?:Breakeven|BE|Post-sale floor):\s*/i, '').trim();
  return displayValue || '—';
}