import { getAppLanguage, translateText } from '../services/i18n';

interface SearchClearButtonProps {
  value: string;
  onClear: () => void;
  inputRef?: { current: HTMLInputElement | null };
}

/** Clear a nearby search input and return focus to it after the controlled value updates. */
export function SearchClearButton({ value, onClear, inputRef }: SearchClearButtonProps) {
  if (!value) return null;

  return (
    <button
      type="button"
      aria-label={translateText('Clear', getAppLanguage())}
      onClick={() => {
        onClear();
        inputRef?.current?.focus();
      }}
      class="absolute right-1 top-1/2 -translate-y-1/2 inline-flex min-h-8 min-w-8 items-center justify-center rounded text-slate-400 hover:bg-slate-800 hover:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400"
    >
      <span aria-hidden="true">×</span>
    </button>
  );
}
