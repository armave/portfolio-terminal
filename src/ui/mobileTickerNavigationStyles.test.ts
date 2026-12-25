import { readAppShellSource } from '../components/appShell/sourceContractTestUtils';
import { readStylesheet } from './stylesheetTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const stylesheet = readStylesheet();
const tickerSource = readFileSync(new URL('../components/TickerTab.tsx', import.meta.url), 'utf8');
const mobileNavigationSource = tickerSource.slice(tickerSource.indexOf('export const MobileWorkspaceNavigation'));
const mobileRules = stylesheet.slice(stylesheet.lastIndexOf('/* Mobile workspace navigation:'));
const appSource = readAppShellSource();

describe('shared workspace navigation visual system', () => {
  const headerStyles = stylesheet.slice(
    stylesheet.lastIndexOf('/* Shared cross-role workspace navigation and status system.')
  );

  it('keeps the ticker rail as a direct header child without a redundant destination wrapper', () => {
    expect(stylesheet).toContain('.workspace-header-controls {');
    expect(stylesheet).toContain('grid-template-columns: minmax(0, 1fr) max-content;');
    expect(stylesheet).toContain('.workspace-nav-primary-list {');
    expect(stylesheet).toContain('#tickerTabs > .workspace-nav-ticker-list {');
    expect(appSource).not.toContain('workspace-header-destinations');
    expect(appSource).toContain('<div id="tickerTabs" role="group" data-margin-active=');
    expect(headerStyles).toContain('#tickerTabs {');
    expect(headerStyles).toContain('.workspace-header-status {');
    const statusRule = headerStyles.match(/\.workspace-header-status\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(statusRule).toContain('max-width: none;');
    expect(statusRule).toContain('flex-wrap: nowrap;');
    expect(stylesheet).toContain('.workspace-nav-button--active,');
    expect(stylesheet).toContain('.workspace-nav-button[aria-pressed="true"] {');
    expect(stylesheet).toContain('.workspace-nav-button:focus-visible');
    expect(stylesheet).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('uses one lightweight header surface with individually styled destination and status controls', () => {
    const headerSurface = headerStyles.match(/#boardHeaderBanner\s*\{([^}]*)\}/)?.[1] ?? '';
    const primaryGroup = headerStyles.match(/^\.workspace-nav-primary-list\s*\{([^}]*)\}/m)?.[1] ?? '';
    const tickerGroup = headerStyles.match(/^\.workspace-nav-ticker-list\s*\{([^}]*)\}/m)?.[1] ?? '';
    const statusGroup = headerStyles.match(/^\.workspace-header-status\s*\{([^}]*)\}/m)?.[1] ?? '';
    const statusPill = headerStyles.match(/^\.workspace-header-status-pill\s*\{([^}]*)\}/m)?.[1] ?? '';
    const navButton = headerStyles.match(/^\.workspace-nav-button\s*\{([^}]*)\}/m)?.[1] ?? '';

    expect(headerSurface).toContain('padding: 0 0 0.55rem;');
    expect(headerSurface).toContain('border: 0;');
    expect(headerSurface).toContain('border-bottom: 1px solid rgba(100, 116, 139, 0.3);');
    expect(headerSurface).toContain('background: transparent;');
    expect(headerSurface).toContain('box-shadow: none;');
    expect(primaryGroup).toContain('padding: 0;');
    expect(primaryGroup).toContain('border: 0;');
    expect(primaryGroup).toContain('background: transparent;');
    expect(tickerGroup).toContain('padding: 0.125rem 0;');
    expect(tickerGroup).toContain('border: 0;');
    expect(tickerGroup).toContain('overflow-x: auto;');
    expect(statusGroup).toContain('padding: 0;');
    expect(statusGroup).toContain('border: 0;');
    expect(statusGroup).toContain('background: transparent;');
    expect(statusPill).toContain('min-height: 2.25rem;');
    expect(navButton).toContain('min-height: 2.8rem;');
    expect(navButton).toContain('padding: 0.5rem 0.85rem;');
  });

  it('gives the in-page section rail a padded, touch-sized surface without changing its scroll contract', () => {
    const sectionNav = stylesheet.match(/\.margin-section-nav\s*\{([^}]*)\}/)?.[1] ?? '';
    const sectionLinks = stylesheet.match(/\.margin-section-nav a\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(sectionNav).toContain('padding: 0.45rem 0.5rem;');
    expect(sectionNav).toContain('scroll-snap-type: x proximity;');
    expect(sectionLinks).toContain('min-height: 2.75rem;');
    expect(sectionLinks).toContain('padding: 0.5rem 0.55rem;');
    expect(sectionLinks).toContain('font-size: 0.68rem;');
    expect(sectionNav).toContain('gap: 0.25rem;');
    expect(stylesheet).toContain('.margin-section-nav a[aria-current="location"]');
  });

  it('centers the six in-page destinations in equal-width mobile touch targets', () => {
    const phoneSectionStyles = stylesheet.slice(
      stylesheet.indexOf('/* Center selected Margin sections across the phone-width rail. */')
    );
    expect(phoneSectionStyles).toMatch(
      /@media \(max-width: 767px\)[\s\S]*?\.margin-section-nav\s*\{[^}]*justify-content:\s*center;[^}]*padding-inline:\s*0\.3rem;/s
    );
    expect(phoneSectionStyles).toMatch(
      /\.margin-section-nav\s*\{[^}]*overflow-x:\s*auto;/s
    );
    expect(phoneSectionStyles).not.toMatch(
      /\.margin-section-nav\s*\{[^}]*overflow-x:\s*hidden;/
    );
    expect(phoneSectionStyles).toMatch(
      /\.margin-section-nav a\s*\{[^}]*min-width:\s*0;[^}]*flex:\s*1 1 0;[^}]*text-align:\s*center;[^}]*white-space:\s*normal;/s
    );
  });

  it('gives tablet destinations their own row while preserving the independently scrollable ticker rail', () => {
    expect(stylesheet).toMatch(
      /@media \(min-width: 640px\) and \(max-width: 767px\) \{[\s\S]*?#tickerTabs > \.workspace-nav-primary-list,[\s\S]*?#tickerTabs > \.workspace-nav-ticker-list/
    );
    expect(stylesheet).toMatch(
      /@media \(min-width: 768px\) and \(max-width: 1100px\) \{[\s\S]*?#tickerTabs > \.workspace-nav-primary-list,[\s\S]*?#tickerTabs > \.workspace-nav-ticker-list/
    );
  });
});

