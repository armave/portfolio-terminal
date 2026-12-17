import { getAppLanguage, translateText } from '../services/i18n';

interface ModalLoadingFallbackProps {
  label?: string;
}

/** Small shell-level Suspense fallback for lazy-loaded modal chunks. */
export function ModalLoadingFallback({ label = 'Opening…' }: ModalLoadingFallbackProps) {
  return (
    <div class="fixed inset-0 z-[10000] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div
        class="flex w-full max-w-xs items-center justify-center gap-3 rounded-xl border border-slate-700 bg-slate-950 px-5 py-4 text-sm font-medium text-slate-100 shadow-2xl shadow-black/60"
        role="status"
        aria-live="polite"
        aria-busy="true"
      >
        <span
          class="h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-slate-700 border-t-cyan-300 motion-reduce:animate-none"
          aria-hidden="true"
        />
        <span>{translateText(label, getAppLanguage())}</span>
      </div>
    </div>
  );
}
