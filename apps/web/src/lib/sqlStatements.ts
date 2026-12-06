import type { DatabaseType } from '@tukaka/contracts';

import { tokenize, tokenizerOptions, type Token } from './sql-completion/tokenizer.ts';

/**
 * Betiği tek tek çalıştırılacak ifadelere böler. Her ifade için metindeki
 * aralık döner: `from` ilk anlamlı sözcük (öndeki yorumlar dahil değil),
 * `to` sonlandırıcı `;` dahil biter. İstemci komutları (`GO`, `/`,
 * `DELIMITER`) ifadeye dahil edilmez.
 *
 * Gövdesinde `;` olan yapılar bölünmez:
 * - `BEGIN … END` ve `CASE … END` blokları (tetikleyici, prosedür, T-SQL `IF … BEGIN … END`)
 * - PostgreSQL `$$ … $$` gövdeleri (sözcük ayırıcı tek dizge olarak okur)
 * - Oracle PL/SQL blokları: `/` satırına (yoksa bloğun sonuna) kadar
 * - SQL Server prosedür / fonksiyon / tetikleyici / view: `GO` satırına kadar
 * - MySQL `DELIMITER` ile değiştirilmiş sonlandırıcılar
 */
export interface StatementRange {
  from: number;
  to: number;
}

const ROUTINE = new Set(['PROCEDURE', 'PROC', 'FUNCTION', 'TRIGGER', 'PACKAGE', 'EVENT', 'VIEW', 'TYPE']);
/** `BEGIN` bunlardan biriyle devam ediyorsa blok değil transaction komutudur. */
const BEGIN_NOT_BLOCK = new Set([
  'TRAN',
  'TRANSACTION',
  'WORK',
  'DISTRIBUTED',
  'ISOLATION',
  'DEFERRED',
  'IMMEDIATE',
  'EXCLUSIVE',
  'READ',
  'NOT',
  'DIALOG',
  'CONVERSATION',
]);
/** `END` bunlardan biriyle devam ediyorsa açılışı sayılmayan bir yapıyı kapatır. */
const END_NOT_BLOCK = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT', 'FOR']);

const significant = (token: Token) => token.type !== 'space' && token.type !== 'comment';
const upper = (token: Token | undefined) => (token?.type === 'word' ? token.text.toUpperCase() : null);

/** `pos`'tan satır sonuna kadarki metin. */
function restOfLine(sql: string, pos: number): string {
  const newline = sql.indexOf('\n', pos);
  return sql.slice(pos, newline === -1 ? sql.length : newline).replace(/\r$/, '');
}

