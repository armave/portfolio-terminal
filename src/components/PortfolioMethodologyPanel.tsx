import { getAppLanguage } from '../services/i18n';
import { InfoDisclosure } from './InfoDisclosure';
import { InfoTooltip } from './InfoTooltip';
import { PORTFOLIO_METHODOLOGY_SECTIONS, translatePortfolioMethodology } from '../domain/portfolioMethodology';

function t(copy: string): string {
  return translatePortfolioMethodology(copy, getAppLanguage());
}

type PortfolioMethodologySection = (typeof PORTFOLIO_METHODOLOGY_SECTIONS)[number];

function MethodologySectionDisclosure({ section }: { section: PortfolioMethodologySection }) {
  return (
    <div data-methodology-section={section.id}>
      <InfoDisclosure label={t(section.title)} className="rounded-md bg-slate-900/50">
        <div class="space-y-2">
          <p>{t(section.description)}</p>
          <ul class="list-disc space-y-1 pl-4">
            {section.points.map((point) => <li key={point}>{t(point)}</li>)}
          </ul>
          {section.note && (
            <p class="rounded border border-amber-900/50 bg-amber-950/20 px-2 py-1.5 text-[10px] text-amber-100/90">
              {t(section.note)}
            </p>
          )}
        </div>
      </InfoDisclosure>
    </div>
  );
}

/** Read-only explanations of current portfolio calculations and known limits. */
export function PortfolioMethodologyPanel() {
  return (
    <section
      class="settings-panel portfolio-methodology-panel space-y-3 rounded-lg border border-slate-800 bg-slate-950/40 p-3"
      aria-labelledby="portfolioMethodologyTitle"
      data-testid="portfolio-methodology-panel"
    >
      <div class="flex items-center gap-2">
        <h3 id="portfolioMethodologyTitle" class="text-sm font-bold text-slate-200">
          {t('Metric methodology and data notes')}
        </h3>
        <InfoTooltip label={t('Metric methodology and data notes')}>
          {t('Review what current portfolio figures mean, which inputs they use, and where important limitations apply.')}
        </InfoTooltip>
      </div>
      <div class="space-y-2">
        {PORTFOLIO_METHODOLOGY_SECTIONS.map((section) => (
          <MethodologySectionDisclosure key={section.id} section={section} />
        ))}
      </div>
    </section>
  );
}
