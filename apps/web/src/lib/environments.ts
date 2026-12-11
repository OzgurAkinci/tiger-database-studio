import type { ConnectionEnvironment, ConnectionOptions, ConnectionProfile } from '@tiger-database-studio/contracts';

/**
 * Connection environment labels: tabs and the status bar take this color to
 * prevent running queries against the wrong database (e.g. production).
 */

export interface EnvironmentInfo {
  label: string;
  short: string;
  /** Stripe / badge color. */
  color: string;
}

export const ENVIRONMENTS: Record<ConnectionEnvironment, EnvironmentInfo> = {
  development: { label: 'Development', short: 'DEV', color: '#22c55e' },
  test: { label: 'Test', short: 'TEST', color: '#3b82f6' },
  staging: { label: 'Staging', short: 'STAGE', color: '#f59e0b' },
  production: { label: 'Production', short: 'PROD', color: '#ef4444' },
};

export const ENVIRONMENT_ORDER: ConnectionEnvironment[] = ['development', 'test', 'staging', 'production'];

export function parseConnectionOptions(json: string | null | undefined): ConnectionOptions {
  try {
    const value: unknown = JSON.parse(json || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as ConnectionOptions) : {};
  } catch {
    return {};
  }
}

export interface ConnectionSafety {
  environment: ConnectionEnvironment | null;
  info: EnvironmentInfo | null;
  readOnly: boolean;
}

const NONE: ConnectionSafety = { environment: null, info: null, readOnly: false };

/** Environment label and read-only state of a connection. */
export function connectionSafety(
  profile: Pick<ConnectionProfile, 'options_json'> | null | undefined,
): ConnectionSafety {
  if (!profile) return NONE;
  const options = parseConnectionOptions(profile.options_json);
  const environment =
    options.environment && options.environment in ENVIRONMENTS ? options.environment : null;
  return {
    environment,
    info: environment ? ENVIRONMENTS[environment] : null,
    readOnly: options.readOnly === true,
  };
}
