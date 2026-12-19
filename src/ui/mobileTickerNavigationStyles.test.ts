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
    expect(stylesheet).toContain('grid-template-columns: minmax(250px, 1fr) max-content;');
    expect(stylesheet).toContain('.workspace-header-destinations {');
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

  it('uses inset surfaces for the workspace banner, primary/ticker groups, and status cluster', () => {
    const headerSurface = stylesheet.match(/#boardHeaderBanner\s*\{(?=[^}]*padding: clamp)([^}]*)\}/)?.[1] ?? '';
    const primaryGroup = stylesheet.match(/^\.workspace-nav-primary-list\s*\{([^}]*)\}/m)?.[1] ?? '';
    const tickerGroup = stylesheet.match(/^\.workspace-nav-ticker-list\s*\{([^}]*)\}/m)?.[1] ?? '';
    const statusGroup = stylesheet.match(/^\.workspace-header-status\s*\{([^}]*)\}/m)?.[1] ?? '';
    const navButton = stylesheet.match(/^\.workspace-nav-button\s*\{([^}]*)\}/m)?.[1] ?? '';

    expect(headerSurface).toContain('padding: clamp(0.65rem, 1vw, 0.9rem);');
    expect(headerSurface).toContain('border-radius: 1rem;');
    expect(primaryGroup).toContain('padding: 0.3rem;');
    expect(primaryGroup).toContain('border-radius: 0.9rem;');
    expect(tickerGroup).toContain('padding: 0.3rem;');
    expect(tickerGroup).toContain('overflow-x: auto;');
    expect(statusGroup).toContain('padding: 0.25rem 0.35rem;');
    expect(navButton).toContain('min-height: 2.8rem;');
    expect(navButton).toContain('padding: 0.5rem 0.85rem;');
  });

  it('gives the in-page section rail a padded, touch-sized surface without changing its scroll contract', () => {
    const sectionNav = stylesheet.match(/\.margin-section-nav\s*\{([^}]*)\}/)?.[1] ?? '';
    const sectionLinks = stylesheet.match(/\.margin-section-nav a\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(sectionNav).toContain('padding: 0.45rem 0.5rem;');
    expect(sectionNav).toContain('scroll-snap-type: x proximity;');
    expect(sectionLinks).toContain('min-height: 2.75rem;');
    expect(sectionLinks).toContain('padding: 0.5rem 0.9rem;');
    expect(stylesheet).toContain('.margin-section-nav a[aria-current="location"]');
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
