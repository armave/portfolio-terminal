import type { ComponentChildren, JSX } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

type ModalPhase = 'opening' | 'open' | 'closing';
type ModalCloseRef = { current: (() => void) | null };

const MODAL_TRANSITION_MS = 240;

/**
 * Shared accessible backdrop, dialog surface, and entrance/exit lifecycle.
 * Callers keep ownership of content and visual styling; this frame adds the
 * same opacity/scale transition and delays dismissal until the exit completes.
 */
export interface ModalFrameProps {
  backdropId?: string;
  backdropClassName: string;
  backdropStyle?: JSX.IntrinsicElements['div']['style'];
  dialogId?: string;
  dialogClassName: string;
  dialogStyle?: JSX.IntrinsicElements['section']['style'];
  /** Mobile entry direction; sheets slide up from below the viewport. */
  mobileMotion?: 'dialog' | 'sheet';
  dialogRef?: { current: HTMLElement | null };
  closeRef: ModalCloseRef;
  onClose: () => void;
  ariaLabelledBy: string;
  ariaDescribedBy?: string;
  children: ComponentChildren;
}

export function ModalFrame({
  backdropId,
  backdropClassName,
  backdropStyle,
  dialogId,
  dialogClassName,
  dialogStyle,
  mobileMotion = 'dialog',
  dialogRef,
  closeRef,
  onClose,
  ariaLabelledBy,
  ariaDescribedBy,
  children
}: ModalFrameProps) {
  const [phase, setPhase] = useState<ModalPhase>('opening');
  const [isCompactViewport, setIsCompactViewport] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 639px)').matches
      : false
  );
  const phaseRef = useRef<ModalPhase>('opening');
  const prefersReducedMotionRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const requestClose = useCallback(() => {
    if (phaseRef.current === 'closing') return;

    phaseRef.current = 'closing';
    setPhase('closing');

    if (prefersReducedMotionRef.current || typeof window === 'undefined') {
      onCloseRef.current();
      return;
    }

    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onCloseRef.current();
    }, MODAL_TRANSITION_MS);
  }, []);

  useEffect(() => {
    const view = typeof window === 'undefined' ? null : window;
    const prefersReducedMotion = Boolean(view?.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    const compactViewportQuery = view?.matchMedia?.('(max-width: 639px)');
    const syncCompactViewport = () => setIsCompactViewport(Boolean(compactViewportQuery?.matches));
    prefersReducedMotionRef.current = prefersReducedMotion;
    closeRef.current = requestClose;
    syncCompactViewport();
    if (compactViewportQuery?.addEventListener) {
      compactViewportQuery.addEventListener('change', syncCompactViewport);
    } else {
      compactViewportQuery?.addListener?.(syncCompactViewport);
    }

    let firstAnimationFrame: number | null = null;
    let secondAnimationFrame: number | null = null;
    if (prefersReducedMotion || !view?.requestAnimationFrame) {
      phaseRef.current = 'open';
      setPhase('open');
    } else {
      // Commit the closed pose for one rendered frame before transitioning to open.
      // The second frame avoids a missed first-paint transition on mobile browsers.
      firstAnimationFrame = view.requestAnimationFrame(() => {
        secondAnimationFrame = view.requestAnimationFrame(() => {
          if (phaseRef.current === 'closing') return;
          phaseRef.current = 'open';
          setPhase('open');
        });
      });
    }

    return () => {
      if (firstAnimationFrame !== null) view?.cancelAnimationFrame(firstAnimationFrame);
      if (secondAnimationFrame !== null) view?.cancelAnimationFrame(secondAnimationFrame);
      if (compactViewportQuery?.removeEventListener) {
        compactViewportQuery.removeEventListener('change', syncCompactViewport);
      } else {
        compactViewportQuery?.removeListener?.(syncCompactViewport);
      }
      if (closeTimerRef.current !== null) {
        view?.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      if (closeRef.current === requestClose) closeRef.current = null;
    };
  }, [closeRef, requestClose]);

  const isVisible = phase === 'open';
  const transition = prefersReducedMotionRef.current
    ? 'none'
    : `opacity ${MODAL_TRANSITION_MS}ms ease-out`;
  const dialogTransition = prefersReducedMotionRef.current
    ? 'none'
    : `opacity ${MODAL_TRANSITION_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1), transform ${MODAL_TRANSITION_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1)`;
  const closedDialogTransform = isCompactViewport
    ? mobileMotion === 'sheet'
      ? 'translate3d(0, 100%, 0)'
      : 'translate3d(0, 24px, 0) scale(0.985)'
    : 'translate3d(0, 10px, 0) scale(0.985)';

  return (
    <div
      id={backdropId}
      class={backdropClassName}
      style={{
        boxSizing: 'border-box',
        padding: 'max(0.75rem, env(safe-area-inset-top)) max(0.75rem, env(safe-area-inset-right)) max(0.75rem, env(safe-area-inset-bottom)) max(0.75rem, env(safe-area-inset-left))',
        overflowY: 'auto',
        overscrollBehavior: 'contain',
        ...(typeof backdropStyle === 'object' && backdropStyle !== null ? backdropStyle : {}),
        opacity: isVisible ? 1 : 0,
        transition
      }}
      data-modal-state={phase}
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <section
        ref={dialogRef}
        id={dialogId}
        class={dialogClassName}
        style={{
          boxSizing: 'border-box',
          minWidth: 0,
          minHeight: 0,
          ...(typeof dialogStyle === 'object' && dialogStyle !== null ? dialogStyle : {}),
          opacity: isVisible ? 1 : 0,
          transform: isVisible ? 'translate3d(0, 0, 0) scale(1)' : closedDialogTransform,
          transformOrigin: isCompactViewport && mobileMotion === 'sheet' ? 'center bottom' : 'center',
          willChange: isVisible ? 'auto' : 'transform, opacity',
          transition: dialogTransition
        }}
        data-modal-state={phase}
        data-modal-motion={isCompactViewport ? mobileMotion : 'desktop'}
        role="dialog"
        aria-modal="true"
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        tabIndex={-1}
      >
        {children}
      </section>
    </div>
  );
}
