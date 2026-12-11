import { useState, type KeyboardEvent } from 'react';
import type { ConnectionProfile, DatabaseType, PasswordChangeErrorBody } from '@tiger-database-studio/contracts';

import { AlertTriangle, Check, CheckCircle2, Circle, Info, Key, Loader2 } from '../icons';
import { ApiError } from '../api/client';
import { connectionsApi } from '../api/connections';
import Modal, { inputClass, labelClass, primaryButtonClass, secondaryButtonClass } from './Modal';

/** How each database calls the account, its password length limit and notes for the user. */
const ACCOUNTS: Partial<Record<DatabaseType, { kind: string; maxLength: number; note?: string }>> = {
  mssql: { kind: 'SQL Server login', maxLength: 128 },
  postgresql: {
    kind: 'PostgreSQL role',
    maxLength: 1024,
    note: 'The new password is hashed on this computer (SCRAM-SHA-256), so the server never receives it in plain text.',
  },
  mysql: { kind: 'MySQL account', maxLength: 1024 },
  mariadb: { kind: 'MariaDB account', maxLength: 1024 },
  oracle: { kind: 'Oracle user', maxLength: 1024, note: 'An expired password can be changed here as well.' },
  db2i: {
    kind: 'IBM i user profile',
    maxLength: 128,
    note: 'Changed through the IBM i sign-on server (port 8476, or 9476 with TLS); an expired password can be changed as well. The new password applies to every IBM i service, such as 5250 sessions and ODBC.',
  },
  clickhouse: {
    kind: 'ClickHouse user',
    maxLength: 1024,
    note: 'Users defined in the server configuration (users.xml) cannot be changed here.',
  },
};

interface ChangePasswordDialogProps {
  connection: ConnectionProfile;
  onClose: () => void;
}

/** Reads the explanation the service sends with a refused password change. */
function failureOf(error: unknown): PasswordChangeErrorBody {
  if (error instanceof ApiError) {
    const details = error.details as Partial<PasswordChangeErrorBody>;
    return {
      title: typeof details.title === 'string' ? details.title : 'Password could not be changed',
      message: error.message,
      hint: typeof details.hint === 'string' ? details.hint : null,
      serverMessage: typeof details.serverMessage === 'string' ? details.serverMessage : null,
      errorNumber: typeof details.errorNumber === 'number' ? details.errorNumber : null,
    };
  }
  return {
    title: 'Password could not be changed',
    message: error instanceof Error ? error.message : 'The local service could not be reached.',
    hint: null,
    serverMessage: null,
    errorNumber: null,
  };
}

/** Guidance only; the server's own password policy decides. */
const GUIDELINES: Array<{ label: string; test: (password: string) => boolean }> = [
  { label: 'At least 8 characters', test: (password) => password.length >= 8 },
  { label: 'Upper and lower case letters', test: (password) => /\p{Lu}/u.test(password) && /\p{Ll}/u.test(password) },
  { label: 'A digit or a symbol', test: (password) => /[^\p{L}]/u.test(password) },
];

