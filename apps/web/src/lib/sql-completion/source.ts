import type {
  Completion,
  CompletionContext,
  CompletionResult,
  CompletionSource,
} from '@codemirror/autocomplete';
import type { DatabaseColumn, DatabaseTable, DatabaseType } from '@tukaka/contracts';

import { analyzeSql, sameName, type NamePart, type SqlCompletionContext, type TableSource } from './analyzer.ts';
import { formatIdentifier, identifierRules, quoteIdentifier, type IdentifierRules } from './identifiers.ts';
import type { MetadataCache } from './metadata.ts';
import { tokenizerOptions } from './tokenizer.ts';

export interface SqlCompletionEnv {
  databaseType: DatabaseType | null;
  metadata: MetadataCache | null;
  /** Nitelenmemiş tablo adlarının sırayla arandığı şemalar. */
  defaultSchemas: Array<string | null | undefined>;
  /** Bağlantı açılırken alınan şema → tablo özeti (varsa; hızlı ipucu). */
  knownTables?: Record<string, Record<string, unknown>> | null;
}

/** Veritabanının kendi varsayılan şemaları (profilde belirtilmese de). */
const BUILT_IN_DEFAULTS: Partial<Record<DatabaseType, string>> = {
  postgresql: 'public',
  mssql: 'dbo',
  sqlite: 'main',
  clickhouse: 'default',
};

const BOOST = { column: 4, alias: 3, table: 3, otherTable: 1, schema: 0 } as const;

