import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const stylesheet = readFileSync(new URL('../../style.css', import.meta.url), 'utf8');
const tickerSource = readFileSync(new URL('../components/TickerTab.tsx', import.meta.url), 'utf8');
const mobileRules = stylesheet.slice(stylesheet.lastIndexOf('/* Mobile navigation dock:'));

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

describe('mobile footer workspace navigation', () => {
  it('docks the shared navigation at the viewport footer and respects device safe areas', () => {
    expect(mobileRules).toMatch(/\.workspace-header-destinations\s*\{[^}]*position:\s*fixed;[^}]*bottom:\s*0;/s);
    expect(mobileRules).toContain('env(safe-area-inset-left)');
    expect(mobileRules).toContain('env(safe-area-inset-right)');
    expect(mobileRules).toContain('env(safe-area-inset-bottom)');
    expect(mobileRules).toContain('padding-bottom: calc(5.5rem + env(safe-area-inset-bottom));');
  });

  it('keeps descriptive labels visible and all footer destinations touch-sized', () => {
    expect(mobileRules).toMatch(/\.workspace-nav-button:not\(\.workspace-nav-button--ticker\) \.workspace-nav-button__label,[^}]*\{[^}]*display:\s*inline-flex;/s);
    expect(mobileRules).toContain('min-height: 52px;');
    expect(mobileRules).toContain('flex-direction: column;');
    expect(mobileRules).toContain('.workspace-nav-equity-badge--admin');
  });

  it('stacks the administrator Margin prefix above its ticker symbol on mobile', () => {
    expect(mobileRules).toMatch(/\.workspace-nav-button--ticker \.workspace-nav-button__label\s*\{[^}]*flex-direction:\s*column;/s);
    expect(mobileRules).toContain('gap: 0.08rem;');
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
    expect(mobileRules).toMatch(/#tickerTabs\s*>\s*\.workspace-nav-ticker-list\s*\{[^}]*display:\s*flex;[^}]*flex:\s*1 1 0;[^}]*overflow-x:\s*auto;/s);
    expect(mobileRules).toContain('scroll-snap-type: x proximity;');
  });

  it('retains keyboard navigation and scrolls the focused ticker into view', () => {
    expect(tickerSource).toContain('onKeyDown={handleTabKeyDown}');
    expect(tickerSource).toContain("scrollIntoView({ block: 'nearest', inline: 'nearest' })");
  });
});
