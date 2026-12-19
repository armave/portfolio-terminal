import { getAppLanguage, translateText } from '../services/i18n';
import { dismissToast } from '../ui/notificationStore';
import type { AppToast, ToastVariant } from '../ui/notificationStore';

export interface ToastViewportProps {
  toasts: readonly AppToast[];
}

const VARIANT_CLASSES: Record<ToastVariant, string> = {
  error: 'border-rose-800 text-rose-200',
  warning: 'border-amber-800 text-amber-200',
  success: 'border-emerald-800 text-emerald-200',
  info: 'border-slate-700 text-slate-200'
};

/** Shared, responsive notification renderer; notificationStore retains timer and dismissal ownership. */
export function ToastViewport({ toasts }: ToastViewportProps) {
  return (
    <div
      id="toastContainer"
      class="pointer-events-none fixed left-3 right-3 top-[max(0.75rem,env(safe-area-inset-top))] z-50 flex flex-col items-end gap-2 sm:left-auto sm:right-4 sm:top-[max(1rem,env(safe-area-inset-top))]"
      aria-live="polite"
      aria-relevant="additions text"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role={toast.variant === 'error' ? 'alert' : 'status'}
          class={`pointer-events-auto flex max-w-full items-start rounded-lg border bg-slate-900/95 px-3.5 py-2 text-xs font-mono font-semibold shadow-lg backdrop-blur transition-[opacity,transform] duration-200 ease-out ${VARIANT_CLASSES[toast.variant]} ${toast.isClosing ? 'opacity-0 translate-x-2' : ''}`.trim()}
          data-toast-variant={toast.variant}
        >
          <span class="min-w-0 flex-1 whitespace-normal break-words leading-relaxed [overflow-wrap:anywhere]">{toast.message}</span>
          <button
            type="button"
            onClick={() => dismissToast(toast.id)}
            aria-label={translateText('Dismiss notification', getAppLanguage())}
            class="ml-2 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded text-slate-400 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:ring-offset-1 focus-visible:ring-offset-slate-900"
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
      ))}
    </div>
  );
}
