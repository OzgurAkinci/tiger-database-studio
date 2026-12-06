
import type { ConnectionOptions } from 'node:tls';

export type SslMode =
  | 'disable'
  | 'prefer'
  | 'require'
  | 'verify-ca'
  | 'verify-full';

export interface ResolvedSsl {
  /**
   * TLS settings for the connection. `false` means no SSL.
   */
  tls: ConnectionOptions | false;
  /**
   * When true, falls back to a non-SSL connection if the server does not support SSL.
   */
  allowFallback: boolean;
}

/**
 * Maps libpq `sslmode` semantics to Node TLS settings.
 *
 * - disable:     no SSL.
 * - prefer:      try SSL, connect without it if the server does not support it. No certificate check.
 * - require:     SSL required, certificate not verified.
 * - verify-ca:   SSL required, certificate chain verified, host name not verified.
 * - verify-full: SSL required, certificate chain and host name verified.
 */
export function resolveSsl(mode: string | null | undefined): ResolvedSsl {
  switch (mode as SslMode) {
    case 'disable':
      return { tls: false, allowFallback: false };

    case 'require':
      return { tls: { rejectUnauthorized: false }, allowFallback: false };

    case 'verify-ca':
      return {
        tls: {
          rejectUnauthorized: true,
          checkServerIdentity: () => undefined,
        },
        allowFallback: false,
      };

    case 'verify-full':
      return { tls: { rejectUnauthorized: true }, allowFallback: false };

    case 'prefer':
    default:
      return { tls: { rejectUnauthorized: false }, allowFallback: true };
  }
}
