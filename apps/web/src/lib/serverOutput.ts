import type { ServerMessage } from '@tiger-database-studio/contracts';

/** Server message of a run; `statement` is its 0-based statement in a script. */
export interface OutputMessage extends ServerMessage {
  statement?: number;
}

/** Messages of an API error body (`messages` of a failed query). */
export function errorOutput(details: Record<string, unknown> | undefined): OutputMessage[] {
  const messages = details?.messages;
  return Array.isArray(messages)
    ? messages.filter(
        (item): item is ServerMessage =>
          Boolean(item) && typeof item === 'object' && typeof (item as ServerMessage).text === 'string',
      )
    : [];
}

/**
 * Panel to show after a run: the rows when there are some, the error, else
 * the server output (e.g. a procedure that only prints), else the summary.
 */
export function panelAfterRun(run: {
  hasRows: boolean;
  failed: boolean;
  output: number;
}): 'results' | 'messages' | 'output' {
  if (run.hasRows && !run.failed) return 'results';
  if (run.failed) return 'messages';
  return run.output > 0 ? 'output' : 'messages';
}

const LEVEL_LABEL: Record<ServerMessage['level'], string> = {
  output: '',
  info: 'INFO',
  notice: 'NOTICE',
  warning: 'WARNING',
  log: 'LOG',
  debug: 'DEBUG',
};

/** Level tag shown before the text; empty for plain output (PRINT, DBMS_OUTPUT). */
export function levelLabel(level: ServerMessage['level']): string {
  return LEVEL_LABEL[level] ?? level.toUpperCase();
}

/** Plain text of the messages, for copying. */
export function outputText(messages: OutputMessage[]): string {
  return messages
    .map((message) => {
      const label = levelLabel(message.level);
      const code = message.code ? ` ${message.code}` : '';
      return label ? `${label}${code}: ${message.text}` : message.text;
    })
    .join('\n');
}
