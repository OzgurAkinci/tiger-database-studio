import { useState, type KeyboardEvent } from 'react';

import { AlertTriangle, Key } from '../icons';
import Modal, { inputClass, labelClass, primaryButtonClass, secondaryButtonClass } from './Modal';

interface PasswordPromptDialogProps {
  connectionName: string;
  onSubmit: (password: string) => void;
  onCancel: () => void;
}

/**
 * Shown when a saved connection has no password in the OS credential store
 * (for example after the entry was removed there). The password is saved
 * again and the failed request is retried.
 */
export default function PasswordPromptDialog({ connectionName, onSubmit, onCancel }: PasswordPromptDialogProps) {
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [capsLock, setCapsLock] = useState(false);

  const trackCapsLock = (event: KeyboardEvent<HTMLInputElement>) =>
    setCapsLock(event.getModifierState('CapsLock'));

  return (
    <Modal
      title="Password Required"
      subtitle={connectionName}
      icon={<Key size={18} />}
      onClose={onCancel}
      footer={
        <>
          <button type="button" onClick={onCancel} className={secondaryButtonClass}>
            Cancel
          </button>
          <button type="submit" form="password-prompt-form" disabled={!password} className={primaryButtonClass}>
            Save and Connect
          </button>
        </>
      }
    >
      <form
        id="password-prompt-form"
        className="space-y-4 p-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (password) onSubmit(password);
        }}
      >
        <p className="text-xs leading-relaxed text-(--c-9ca3af)">
          No password is saved for this connection in the system's credential store. Enter it to connect; it is
          saved there again for later.
        </p>

        <div>
          <label className={labelClass} htmlFor="prompt-password">
            Password
          </label>
          <input
            id="prompt-password"
            type={show ? 'text' : 'password'}
            autoFocus
            autoComplete="current-password"
            spellCheck={false}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            onKeyUp={trackCapsLock}
            onKeyDown={trackCapsLock}
            className={inputClass}
          />
        </div>

        <div className="flex items-center justify-between">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-(--c-9ca3af)">
            <input type="checkbox" checked={show} onChange={(event) => setShow(event.target.checked)} />
            Show password
          </label>
          {capsLock && (
            <span className="flex items-center gap-1 text-xs text-amber-400">
              <AlertTriangle size={12} />
              Caps Lock is on
            </span>
          )}
        </div>
      </form>
    </Modal>
  );
}
