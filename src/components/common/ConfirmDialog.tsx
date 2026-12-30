import { useState, type ReactNode } from 'react';
import { Trash2 } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import { Modal } from './Modal';
import { classNames } from '@/app/format';

interface ConfirmDialogProps {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void | Promise<unknown>;
  onClose: () => void;
}

/** App-styled replacement for window.confirm, built on the shared Modal. */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel = 'Cancel',
  danger = false,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleConfirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={title}
      onClose={onClose}
      width={400}
      className='ms-confirm-dialog-modal'
      footer={
        <>
          <Button
            label={cancelLabel}
            variant='secondary'
            isDisabled={busy}
            onClick={onClose}
            data-autofocus={danger ? 'true' : undefined}
          />
          <Button
            label={confirmLabel}
            variant={danger ? 'destructive' : 'primary'}
            className={classNames('ms-confirm-dialog__confirm', danger && 'ms-confirm-dialog__confirm--danger')}
            isDisabled={busy}
            isLoading={busy}
            onClick={() => void handleConfirm()}
            data-autofocus={!danger ? 'true' : undefined}
          />
        </>
      }
    >
      <div className='ms-confirm-dialog'>
        <div className='ms-confirm-dialog__main'>
          {danger ? (
            <span className='ms-confirm-dialog__icon' aria-hidden='true'>
              <Trash2 size={16} strokeWidth={1.75} />
            </span>
          ) : null}
          <p className='ms-confirm-dialog__message'>{message}</p>
        </div>
        {error ? <p className='ms-error-text ms-confirm-dialog__error' role='alert'>{error}</p> : null}
      </div>
    </Modal>
  );
}
