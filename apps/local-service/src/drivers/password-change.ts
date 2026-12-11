
import type { PasswordChangeErrorBody } from '@tiger-database-studio/contracts';

/** A password change the database refused, with an explanation for the user. */
export class PasswordChangeError extends Error {
  constructor(readonly body: PasswordChangeErrorBody) {
    super(body.message);
  }
}

interface DriverError {
  message?: unknown;
  code?: unknown;
  number?: unknown;
  errno?: unknown;
  errorNum?: unknown;
  type?: unknown;
  originalError?: { message?: unknown; number?: unknown; info?: { number?: unknown; message?: unknown } };
}

const POLICY_TITLE = 'New password does not meet the password policy';
const UNREACHABLE_TITLE = 'Could not reach the server';
const UNREACHABLE_MESSAGE = 'The connection failed before the password could be changed. The password was not changed.';
const UNREACHABLE_HINT = 'Check the host, port and network (VPN, firewall), then try again.';

/** Network error codes of the Node.js database clients. */
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ESOCKET',
  'ETIMEOUT',
  'EINSTLOOKUP',
]);

function messageOf(error: unknown): string {
  const value = (error ?? {}) as DriverError;
  return String(value.originalError?.info?.message ?? value.originalError?.message ?? value.message ?? error);
}

function codeOf(error: unknown): string | null {
  const code = ((error ?? {}) as DriverError).code;
  return typeof code === 'string' || typeof code === 'number' ? String(code) : null;
}

/** Builds error bodies that keep the server's own message and error number. */
function explainer(serverMessage: string, errorNumber: number | null) {
  return (title: string, message: string, hint: string | null = null): PasswordChangeErrorBody => ({
    title,
    message,
    hint,
    serverMessage,
    errorNumber,
  });
}

const generic = (database: string) =>
  `${database} refused the password change. The password was not changed.`;

// --------------------------------------------------------------- SQL Server

/** SQL Server password policy errors (CHECK_POLICY). */
const SQL_SERVER_POLICY: Record<number, string> = {
  15115: 'The new password is too long.',
  15116: 'The new password is too short.',
  15117: 'The new password is too short or too simple.',
  15118: 'The new password is not complex enough.',
};

const SQL_SERVER_POLICY_HINT =
  'The server applies the Windows password policy to this login. Use a longer password that mixes upper and lower case letters, digits and symbols and differs from your recent passwords.';

/** Explains why SQL Server refused a password change. */
export function describeSqlServerPasswordError(error: unknown, login: string): PasswordChangeErrorBody {
  const value = (error ?? {}) as DriverError;
  const serverMessage = messageOf(error);
  const code = codeOf(error);
  const candidates = [value.number, value.originalError?.number, value.originalError?.info?.number];
  // Sign-in errors may arrive without a number; the server's text tells them apart.
  const number =
    candidates.map(Number).find((item) => Number.isInteger(item) && item > 0) ??
    (/locked out/i.test(serverMessage)
      ? 18486
      : /password of the account has expired/i.test(serverMessage)
        ? 18487
        : /password of the account must be changed/i.test(serverMessage)
          ? 18488
          : /account is disabled/i.test(serverMessage)
            ? 18470
            : null);
  const explain = explainer(serverMessage, number);

  if (number === 18486) {
    return explain(
      'Login is locked',
      `The login '${login}' is locked out after too many failed sign-ins.`,
      'An administrator can unlock it with ALTER LOGIN … WITH PASSWORD = … UNLOCK.',
    );
  }
  if (number === 18487 || number === 18488) {
    return explain(
      'Password has expired',
      `The password of '${login}' has expired or must be changed at the next sign-in, so the server does not allow a normal connection.`,
      'Ask an administrator to reset the password, then change it here.',
    );
  }
  if (number === 18470) {
    return explain('Login is disabled', `The login '${login}' is disabled on this server.`, 'Ask an administrator to enable it.');
  }
  if (number === 18456 || code === 'ELOGIN') {
    return explain(
      'Current password is incorrect',
      `SQL Server did not accept the current password for '${login}'.`,
      'Check the current password. The login may also have no access to the database set in this connection.',
    );
  }
  if (number === 15151) {
    return explain(
      'Not allowed to change this password',
      `SQL Server could not change the password of '${login}': the login was not found or you have no permission to alter it.`,
      'A login can change its own password only when the current password is correct. On Azure SQL Database, logins are changed in the master database; otherwise ask an administrator.',
    );
  }
  if (number === 15247 || number === 229 || number === 297 || number === 300) {
    return explain(
      'Permission denied',
      'Your login does not have permission to change this password.',
      'Ask an administrator to change it, or to grant the ALTER ANY LOGIN permission.',
    );
  }
  if (number === 15114) {
    return explain(
      'Password changed too recently',
      'The password policy requires a minimum time between password changes.',
      'Try again later, or ask an administrator.',
    );
  }
  if (number !== null && SQL_SERVER_POLICY[number]) {
    return explain(POLICY_TITLE, SQL_SERVER_POLICY[number], SQL_SERVER_POLICY_HINT);
  }
  if (/password validation failed/i.test(serverMessage)) {
    return explain(POLICY_TITLE, 'The server rejected the new password.', SQL_SERVER_POLICY_HINT);
  }
  if (code && NETWORK_CODES.has(code)) return explain(UNREACHABLE_TITLE, UNREACHABLE_MESSAGE, UNREACHABLE_HINT);

  return explain('Password could not be changed', generic('SQL Server'));
}