describe('mobile workspace primary navigation', () => {
  it('renders a phone-only fixed dock and clears its safe area from workspace content', () => {
    expect(appSource).toContain('<MobileWorkspaceNavigation');
    expect(mobileNavigationSource).toContain('mobile-workspace-nav sm:hidden fixed z-30');
    expect(mobileRules).toContain('position: fixed;');
    expect(mobileRules).toContain('left: max(0.75rem, env(safe-area-inset-left));');
    expect(mobileRules).toContain('right: max(0.75rem, env(safe-area-inset-right));');
    expect(mobileRules).toContain('bottom: calc(0.5rem + env(safe-area-inset-bottom));');
    expect(mobileRules).toContain('max-width: 32rem;');
    expect(mobileRules).toContain('backdrop-filter: blur(20px);');
    expect(mobileRules).toMatch(/\.mobile-workspace-nav\s*\{[^}]*display:\s*flex;/s);
    expect(mobileRules).toContain('env(safe-area-inset-left)');
    expect(mobileRules).toContain('env(safe-area-inset-right)');
    expect(mobileRules).toContain('padding-bottom: calc(6rem + env(safe-area-inset-bottom));');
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
    expect(mobileNavigationSource).toContain('<WorkspaceNavigationIcon name={iconName} />');
    expect(mobileNavigationSource).toContain('<span class="mobile-workspace-nav__label">');
    expect(mobileRules).toMatch(/\.mobile-workspace-nav__tab\s*\{[^}]*min-height:\s*3\.5rem;/s);
    expect(mobileRules).toContain('.mobile-workspace-nav__tab[aria-current="page"] {');
    expect(mobileRules).not.toContain('.mobile-workspace-nav__tab[aria-current="page"]::before');
    expect(mobileRules).toContain('.mobile-workspace-nav__tab:focus-visible');
    expect(mobileRules).toContain('transform: scale(0.97);');
    expect(stylesheet).toContain('@media (prefers-reduced-motion: reduce)');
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
