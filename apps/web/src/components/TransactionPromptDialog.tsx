import { AlertTriangle } from '../icons';

import Modal, { primaryButtonClass, secondaryButtonClass } from './Modal';

export type TransactionChoice = 'commit' | 'rollback' | 'cancel';

interface TransactionPromptDialogProps {
  /** Tab title. */
  title: string;
  /** The intended action, e.g. "closing the tab". */
  action: string;
  writeCount: number;
  pendingSince: string | null;
  busy: boolean;
  onChoose: (choice: TransactionChoice) => void;
}

/** Prompt when closing a tab or changing mode/connection with uncommitted changes. */
export default function TransactionPromptDialog({
  title,
  action,
  writeCount,
  pendingSince,
  busy,
  onChoose,
}: TransactionPromptDialogProps) {
  const since = pendingSince ? new Date(pendingSince).toLocaleTimeString() : null;

  return (
    <Modal
      title="Uncommitted changes"
      subtitle={`"${title}" has an open transaction`}
      icon={<AlertTriangle size={18} />}
      onClose={() => onChoose('cancel')}
      footer={
        <>
          <button
            type="button"
            onClick={() => onChoose('cancel')}
            disabled={busy}
            className={secondaryButtonClass}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onChoose('rollback')}
            disabled={busy}
            className={secondaryButtonClass}
          >
            Roll back
          </button>
          <button
            type="button"
            autoFocus
            onClick={() => onChoose('commit')}
            disabled={busy}
            className={primaryButtonClass}
          >
            {busy ? 'Working…' : 'Commit'}
          </button>
        </>
      }
    >
      <div className="space-y-2 p-5 text-sm text-(--c-d1d5db)">
        <p>
          {writeCount} change{writeCount === 1 ? '' : 's'} in this tab
          {since ? ` (since ${since})` : ''} {writeCount === 1 ? 'has' : 'have'} not been committed.
        </p>
        <p className="text-xs text-(--c-9ca3af)">
          Commit or roll them back before {action}. Rolled back changes cannot be recovered.
        </p>
      </div>
    </Modal>
  );
}
