import { createHash, createHmac } from 'node:crypto';

import { md5PasswordHash, scramSha256Verifier } from './password-hash';

describe('PostgreSQL password hashes', () => {
  it('builds a SCRAM-SHA-256 verifier that authenticates the RFC 7677 example exchange', () => {
    const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64');
    const verifier = scramSha256Verifier('pencil', salt, 4096);

    const match = /^SCRAM-SHA-256\$4096:([^$]+)\$([^:]+):(.+)$/.exec(verifier);
    expect(match?.[1]).toBe('W22ZaJ0SNY7soEsUEjb6gQ==');
    const storedKey = Buffer.from(match![2], 'base64');
    const serverKey = Buffer.from(match![3], 'base64');

    const nonce = 'rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
    const authMessage = [
      'n=user,r=rOprNGfwEbeRWgbNEkqO',
      `r=${nonce},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096`,
      `c=biws,r=${nonce}`,
    ].join(',');

    // The server proves itself with the ServerKey …
    expect(createHmac('sha256', serverKey).update(authMessage).digest('base64')).toBe(
      '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=',
    );

    // … and accepts the client's proof with the StoredKey.
    const proof = Buffer.from('dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=', 'base64');
    const signature = createHmac('sha256', storedKey).update(authMessage).digest();
    const clientKey = Buffer.from(proof.map((byte, index) => byte ^ signature[index]));
    expect(createHash('sha256').update(clientKey).digest().equals(storedKey)).toBe(true);
  });

  it('uses a random salt and the md5 format of older servers', () => {
    expect(scramSha256Verifier('secret')).not.toBe(scramSha256Verifier('secret'));
    expect(md5PasswordHash('secret', 'app')).toBe(`md5${createHash('md5').update('secretapp').digest('hex')}`);
  });
});
