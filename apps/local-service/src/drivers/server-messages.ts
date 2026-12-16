import type {
  QueryResult,
  ServerMessage,
} from '@tiger-database-studio/contracts';

/** At most this many messages are kept per run (a loop may print millions). */
export const MAX_SERVER_MESSAGES = 5000;
/** Longer message texts are cut. */
const MAX_TEXT = 32_000;

/**
 * Collects the server output of one run. Messages past the limit are dropped
 * and a final warning says that the output was cut.
 */
export class ServerMessageCollector {
  private readonly items: ServerMessage[] = [];
  private cut = false;

  add(message: ServerMessage): void {
    if (this.items.length >= MAX_SERVER_MESSAGES) {
      this.cut = true;
      return;
    }
    const text =
      message.text.length > MAX_TEXT
        ? `${message.text.slice(0, MAX_TEXT)}…`
        : message.text;
    this.items.push({ ...message, text });
  }

  /** How many more messages can be kept (readers fetch no more than this). */
  get room(): number {
    return MAX_SERVER_MESSAGES - this.items.length;
  }

  /** Marks the output as cut: the reader left messages unread at the limit. */
  markCut(): void {
    this.cut = true;
  }

  list(): ServerMessage[] {
    return this.cut
      ? [
          ...this.items,
          {
            level: 'warning',
            text: `Output was cut at ${MAX_SERVER_MESSAGES.toLocaleString('en-US')} messages.`,
          },
        ]
      : [...this.items];
  }
}

/** The result with the messages attached (unchanged when there are none). */
export function withMessages<T extends QueryResult>(
  result: T,
  messages: ServerMessage[],
): T {
  return messages.length > 0 ? { ...result, messages } : result;
}

/**
 * Attaches the messages sent before a failure to the error, so the services
 * can return them with the error body.
 */
export function attachMessages(
  error: unknown,
  messages: ServerMessage[],
): void {
  if (messages.length > 0 && error && typeof error === 'object')
    Object.assign(error, { serverMessages: messages });
}

/** Messages attached to an error by attachMessages. */
export function messagesOf(error: unknown): ServerMessage[] | undefined {
  const messages =
    error && typeof error === 'object'
      ? (error as { serverMessages?: unknown }).serverMessages
      : undefined;
  return Array.isArray(messages) && messages.length > 0
    ? (messages as ServerMessage[])
    : undefined;
}