export function splitStatements(sql: string, type: DatabaseType | null | undefined): StatementRange[] {
  const tokens = tokenize(sql, tokenizerOptions(type));
  const ranges: StatementRange[] = [];
  const mysql = type === 'mysql' || type === 'mariadb';
  const oracle = type === 'oracle';
  const mssql = type === 'mssql';

  let delimiter = ';';
  // Satırın başında mıyız (önünde yalnızca boşluk var mı)?
  let lineStart = true;

  // Geçerli ifade.
  let start = -1;
  let end = -1;
  let depth = 0;
  /** İlk anlamlı sözcükler (ifadenin türü için). */
  let head: string[] = [];
  /** Oracle PL/SQL ya da T-SQL rutini: yalnızca `/` / `GO` satırında biter. */
  let lineTerminated = false;
  /** `/` satırı olmayan Oracle betiğinde PL/SQL bloğu: ilk BEGIN … END'den sonra biter. */
  let needsBegin = false;
  let sawBegin = false;

  // Oracle: metinde hiç `/` satırı yoksa PL/SQL blokları BEGIN … END ile biter.
  const oracleSlashLines = oracle && /^[ \t]*\/[ \t]*\r?$/m.test(sql);

  const finish = (to: number) => {
    if (start >= 0) ranges.push({ from: start, to });
    start = -1;
    end = -1;
    depth = 0;
    head = [];
    lineTerminated = false;
    needsBegin = false;
    sawBegin = false;
  };

  const decideMode = () => {
    const [first] = head;
    if (oracle) {
      const createsCode =
        (first === 'CREATE' || first === 'ALTER') &&
        head.some((word, index) => index > 0 && ROUTINE.has(word) && word !== 'VIEW') &&
        // `CREATE TYPE … AS OBJECT (…)` gövdesizdir; `TYPE BODY` bloktur.
        !(head.includes('TYPE') && !head.includes('BODY'));
      const block = createsCode || first === 'DECLARE' || first === 'BEGIN';
      lineTerminated = oracleSlashLines && block;
      needsBegin = !oracleSlashLines && block;
    } else if (mssql) {
      lineTerminated =
        (first === 'CREATE' || first === 'ALTER') &&
        head.slice(1, 4).some((word) => ROUTINE.has(word) && word !== 'PACKAGE' && word !== 'EVENT');
    }
  };

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];

    if (token.type === 'space') {
      if (token.text.includes('\n')) lineStart = true;
      continue;
    }
    if (token.type === 'comment') {
      if (token.text.includes('\n')) lineStart = false;
      continue;
    }

    const atLineStart = lineStart;
    lineStart = false;

    // --- Satır başı istemci komutları -------------------------------------
    if (atLineStart) {
      const line = restOfLine(sql, token.from);

      if (mysql && /^delimiter\s+\S/i.test(line)) {
        if (start >= 0) finish(end);
        delimiter = line.replace(/^delimiter\s+/i, '').trim().split(/\s+/)[0];
        index = skipLine(tokens, index, token.from + line.length);
        continue;
      }
      if (mssql && /^go(\s+\d+)?\s*(--.*)?$/i.test(line)) {
        if (start >= 0) finish(end);
        index = skipLine(tokens, index, token.from + line.length);
        continue;
      }
      if (oracle && /^\/\s*$/.test(line)) {
        if (start >= 0) finish(end);
        index = skipLine(tokens, index, token.from + line.length);
        continue;
      }
    }

    // --- Özel sonlandırıcı (MySQL DELIMITER) ------------------------------
    // Sözcüğe yapışık olabilir (`END$$`): sözcüğün içinde de aranır.
    const at = delimiter === ';' || token.type === 'quoted' || token.type === 'string' ? -1 : sql.indexOf(delimiter, token.from);
    if (at >= 0 && at < token.to) {
      if (at > token.from) {
        if (start < 0) start = token.from;
        end = at;
      }
      if (start >= 0) finish(end);
      const stop = at + delimiter.length;
      while (index + 1 < tokens.length && tokens[index + 1].from < stop) index++;
      continue;
    }

    if (token.type === 'punct' && token.text === ';' && delimiter === ';') {
      if (start < 0) continue; // boş ifade
      end = token.to;
      if (depth === 0 && !lineTerminated && (!needsBegin || sawBegin)) finish(end);
      continue;
    }

    // --- İfadenin parçası -------------------------------------------------
    if (start < 0) start = token.from;
    end = token.to;

    if (head.length < 8 && token.type === 'word') {
      head.push(token.text.toUpperCase());
      decideMode();
    }

    const word = upper(token);
    if (word === 'BEGIN') {
      const next = upper(nextSignificant(tokens, index));
      const nextText = nextSignificant(tokens, index)?.text;
      if (!(next && BEGIN_NOT_BLOCK.has(next)) && nextText !== ';') {
        depth++;
        sawBegin = true;
      }
    } else if (word === 'CASE') {
      depth++;
    } else if (word === 'END') {
      const next = upper(nextSignificant(tokens, index));
      if (!(next && END_NOT_BLOCK.has(next))) depth = Math.max(0, depth - 1);
    }
  }

  if (start >= 0) finish(end);
  return ranges;
}

function nextSignificant(tokens: Token[], index: number): Token | undefined {
  for (let i = index + 1; i < tokens.length; i++) if (significant(tokens[i])) return tokens[i];
  return undefined;
}

/** `stop` konumuna kadarki sözcükleri atlar; son atlananın indisini döndürür. */
function skipLine(tokens: Token[], index: number, stop: number): number {
  while (index + 1 < tokens.length && tokens[index + 1].from < stop) index++;
  return index;
}
