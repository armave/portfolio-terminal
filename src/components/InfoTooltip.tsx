import type { ComponentChildren } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { getAppLanguage, translateText } from '../services/i18n';

export function InfoMarker({ className = '' }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" class={'h-3.5 w-3.5 shrink-0 ' + className} fill="none">
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.25" />
      <path d="M8 7.1v3.45" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <circle cx="8" cy="4.75" r=".75" fill="currentColor" />
    </svg>
  );
}

export interface InfoTooltipProps {
  /** Visible item the additional information explains. */
  label: string;
  children: ComponentChildren;
  align?: 'start' | 'end';
}

/** A compact, touch-friendly information popover. It is closed on initial render. */
export function InfoTooltip({ label, children, align = 'start' }: InfoTooltipProps) {
  const [open, setOpen] = useState(false);
  const detailsRef = useRef<HTMLDetailsElement | null>(null);
  const tooltipId = useId();
  const accessibleLabel = translateText('More information about {label}', getAppLanguage())
    .replace('{label}', label);

  useEffect(() => {
    if (!open) return;

    const closeOnOutsidePointer = (event: PointerEvent) => {
      const details = detailsRef.current;
      if (details && event.target instanceof Node && !details.contains(event.target)) {
        setOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const details = detailsRef.current;
      if (!details?.open) return;
      event.preventDefault();
      setOpen(false);
      details.querySelector('summary')?.focus();
    };

    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  return (
    <details
      ref={detailsRef}
      open={open}
      onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}
      class="relative inline-flex shrink-0 align-middle"
      data-info-tooltip="true"
    >
      <summary
        aria-label={accessibleLabel}
        aria-expanded={open}
        aria-controls={tooltipId}
        aria-describedby={open ? tooltipId : undefined}
        title={accessibleLabel}
        class="inline-flex min-h-11 min-w-11 list-none [&::-webkit-details-marker]:hidden cursor-pointer items-center justify-center rounded-full text-cyan-300/80 transition hover:bg-cyan-950/50 hover:text-cyan-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-300"
      >
        <InfoMarker />
      </summary>
      <div
        id={tooltipId}
        hidden={!open}
        role="tooltip"
        class={'absolute bottom-full z-50 mb-2 w-64 max-w-[calc(100vw-2rem)] rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-left text-[11px] font-normal leading-5 text-slate-200 shadow-xl ' + (align === 'end' ? 'right-0' : 'left-0')}
      >
        {children}
      </div>
    </details>
  );
}
