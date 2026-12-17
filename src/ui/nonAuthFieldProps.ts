export const nonAuthFieldProps = {
  autoComplete: 'off',
  'data-lpignore': 'true',
  'data-1p-ignore': 'true',
  'data-bwignore': 'true',
  'data-protonpass-ignore': 'true',
  'data-form-type': 'other'
} as const;

export const nonAuthTextFieldProps = {
  ...nonAuthFieldProps,
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false
} as const;