// --------------------------------------------------------------- PostgreSQL

/** Explains why PostgreSQL refused a password change (SQLSTATE codes). */
export function describePostgresPasswordError(error: unknown, user: string): PasswordChangeErrorBody {
  const serverMessage = messageOf(error);
  const code = codeOf(error);
  const explain = explainer(serverMessage, null);

  if (code === '28P01' || /password authentication failed/i.test(serverMessage)) {
    return explain(
      'Current password is incorrect',
      `PostgreSQL did not accept the current password for '${user}'.`,
      'Check the current password.',
    );
  }
  if (code === '28000') {
    return explain(
      'Sign-in not allowed',
      `PostgreSQL does not allow '${user}' to sign in from this computer or to this database.`,
      'The role may lack the LOGIN attribute or pg_hba.conf may not allow the connection. Ask an administrator.',
    );
  }
  if (code === '42501') {
    return explain(
      'Permission denied',
      `The role '${user}' is not allowed to change its password.`,
      'Ask an administrator to change it.',
    );
  }
  if (code === '22023' || code === '28P02' || /password (is|must|should)/i.test(serverMessage)) {
    // passwordcheck and similar extensions report policy violations this way.
    return explain(POLICY_TITLE, 'The server rejected the new password.', 'See the server message for the rule that was not met.');
  }
  if (code && NETWORK_CODES.has(code)) return explain(UNREACHABLE_TITLE, UNREACHABLE_MESSAGE, UNREACHABLE_HINT);

  return explain('Password could not be changed', generic('PostgreSQL'));
}

// ------------------------------------------------------------ MySQL/MariaDB

/** Explains why MySQL or MariaDB refused a password change (error numbers). */
export function describeMySqlPasswordError(error: unknown, user: string): PasswordChangeErrorBody {
  const value = (error ?? {}) as DriverError;
  const serverMessage = messageOf(error);
  const code = codeOf(error);
  const errno = Number(value.errno);
  const number = Number.isInteger(errno) && errno > 0 ? errno : null;
  const explain = explainer(serverMessage, number);

  if (number === 1045 || number === 3891 || number === 1698) {
    return explain(
      'Current password is incorrect',
      `The server did not accept the current password for '${user}'.`,
      'Check the current password. The account may also be limited to other hosts.',
    );
  }
  if (number === 3118) {
    return explain('Account is locked', `The account '${user}' is locked.`, 'An administrator can unlock it with ALTER USER … ACCOUNT UNLOCK.');
  }
  if (number === 1862 || number === 1820) {
    return explain(
      'Password has expired',
      `The password of '${user}' has expired, so the server allows no normal connection.`,
      'Ask an administrator to reset the password, then change it here.',
    );
  }
  if (number === 1819) {
    return explain(
      POLICY_TITLE,
      'The new password does not satisfy the server password validation rules (validate_password).',
      'Use a longer password that mixes upper and lower case letters, digits and special characters.',
    );
  }
  if (number === 3638) {
    return explain(
      'Password was used recently',
      'The password history policy does not allow reusing a recent password.',
      'Choose a password you have not used before.',
    );
  }
  if (number === 1227 || number === 1044 || number === 1142 || number === 1370) {
    return explain('Permission denied', `The account '${user}' is not allowed to change this password.`, 'Ask an administrator to change it.');
  }
  if (code && NETWORK_CODES.has(code)) return explain(UNREACHABLE_TITLE, UNREACHABLE_MESSAGE, UNREACHABLE_HINT);

  return explain('Password could not be changed', generic('The server'));
}

// ------------------------------------------------------------------- Oracle

