import { App } from './App';
import { OfflineStatusBanner } from './components/OfflineStatusBanner';
import { PwaInstallPrompt } from './components/PwaInstallPrompt';
import { ApplicationRuntimeProvider } from './ui/ApplicationRuntimeContext';
import type { ApplicationRuntime } from './application/applicationRuntime';

interface PwaShellProps {
  applicationRuntime: ApplicationRuntime;
}

/** Keeps PWA controls outside account-scoped portfolio state. */
export function PwaShell({ applicationRuntime }: PwaShellProps) {
  return (
    <>
      <header
        class="mx-auto mb-2 flex w-full max-w-6xl items-center justify-center gap-3 px-1 py-2 md:justify-start"
        data-app-brand="true"
        aria-label="Portfolio Navigator"
      >
        <svg viewBox="0 0 40 40" class="h-9 w-9 shrink-0" aria-hidden="true">
          <rect x="1.5" y="1.5" width="37" height="37" rx="11" fill="#0a182a" stroke="#36506a" />
          <circle cx="20" cy="20" r="11.5" fill="none" stroke="#5b7691" stroke-width="1.15" />
          <circle cx="20" cy="20" r="8.4" fill="none" stroke="#263d54" stroke-width=".55" />
          <path d="M20 4.8v2.4M35.2 20h-2.4M20 35.2v-2.4M4.8 20h2.4" stroke="#91a6bc" stroke-width="1.1" stroke-linecap="round" />
          <path d="m12.5 28 6.3-6.7 4.6 1.9 7-11.3" fill="none" stroke="#bfdbfe" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
          <path d="m20 8.8-1.1 3.7 1.1-.8 1.1.8z" fill="#c6a970" />
          <circle cx="30.4" cy="11.9" r="1.8" fill="#c6a970" stroke="#f1dcb0" stroke-width=".45" />
        </svg>
        <div class="min-w-0 leading-tight">
          <div class="text-sm font-semibold tracking-wide text-slate-100">Portfolio Navigator</div>
          <div class="mt-1 text-[9px] font-medium uppercase tracking-[0.19em] text-slate-500">Investment intelligence workspace</div>
        </div>
      </header>
      <OfflineStatusBanner />
      <PwaInstallPrompt />
      <ApplicationRuntimeProvider runtime={applicationRuntime}>
        <App />
      </ApplicationRuntimeProvider>
    </>
  );
}
