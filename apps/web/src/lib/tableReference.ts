import type { DatabaseTable } from '@tukaka/contracts';

/**
 * Editördeki bir tablo adı: `CUSTOMERS`, `RU920B.CUSTOMERS`,
 * `"public"."users"`, `[dbo].[Orders]`, `` `shop`.`items` ``.
 */
export interface TableReference {
  /** Metindeki başlangıç ve bitiş (tüm nitelenmiş ad). */
  from: number;
  to: number;
  /** Şema yazılmışsa (üç parçalıda sondan ikinci parça). */
  schema: string | null;
  name: string;
  /**
   * Ad bir takma adsa (`FROM users u` içindeki `u`), gösterdiği tablo.
   * Tablo olarak bulunamazsa bu denenir.
   */
  alias?: { schema: string | null; name: string } | null;
}

const PART = String.raw`(?:"(?:[^"]|"")+"|\x60(?:[^\x60]|\x60\x60)+\x60|\[(?:[^\]]|\]\])+\]|[\p{L}_#@$][\p{L}\p{N}_#@$]*)`;
const CHAIN = new RegExp(`${PART}(?:\\.${PART})*`, 'gu');
const SINGLE_PART = new RegExp(PART, 'gu');

function unquote(part: string): string {
  const first = part[0];
  if (first === '"') return part.slice(1, -1).replace(/""/g, '"');
  if (first === '`') return part.slice(1, -1).replace(/``/g, '`');
  if (first === '[') return part.slice(1, -1).replace(/]]/g, ']');
  return part;
}

/**
 * `offset` konumundaki (satır içi) nitelenmiş adı bulur. `lineFrom` satırın
 * belgedeki başlangıcıdır; dönen konumlar belgeye göredir.
 */
export function tableReferenceAt(
  line: string,
  offset: number,
  lineFrom = 0,
): TableReference | null {
  for (const match of line.matchAll(CHAIN)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;

    if (offset < start || offset > end) continue;

    // Tıklanan parçaya kadar olan kısım alınır: `orders.id` içinde `orders`a
    // tıklanırsa tablo `orders`, `id`ye tıklanırsa şema `orders`, ad `id` olur.
    const all = [...match[0].matchAll(SINGLE_PART)].map((part) => ({
      text: unquote(part[0]),
      end: start + (part.index ?? 0) + part[0].length,
    }));
    const clicked = all.findIndex((part) => offset <= part.end);
    const parts = all.slice(0, (clicked === -1 ? all.length - 1 : clicked) + 1);
    if (parts.length === 0) return null;

    return {
      from: lineFrom + start,
      to: lineFrom + parts[parts.length - 1].end,
      schema: parts.length >= 2 ? parts[parts.length - 2].text : null,
      name: parts[parts.length - 1].text,
    };
  }

  return null;
}

const ALIAS_KEYWORDS = new Set(['FROM', 'JOIN', 'UPDATE', 'INTO']);

/**
 * Sorgudaki `FROM tablo [AS] takma` / `JOIN tablo [AS] takma` tanımından
 * takma adın gösterdiği tabloyu bulur.
 */
export function aliasTarget(
  sql: string,
  alias: string,
): { schema: string | null; name: string } | null {
  const pattern = new RegExp(
    String.raw`\b(FROM|JOIN|UPDATE|INTO)\s+(${PART}(?:\.${PART})*)\s+(?:AS\s+)?(${PART})`,
    'giu',
  );

  for (const match of sql.matchAll(pattern)) {
    if (!ALIAS_KEYWORDS.has(match[1].toUpperCase())) continue;
    if (unquote(match[3]).toLowerCase() !== alias.toLowerCase()) continue;

    const parts = [...match[2].matchAll(SINGLE_PART)].map((part) => unquote(part[0]));
    return {
      schema: parts.length >= 2 ? parts[parts.length - 2] : null,
      name: parts[parts.length - 1],
    };
  }

  return null;
}

/** Önce birebir, sonra büyük/küçük harf duyarsız eşleşme. */
function findName<T>(items: T[], name: string, nameOf: (item: T) => string): T | undefined {
  return (
    items.find((item) => nameOf(item) === name) ??
    items.find((item) => nameOf(item).toLowerCase() === name.toLowerCase())
  );
}

export interface ResolveContext {
  /** Bağlantının şemaları. */
  loadSchemas: () => Promise<string[]>;
  loadTables: (schema: string) => Promise<DatabaseTable[]>;
  /** Şema yazılmamışsa sırayla denenecek şemalar (sekme ve bağlantı varsayılanı). */
  defaultSchemas: Array<string | null | undefined>;
  /** Otomatik tamamlama verisi: şema → tablo → kolonlar. */
  knownTables?: Record<string, Record<string, unknown>>;
}

export interface ResolvedTable {
  schema: string;
  table: string;
  type: 'table' | 'view';
}

/**
 * Editördeki adı gezgindeki bir tabloya çözer. Bulunamazsa null döner.
 */
export async function resolveTableReference(
  reference: Pick<TableReference, 'schema' | 'name' | 'alias'>,
  context: ResolveContext,
): Promise<ResolvedTable | null> {
  // SQL'de takma ad aynı adlı tablonun önüne geçer.
  if (reference.alias) {
    const target = await resolveName(reference.alias, context);
    if (target) return target;
  }

  return resolveName(reference, context);
}

async function resolveName(
  reference: { schema: string | null; name: string },
  context: ResolveContext,
): Promise<ResolvedTable | null> {
  const schemas = await context.loadSchemas();

  let candidates: string[];

  if (reference.schema) {
    const schema = findName(schemas, reference.schema, (item) => item);
    candidates = schema ? [schema] : [];
  } else {
    const lower = reference.name.toLowerCase();
    const fromCompletion = Object.entries(context.knownTables ?? {})
      .filter(([, tables]) => Object.keys(tables).some((table) => table.toLowerCase() === lower))
      .map(([schema]) => schema);

    candidates = [...context.defaultSchemas, ...fromCompletion]
      .filter((schema): schema is string => Boolean(schema))
      .map((schema) => findName(schemas, schema, (item) => item) ?? schema);
  }

  for (const schema of [...new Set(candidates)]) {
    let tables: DatabaseTable[];

    try {
      tables = await context.loadTables(schema);
    } catch {
      continue;
    }

    const table = findName(tables, reference.name, (item) => item.name);
    if (table) return { schema, table: table.name, type: table.type };
  }

  return null;
}
