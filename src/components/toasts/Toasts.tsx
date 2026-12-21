import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import { CheckCircle2, Info, TriangleAlert, X, XCircle } from 'lucide-react';
import { classNames } from '@/app/format';
import { useUiStore } from '@/app/uiStore';
import { studioApi, useStudio } from '@/stores/studioStore';
import type { ToastInfo } from '@/domain/types';
import './Toasts.css';

type ToastTone = ToastInfo['kind'];

const TOAST_ICONS: Record<ToastTone, typeof Info> = {
  info: Info,
  success: CheckCircle2,
  error: XCircle,
  warning: TriangleAlert,
};

/** Sonner stacking: three cards on screen, the rest wait their turn. */
const MAX_VISIBLE = 3;
/** Matches --ms-dur-toast: a card fades out before it unmounts. */
const EXIT_MS = 180;

type ToastTestId = 'toast' | 'toast-ui';
type ToastState = 'entering' | 'open' | 'leaving';

interface ToastView {
  key: string;
  tone: ToastTone;
  message: string;
  testId: ToastTestId;
  dismiss: () => void;
}

interface RenderedToast extends ToastView {
  state: ToastState;
}

function ToastCard({ item, depth }: { item: RenderedToast; depth: number }) {
  const Icon = TOAST_ICONS[item.tone];
  // A card that is only fading out must not shadow the live one for
  // assistive tech or for tests that address toasts by test id.
  const leaving = item.state === 'leaving';
  return (
    <div
      className={classNames('ms-toast', `ms-toast--${item.tone}`)}
      role={item.tone === 'error' ? 'alert' : 'status'}
      data-testid={leaving ? undefined : item.testId}
      data-state={item.state}
      aria-hidden={leaving || undefined}
      style={{ '--ms-toast-index': depth } as CSSProperties}
    >
      <Icon size={16} className="ms-toast__icon" aria-hidden="true" />
      <span className="ms-toast__message">{item.message}</span>
      <button
        type="button"
        className="ms-icon-btn ms-icon-btn--sm ms-toast__close"
        aria-label="Dismiss notification"
        onClick={item.dismiss}
      >
        <X size={16} />
      </button>
    </div>
  );
}

/**
 * Two sources of transient feedback:
 * - state.toast  : engine-reported results (via StudioApi.dismissToast)
 * - uiStore.notice: transport/UI failures caught by safeCall
 *
 * The stack keeps every card that is still fading out mounted, so a card that
 * is dismissed mid-flight never snaps away.
 */
export function Toasts() {
  const toast = useStudio((s) => s.toast);
  const notice = useUiStore((s) => s.notice);
  const clearNotice = useUiStore((s) => s.clearNotice);
  const [rendered, setRendered] = useState<RenderedToast[]>([]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => {
      if (useStudio.getState().toast?.id === toast.id) studioApi.dismissToast();
    }, 4800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => {
      if (useUiStore.getState().notice?.id === notice.id) useUiStore.getState().clearNotice();
    }, 4800);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const live = useMemo<ToastView[]>(() => {
    const next: ToastView[] = [];
    if (notice) {
      next.push({
        key: `notice-${notice.id}`,
        tone: notice.kind,
        message: notice.message,
        testId: 'toast-ui',
        dismiss: clearNotice,
      });
    }
    if (toast) {
      next.push({
        key: `toast-${toast.id}`,
        tone: toast.kind,
        message: toast.message,
        testId: 'toast',
        dismiss: () => {
          if (useStudio.getState().toast?.id === toast.id) studioApi.dismissToast();
        },
      });
    }
    return next;
  }, [notice, toast, clearNotice]);

  // Sync the stack with both sources: new cards enter at the back of the DOM
  // order (front of the deck), vanished cards stay mounted as `leaving`.
  useEffect(() => {
    setRendered((previous) => {
      const pending = new Map(live.map((item) => [item.key, item]));
      const next: RenderedToast[] = [];
      for (const item of previous) {
        const fresh = pending.get(item.key);
        if (fresh) {
          pending.delete(item.key);
          next.push({ ...fresh, state: item.state === 'leaving' ? 'open' : item.state });
        } else {
          next.push(item.state === 'leaving' ? item : { ...item, state: 'leaving' });
        }
      }
      for (const fresh of pending.values()) next.push({ ...fresh, state: 'entering' });
      return next;
    });
  }, [live]);

  // Entering cards flip to `open` two frames later so the transition can run.
  useEffect(() => {
    if (!rendered.some((item) => item.state === 'entering')) return;
    let second = 0;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => {
        setRendered((previous) =>
          previous.map((item) => (item.state === 'entering' ? { ...item, state: 'open' } : item)),
        );
      });
    });
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
    };
  }, [rendered]);

  // Fade first, unmount after.
  useEffect(() => {
    if (!rendered.some((item) => item.state === 'leaving')) return;
    const timer = window.setTimeout(() => {
      setRendered((previous) => previous.filter((item) => item.state !== 'leaving'));
    }, EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [rendered]);

  // The front card is the last one in DOM order, so it paints on top.
  const visible = rendered.slice(-MAX_VISIBLE);
  if (visible.length === 0) return null;

  return (
    <div className="ms-toasts" data-testid="toasts" aria-live="polite">
      {visible.map((item, index) => (
        <ToastCard key={item.key} item={item} depth={visible.length - 1 - index} />
      ))}
    </div>
  );
}
