import { ForbiddenException } from '@nestjs/common';

import { parseOptions, type ConnectionProfile } from '../connections/connections.service';

/**
 * Salt okunur bağlantı denetimi: yalnızca veri okuyan ifadelere izin verilir.
 *
 * İzin listesi yaklaşımı kullanılır: ifade SELECT, WITH, VALUES, TABLE, SHOW,
 * DESCRIBE, EXPLAIN ya da (atamasız) PRAGMA ile başlamalıdır. Ayrıca ifadenin
 * herhangi bir yerinde INSERT / UPDATE / DELETE / MERGE geçmemelidir (ör.
 * PostgreSQL'de veri değiştiren CTE, `EXPLAIN ANALYZE DELETE …`, `SELECT … FOR
 * UPDATE`) ve ana sorgu düzeyinde INTO olmamalıdır (`SELECT … INTO yeni_tablo`).
 * Dizge, tırnaklı ad ve yorumların içi dikkate alınmaz.
 *
 * Sınır: SELECT içinden çağrılan ve yan etkisi olan fonksiyonlar (ör. bir
 * sekansı ilerleten `nextval`) metinden anlaşılamaz.
 */

const READ_STATEMENTS = new Set([
  'SELECT',
  'WITH',
  'VALUES',
  'TABLE',
  'SHOW',
  'DESCRIBE',
  'DESC',
  'EXPLAIN',
  'PRAGMA',
  'EXISTS',
]);

const WRITE_WORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT']);

type Token =
  | { type: 'word'; text: string }
  | { type: 'punct'; text: string };

