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
  const body = tokens.slice(commandStart(tokens));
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
  return reviewStatements(sql, type).flatMap(({ reason, preview }) =>
    reason ? [{ reason, preview }] : [],
  );
}

// ---------------------------------------------------------------------------
// Etkilenecek satırlar
// ---------------------------------------------------------------------------

export interface StatementReview {
  /** Veri değiştiren ifade türü; diğerleri 'other'. */
  kind: 'update' | 'delete' | 'other';
  /** Riskliyse kısa açıklama (ör. "DELETE without WHERE"), değilse null. */
  reason: string | null;
  /** İfadenin ilk satırı (kısaltılmış). */
  preview: string;
  /**
   * UPDATE/DELETE'in etkileyeceği satırları sayan SELECT. Sorgu yapısından
   * güvenle çıkarılamıyorsa (JOIN, FROM, LIMIT, TOP…) null.
   */
  countSql: string | null;
}

const isPunct = (token: Token | undefined, text: string) => token?.type === 'punct' && token.text === text;
const isName = (token: Token | undefined) => token?.type === 'word' || token?.type === 'quoted';

/** Tablo adının bittiği indeks (`şema.tablo`, tırnaklı parçalar dahil); ad yoksa -1. */
function nameEnd(tokens: Token[], start: number): number {
  if (!isName(tokens[start])) return -1;
  let index = start + 1;
  while (isPunct(tokens[index], '.') && isName(tokens[index + 1])) index += 2;
  return index;
}

/** Bu sözcükler tablo adından sonra takma ad olamaz. */
const NOT_ALIAS = new Set([
  'WHERE', 'SET', 'FROM', 'USING', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS',
  'ORDER', 'LIMIT', 'RETURNING', 'OUTPUT', 'PARTITION', 'WITH', 'OPTION',
]);

/** `[AS] takma_ad` ya da hiçbir şey; geçerliyse true. */
function aliasOnly(tokens: Token[]): boolean {
  if (tokens.length === 0) return true;
  const rest = word(tokens[0]) === 'AS' ? tokens.slice(1) : tokens;
  return rest.length === 1 && isName(rest[0]) && !NOT_ALIAS.has(word(rest[0]) ?? '');
}

/**
 * Ana düzeydeki (parantez dışı) ilk anahtar sözcüğün indeksi; yoksa
 * `tokens.length`.
 */
function topLevelIndex(tokens: Token[], from: number, keywords: Set<string>): number {
  let depth = 0;
  for (let i = from; i < tokens.length; i++) {
    const token = tokens[i];
    if (isPunct(token, '(')) depth++;
    else if (isPunct(token, ')')) depth = Math.max(0, depth - 1);
    else if (depth === 0 && keywords.has(word(token) ?? '')) return i;
  }
  return tokens.length;
}

/** Sayımı yanlış yapacak ya da desteklenmeyen kuyruk ifadeleri. */
const UNCOUNTABLE_TAIL = new Set(['ORDER', 'LIMIT', 'OUTPUT', 'OPTION', 'FROM', 'USING', 'JOIN']);

/**
 * `WHERE …` kısmı (RETURNING'e kadar). Sayımı bozacak bir şey varsa null;
 * WHERE yoksa boş dize.
 */
function whereClause(sql: string, tokens: Token[], whereIndex: number): string | null {
  if (whereIndex >= tokens.length) return '';
  if (word(tokens[whereIndex + 1]) === 'CURRENT' && word(tokens[whereIndex + 2]) === 'OF') return null;

  const end = topLevelIndex(tokens, whereIndex + 1, new Set(['RETURNING', ...UNCOUNTABLE_TAIL]));
  if (end < tokens.length && word(tokens[end]) !== 'RETURNING') return null;
  if (end === whereIndex + 1) return null;
  return sql.slice(tokens[whereIndex].from, tokens[end - 1].to);
}

/** UPDATE/DELETE için etkilenecek satırları sayan SELECT; çıkarılamazsa null. */
function countQuery(sql: string, tokens: Token[], start: number): string | null {
  const body = tokens.slice(start);
  const command = word(body[0]);
  // `WITH …` öneki sayıma da eklenir (WHERE CTE'ye başvurabilir).
  const prefix = start > 0 ? `${sql.slice(tokens[0].from, tokens[start - 1].to)} ` : '';

  let index = 1;
  if (command === 'DELETE') {
    if (word(body[index]) === 'FROM') index++;
  } else {
    // MySQL: UPDATE LOW_PRIORITY IGNORE t …
    while (['LOW_PRIORITY', 'IGNORE'].includes(word(body[index]) ?? '')) index++;
  }
  if (word(body[index]) === 'TOP' || isPunct(body[index], '(')) return null;

  const tableStart = index;
  if (word(body[index]) === 'ONLY') index++;
  const tableEnd = nameEnd(body, index);
  if (tableEnd < 0) return null;

  let target: string;
  let whereIndex: number;
  if (command === 'DELETE') {
    const stop = topLevelIndex(body, tableEnd, new Set(['WHERE', 'RETURNING']));
    if (!aliasOnly(body.slice(tableEnd, stop))) return null;
    target = sql.slice(body[tableStart].from, body[stop - 1].to);
    whereIndex = word(body[stop]) === 'WHERE' ? stop : body.length;
  } else {
    const setIndex = topLevelIndex(body, tableEnd, new Set(['SET']));
    if (setIndex >= body.length || !aliasOnly(body.slice(tableEnd, setIndex))) return null;
    target = sql.slice(body[tableStart].from, body[setIndex - 1].to);
    // `UPDATE … SET … FROM/OUTPUT …` (birleştirmeli güncelleme) sayılmaz.
    const next = topLevelIndex(body, setIndex + 1, new Set(['WHERE', 'RETURNING', ...UNCOUNTABLE_TAIL]));
    const nextWord = word(body[next]);
    if (next < body.length && nextWord !== 'WHERE' && nextWord !== 'RETURNING') return null;
    whereIndex = nextWord === 'WHERE' ? next : body.length;
  }

  const where = whereClause(sql, body, whereIndex);
  if (where === null) return null;
  return `${prefix}SELECT COUNT(*) FROM ${target}${where ? ` ${where}` : ''}`;
}

/** CTE'den sonraki ana komutun indeksi. */
function commandStart(tokens: Token[]): number {
  if (word(tokens[0]) !== 'WITH') return 0;
  let depth = 0;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (isPunct(token, '(')) depth++;
    else if (isPunct(token, ')')) depth--;
    else if (depth === 0 && ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(word(token) ?? '')) {
      return i;
    }
  }
  return 0;
}

/** Her ifade için tür, risk ve (UPDATE/DELETE ise) satır sayım sorgusu. */
export function reviewStatements(
  sql: string,
  type: DatabaseType | null | undefined,
): StatementReview[] {
  return statements(sql, type).map((tokens) => {
    const start = commandStart(tokens);
    const command = word(tokens[start]);
    const kind = command === 'UPDATE' ? 'update' : command === 'DELETE' ? 'delete' : 'other';

    const text = sql.slice(tokens[0].from, tokens[tokens.length - 1].to);
    const firstLine = text.split(/\r?\n/)[0];
    const preview = firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine;

    return {
      kind,
      reason: classify(tokens),
      preview,
      countSql: kind === 'other' ? null : countQuery(sql, tokens, start),
    };
  });
}
