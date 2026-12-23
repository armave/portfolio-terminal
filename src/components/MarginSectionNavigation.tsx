import { useEffect, useRef, useState } from 'preact/hooks';
import { useActiveView } from '../store/portfolioStore';
import { getAppLanguage } from '../services/i18n';
import { translateMarginText } from './marginCopy';

interface MarginSectionNavigationProps {
  onOpenPortfolioChart: () => void;
}

export function MarginSectionNavigation({ onOpenPortfolioChart }: MarginSectionNavigationProps) {
  const activeView = useActiveView();
  const [activeMarginSection, setActiveMarginSection] = useState('tickerPositionOverview');
  const marginSectionNavRef = useRef<HTMLElement | null>(null);
  const activeSectionPreferenceRef = useRef<
    'portfolioPerformanceHistory' | 'tickerProjectionsSection' | 'marketInsightsPanel' | null
  >(null);

  useEffect(() => {
    const sectionIds = [
      'tickerPositionOverview',
      'tickerAccountContext',
      'tickerMarketTools',
      'portfolioPerformanceHistory',
      'tickerProjectionsSection',
      'marketInsightsPanel'
    ] as const;
    let pendingFrame: number | null = null;

    const updateActiveSection = () => {
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
      pendingFrame = window.requestAnimationFrame(() => {
        const navBottom = marginSectionNavRef.current?.getBoundingClientRect().bottom ?? 0;
        const activationTop = Math.max(80, navBottom + 48);
        const sectionPositions: Array<{ id: typeof sectionIds[number]; top: number; bottom: number }> = [];

        for (const sectionId of sectionIds) {
          const section = document.getElementById(sectionId);
          if (section) {
            const bounds = section.getBoundingClientRect();
            sectionPositions.push({ id: sectionId, top: bounds.top, bottom: bounds.bottom });
          }
        }

        const visibleSections = sectionPositions
          .filter(section => section.bottom > 0 && section.top < window.innerHeight)
          .sort((left, right) =>
            Math.abs(left.top - activationTop) - Math.abs(right.top - activationTop)
          );
        const crossedSections = sectionPositions.filter(section =>
          section.top <= activationTop && section.bottom > activationTop
        );
        const preferredSection = activeSectionPreferenceRef.current
          ? sectionPositions.find(section => section.id === activeSectionPreferenceRef.current)
          : undefined;
        const nearestSection = visibleSections[0];
        const nearestDistance = nearestSection
          ? Math.abs(nearestSection.top - activationTop)
          : Number.POSITIVE_INFINITY;
        const hasVisiblePreference = Boolean(preferredSection &&
          preferredSection.bottom > 0 &&
          preferredSection.top < window.innerHeight &&
          Math.abs(preferredSection.top - activationTop) <= nearestDistance + 48);
        let nextActiveSection: typeof sectionIds[number] = hasVisiblePreference
          ? preferredSection!.id
          : crossedSections[crossedSections.length - 1]?.id ?? nearestSection?.id ?? sectionIds[0];

        if (!hasVisiblePreference) activeSectionPreferenceRef.current = null;

        // Plan and Ideas share a two-column row on wider screens. Their
        // vertical positions can therefore be identical; keep the explicitly
        // chosen peer active instead of letting DOM order win.
        const projections = sectionPositions.find(section => section.id === 'tickerProjectionsSection');
        const research = sectionPositions.find(section => section.id === 'marketInsightsPanel');
        const peersShareRow = projections && research &&
          Math.abs(projections.top - research.top) < 24 &&
          projections.bottom > 0 && research.bottom > 0 &&
          projections.top < window.innerHeight && research.top < window.innerHeight;

        if (peersShareRow && !hasVisiblePreference &&
            projections!.top <= activationTop && research!.top <= activationTop) {
          nextActiveSection = 'tickerProjectionsSection';
        }

        setActiveMarginSection(nextActiveSection);
        pendingFrame = null;
      });
    };

    window.addEventListener('scroll', updateActiveSection, { passive: true });
    document.addEventListener('scroll', updateActiveSection, true);
    window.addEventListener('resize', updateActiveSection);
    updateActiveSection();

    return () => {
      window.removeEventListener('scroll', updateActiveSection);
      document.removeEventListener('scroll', updateActiveSection, true);
      window.removeEventListener('resize', updateActiveSection);
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
    };
  }, [activeView]);

  useEffect(() => {
    const nav = marginSectionNavRef.current;
    const activeLink = nav
      ? Array.from(nav.querySelectorAll<HTMLAnchorElement>('a'))
        .find((link) => link.hash === `#${activeMarginSection}`)
      : null;
    if (!nav || !activeLink) return;

    const navBounds = nav.getBoundingClientRect();
    const linkBounds = activeLink.getBoundingClientRect();
    if (linkBounds.left >= navBounds.left && linkBounds.right <= navBounds.right) return;

    const desiredLeft = nav.scrollLeft + linkBounds.left - navBounds.left -
      (nav.clientWidth - linkBounds.width) / 2;
    nav.scrollTo({
      left: Math.max(0, Math.min(nav.scrollWidth - nav.clientWidth, desiredLeft)),
      behavior: 'auto'
    });
  }, [activeMarginSection]);

  return (
    <nav
      ref={marginSectionNavRef}
      class="margin-section-nav"
      aria-label={translateMarginText('Margin section navigation', getAppLanguage())}
    >
      <a
        href="#tickerPositionOverview"
        aria-current={activeMarginSection === 'tickerPositionOverview' ? 'location' : undefined}
        onClick={() => {
          activeSectionPreferenceRef.current = null;
          setActiveMarginSection('tickerPositionOverview');
        }}
      >{translateMarginText('Summary', getAppLanguage())}</a>
      <a
        href="#tickerAccountContext"
        aria-current={activeMarginSection === 'tickerAccountContext' ? 'location' : undefined}
        onClick={() => {
          activeSectionPreferenceRef.current = null;
          setActiveMarginSection('tickerAccountContext');
        }}
      >{translateMarginText('Risk', getAppLanguage())}</a>
      <a
        href="#tickerMarketTools"
        aria-current={activeMarginSection === 'tickerMarketTools' ? 'location' : undefined}
        onClick={() => {
          activeSectionPreferenceRef.current = null;
          setActiveMarginSection('tickerMarketTools');
        }}
      >{translateMarginText('Tools', getAppLanguage())}</a>
      <a
        href="#portfolioPerformanceHistory"
        aria-current={activeMarginSection === 'portfolioPerformanceHistory' ? 'location' : undefined}
        onClick={() => {
          activeSectionPreferenceRef.current = 'portfolioPerformanceHistory';
          setActiveMarginSection('portfolioPerformanceHistory');
          onOpenPortfolioChart();
        }}
      >{translateMarginText('Chart', getAppLanguage())}</a>
      <a
        href="#tickerProjectionsSection"
        aria-current={activeMarginSection === 'tickerProjectionsSection' ? 'location' : undefined}
        onClick={() => {
          activeSectionPreferenceRef.current = 'tickerProjectionsSection';
          setActiveMarginSection('tickerProjectionsSection');
        }}
      >{translateMarginText('Plan', getAppLanguage())}</a>
      <a
        href="#marketInsightsPanel"
        aria-current={activeMarginSection === 'marketInsightsPanel' ? 'location' : undefined}
        onClick={() => {
          activeSectionPreferenceRef.current = 'marketInsightsPanel';
          setActiveMarginSection('marketInsightsPanel');
        }}
      >{translateMarginText('Ideas', getAppLanguage())}</a>
    </nav>
  );
}