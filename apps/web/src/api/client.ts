import type { PasswordRequiredErrorBody } from '@tiger-database-studio/contracts';

/**
 * In the packaged desktop app the service runs on a free port whose address
 * comes from the preload script; development uses a fixed address.
 */
const API_BASE_URL =
  window.desktopAPI?.serviceUrl ??
  import.meta.env.VITE_LOCAL_SERVICE_URL ??
  'http://127.0.0.1:4317';

/**
 * Extracts a readable message from a NestJS error body ({ message, error, statusCode }).
 */
async function readError(response: Response): Promise<ApiError> {
  const body = await response.text();

  try {
    const parsed = JSON.parse(body) as { message?: unknown } & Record<string, unknown>;

    if (Array.isArray(parsed.message)) {
      return new ApiError(parsed.message.join('\n'), response.status, parsed);
    }

    if (typeof parsed.message === 'string' && parsed.message) {
      return new ApiError(parsed.message, response.status, parsed);
    }
  } catch {
    // Not JSON; use the raw text.
  }

  return new ApiError(body || `API error: ${response.status}`, response.status);
}

/** Service error; `details` is the JSON error body (e.g. errorPosition). */
export class ApiError extends Error {
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(message: string, status: number, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function getSessionToken(): string | undefined {
  return (
    window.desktopAPI?.sessionToken ??
    import.meta.env.VITE_LOCAL_SERVICE_TOKEN ??
    undefined
  );
}

/** Asks the user for a connection's password; resolves null when cancelled. */
export type PasswordPrompt = (request: {
  connectionId: string;
  connectionName: string;
}) => Promise<string | null>;

let passwordPrompt: PasswordPrompt | null = null;

/** One prompt per connection, shared by the requests that failed meanwhile. */
const pendingPrompts = new Map<string, Promise<boolean>>();

/** Registered by the app shell, which shows the password dialog. */
export function setPasswordPrompt(prompt: PasswordPrompt | null): void {
  passwordPrompt = prompt;
}

function passwordRequired(error: ApiError): PasswordRequiredErrorBody | null {
  const details = error.details as Partial<PasswordRequiredErrorBody>;
  return details.code === 'PASSWORD_REQUIRED' && typeof details.connectionId === 'string'
    ? (details as PasswordRequiredErrorBody)
    : null;
}

/**
 * Asks for the missing password and saves it in the OS credential store.
 * Resolves true when the failed request can be retried.
 */
function recoverPassword(body: PasswordRequiredErrorBody): Promise<boolean> {
  const prompt = passwordPrompt;
  if (!prompt) return Promise.resolve(false);

  let pending = pendingPrompts.get(body.connectionId);
  if (!pending) {
    pending = (async () => {
      const password = await prompt({
        connectionId: body.connectionId,
        connectionName: body.connectionName,
      });
      if (!password) return false;
      await send(`/connections/${body.connectionId}/credential`, {
        method: 'POST',
        ...jsonBody({ password }),
      });
      return true;
    })().finally(() => pendingPrompts.delete(body.connectionId));
    pendingPrompts.set(body.connectionId, pending);
  }
  return pending;
}

/**
 * Sends a request to the local service. A request that fails because the
 * connection's password is missing is retried once after the user enters it.
 */
async function send(endpoint: string, options: RequestInit, retry = true): Promise<Response> {
  const sessionToken = getSessionToken();

  const response = await fetch(`${API_BASE_URL}${endpoint}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(sessionToken && {
        Authorization: `Bearer ${sessionToken}`,
      }),
      ...options.headers,
    },
  });

  if (response.ok) return response;

  const error = await readError(response);
  const missing = retry ? passwordRequired(error) : null;
  if (missing && (await recoverPassword(missing))) {
    return send(endpoint, options, false);
  }
  throw error;
}

export async function request<T>(
  endpoint: string,
  options: RequestInit = {},
): Promise<T> {
  const response = await send(endpoint, options);

  if (response.status === 204) {
    return undefined as T;
  }

  return response.json() as Promise<T>;
}

/**
 * Endpoint returning an NDJSON stream: each line is parsed and passed to
 * `onEvent`. Error responses before the stream starts become an ApiError, as in `request`.
 */
export async function requestStream<T>(
  endpoint: string,
  options: RequestInit,
  onEvent: (event: T) => void,
): Promise<void> {
  const response = await send(endpoint, options);
  if (!response.body) return;

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let start = 0;
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(start, newline);
      if (line.trim()) onEvent(JSON.parse(line) as T);
      start = newline + 1;
      newline = buffer.indexOf('\n', start);
    }
    buffer = buffer.slice(start);
  }
  if (buffer.trim()) onEvent(JSON.parse(buffer) as T);
}

export function jsonBody(payload: unknown): Pick<RequestInit, 'body'> {
  return { body: JSON.stringify(payload) };
}

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}
