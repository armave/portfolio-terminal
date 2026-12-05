import { addToast, type ToastVariant } from './notificationStore';

/** Log only fixed, non-identifying status text; never pass tickers, amounts, IDs, filenames, or raw errors. */
export function logAppMessage(message: string): void {
  const normalized = String(message ?? '').trim();
  if (normalized) console.info('[Portfolio]', normalized);
}

/** Publish an actionable, transient notification to the application shell. */
export function showToast(message: string, variant: ToastVariant = 'info'): void {
  addToast(message, variant);
}
