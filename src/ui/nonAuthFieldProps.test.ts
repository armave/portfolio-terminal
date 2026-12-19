import { describe, expect, it } from 'vitest';
import { nonAuthFieldProps, nonAuthTextFieldProps } from './nonAuthFieldProps';

describe('non-auth field props', () => {
  it('provides declarative autofill opt-out attributes for controls', () => {
    expect(nonAuthFieldProps).toEqual({
      autoComplete: 'off',
      'data-lpignore': 'true',
      'data-1p-ignore': 'true',
      'data-bwignore': 'true',
      'data-protonpass-ignore': 'true',
      'data-form-type': 'other'
    });
  });

  it('disables browser text assistance on non-auth inputs and textareas', () => {
    expect(nonAuthTextFieldProps).toEqual({
      ...nonAuthFieldProps,
      autoCorrect: 'off',
      autoCapitalize: 'off',
      spellCheck: false
    });
  });
});
