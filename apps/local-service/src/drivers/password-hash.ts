
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';

/** Characters SASLprep maps to nothing (RFC 3454 B.1) and non-ASCII spaces it maps to a space (C.1.2). */
const mappedToNothing = (code: number) =>
  code === 0x00ad ||
  code === 0x034f ||
  code === 0x1806 ||
  (code >= 0x180b && code <= 0x180d) ||
  (code >= 0x200b && code <= 0x200d) ||
  code === 0x2060 ||
  (code >= 0xfe00 && code <= 0xfe0f) ||
  code === 0xfeff;
const NON_ASCII_SPACE = /[   -   　]/g;

/** SASLprep as PostgreSQL applies it to passwords (close enough for real passwords). */
function saslPrep(password: string): string {
  let kept = '';
  // Code point by code point: SASLprep works on code points, not on visible characters.
  for (const character of password) {
    if (!mappedToNothing(character.codePointAt(0) ?? 0)) kept += character;
  }
  return kept.replace(NON_ASCII_SPACE, ' ').normalize('NFKC');
}

/**
 * SCRAM-SHA-256 verifier for ALTER ROLE … PASSWORD, built the way `psql \password`
 * builds it: the server stores it as is and never sees the password itself.
 */
export function scramSha256Verifier(password: string, salt = randomBytes(16), iterations = 4096): string {
  const salted = pbkdf2Sync(saslPrep(password), salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/** MD5 password hash for servers with password_encryption = md5. */
export function md5PasswordHash(password: string, role: string): string {
  return `md5${createHash('md5').update(password + role).digest('hex')}`;
}
