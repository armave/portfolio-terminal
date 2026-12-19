import type { AppLanguage } from '../../services/i18n';
import { translateText } from '../../services/i18n';

export function formatMarginSourcesHeading(count: number, language: AppLanguage = 'en'): string {
  return `${translateText('Sources cited', language)} (${count})`;
}