/** Yorumları, dizgeleri ve tırnaklı adları atlayarak sözcük ve işaretleri çıkarır. */
function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < sql.length) {
    const char = sql[i];
    const next = sql[i + 1];

    if (/\s/.test(char)) {
      i++;
    } else if (char === '-' && next === '-') {
      const end = sql.indexOf('\n', i + 2);
      i = end === -1 ? sql.length : end + 1;
    } else if (char === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else if (char === "'" || char === '"' || char === '`' || char === '[') {
      const close = char === '[' ? ']' : char;
      i++;
      while (i < sql.length) {
        if (sql[i] === '\\' && char === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === close) {
          if (close !== ']' && sql[i + 1] === close) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      // Tırnaklı ad da bir ad sayılır (sözcük değil).
      tokens.push({ type: 'punct', text: 'ident' });
    } else if (char === '$') {
      // PostgreSQL dolar tırnağı: $$…$$ ya da $etiket$…$etiket$.
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        i = end === -1 ? sql.length : end + tag[0].length;
        tokens.push({ type: 'punct', text: 'ident' });
      } else {
        i++;
      }
    } else if (/[A-Za-z_]/.test(char)) {
      const match = /^[A-Za-z_][A-Za-z0-9_$#@]*/.exec(sql.slice(i))!;
      tokens.push({ type: 'word', text: match[0].toUpperCase() });
      i += match[0].length;
    } else {
      tokens.push({ type: 'punct', text: char });
      i++;
    }
  }

  return tokens;
}

function statements(sql: string): Token[][] {
  const result: Token[][] = [];
  let current: Token[] = [];
  for (const token of tokenize(sql)) {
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

/** İfadede yazma varsa nedenini, yoksa null döndürür. */
function writeReason(tokens: Token[]): string | null {
  // `(SELECT …) UNION (SELECT …)` gibi parantezle başlayan sorgular.
  const first = tokens.find((token) => token.type === 'word');
  if (!first) return null;

  if (!READ_STATEMENTS.has(first.text)) return `${first.text} statements are not allowed`;

  if (first.text === 'PRAGMA' && tokens.some((token) => token.text === '=')) {
    return 'PRAGMA assignments are not allowed';
  }

  let depth = 0;
  for (const token of tokens) {
    if (token.type === 'punct') {
      if (token.text === '(') depth++;
      else if (token.text === ')') depth = Math.max(0, depth - 1);
      continue;
    }
    if (WRITE_WORDS.has(token.text)) return `${token.text} is not allowed`;
    if (token.text === 'INTO' && depth === 0) return 'SELECT … INTO is not allowed';
  }
  // Satır kilidi alan okumalar (`FOR SHARE`, `FOR KEY SHARE`,
  // `LOCK IN SHARE MODE`): transaction'ı yazma kadar bağlar.
  const words = tokens.filter((token) => token.type === 'word').map((token) => token.text);
  for (let index = 0; index < words.length - 1; index++) {
    if (words[index] === 'FOR' && (words[index + 1] === 'SHARE' || words[index + 1] === 'KEY')) {
      return 'Locking reads (FOR SHARE) are not allowed';
    }
    if (words[index] === 'LOCK' && words[index + 1] === 'IN') {
      return 'Locking reads (LOCK IN SHARE MODE) are not allowed';
    }
  }
  return null;
}

/** SQL metnindeki ilk yazma ifadesinin nedeni; hepsi okuma ise null. */
export function findWriteStatement(sql: string): string | null {
  for (const tokens of statements(sql)) {
    const reason = writeReason(tokens);
    if (reason) return reason;
  }
  return null;
}

export function isReadOnlyConnection(profile: Pick<ConnectionProfile, 'options_json'>): boolean {
  return parseOptions(profile.options_json).readOnly === true;
}

/** Salt okunur bağlantıda yazma içeren SQL'i reddeder. */
export function assertReadOnlySql(profile: Pick<ConnectionProfile, 'options_json'>, sql: string): void {
  if (!isReadOnlyConnection(profile)) return;
  const reason = findWriteStatement(sql);
  if (reason) {
    throw new ForbiddenException(
      `This connection is read-only: ${reason}. Turn off "Read-only connection" in the connection settings to change data.`,
    );
  }
}

/** Salt okunur bağlantıda veri değiştirmeyi (Data Viewer) reddeder. */
export function assertWritable(profile: Pick<ConnectionProfile, 'options_json'>): void {
  if (isReadOnlyConnection(profile)) {
    throw new ForbiddenException('This connection is read-only: table data cannot be changed.');
  }
}

const TRANSACTION_END = new Set(['COMMIT', 'ROLLBACK', 'END', 'ABORT']);
/** Veri değiştirmeyen oturum / transaction komutları. */
const SESSION_COMMANDS = new Set(['BEGIN', 'START', 'SET', 'USE', 'SAVEPOINT', 'RELEASE']);
const PIN_COMMANDS = new Set(['BEGIN', 'START', 'SAVEPOINT']);

/**
 * Manual transaction modunda bir çalıştırmanın etkisi: SQL'in kendisi COMMIT /
 * ROLLBACK içeriyorsa önceki bekleyen değişiklikler sonlanmış sayılır
 * (`reset`); ardından gelen yazma ifadeleri `writes` ile sayılır.
 *
 * Yaklaşıktır: örneğin MySQL ve Oracle'da DDL örtük commit yapar ama burada
 * bekleyen değişiklik sayılır (uyarı fazladan gösterilir, eksik değil).
 */
export function transactionEffect(sql: string): { reset: boolean; writes: number; pins: boolean } {
  let reset = false;
  let writes = 0;
  // Kullanıcı transaction'ı kendisi yönetiyor (savepoint, açık BEGIN,
  // yalıtım düzeyi): commit edilene kadar transaction kendiliğinden bitirilmez.
  let pins = false;

  for (const tokens of statements(sql)) {
    const first = tokens.find((token) => token.type === 'word');
    if (!first) continue;

    // `ROLLBACK TO SAVEPOINT x` transaction'ı bitirmez.
    const words = tokens.filter((token) => token.type === 'word').map((token) => token.text);
    if (first.text === 'ROLLBACK' && words.includes('TO')) continue;
    if (TRANSACTION_END.has(first.text)) {
      reset = true;
      writes = 0;
      pins = false;
    } else if (SESSION_COMMANDS.has(first.text)) {
      if (PIN_COMMANDS.has(first.text) || (first.text === 'SET' && words[1] === 'TRANSACTION')) {
        pins = true;
      }
      continue;
    } else if (writeReason(tokens)) {
      writes++;
    }
  }

  return { reset, writes, pins };
}
