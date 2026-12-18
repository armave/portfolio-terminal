import type { ComponentChildren } from 'preact';
import { InfoMarker } from './InfoTooltip';

export interface InfoDisclosureProps {
  label: string;
  children: ComponentChildren;
  className?: string;
}

/** A consistently marked, native disclosure for longer explanatory content. */
export function InfoDisclosure({ label, children, className = '' }: InfoDisclosureProps) {
  return (
    <details
      class={'group rounded-lg border border-slate-800 bg-slate-950/40 px-3 ' + className}
      data-info-disclosure="true"
    >
      <summary class="flex min-h-11 list-none [&::-webkit-details-marker]:hidden cursor-pointer items-center justify-between gap-3 py-2 text-xs font-semibold text-slate-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-300">
        <span>{label}</span>
        <span class="flex shrink-0 items-center gap-2 text-cyan-300/80">
          <InfoMarker />
          <svg aria-hidden="true" viewBox="0 0 16 16" class="h-3.5 w-3.5 transition-transform group-open:rotate-180" fill="none">
            <path d="m3.5 6 4.5 4 4.5-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
      </summary>
      <div class="pb-3 pt-1 text-[11px] leading-5 text-slate-300">{children}</div>
    </details>
  );
}
