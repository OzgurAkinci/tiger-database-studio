import { useState } from 'react';

import { Check, Copy, Eraser, Loader2 } from '../icons';
import { levelLabel, outputText, type OutputMessage } from '../lib/serverOutput';

const LEVEL_CLASS: Record<OutputMessage['level'], string> = {
  output: '',
  info: 'text-sky-400',
  notice: 'text-sky-400',
  warning: 'text-amber-400',
  log: 'text-gray-500',
  debug: 'text-gray-500',
};

interface ServerOutputPanelProps {
  messages: OutputMessage[];
  running: boolean;
  /** Whether the last run was a script (statement numbers are shown). */
  script: boolean;
  onClear: () => void;
}

/**
 * Server output of the last run: PRINT, RAISE NOTICE, DBMS_OUTPUT lines and
 * warnings, in the order the database sent them.
 */
export default function ServerOutputPanel({ messages, running, script, onClear }: ServerOutputPanelProps) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    await navigator.clipboard.writeText(outputText(messages));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="flex flex-1 min-h-0 flex-col text-xs">
      <div className="flex h-8 shrink-0 items-center justify-between gap-3 border-b border-(--c-292d36) px-4 text-gray-500">
        <span className="flex items-center gap-2">
          {running && <Loader2 size={12} className="animate-spin" />}
          {messages.length.toLocaleString()} message{messages.length === 1 ? '' : 's'}
        </span>
        <div className="flex items-center gap-3">
          <button
            type="button"
            title="Copy the output"
            disabled={messages.length === 0}
            onClick={() => void copy()}
            className="flex items-center gap-1 hover:text-white disabled:opacity-40 disabled:hover:text-inherit"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            Copy
          </button>
          <button
            type="button"
            title="Clear the output"
            disabled={messages.length === 0 || running}
            onClick={onClear}
            className="flex items-center gap-1 hover:text-white disabled:opacity-40 disabled:hover:text-inherit"
          >
            <Eraser size={13} />
            Clear
          </button>
        </div>
      </div>

      {messages.length === 0 ? (
        <div className="p-4 text-gray-500">
          {running
            ? 'Waiting for server output…'
            : 'No server output. PRINT (SQL Server), RAISE NOTICE (PostgreSQL), DBMS_OUTPUT (Oracle) and warnings (MySQL) appear here.'}
        </div>
      ) : (
        <ol className="flex-1 min-h-0 overflow-auto px-4 py-2 font-mono text-[12px] leading-5 select-text">
          {messages.map((message, index) => {
            const label = levelLabel(message.level);
            const origin = [
              script && message.statement !== undefined ? `statement ${message.statement + 1}` : null,
              message.source,
              message.line ? `line ${message.line}` : null,
            ]
              .filter(Boolean)
              .join(' · ');
            return (
              <li key={index} className="whitespace-pre-wrap break-words text-gray-200">
                {label && (
                  <span className={`mr-2 font-semibold ${LEVEL_CLASS[message.level]}`}>
                    {label}
                    {message.code ? ` ${message.code}` : ''}
                  </span>
                )}
                {message.text}
                {origin && <span className="ml-2 text-gray-600">({origin})</span>}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
