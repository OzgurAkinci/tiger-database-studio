import type { DatabaseType } from '@tukaka/contracts';

import { tokenize, tokenizerOptions, type Token } from './sql-completion/tokenizer.ts';

/**
 * Çalıştırmadan önce onay istenecek ifadeler: veri ya da nesne kaybettiren,
 * geri alınması zor işlemler. Dizge ve yorumların içi dikkate alınmaz.
 */

export interface DangerousStatement {
  /** Kullanıcıya gösterilecek kısa açıklama. */
  reason: string;
  /** İfadenin ilk satırı (kısaltılmış). */
  preview: string;
}

const significant = (token: Token) => token.type !== 'space' && token.type !== 'comment';

/** `;` ile ayrılmış ifadeler (anlamlı sözcükleriyle). */
function statements(sql: string, type: DatabaseType | null | undefined) {
  const result: Token[][] = [];
  let current: Token[] = [];

  for (const token of tokenize(sql, tokenizerOptions(type)).filter(significant)) {
    if (token.type === 'punct' && token.text === ';') {
      if (current.length) result.push(current);
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length) result.push(current);
  return result;
}

const word = (token: Token | undefined) =>
  token?.type === 'word' ? token.text.toUpperCase() : null;

/** Ana sorgu düzeyinde (parantez dışında) WHERE var mı? */
function hasTopLevelWhere(tokens: Token[]): boolean {
  let depth = 0;
  for (const token of tokens) {
    if (token.type === 'punct' && token.text === '(') depth++;
    else if (token.type === 'punct' && token.text === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && word(token) === 'WHERE') return true;
  }
  return false;
}

function classify(tokens: Token[]): string | null {
  // `WITH … AS (…) DELETE/UPDATE …`: CTE'den sonraki ana komut.
  let start = 0;
  if (word(tokens[0]) === 'WITH') {
    let depth = 0;
    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.type === 'punct' && token.text === '(') depth++;
      else if (token.type === 'punct' && token.text === ')') depth--;
      else if (depth === 0 && ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(word(token) ?? '')) {
        start = i;
        break;
      }
    }
  }

  const body = tokens.slice(start);
  const command = word(body[0]);

  switch (command) {
    case 'DROP':
      return `DROP ${word(body[1]) ?? ''}`.trim();
    case 'TRUNCATE':
      return 'TRUNCATE';
    case 'DELETE':
      return hasTopLevelWhere(body) ? null : 'DELETE without WHERE';
    case 'UPDATE':
      return hasTopLevelWhere(body) ? null : 'UPDATE without WHERE';
    case 'ALTER': {
      // Kolon/kısıt silme.
      const drops = body.some((token, index) => index > 1 && word(token) === 'DROP');
      return drops ? `ALTER ${word(body[1]) ?? ''} … DROP`.replace(/\s+/g, ' ') : null;
    }
    default:
      return null;
  }
}

export function findDangerousStatements(
  sql: string,
  type: DatabaseType | null | undefined,
): DangerousStatement[] {
  return statements(sql, type).flatMap((tokens) => {
    const reason = classify(tokens);
    if (!reason) return [];

    const text = sql.slice(tokens[0].from, tokens[tokens.length - 1].to);
    const firstLine = text.split(/\r?\n/)[0];
    const preview = firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine;
    return [{ reason, preview }];
  });
}
