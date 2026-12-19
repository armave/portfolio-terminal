import { beforeAll, describe, expect, it } from 'vitest';
import { RU_TRANSLATIONS } from './i18n-ru';
import { loadRussianTranslations, translateText } from './i18n';
beforeAll(() => loadRussianTranslations());

describe('Cash Activity native-currency localization parity', () => {
  it('provides Russian copy for all new native-currency summary labels', () => {
    const labels = [
      'Verified movements in other currencies',
      'Amounts remain in native currency; no FX conversion or cross-currency netting is applied.',
      'Inflows',
      'Outflows',
      'Net movement',
      'verified movements'
    ];
    for (const label of labels) {
      expect(RU_TRANSLATIONS[label], label).toBeTruthy();
      expect(translateText(label, 'ru'), label).not.toBe(label);
    }
  });
});