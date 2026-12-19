import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';

interface TableScrollRegionProps {
  label: string;
  children: ComponentChildren;
  className?: string;
  focusClassName?: string;
  id?: string;
  tabIndex?: 0 | -1;
}

export interface ScrollOverflowState {
  canScrollLeft: boolean;
  canScrollRight: boolean;
}

/** Track horizontal overflow without making the visual hints interactive. */
export function observeScrollOverflow(
  element: HTMLDivElement,
  onChange: (state: ScrollOverflowState) => void
): () => void {
  let active = true;
  const update = () => {
    if (!active) return;
    onChange({
      canScrollLeft: element.scrollLeft > 1,
      canScrollRight: element.scrollLeft + element.clientWidth < element.scrollWidth - 1
    });
  };

  element.addEventListener('scroll', update, { passive: true });

  const view = element.ownerDocument.defaultView;
  const resizeObserver = typeof ResizeObserver === 'undefined'
    ? null
    : new ResizeObserver(update);

  if (resizeObserver) {
    resizeObserver.observe(element);
    for (const child of Array.from(element.children)) {
      resizeObserver.observe(child);
    }
  } else {
    // Keep the hints responsive in test/older environments without ResizeObserver.
    view?.addEventListener('resize', update, { passive: true });
  }

  update();

  return () => {
    active = false;
    element.removeEventListener('scroll', update);
    resizeObserver?.disconnect();
    if (!resizeObserver) view?.removeEventListener('resize', update);
  };
}

/** A consistently named, keyboard-scrollable wrapper for wide data tables. */
export function TableScrollRegion({
  label,
  children,
  className = '',
  focusClassName = 'focus-visible:outline-cyan-500',
  id,
  tabIndex = 0
}: TableScrollRegionProps) {
  const scrollRegionRef = useRef<HTMLDivElement>(null);
  const [scrollEdges, setScrollEdges] = useState<ScrollOverflowState>({
    canScrollLeft: false,
    canScrollRight: false
  });

  useEffect(() => {
    const element = scrollRegionRef.current;
    if (!element) return;
    return observeScrollOverflow(element, (nextState) => {
      setScrollEdges((currentState) =>
        currentState.canScrollLeft === nextState.canScrollLeft &&
        currentState.canScrollRight === nextState.canScrollRight
          ? currentState
          : nextState
      );
    });
  }, []);

  return (
    <div class="relative min-w-0">
      <div
        ref={scrollRegionRef}
        id={id}
        role="region"
        aria-label={label}
        tabIndex={tabIndex}
        data-scroll-left={String(scrollEdges.canScrollLeft)}
        data-scroll-right={String(scrollEdges.canScrollRight)}
        class={`overflow-x-auto rounded-lg focus-visible:outline focus-visible:outline-2 ${focusClassName} ${className}`.trim()}
      >
        {children}
      </div>
      {scrollEdges.canScrollLeft && (
        <div
          aria-hidden="true"
          class="pointer-events-none absolute inset-y-0 left-0 w-6 bg-gradient-to-r from-slate-950/90 to-transparent"
        />
      )}
      {scrollEdges.canScrollRight && (
        <div
          aria-hidden="true"
          class="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-slate-950/90 to-transparent"
        />
      )}
    </div>
  );
}
