import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const stylesheet = readFileSync(new URL('../../style.css', import.meta.url), 'utf8');
const tickerSource = readFileSync(new URL('../components/TickerTab.tsx', import.meta.url), 'utf8');
const mobileRules = stylesheet.slice(stylesheet.lastIndexOf('/* Mobile workspace navigation:'));
const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');

describe('shared workspace navigation visual system', () => {
  it('stacks header status before the ticker rail becomes too narrow at tablet widths', () => {
    expect(stylesheet).toMatch(
      /@media \(max-width: 1100px\) \{\s*\.workspace-header-controls \{\s*grid-template-columns: minmax\(0, 1fr\);/
    );
  });

  it('gives the tablet ticker rail a full-width row ahead of fixed destinations', () => {
    expect(stylesheet).toMatch(
      /@media \(min-width: 769px\) and \(max-width: 1100px\) \{\s*\/\*[\s\S]*?\*\/\s*#tickerTabs \{\s*flex-wrap: wrap;\s*\}\s*#tickerTabs > \.workspace-nav-ticker-list \{\s*flex: 1 1 100%;\s*width: 100%;\s*max-width: 100%;/
    );
  });

  it('uses one standardized button surface and keeps status in a separate header region', () => {
    expect(stylesheet).toContain('.workspace-header-controls {');
    expect(stylesheet).toContain('grid-template-columns: minmax(250px, 1fr) max-content;');
    const statusRule = stylesheet.match(/\.workspace-header-status\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(statusRule).toContain('max-width: none;');
    expect(statusRule).toContain('flex-wrap: nowrap;');
    expect(stylesheet).toContain('.workspace-header-destinations {');
    expect(stylesheet).toContain('.workspace-header-status {');
    expect(stylesheet).toContain('.workspace-nav-button {');
    expect(stylesheet).toContain('min-height: 2.75rem;');
    expect(stylesheet.replace(/\r\n/g, '\n')).toContain('.workspace-nav-button--active,\n.workspace-nav-button[aria-pressed="true"] {');
    expect(stylesheet).toContain('.workspace-nav-button__icon {');
    expect(stylesheet).toContain('.workspace-header-status-pill {');
  });
});

describe('mobile workspace primary navigation', () => {
  it('renders a phone-only fixed destination bar and respects device safe areas', () => {
    expect(appSource).toContain('mobile-workspace-nav sm:hidden fixed inset-x-0 bottom-0 z-30');
    expect(appSource).toContain('pb-[env(safe-area-inset-bottom)]');
    expect(mobileRules).toMatch(/\.mobile-workspace-nav\s*\{[^}]*display:\s*flex;/s);
    expect(mobileRules).toContain('env(safe-area-inset-left)');
    expect(mobileRules).toContain('env(safe-area-inset-right)');
    expect(appSource).toContain('env(safe-area-inset-bottom)');
    expect(mobileRules).toContain('padding-bottom: 5rem;');
    expect(mobileRules).toContain('padding-bottom: 1.5rem;');
  });

  it('keeps localized labels visible, controls touch-sized, and the active page clearly marked', () => {
    for (const [kind, label] of [
      ['portfolio', 'Portfolio'], ['balance', 'Balance'], ['trades', 'Trades'],
      ['lots', 'Lots'], ['settings', 'Settings']
    ]) {
      expect(appSource).toContain(`data-mobile-nav-kind="${kind}"`);
      expect(appSource).toContain(`translateText('${label}', getAppLanguage())`);
    }
    expect(appSource).toContain('min-h-12');
    expect(mobileRules).toMatch(/\.mobile-workspace-nav__tab\s*\{[^}]*min-height:\s*3rem;/s);
    expect(mobileRules).toContain('.mobile-workspace-nav__tab[aria-current="page"]::before');
  });

  it('shows only Margin ticker pills as a horizontal snap rail on the active Margin desk', () => {
    expect(mobileRules).toMatch(/#tickerTabs\[data-margin-active="false"\]\s*\{[^}]*display:\s*none;/s);
    expect(mobileRules).toMatch(/#tickerTabs\[data-margin-active="true"\]\s*\{[^}]*overflow-x:\s*auto;[^}]*scroll-snap-type:\s*x\s+proximity;/s);
    expect(mobileRules).toMatch(/#tickerTabs\[data-margin-active="true"\]\s*>\s*\.workspace-nav-ticker-list\s*\{[^}]*display:\s*flex;[^}]*overflow-x:\s*auto;[^}]*scroll-snap-type:\s*x\s+proximity;/s);
    expect(mobileRules).toContain('button:not([data-nav-kind="margin-ticker"])');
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

  it('keeps a long administrator ticker list independently horizontally scrollable', () => {
    expect(mobileRules).toMatch(/#tickerTabs\[data-margin-active="true"\]\s*>\s*\.workspace-nav-ticker-list\s*\{[^}]*display:\s*flex;[^}]*flex:\s*1 1 auto;[^}]*overflow-x:\s*auto;/s);
    expect(mobileRules).toContain('scroll-snap-type: x proximity;');
  });

  it('retains keyboard navigation and scrolls the focused ticker into view', () => {
    expect(tickerSource).toContain('onKeyDown={handleTabKeyDown}');
    expect(tickerSource).toContain("scrollIntoView({ block: 'nearest', inline: 'nearest' })");
  });
});


  it('keeps the shared destinations in the sticky header instead of the legacy mobile footer dock', () => {
    expect(mobileRules).toMatch(/@media \(max-width:\s*768px\)\s*\{[\s\S]*?\.workspace-header-controls\s*\{[^}]*display:\s*grid;/s);
    expect(mobileRules).toMatch(/\.workspace-header-destinations\s*\{[^}]*position:\s*static;[^}]*bottom:\s*auto;[^}]*z-index:\s*auto;[^}]*display:\s*block;/s);
    expect(mobileRules).toMatch(/#root\s*\{[^}]*padding-bottom:\s*0;/s);
  });
