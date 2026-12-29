import { readAppShellSource } from '../components/appShell/sourceContractTestUtils';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readStylesheet, readStylesheetEntry, readStylesheetModules } from './stylesheetTestUtils';

const stylesheet = readStylesheet();
const rootTokens = stylesheet.match(/^:root\s*\{([\s\S]*?)^\}/m)?.[1] ?? '';
const reducedMotionRules = stylesheet.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/g) ?? [];
const contrastRules = stylesheet.match(/@media\s*\(prefers-contrast:\s*more\)\s*\{/g) ?? [];

describe('stylesheet architecture and shared policies', () => {
  it('loads layered CSS modules in deterministic Tailwind-first cascade order', () => {
    const entry = readStylesheetEntry();
    const modules = readStylesheetModules();
    const paths = modules.map(module => module.path);
    const appSource = readAppShellSource();
    const settingsSource = readFileSync(new URL('../components/SettingsDesk.tsx', import.meta.url), 'utf8');

    expect(entry).toContain('@import "tailwindcss";');
    expect(entry).toContain('@layer theme, base, components, utilities, app;');
    expect(entry.indexOf('@layer theme, base, components, utilities, app;'))
      .toBeLessThan(entry.indexOf('@import "./tokens.css" layer(app);'));
    expect(entry.indexOf('@import "./tokens.css" layer(app);'))
      .toBeLessThan(entry.indexOf('@import "tailwindcss";'));
    expect(entry).toContain('@import "./tokens.css" layer(app);');
    expect(entry).toContain('@import "./base.css";');
    expect(entry).toContain('@import "./foundation.css" layer(app);');
    expect(entry).toContain('@import "./layout.css" layer(app);');
    expect(paths[0]).toBe('tokens.css');
    expect(paths[1]).toBe('base.css');
    expect(paths[2]).toBe('foundation.css');
    expect(paths).toContain('tables.css');
    expect(paths).toContain('modals-refinements.css');
    expect(paths).toContain('desks/margin-structure.css');
    expect(paths).toContain('desks/settings-core.css');
    expect(paths).toContain('desks/history.css');
    expect(paths).toContain('desks/mobile-shell.css');
    expect(stylesheet).toContain('.main-terminal-view');
    expect(stylesheet).toContain('.settings-desk');
    expect(stylesheet).toContain('.projection-table-container');
    expect(stylesheet).not.toMatch(/#(?:mainTerminalView|settingsDesk|projectionTableContainer)\b/);
    expect(appSource).toContain('class="main-terminal-view');
    expect(appSource).toContain('projection-table-container table-scroll-wrapper');
    expect(settingsSource).toContain('id="settingsDesk" class="settings-desk min-w-0"');
  });

  it('uses non-overlapping phone and tablet media-query boundaries', () => {
    expect(stylesheet).toContain('@media (max-width: 639px)');
    expect(stylesheet).toContain('@media (min-width: 640px)');
    expect(stylesheet).toContain('@media (max-width: 767px)');
    expect(stylesheet).toContain('@media (min-width: 768px)');
    expect(stylesheet).not.toMatch(/@media\s*\([^)]*max-width:\s*(?:640|768)px/);
    expect(stylesheet).not.toMatch(/@media\s*\([^)]*min-width:\s*769px/);
  });

  it('keeps responsive document body overrides unlayered with the base body rule', () => {
    const modules = readStylesheetModules();
    const base = modules.find(module => module.path === 'base.css')?.content ?? '';
    const tables = modules.find(module => module.path === 'tables.css')?.content ?? '';

    expect(base).toMatch(/@media\s*\(max-width:\s*767px\)[\s\S]*?body\s*\{[^}]*line-height:\s*1\.45;/);
    expect(base).toMatch(/@media\s*\(max-width:\s*767px\)[\s\S]*?body\s*\{[^}]*padding-top:\s*max\(/);
    expect(tables).not.toMatch(/@media\s*\(max-width:\s*767px\)[\s\S]*?body\s*\{/);
  });

  it('keeps base design tokens in one root block while high-contrast values remain conditional', () => {
    expect(stylesheet.match(/^:root\s*\{/gm) ?? []).toHaveLength(1);
    expect(rootTokens).toContain('--control-height: 2.75rem;');
    expect(rootTokens).toContain('--surface-hover: rgba(148, 163, 184, 0.08);');
    expect(rootTokens).toMatch(/--layout-gutter:\s*clamp\(/);
    expect(rootTokens).toMatch(/--layout-stack-gap:\s*clamp\(/);
    expect(rootTokens).toMatch(/--surface-radius:\s*clamp\(/);
    expect(rootTokens).toContain('--surface-shadow:');
    expect(rootTokens).toContain('--surface-shadow-hover:');
    expect(rootTokens).toContain('--motion-fluid:');
    expect(contrastRules).toHaveLength(1);
    expect(stylesheet).toContain('@media (forced-colors: active)');
  });

  it('uses one global reduced-motion policy for animations, transitions, and smooth scrolling', () => {
    expect(reducedMotionRules).toHaveLength(1);
    expect(stylesheet).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?animation:\s*none\s*!important;[\s\S]*?transition:\s*none\s*!important;/);
    expect(stylesheet).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?scroll-behavior:\s*auto\s*!important;/);
  });

  it('does not retain empty responsive breakpoint scaffolding', () => {
    expect(stylesheet).not.toMatch(/@media\s*\([^)]*\)\s*\{\s*\}/);
    expect(stylesheet.split(/\r?\n/)).not.toContain('undefined');
  });

  it('defines the mounted auth overlay transition in one canonical rule set', () => {
    const startMarker = '/* Keep the auth overlay mounted so both entry and exit transitions complete. */';
    const endMarker = '/* News and Stocktwits: animate feed entry and item hover without affecting layout. */';
    const start = stylesheet.indexOf(startMarker);
    const end = stylesheet.indexOf(endMarker, start + startMarker.length);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const transitionRules = start >= 0 && end > start ? stylesheet.slice(start, end) : '';

    expect(transitionRules.match(/#auth-container\.auth-overlay\s*\{/g) ?? []).toHaveLength(1);
    expect(transitionRules.match(/#auth-container\.auth-overlay \.auth-card\s*\{/g) ?? []).toHaveLength(2);
    expect(transitionRules.match(/#auth-container\.auth-overlay\.auth-overlay-open\s*\{/g) ?? []).toHaveLength(1);
    expect(transitionRules.match(/#auth-container\.auth-overlay\.auth-overlay-open \.auth-card\s*\{/g) ?? []).toHaveLength(2);
    expect(transitionRules).toContain('display: flex;');
    expect(transitionRules).toContain('translateY(28px) scale(0.985)');
    expect(transitionRules).toContain('transition: opacity 260ms cubic-bezier(0.2, 0.8, 0.2, 1), transform 260ms cubic-bezier(0.2, 0.8, 0.2, 1);');
  });

  it('retains explicit transform resets for animated workspace, modal, and pagination elements', () => {
    const policyStart = stylesheet.lastIndexOf('@media (prefers-reduced-motion: reduce)');
    const policy = stylesheet.slice(policyStart);
    for (const selector of [
      '.desk-content-reveal',
      '.closed-history-page-transition',
      '.desk-section-loading',
      '.news-dialog-enter',
      '.expandable-motion',
      '#auth-container .auth-feedback'
    ]) {
      expect(policy).toContain(selector);
    }
    expect(policy).toContain('transform: none !important;');
  });
});
