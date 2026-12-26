import { useState, type ReactNode } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Modal } from './Modal';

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
            isDisabled={busy}
            isLoading={busy}
            onClick={() => void handleConfirm()}
            data-autofocus={!danger ? 'true' : undefined}
          />
        </>
      }
    >
      <div className='ms-confirm-dialog'>
        <p className='ms-confirm-dialog__message'>{message}</p>
        {error ? <p className='ms-error-text' role='alert'>{error}</p> : null}
      </div>
    </Modal>
  );
}
