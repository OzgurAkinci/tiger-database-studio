/**
 * Paketlenmiş masaüstü uygulamasında servis boş bir portta çalışır ve adresi
 * preload üzerinden gelir; geliştirmede sabit adres kullanılır.
 */
const API_BASE_URL =
  window.desktopAPI?.serviceUrl ??
  import.meta.env.VITE_LOCAL_SERVICE_URL ??
  'http://127.0.0.1:4317';

/**
 * NestJS hata gövdesinden ({ message, error, statusCode }) okunabilir mesaj çıkarır.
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
    // JSON değil; ham metni kullan.
  }

  return new ApiError(body || `API error: ${response.status}`, response.status);
}

/** Servis hatası; `details` hata gövdesinin JSON'u (ör. errorPosition). */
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

export async function request<T>(
  endpoint: string,
  options: RequestInit = {},
): Promise<T> {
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

  if (!response.ok) {
    throw await readError(response);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return response.json() as Promise<T>;
}

export function jsonBody(payload: unknown): Pick<RequestInit, 'body'> {
  return { body: JSON.stringify(payload) };
}

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}
