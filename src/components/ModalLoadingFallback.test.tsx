import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadRussianTranslations, setAppLanguage } from '../services/i18n';
import { ModalLoadingFallback } from './ModalLoadingFallback';

type ElementVNode = {
  props: Record<string, unknown>;
};

beforeAll(() => loadRussianTranslations());
afterEach(() => setAppLanguage('en'));

describe('ModalLoadingFallback', () => {
  it('exposes accessible status semantics while the modal chunk loads', () => {
    const fallback = ModalLoadingFallback({});
    const status = fallback.props.children as ElementVNode;

    expect(status.props.role).toBe('status');
    expect(status.props['aria-live']).toBe('polite');
    expect(status.props['aria-busy']).toBe('true');
  });

  it('renders the default opening label in the selected language', () => {
    setAppLanguage('ru');
    const fallback = ModalLoadingFallback({});
    const status = fallback.props.children as ElementVNode;
    const statusChildren = status.props.children as ElementVNode[];

    expect(statusChildren[1].props.children).toBe('Открытие…');
  });
});