/** Explains why Oracle refused a password change (ORA- numbers). */
export function describeOraclePasswordError(error: unknown, user: string): PasswordChangeErrorBody {
  const value = (error ?? {}) as DriverError;
  const serverMessage = messageOf(error);
  const fromText = /ORA-(\d{5})/.exec(serverMessage)?.[1];
  const errorNum = Number(value.errorNum ?? fromText);
  const number = Number.isInteger(errorNum) && errorNum > 0 ? errorNum : null;
  const explain = explainer(serverMessage, number);

  if (number === 1017 || number === 28008) {
    return explain(
      'Current password is incorrect',
      `Oracle did not accept the current password for '${user}'.`,
      'Check the current password (Oracle passwords are case-sensitive).',
    );
  }
  if (number === 28000) {
    return explain('Account is locked', `The account '${user}' is locked.`, 'An administrator can unlock it with ALTER USER … ACCOUNT UNLOCK.');
  }
  if (number === 28007) {
    return explain('Password was used recently', 'The profile does not allow reusing this password.', 'Choose a password you have not used before.');
  }
  if (number === 28003 || (number !== null && number >= 20000 && number <= 20999)) {
    return explain(
      POLICY_TITLE,
      'The password verification function of your profile rejected the new password.',
      'See the server message for the rule that was not met.',
    );
  }
  if (number === 1031 || number === 1045) {
    return explain('Permission denied', `The account '${user}' is not allowed to change this password.`, 'Ask an administrator to change it.');
  }
  if (number === 12541 || number === 12514 || number === 12170 || /NJS-50[0-9]/.test(serverMessage)) {
    return explain(UNREACHABLE_TITLE, UNREACHABLE_MESSAGE, UNREACHABLE_HINT);
  }

  return explain('Password could not be changed', generic('Oracle'));
}

// --------------------------------------------------------------- ClickHouse

/** Explains why ClickHouse refused a password change. */
export function describeClickHousePasswordError(error: unknown, user: string): PasswordChangeErrorBody {
  const serverMessage = messageOf(error);
  const code = codeOf(error);
  const explain = explainer(serverMessage, code && /^\d+$/.test(code) ? Number(code) : null);

  if (code === '516' || /authentication failed/i.test(serverMessage)) {
    return explain('Current password is incorrect', `ClickHouse did not accept the current password for '${user}'.`, 'Check the current password.');
  }
  if (code === '495' || /readonly|read-only|read only/i.test(serverMessage)) {
    return explain(
      'User is defined in the server configuration',
      `The user '${user}' comes from a configuration file (users.xml), which cannot be changed with SQL.`,
      'An administrator has to change the password in the server configuration.',
    );
  }
  if (code === '497' || /not enough privileges/i.test(serverMessage)) {
    return explain(
      'Permission denied',
      `The user '${user}' is not allowed to change its password.`,
      'Ask an administrator to change it, or to grant ALTER USER.',
    );
  }
  if (code && NETWORK_CODES.has(code)) return explain(UNREACHABLE_TITLE, UNREACHABLE_MESSAGE, UNREACHABLE_HINT);

  return explain('Password could not be changed', generic('ClickHouse'));
}

// -------------------------------------------------------------------- IBM i

/** Explains why IBM i refused a password change (jt400 security messages). */
export function describeIbmiPasswordError(error: unknown, user: string): PasswordChangeErrorBody {
  const serverMessage = messageOf(error);
  const explain = explainer(serverMessage, null);

  if (/password is not correct|password incorrect/i.test(serverMessage)) {
    return explain(
      'Current password is incorrect',
      `IBM i did not accept the current password for '${user}'.`,
      /disabled/i.test(serverMessage)
        ? 'Careful: one more wrong attempt disables the user profile.'
        : 'Check the current password.',
    );
  }
  if (/profile is disabled|user profile disabled/i.test(serverMessage)) {
    return explain('User profile is disabled', `The user profile '${user}' is disabled.`, 'An administrator can enable it (CHGUSRPRF … STATUS(*ENABLED)).');
  }
  if (/not known|does not exist|not found/i.test(serverMessage)) {
    return explain('User profile not found', `IBM i does not know the user profile '${user}'.`);
  }
  if (/used previously|previous password/i.test(serverMessage)) {
    return explain('Password was used recently', 'The system does not allow reusing a recent password (QPWDRQDDIF).', 'Choose a password you have not used before.');
  }
  if (/password.*(not valid|length|too short|too long|character|numeric|digit|position|same|adjacent|consecutive|limit)/i.test(serverMessage)) {
    return explain(
      POLICY_TITLE,
      'The new password does not meet the system password rules.',
      'The rules are set by system values such as QPWDMINLEN, QPWDRQDDGT and QPWDLVL (QPWDLVL 0/1 allows at most 10 characters). See the server message for details.',
    );
  }
  if (/connect|unknown host|timed out|refused|signon server/i.test(serverMessage)) {
    return explain(
      UNREACHABLE_TITLE,
      UNREACHABLE_MESSAGE,
      'Passwords are changed through the IBM i sign-on server (port 8476, or 9476 with TLS); make sure it is reachable.',
    );
  }

  return explain('Password could not be changed', generic('IBM i'));
}
