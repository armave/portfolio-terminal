import { describe, expect, it } from 'vitest';
import {
  PWA_SHORTCUT_QUERY_PARAM,
  readPwaShortcutIntent,
  resolvePwaShortcutView,
  stripPwaShortcutIntentFromUrl
} from './pwaShortcutNavigation';

describe('PWA home-screen shortcut navigation', () => {
  it('reads only the supported one-shot shortcut intents', () => {
    expect(readPwaShortcutIntent('?pt-shortcut=overview')).toBe('overview');
    expect(readPwaShortcutIntent('?pt-shortcut=balance')).toBe('balance');
    expect(readPwaShortcutIntent('?pt-shortcut=activity')).toBe('activity');
    expect(readPwaShortcutIntent('?pt-shortcut=settings')).toBe('settings');
    expect(readPwaShortcutIntent('?pt-shortcut=admin')).toBeNull();
    expect(readPwaShortcutIntent('?other=overview')).toBeNull();
  });

  it('routes overview and activity according to the authenticated account role', () => {
    expect(resolvePwaShortcutView('overview', 'admin')).toBe('COMBINED');
    expect(resolvePwaShortcutView('overview', 'guest')).toBe('BALANCE');
    expect(resolvePwaShortcutView('activity', 'admin')).toBe('CLOSED_HISTORY');
    expect(resolvePwaShortcutView('activity', 'guest')).toBe('GUEST_HISTORY');
  });

  it('keeps balance and settings available to both supported roles', () => {
    for (const role of ['admin', 'guest'] as const) {
      expect(resolvePwaShortcutView('balance', role)).toBe('BALANCE');
      expect(resolvePwaShortcutView('settings', role)).toBe('SETTINGS');
    }
  });

  it('does not resolve a shortcut before a supported role is authenticated', () => {
    expect(resolvePwaShortcutView('overview', null)).toBeNull();
    expect(resolvePwaShortcutView('activity', undefined)).toBeNull();
  });

  it('removes only its own URL parameter and preserves other query state and the hash', () => {
    expect(stripPwaShortcutIntentFromUrl(
      'https://armave.github.io/portfolio-terminal/?source=launcher&pt-shortcut=activity#cash-activity'
    )).toBe('/portfolio-terminal/?source=launcher#cash-activity');
    expect(stripPwaShortcutIntentFromUrl(
      'https://armave.github.io/portfolio-terminal/?pt-shortcut=balance'
    )).toBe('/portfolio-terminal/');
    expect(PWA_SHORTCUT_QUERY_PARAM).toBe('pt-shortcut');
  });
});
