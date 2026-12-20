import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const stylesheet = readFileSync(new URL('../../style.css', import.meta.url), 'utf8');
const tickerSource = readFileSync(new URL('../components/TickerTab.tsx', import.meta.url), 'utf8');
const mobileNavigationSource = tickerSource.slice(tickerSource.indexOf('export const MobileWorkspaceNavigation'));
const mobileRules = stylesheet.slice(stylesheet.lastIndexOf('/* Mobile workspace navigation:'));
const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');

describe('shared workspace navigation visual system', () => {
  it('keeps status separate and creates structurally distinct primary and ticker groups', () => {
    expect(stylesheet).toContain('.workspace-header-controls {');
    expect(stylesheet).toContain('grid-template-columns: minmax(0, 1fr) max-content;');
    expect(stylesheet).not.toContain('.workspace-header-destinations {');
    expect(appSource).not.toContain('workspace-header-destinations');
    expect(stylesheet).toContain('border-bottom: 1px solid rgba(100, 116, 139, 0.3);');
    expect(stylesheet).toContain('background: transparent;');
    expect(stylesheet).toContain('height: 2.25rem;');
    expect(stylesheet).toMatch(/@media \(max-width: 768px\)\s*\{[^}]*\.workspace-header-controls\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\);/s);
    expect(stylesheet).toContain('.workspace-nav-primary-list {');
    expect(stylesheet).toContain('#tickerTabs > .workspace-nav-ticker-list {');
    const statusRule = stylesheet.match(/\.workspace-header-status\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(statusRule).toContain('max-width: none;');
    expect(statusRule).toContain('flex-wrap: nowrap;');
    expect(stylesheet).toContain('.workspace-header-status {');
    expect(stylesheet).toContain('.workspace-header-status-pill {');
    expect(stylesheet).toContain('.workspace-nav-button {');
    expect(stylesheet).toContain('min-height: 2.75rem;');
    expect(stylesheet).toContain('.workspace-nav-button--active,');
    expect(stylesheet).toContain('.workspace-nav-button[aria-pressed="true"] {');
    expect(stylesheet).toContain('.workspace-nav-button__icon {');
    expect(stylesheet).toContain('.workspace-nav-button:focus-visible');
    expect(stylesheet).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('gives tablet destinations their own row while preserving the independently scrollable ticker rail', () => {
    expect(stylesheet).toMatch(
      /@media \(min-width: 640px\) and \(max-width: 768px\) \{[\s\S]*?#tickerTabs > \.workspace-nav-primary-list,[\s\S]*?#tickerTabs > \.workspace-nav-ticker-list/
    );
    expect(stylesheet).toMatch(
      /@media \(min-width: 769px\) and \(max-width: 1100px\) \{[\s\S]*?#tickerTabs > \.workspace-nav-primary-list,[\s\S]*?#tickerTabs > \.workspace-nav-ticker-list/
    );
  });
});

describe('mobile workspace primary navigation', () => {
  it('renders a phone-only fixed dock and clears its safe area from workspace content', () => {
    expect(appSource).toContain('<MobileWorkspaceNavigation');
    expect(mobileNavigationSource).toContain('mobile-workspace-nav sm:hidden fixed inset-x-0 bottom-0 z-30');
    expect(mobileNavigationSource).toContain('pb-[env(safe-area-inset-bottom)]');
    expect(mobileRules).toMatch(/\.mobile-workspace-nav\s*\{[^}]*display:\s*flex;/s);
    expect(mobileRules).toContain('env(safe-area-inset-left)');
    expect(mobileRules).toContain('env(safe-area-inset-right)');
    expect(mobileRules).toContain('padding-bottom: calc(5rem + env(safe-area-inset-bottom));');
  });

  it('shows only role-authorized localized primary destinations and announces the current page', () => {
    for (const [kind, label] of [
      ['portfolio', 'Portfolio'], ['balance', 'Balance'], ['trades', 'Trades'],
      ['lots', 'History']
    ]) {
      expect(mobileNavigationSource).toContain(" ? '" + kind + "'");
      expect(mobileNavigationSource).toContain("'" + label + "'");
    }
    expect(mobileNavigationSource).toContain(": 'Settings'");
    expect(mobileNavigationSource).toContain('aria-current={isActive ?');
    expect(mobileNavigationSource).toContain('aria-pressed={isActive}');
    expect(mobileNavigationSource).toContain('min-h-12');
    expect(mobileRules).toMatch(/\.mobile-workspace-nav__tab\s*\{[^}]*min-height:\s*3rem;/s);
    expect(mobileRules).toContain('.mobile-workspace-nav__tab[aria-current="page"]::before');
    expect(mobileRules).toContain('.mobile-workspace-nav__tab:focus-visible');
  });

  it('keeps the phone header ticker-only and scrolls the active ticker into view', () => {
    expect(mobileRules).toMatch(/#tickerTabs\[data-margin-active="false"\]\s*\{[^}]*display:\s*none;/s);
    expect(mobileRules).toContain('#tickerTabs[data-margin-active="true"] > .workspace-nav-primary-list');
    expect(mobileRules).toContain('#tickerTabs[data-margin-active="true"] > .workspace-nav-ticker-list');
    expect(mobileRules).toContain('scroll-snap-type: x proximity;');
    expect(tickerSource).toContain("activeButton?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' })");
  });

  it('keeps long ticker lists independently horizontally scrollable without widening the page', () => {
    expect(mobileRules).toContain('overscroll-behavior-x: contain;');
    expect(mobileRules).toContain('overflow-x: auto;');
    expect(tickerSource).toContain('class="workspace-nav-ticker-list"');
    expect(tickerSource).toContain('data-nav-kind="margin-ticker"');
  });

  it('styles the shared filter disclosure and active filter chips for narrow screens', () => {
    expect(stylesheet).toContain('.history-filter-disclosure__summary');
    expect(stylesheet).toContain('.history-filter-chip-list');
    expect(stylesheet).toContain('.history-filter-chip');
    expect(stylesheet).toContain('.workspace-manual-sync__button');
    const chipListRule = stylesheet.match(/\.history-filter-chip-list\s*\{([^}]*)\}/)?.[1] ?? '';
    const manualSyncMobileRule = stylesheet.match(/@media \(max-width:767px\)\s*\{\s*\.workspace-manual-sync\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(chipListRule).toMatch(/flex-wrap:\s*wrap;/);
    expect(manualSyncMobileRule).toMatch(/flex-wrap:\s*wrap;/);
  });

  it('preserves keyboard arrows, Home and End with focus-managed navigation on both surfaces', () => {
    expect(tickerSource).toContain('onKeyDown={handleTabKeyDown}');
    expect(tickerSource).toContain('resolveTabNavigationIndex(currentIndex, visibleButtons.length, event.key)');
    expect(tickerSource).toContain("nextButton.focus({ preventScroll: true })");
    expect(mobileNavigationSource).toContain('resolveTabNavigationIndex(currentIndex, visibleButtons.length, event.key)');
    expect(mobileNavigationSource).toContain("nextButton.focus({ preventScroll: true })");
  });
});


describe('navigation polish surfaces', () => {
  it('uses one lightweight header surface with individually styled navigation and status controls', () => {
    const headerRules = [...stylesheet.matchAll(/#boardHeaderBanner\s*\{([^}]*)\}/g)].map((match) => match[1]);
    const header = headerRules.find((rule) => rule.includes('padding: 0 0 0.55rem;')) ?? '';
    const sharedDensity = stylesheet.slice(stylesheet.lastIndexOf('/* Shared workspace header density:'));
    const button = stylesheet.match(/@media \(min-width: 481px\)\s*\{\s*\.workspace-nav-button\s*\{([^}]*)\}/s)?.[1] ?? '';

    expect(header).toContain('padding: 0 0 0.55rem;');
    expect(header).toContain('border: 0;');
    expect(header).toContain('border-bottom: 1px solid rgba(100, 116, 139, 0.3);');
    expect(header).toContain('background: transparent;');
    expect(header).toContain('box-shadow: none;');
    expect(sharedDensity).toContain('.workspace-nav-primary-list,');
    expect(sharedDensity).toContain('.workspace-header-status,');
    expect(sharedDensity).toContain('.workspace-nav-ticker-list,');
    expect(sharedDensity).toContain('padding: 0;');
    expect(sharedDensity).toContain('border: 0;');
    expect(sharedDensity).toContain('height: 2.25rem;');
    expect(button).toContain('min-height: 2.8rem;');
    expect(button).toContain('padding: 0.5rem 0.85rem;');
  });

  it('pads the Margin section rail while retaining immediate active-section feedback', () => {
    const rail = stylesheet.match(/\.margin-section-nav\s*\{(?=[^}]*padding: 0\.45rem 0\.5rem;)([^}]*)\}/)?.[1] ?? '';
    const links = stylesheet.match(/\.margin-section-nav a\s*\{(?=[^}]*padding: 0\.5rem 0\.9rem;)([^}]*)\}/)?.[1] ?? '';
    expect(rail).toContain('padding: 0.45rem 0.5rem;');
    expect(stylesheet).toContain('scroll-snap-type: x proximity;');
    expect(links).toContain('min-height: 2.75rem;');
    expect(links).toContain('transition: none;');
    expect(stylesheet).toContain('.margin-section-nav a[aria-current="location"]');
  });
});