export default function ChangePasswordDialog({ connection, onClose }: ChangePasswordDialogProps) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<PasswordChangeErrorBody | null>(null);
  const [done, setDone] = useState(false);

  const account = ACCOUNTS[connection.type] ?? { kind: 'database user', maxLength: 1024 };
  const MAX_LENGTH = account.maxLength;
  const mismatch = confirm.length > 0 && confirm !== next;
  const unchanged = next.length > 0 && next === current;
  const tooLong = next.length > MAX_LENGTH;
  const canSubmit = Boolean(current && next && confirm) && !mismatch && !unchanged && !tooLong && !saving;

  const submit = async () => {
    if (!canSubmit) return;
    setSaving(true);
    setFailure(null);
    try {
      await connectionsApi.changePassword(connection.id, { currentPassword: current, newPassword: next });
      setDone(true);
    } catch (error) {
      setFailure(failureOf(error));
    } finally {
      setSaving(false);
    }
  };

  const trackCapsLock = (event: KeyboardEvent<HTMLInputElement>) =>
    setCapsLock(event.getModifierState('CapsLock'));

  const field = (
    id: string,
    label: string,
    value: string,
    onChange: (value: string) => void,
    options: { autoFocus?: boolean; autoComplete: string; invalid?: boolean },
  ) => (
    <div>
      <label className={labelClass} htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        type={show ? 'text' : 'password'}
        autoFocus={options.autoFocus}
        autoComplete={options.autoComplete}
        spellCheck={false}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          setFailure(null);
        }}
        onKeyUp={trackCapsLock}
        onKeyDown={trackCapsLock}
        aria-invalid={options.invalid || undefined}
        className={`${inputClass} ${options.invalid ? 'border-red-500/70 focus:border-red-500' : ''}`}
      />
    </div>
  );

  const target = `${connection.username ?? ''}@${connection.host ?? ''}${connection.port ? `:${connection.port}` : ''}`;

  if (done) {
    return (
      <Modal
        title="Password Changed"
        subtitle={`${connection.name} · ${target}`}
        icon={<CheckCircle2 size={18} />}
        onClose={onClose}
        footer={
          <button type="button" autoFocus onClick={onClose} className={primaryButtonClass}>
            Done
          </button>
        }
      >
        <div className="space-y-3 p-5 text-sm text-(--c-d5d8df)">
          <p className="flex items-start gap-2">
            <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-emerald-400" />
            The password was changed on the server and saved for this connection.
          </p>
          <p className="text-xs leading-relaxed text-(--c-858d9b)">
            Open sessions keep working; new connections use the new password. If other applications or services
            use the login{' '}
            <span className="text-(--c-d5d8df)">{connection.username}</span>, update their settings as well.
          </p>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title="Change Password"
      subtitle={`${connection.name} · ${target}`}
      icon={<Key size={18} />}
      onClose={onClose}
      footer={
        <>
          <button type="button" onClick={onClose} className={secondaryButtonClass}>
            Cancel
          </button>
          <button type="submit" form="change-password-form" disabled={!canSubmit} className={primaryButtonClass}>
            {saving ? (
              <span className="flex items-center gap-2">
                <Loader2 size={14} className="animate-spin" />
                Changing…
              </span>
            ) : (
              'Change Password'
            )}
          </button>
        </>
      }
    >
      <form
        id="change-password-form"
        className="space-y-4 p-5"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <p className="flex items-start gap-2 rounded-md border border-(--c-343a46) bg-(--c-171b24) px-3 py-2 text-xs leading-relaxed text-(--c-9ca3af)">
          <Info size={14} className="mt-0.5 shrink-0 text-blue-400" />
          <span>
            Changes the password of the {account.kind}{' '}
            <span className="font-medium text-(--c-d5d8df)">{connection.username}</span> on the server. The new
            password is then saved for this connection.
            {account.note && <span className="mt-1 block">{account.note}</span>}
          </span>
        </p>

        {field('current-password', 'Current password', current, setCurrent, {
          autoFocus: true,
          autoComplete: 'current-password',
        })}

        <div className="space-y-2">
          {field('new-password', 'New password', next, setNext, {
            autoComplete: 'new-password',
            invalid: unchanged || tooLong,
          })}
          <ul className="grid grid-cols-1 gap-1 text-[11px] sm:grid-cols-3">
            {GUIDELINES.map((rule) => {
              const met = rule.test(next);
              return (
                <li key={rule.label} className={`flex items-center gap-1.5 ${met ? 'text-emerald-400' : 'text-(--c-6b7280)'}`}>
                  {met ? <Check size={11} /> : <Circle size={7} className="mx-0.5" />}
                  {rule.label}
                </li>
              );
            })}
          </ul>
          {unchanged && <p className="text-xs text-red-400">The new password must differ from the current one.</p>}
          {tooLong && <p className="text-xs text-red-400">Passwords can be at most {MAX_LENGTH} characters here.</p>}
        </div>

        <div className="space-y-1.5">
          {field('confirm-password', 'Confirm new password', confirm, setConfirm, {
            autoComplete: 'new-password',
            invalid: mismatch,
          })}
          {mismatch && <p className="text-xs text-red-400">The passwords do not match.</p>}
        </div>

        <div className="flex items-center justify-between">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-(--c-9ca3af)">
            <input type="checkbox" checked={show} onChange={(event) => setShow(event.target.checked)} />
            Show passwords
          </label>
          {capsLock && (
            <span className="flex items-center gap-1 text-xs text-amber-400">
              <AlertTriangle size={12} />
              Caps Lock is on
            </span>
          )}
        </div>

        {failure && (
          <div role="alert" className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-3 text-xs">
            <p className="flex items-center gap-2 font-semibold text-red-300">
              <AlertTriangle size={14} className="shrink-0" />
              {failure.title}
            </p>
            <p className="mt-1.5 leading-relaxed text-(--c-d5d8df)">{failure.message}</p>
            {failure.hint && <p className="mt-1.5 leading-relaxed text-(--c-9ca3af)">{failure.hint}</p>}
            {failure.serverMessage && (
              <details className="mt-2 text-(--c-858d9b)">
                <summary className="cursor-pointer select-none hover:text-(--c-d5d8df)">
                  Server message{failure.errorNumber !== null ? ` (error ${failure.errorNumber})` : ''}
                </summary>
                <p className="mt-1 select-text break-words font-mono text-[11px]">{failure.serverMessage}</p>
              </details>
            )}
          </div>
        )}
      </form>
    </Modal>
  );
}
