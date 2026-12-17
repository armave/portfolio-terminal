import { describe, expect, it, vi } from 'vitest';
import { getAppLanguage, translateText } from '../services/i18n';
import { SearchClearButton } from './SearchClearButton';

describe('SearchClearButton', () => {
  it('is hidden when the search value is empty', () => {
    expect(SearchClearButton({ value: '', onClear: vi.fn() })).toBeNull();
  });

  it('is visible for a non-empty value and invokes onClear', () => {
    const onClear = vi.fn();
    const focus = vi.fn();
    const button = SearchClearButton({
      value: 'AAPL',
      onClear,
      inputRef: { current: { focus } as unknown as HTMLInputElement }
    });

    expect(button).not.toBeNull();
    expect(button!.type).toBe('button');
    expect(button!.props.type).toBe('button');
    (button!.props.onClick as () => void)();

    expect(onClear).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
  });

  it('uses the localized accessible name and hides the visible glyph from assistive technology', () => {
    const button = SearchClearButton({ value: 'AAPL', onClear: vi.fn() });
    expect(button!.props['aria-label']).toBe(translateText('Clear', getAppLanguage()));

    const glyph = button!.props.children as { props: Record<string, unknown> };
    expect(glyph.props['aria-hidden']).toBe('true');
    expect(glyph.props.children).toBe('×');
  });
});