const WORD = /^[\p{L}\p{N}_$#@]*$/u;

const escapeRegExp = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

/** Önce birebir, sonra (tırnaksız yazıldıysa) harf duyarsız eşleşme. */
function findByName<T>(items: T[], part: NamePart, nameOf: (item: T) => string): T | undefined {
  return (
    items.find((item) => nameOf(item) === part.text) ??
    (part.quoted ? undefined : items.find((item) => nameOf(item).toLowerCase() === part.text.toLowerCase()))
  );
}

const safely = async <T>(load: () => Promise<T>, fallback: T): Promise<T> => {
  try {
    return await load();
  } catch {
    return fallback;
  }
};

interface ResolvedTable {
  schema: string;
  table: DatabaseTable;
}

class Resolver {
  readonly env: SqlCompletionEnv;
  readonly cache: MetadataCache;

  constructor(env: SqlCompletionEnv, cache: MetadataCache) {
    this.env = env;
    this.cache = cache;
  }

  schemas(): Promise<string[]> {
    return safely(() => this.cache.schemas(), []);
  }

  tables(schema: string): Promise<DatabaseTable[]> {
    return safely(() => this.cache.tables(schema), []);
  }

  columns(schema: string, table: string): Promise<DatabaseColumn[]> {
    return safely(() => this.cache.columns(schema, table), []);
  }

  /** Yazılan şema adını gerçek şema adına çevirir. */
  async schema(part: NamePart): Promise<string | null> {
    return findByName(await this.schemas(), part, (name) => name) ?? null;
  }

  /** Varsayılan şemalar (gerçekte var olanlar, sırayla). */
  async defaultSchemas(): Promise<string[]> {
    const schemas = await this.schemas();
    const builtIn = this.env.databaseType ? BUILT_IN_DEFAULTS[this.env.databaseType] : undefined;
    const resolved = [...this.env.defaultSchemas, builtIn]
      .filter((name): name is string => Boolean(name))
      .map((name) => findByName(schemas, { text: name, quoted: false }, (item) => item) ?? null)
      .filter((name): name is string => name !== null);
    return [...new Set(resolved)];
  }

  async table(schemaPart: NamePart | null, namePart: NamePart): Promise<ResolvedTable | null> {
    if (schemaPart) {
      const schema = (await this.schema(schemaPart)) ?? schemaPart.text;
      const table = findByName(await this.tables(schema), namePart, (item) => item.name);
      return table ? { schema, table } : null;
    }

    const candidates = await this.defaultSchemas();

    // Özette tabloyu içeren diğer şemalar da (ör. arama yoluna eklenmiş).
    for (const [schema, tables] of Object.entries(this.env.knownTables ?? {})) {
      if (findByName(Object.keys(tables), namePart, (name) => name)) candidates.push(schema);
    }

    for (const schema of [...new Set(candidates)]) {
      const table = findByName(await this.tables(schema), namePart, (item) => item.name);
      if (table) return { schema, table };
    }

    return null;
  }

  /** Kaynağın kolonları (CTE/türetilmiş tablo için bilinen adlar). */
  async sourceColumns(source: TableSource): Promise<Array<Pick<DatabaseColumn, 'name'> & Partial<DatabaseColumn>>> {
    if (source.kind !== 'table') return (source.columns ?? []).map((name) => ({ name }));

    const resolved = await this.table(source.schema, source.name);
    return resolved ? this.columns(resolved.schema, resolved.table.name) : [];
  }
}

// ---------------------------------------------------------------------------
// Öneri biçimi
// ---------------------------------------------------------------------------

interface OptionFactory {
  rules: IdentifierRules;
  quote: string | null;
}

/** Ad önerisi: etiket yazılanla eşleşsin diye tırnakla başlanmışsa tırnaklı. */
function nameOption(
  name: string,
  factory: OptionFactory,
  extra: Omit<Completion, 'label' | 'apply'>,
): Completion {
  if (factory.quote) {
    const rules = { ...factory.rules, open: factory.quote, close: factory.quote === '[' ? ']' : factory.quote };
    const quoted = quoteIdentifier(name, rules);
    return { label: quoted, apply: quoted, ...extra };
  }

  const formatted = formatIdentifier(name, factory.rules);
  return {
    label: name,
    ...(formatted !== name && { apply: formatted }),
    ...extra,
  };
}

function columnDetail(column: Partial<DatabaseColumn>): string | undefined {
  const flags = [column.isPrimaryKey && 'PK', column.isForeignKey && 'FK'].filter(Boolean);
  return [column.dataType, ...flags].filter(Boolean).join(' · ') || undefined;
}

const sourceLabel = (source: TableSource) =>
  source.alias?.text ?? [source.schema?.text, source.name.text].filter(Boolean).join('.');

async function columnOptions(
  resolver: Resolver,
  sources: TableSource[],
  factory: OptionFactory,
  boost: number,
): Promise<Completion[]> {
  const lists = await Promise.all(sources.map((source) => resolver.sourceColumns(source)));
  const multiple = sources.length > 1;

  return lists.flatMap((columns, index) =>
    columns.map((column) =>
      nameOption(column.name, factory, {
        type: 'property',
        detail: columnDetail(column),
        // Birden fazla tablo varsa kolonun hangi tablodan geldiği görünsün.
        ...(multiple && { info: sourceLabel(sources[index]) }),
        boost,
      }),
    ),
  );
}

async function tableOptions(
  resolver: Resolver,
  schema: string,
  factory: OptionFactory,
  boost: number,
  showSchema: boolean,
): Promise<Completion[]> {
  return (await resolver.tables(schema)).map((table) =>
    nameOption(table.name, factory, {
      type: table.type === 'view' ? 'interface' : 'class',
      detail: showSchema ? `${table.type} · ${schema}` : table.type,
      boost,
    }),
  );
}

async function schemaOptions(resolver: Resolver, factory: OptionFactory): Promise<Completion[]> {
  return (await resolver.schemas()).map((schema) =>
    nameOption(schema, factory, { type: 'namespace', detail: 'schema', boost: BOOST.schema }),
  );
}

/** Varsayılan şemaların tabloları; ilk şema öne çıkar. */
async function defaultTableOptions(resolver: Resolver, factory: OptionFactory, boost: number) {
  const schemas = await resolver.defaultSchemas();
  const lists = await Promise.all(
    schemas.map((schema, index) =>
      tableOptions(resolver, schema, factory, index === 0 ? boost : boost - 1, schemas.length > 1),
    ),
  );
  return lists.flat();
}

function cteOptions(context: SqlCompletionContext, factory: OptionFactory): Completion[] {
  return context.ctes.map((cte) =>
    nameOption(cte.name.text, factory, { type: 'class', detail: 'CTE', boost: BOOST.table }),
  );
}

async function buildOptions(context: SqlCompletionContext, resolver: Resolver, factory: OptionFactory) {
  const { qualifier, clause } = context;

  // `x.` / `şema.tablo.`
  if (qualifier.length > 0) {
    const last = qualifier[qualifier.length - 1];

    if (qualifier.length >= 2) {
      const schemaPart = qualifier[qualifier.length - 2];
      const resolved = await resolver.table(schemaPart, last);
      if (!resolved) return [];
      const source: TableSource = { kind: 'table', schema: schemaPart, name: last, alias: null, columns: null };
      return columnOptions(resolver, [source], factory, BOOST.column);
    }

    // Takma ad ya da tablo adı → kolonlar (FROM'da şema beklenirken değil).
    if (clause !== 'table') {
      const source =
        context.tables.find((table) => table.alias && sameName(table.alias, last)) ??
        context.tables.find((table) => !table.alias && sameName(table.name, last)) ??
        context.tables.find((table) => sameName(table.name, last));
      if (source) return columnOptions(resolver, [source], factory, BOOST.column);
    }

    // Şema → tabloları.
    const schema = await resolver.schema(last);
    if (schema) return tableOptions(resolver, schema, factory, BOOST.table, false);

    // FROM'da olmayan bir tablo adı: `SELECT customers.`
    const table = await resolver.table(null, last);
    if (table) {
      const source: TableSource = { kind: 'table', schema: { text: table.schema, quoted: true }, name: last, alias: null, columns: null };
      return columnOptions(resolver, [source], factory, BOOST.column);
    }

    return [];
  }

  switch (clause) {
    case 'table': {
      const [tables, schemas] = await Promise.all([
        defaultTableOptions(resolver, factory, BOOST.table),
        schemaOptions(resolver, factory),
      ]);
      return [...cteOptions(context, factory), ...tables, ...schemas];
    }

    case 'insert-columns':
      return context.insertTarget
        ? columnOptions(resolver, [context.insertTarget], factory, BOOST.column)
        : [];

    case 'column': {
      const aliases = context.tables.map((source) =>
        nameOption(source.alias?.text ?? source.name.text, factory, {
          type: 'variable',
          detail: source.alias ? source.name.text : source.kind === 'table' ? 'table' : source.kind,
          boost: BOOST.alias,
        }),
      );

      if (context.tables.length === 0) {
        // Henüz FROM yok: tablo ve şemalar (ör. `SELECT şema.tablo.kolon`).
        const [tables, schemas] = await Promise.all([
          defaultTableOptions(resolver, factory, BOOST.otherTable),
          schemaOptions(resolver, factory),
        ]);
        return [...tables, ...schemas];
      }

      return [...(await columnOptions(resolver, context.tables, factory, BOOST.column)), ...aliases];
    }

    default:
      return [];
  }
}

/**
 * Şema/tablo/kolon tamamlama kaynağı. Anahtar kelimeler lang-sql'in kendi
 * kaynağından gelir; bu kaynak yalnızca veritabanı nesnelerini önerir.
 */
export function sqlCompletionSource(getEnv: () => SqlCompletionEnv): CompletionSource {
  return async (completion: CompletionContext): Promise<CompletionResult | null> => {
    const env = getEnv();
    if (!env.metadata) return null;

    const context = analyzeSql(
      completion.state.doc.toString(),
      completion.pos,
      tokenizerOptions(env.databaseType),
    );
    if (!context || context.clause === 'alias') return null;

    // `x.` ve `INSERT INTO t (` hemen öneri açar; diğer yerlerde bir harf beklenir.
    const typed =
      context.prefix.length > 0 ||
      context.quote !== null ||
      context.qualifier.length > 0 ||
      context.clause === 'insert-columns';
    if (!typed && !completion.explicit) return null;
    if (context.clause === 'keyword' && context.qualifier.length === 0) return null;

    const factory: OptionFactory = { rules: identifierRules(env.databaseType), quote: context.quote };
    const options = await buildOptions(context, new Resolver(env, env.metadata), factory);

    if (completion.aborted || options.length === 0) return null;

    const close = context.quote === '[' ? ']' : context.quote;
    const validFor = context.quote
      ? new RegExp(`^${escapeRegExp(context.quote)}[^${escapeRegExp(close!)}]*$`)
      : WORD;

    return { from: context.from, options, validFor };
  };
}
