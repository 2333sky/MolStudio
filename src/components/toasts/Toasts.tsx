import { useEffect } from 'react';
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

interface ToastCardProps {
  kind: ToastTone;
  message: string;
  onDismiss: () => void;
  testId?: string;
}

function ToastCard({ kind, message, onDismiss, testId }: ToastCardProps) {
  const Icon = TOAST_ICONS[kind];
  return (
    <div
      className={classNames('ms-toast', `ms-toast--${kind}`)}
      role={kind === 'error' ? 'alert' : 'status'}
      data-testid={testId}
    >
      <Icon size={15} className="ms-toast__icon" aria-hidden="true" />
      <span className="ms-toast__message">{message}</span>
      <button
        type="button"
        className="ms-icon-btn ms-icon-btn--sm ms-toast__close"
        aria-label="Dismiss notification"
        onClick={onDismiss}
      >
        <X size={13} />
      </button>
    </div>
  );
}

/**
 * Two sources of transient feedback:
 * - state.toast  : engine-reported results (via StudioApi.dismissToast)
 * - uiStore.notice: transport/UI failures caught by safeCall
 */
export function Toasts() {
  const toast = useStudio((s) => s.toast);
  const notice = useUiStore((s) => s.notice);
  const clearNotice = useUiStore((s) => s.clearNotice);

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

  if (!toast && !notice) return null;

  return (
    <div className="ms-toasts" data-testid="toasts" aria-live="polite">
      {notice ? (
        <ToastCard
          key={`notice-${notice.id}`}
          kind={notice.kind}
          message={notice.message}
          testId="toast-ui"
          onDismiss={clearNotice}
        />
      ) : null}
      {toast ? (
        <ToastCard
          key={`toast-${toast.id}`}
          kind={toast.kind}
          message={toast.message}
          testId="toast"
          onDismiss={() => {
            if (useStudio.getState().toast?.id === toast.id) studioApi.dismissToast();
          }}
        />
      ) : null}
    </div>
  );
}
