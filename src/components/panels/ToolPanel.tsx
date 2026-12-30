import type { LucideIcon } from 'lucide-react';
import { X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ToolId } from '@/domain/types';
import { studioApi } from '@/stores/studioStore';

interface ToolPanelProps {
  toolId: ToolId | string;
  title: string;
  icon: LucideIcon;
  children: ReactNode;
  /** Fixed footer shown below the scrollable body (never overlays controls). */
  note?: ReactNode;
  onClose?: () => void;
  testId?: string;
}

/**
 * Shell for the pinned tool panels that float over the left edge of the
 * viewport. It never resizes the 3D canvas; closing it only clears
 * `state.toolPanel` and keeps any results/overlays the tool produced.
 */
export function ToolPanel({ toolId, title, icon: Icon, children, note, onClose, testId }: ToolPanelProps) {
  const handleClose = onClose ?? (() => studioApi.openToolPanel(null));
  const sectionRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [scrollState, setScrollState] = useState({ top: false, bottom: false });

  const updateScrollState = useCallback(() => {
    const el = bodyRef.current;
    if (!el) return;
    const top = el.scrollTop > 1;
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    setScrollState((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
  }, []);

  // Move focus into the panel on open and return it to the rail trigger on
  // close. Panels mount/unmount per tool, so this covers close, Escape and
  // outside-click dismissal without trapping Tab inside the non-modal dialog.
  useEffect(() => {
    const trigger =
      document.querySelector<HTMLElement>(`[data-rail-tool="${toolId}"]`) ??
      (document.activeElement instanceof HTMLElement &&
      !document.activeElement.closest('[data-tool-panel]')
        ? document.activeElement
        : null);
    sectionRef.current?.focus({ preventScroll: true });
    return () => {
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [toolId]);

  // Visible scroll affordances: fade masks appear only on an edge that has
  // more content beyond it, so long lists and short stages never hide controls.
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return undefined;
    updateScrollState();
    el.addEventListener('scroll', updateScrollState, { passive: true });
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateScrollState) : null;
    resizeObserver?.observe(el);
    const mutationObserver =
      typeof MutationObserver !== 'undefined' ? new MutationObserver(updateScrollState) : null;
    mutationObserver?.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      el.removeEventListener('scroll', updateScrollState);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [updateScrollState]);

  useEffect(() => {
    updateScrollState();
  }, [children, note, updateScrollState]);

  return (
    <section
      ref={sectionRef}
      className="ms-tool-panel"
      id={`ms-tool-panel-${toolId}`}
      role="dialog"
      aria-modal="false"
      aria-label={`${title} panel`}
      data-tool-panel={toolId}
      data-testid={testId}
      tabIndex={-1}
    >
      <header className="ms-tool-panel__header">
        <span className="ms-tool-panel__icon" aria-hidden="true">
          <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
        </span>
        <h2 className="ms-tool-panel__title">{title}</h2>
        <button
          type="button"
          className="ms-icon-btn ms-tool-panel__close"
          aria-label={`Close ${title} panel`}
          title="Close panel"
          onClick={handleClose}
        >
          <X size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </header>
      <div className="ms-tool-panel__scroll">
        <div className="ms-tool-panel__body" ref={bodyRef}>
          {children}
        </div>
        <div
          className={`ms-tool-panel__fade ms-tool-panel__fade--top${scrollState.top ? ' is-visible' : ''}`}
          aria-hidden="true"
        />
        <div
          className={`ms-tool-panel__fade ms-tool-panel__fade--bottom${scrollState.bottom ? ' is-visible' : ''}`}
          aria-hidden="true"
        />
      </div>
      {note ? (
        <div className="ms-tool-panel__note" title={typeof note === 'string' ? note : undefined}>
          {note}
        </div>
      ) : null}
    </section>
  );
}
