import { beforeAll, describe, expect, it } from 'vitest';
import { formatMarginSourcesHeading } from './marginIntelligenceCopy';
import { loadRussianTranslations } from '../../services/i18n';

beforeAll(() => loadRussianTranslations());

describe('margin intelligence cited-source label', () => {
  it('distinguishes cited articles from the broader fetched-news set', () => {
    expect(formatMarginSourcesHeading(3, 'ru')).toBe('Цитируемые источники (3)');
    expect(formatMarginSourcesHeading(3)).toBe('Sources cited (3)');
  });
});
