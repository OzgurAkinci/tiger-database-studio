/**
 * Quick Open (Ctrl+P): one index over database objects, columns, open tabs,
 * saved queries, connections and commands, searched with fuzzy matching.
 *
 * Query syntax:
 *   orders          fuzzy search everywhere
 *   ord cust        every word must match (the name, or its table/schema/connection)
 *   orders.cust     dotted scope: columns of tables matching "orders"
 *   sales.          everything directly inside "sales"
 *   @prod orders    only connections whose name matches "prod"
 *   #email          columns only
 *   >new query      commands only
 *
 * A search scoped to one connection (Find in Database) lists only its schemas
 * and objects; without text it lists the schemas, tables and views.
 */
import type {
  CompletionMetadata,
  DatabaseRoutine,
  DatabaseSchema,
  DatabaseSchemaObject,
  DatabaseTable,
  SavedQuery,
} from '@tiger-database-studio/contracts';

import { fuzzyMatch } from './fuzzy.ts';

export type QuickOpenKind =
  | 'tab'
  | 'table'
  | 'view'
  | 'column'
  | 'routine'
  | 'object'
  | 'schema'
  | 'connection'
  | 'saved'
  | 'command';

/** Kinds searched when the palette is scoped to one connection. */
const SCOPED_KINDS: ReadonlySet<QuickOpenKind> = new Set(['schema', 'table', 'view', 'column', 'routine', 'object']);

/** Filter chips of the palette (Tab cycles through them). */
export type QuickOpenFilter = 'all' | 'tables' | 'columns' | 'code' | 'queries' | 'commands';

export const QUICK_OPEN_FILTERS: Array<{ id: QuickOpenFilter; label: string; kinds: QuickOpenKind[] | null }> = [
  { id: 'all', label: 'All', kinds: null },
  { id: 'tables', label: 'Tables', kinds: ['table', 'view'] },
  { id: 'columns', label: 'Columns', kinds: ['column'] },
  { id: 'code', label: 'Routines & Objects', kinds: ['routine', 'object'] },
  { id: 'queries', label: 'Tabs & Queries', kinds: ['tab', 'saved'] },
  { id: 'commands', label: 'Commands', kinds: ['command'] },
];

export interface QuickOpenItem {
  /** Stable id (also used for the recent list). */
  key: string;
  kind: QuickOpenKind;
  name: string;
  /** Containers from the nearest outwards: a column has [table, schema]; a table has [schema]. */
  parents: string[];
  connectionId: string | null;
  connectionName: string | null;
  /** Table type, routine type, object type or tab kind. */
  subtype?: string;
  /** Table type is only a guess (known from the column list, not the explorer). */
  typeUnknown?: boolean;
  /** Extra searchable text (saved query SQL, command group). */
  extra?: string;
  shortcut?: string;
  disabled?: boolean;
  routine?: DatabaseRoutine;
  object?: DatabaseSchemaObject;
  saved?: SavedQuery;
  run?: () => void;
}

export interface QuickOpenConnection {
  id: string;
  name: string;
}

export interface QuickOpenTab {
  id: string;
  label: string;
  kind: string;
  connectionId: string | null;
  detail?: string;
}

export interface QuickOpenCommand {
  label: string;
  group: string;
  shortcut?: string;
  disabled?: boolean;
  run: () => void;
}

export interface QuickOpenSources {
  connections: QuickOpenConnection[];
  /** Autocompletion metadata (schema → table → columns) of connected databases. */
  completion: Record<string, CompletionMetadata>;
  schemas: Record<string, DatabaseSchema[]>;
  /** Explorer caches keyed by `connectionId::schema`. */
  tables: Record<string, DatabaseTable[]>;
  routines: Record<string, DatabaseRoutine[]>;
  objects: Record<string, DatabaseSchemaObject[]>;
  tabs: QuickOpenTab[];
  saved: SavedQuery[];
  commands: QuickOpenCommand[];
}

const splitKey = (key: string) => {
  const at = key.indexOf('::');
  return [key.slice(0, at), key.slice(at + 2)] as const;
};

/** Builds the search index; tables known to the explorer keep their real type. */
export function buildQuickOpenIndex(sources: QuickOpenSources): QuickOpenItem[] {
  const names = new Map(sources.connections.map((connection) => [connection.id, connection.name]));
  const items: QuickOpenItem[] = [];
  const tables = new Map<string, QuickOpenItem>();
  const schemas = new Set<string>();

  const addSchema = (connectionId: string, schema: string) => {
    const key = `schema:${connectionId}:${schema}`;
    if (schemas.has(key) || !names.has(connectionId)) return;
    schemas.add(key);
    items.push({
      key,
      kind: 'schema',
      name: schema,
      parents: [],
      connectionId,
      connectionName: names.get(connectionId) ?? null,
    });
  };

  const addTable = (connectionId: string, schema: string, table: string, type: 'table' | 'view' | null) => {
    const key = `table:${connectionId}:${schema}:${table}`;
    const existing = tables.get(key);
    if (existing) {
      if (type && existing.typeUnknown) {
        existing.kind = type;
        existing.subtype = type;
        existing.typeUnknown = false;
      }
      return;
    }
    const item: QuickOpenItem = {
      key,
      kind: type ?? 'table',
      name: table,
      parents: [schema],
      connectionId,
      connectionName: names.get(connectionId) ?? null,
      subtype: type ?? 'table',
      typeUnknown: type === null,
    };
    tables.set(key, item);
    items.push(item);
  };

  for (const connection of sources.connections) {
    items.push({
      key: `connection:${connection.id}`,
      kind: 'connection',
      name: connection.name,
      parents: [],
      connectionId: connection.id,
      connectionName: connection.name,
    });
    for (const schema of sources.schemas[connection.id] ?? []) addSchema(connection.id, schema.name);
  }

  for (const [key, list] of Object.entries(sources.tables)) {
    const [connectionId, schema] = splitKey(key);
    if (!names.has(connectionId)) continue;
    addSchema(connectionId, schema);
    for (const table of list) addTable(connectionId, schema, table.name, table.type);
  }

  for (const [connectionId, metadata] of Object.entries(sources.completion)) {
    if (!names.has(connectionId)) continue;
    for (const [schema, schemaTables] of Object.entries(metadata.schemas)) {
      addSchema(connectionId, schema);
      for (const [table, columns] of Object.entries(schemaTables)) {
        addTable(connectionId, schema, table, null);
        for (const column of columns) {
          items.push({
            key: `column:${connectionId}:${schema}:${table}:${column}`,
            kind: 'column',
            name: column,
            parents: [table, schema],
            connectionId,
            connectionName: names.get(connectionId) ?? null,
          });
        }
      }
    }
  }

  for (const [key, list] of Object.entries(sources.routines)) {
    const [connectionId, schema] = splitKey(key);
    if (!names.has(connectionId)) continue;
    for (const routine of list) {
      items.push({
        key: `routine:${connectionId}:${schema}:${routine.id}`,
        kind: 'routine',
        name: routine.name,
        parents: [schema],
        connectionId,
        connectionName: names.get(connectionId) ?? null,
        subtype: routine.type,
        routine,
      });
    }
  }

  for (const [key, list] of Object.entries(sources.objects)) {
    const [connectionId, schema] = splitKey(key);
    if (!names.has(connectionId)) continue;
    for (const object of list) {
      items.push({
        key: `object:${connectionId}:${schema}:${object.type}:${object.name}`,
        kind: 'object',
        name: object.name,
        parents: object.table ? [object.table, schema] : [schema],
        connectionId,
        connectionName: names.get(connectionId) ?? null,
        subtype: object.type,
        object,
      });
    }
  }

  for (const tab of sources.tabs) {
    items.push({
      key: `tab:${tab.id}`,
      kind: 'tab',
      name: tab.label,
      parents: [],
      connectionId: tab.connectionId,
      connectionName: tab.connectionId ? (names.get(tab.connectionId) ?? null) : null,
      subtype: tab.kind,
      extra: tab.detail,
    });
  }

  for (const saved of sources.saved) {
    items.push({
      key: `saved:${saved.id}`,
      kind: 'saved',
      name: saved.name,
      parents: [],
      connectionId: saved.connectionId,
      connectionName: saved.connectionId ? (names.get(saved.connectionId) ?? null) : null,
      extra: saved.sql.slice(0, 2000),
      saved,
    });
  }

  for (const command of sources.commands) {
    items.push({
      key: `command:${command.group}:${command.label}`,
      kind: 'command',
      name: command.label,
      parents: [],
      connectionId: null,
      connectionName: null,
      extra: command.group,
      shortcut: command.shortcut,
      disabled: command.disabled,
      run: command.run,
    });
  }

  return items;
}

export interface ParsedQuery {
  /** Words to match (a word with dots is a scoped path). */
  terms: string[];
  /** `@name` connection filter. */
  connection: string | null;
  /** Kind forced by a prefix (`#` columns, `>` commands). */
  only: QuickOpenKind[] | null;
}

export function parseQuickOpenQuery(raw: string): ParsedQuery {
  let text = raw.trim();
  let only: QuickOpenKind[] | null = null;
  if (text.startsWith('>')) {
    only = ['command'];
    text = text.slice(1);
  } else if (text.startsWith('#')) {
    only = ['column'];
    text = text.slice(1);
  }
  let connection: string | null = null;
  const terms: string[] = [];
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (word.startsWith('@') && only?.[0] !== 'command') connection = word.slice(1) || null;
    else terms.push(word);
  }
  return { terms, connection, only };
}

export interface QuickOpenResult {
  item: QuickOpenItem;
  score: number;
  /** Highlighted positions in `item.name`. */
  positions: number[];
  /** Highlighted positions per parent (same order as `item.parents`). */
  parentPositions: number[][];
}

const KIND_WEIGHT: Record<QuickOpenKind, number> = {
  tab: 40,
  table: 35,
  view: 32,
  saved: 25,
  routine: 22,
  schema: 18,
  connection: 18,
  object: 12,
  command: 10,
  column: 0,
};

/** Matches one dotted path ("orders.cust", "sales.") against an item's name and parents. */
function matchPath(term: string, item: QuickOpenItem): { score: number; positions: number[]; parentPositions: number[][] } | null {
  const parts = term.split('.');
  const last = parts.pop() ?? '';
  // "sales." lists everything directly inside "sales".
  const name = last ? fuzzyMatch(last, item.name) : { score: 0, positions: [] };
  if (!name) return null;
  const parentPositions: number[][] = item.parents.map(() => []);
  let score = name.score;
  let parentIndex = 0;
  // Parent parts are matched from the nearest container outwards, in order.
  for (const part of parts.reverse()) {
    if (!part) continue;
    let matched = false;
    while (parentIndex < item.parents.length) {
      const result = fuzzyMatch(part, item.parents[parentIndex]);
      parentIndex++;
      if (result) {
        parentPositions[parentIndex - 1] = result.positions;
        score += result.score * 0.5;
        matched = true;
        break;
      }
    }
    if (!matched) return null;
  }
  // Without a name part only direct children count ("sales." → tables, not columns).
  if (!last && parts.length > 0 && parentIndex > 1) return null;
  return { score, positions: name.positions, parentPositions };
}

/** Matches a plain word against the name, then the containers, the connection and extra text. */
function matchTerm(term: string, item: QuickOpenItem) {
  const name = fuzzyMatch(term, item.name);
  if (name) return { score: name.score, positions: name.positions, parentIndex: -1, parentPositions: [] as number[] };
  for (let index = 0; index < item.parents.length; index++) {
    const parent = fuzzyMatch(term, item.parents[index]);
    if (parent && parent.score >= 400) {
      return { score: parent.score * 0.35, positions: [], parentIndex: index, parentPositions: parent.positions };
    }
  }
  for (const text of [item.connectionName, item.subtype, item.extra]) {
    if (!text) continue;
    const lower = text.toLowerCase();
    if (lower.includes(term.toLowerCase())) return { score: 120, positions: [], parentIndex: -1, parentPositions: [] };
  }
  return null;
}

export interface SearchOptions {
  filter?: QuickOpenFilter;
  /** Keys of recently opened items, most recent first. */
  recent?: string[];
  activeConnectionId?: string | null;
  /** Only this connection's database objects. */
  scopeConnectionId?: string | null;
  limit?: number;
}

/** Ranked results; with an empty query: recent items, then open tabs. */
export function searchQuickOpen(items: QuickOpenItem[], raw: string, options: SearchOptions = {}): QuickOpenResult[] {
  const query = parseQuickOpenQuery(raw);
  const filterKinds = QUICK_OPEN_FILTERS.find((filter) => filter.id === (options.filter ?? 'all'))?.kinds ?? null;
  const kinds = query.only ?? filterKinds;
  const recentRank = new Map((options.recent ?? []).map((key, index) => [key, index]));
  const limit = options.limit ?? 80;

  const scope = options.scopeConnectionId ?? null;
  const allowed = (item: QuickOpenItem) => {
    if (scope && (item.connectionId !== scope || !SCOPED_KINDS.has(item.kind))) return false;
    if (kinds && !kinds.includes(item.kind)) return false;
    if (query.connection) {
      if (!item.connectionName || !fuzzyMatch(query.connection, item.connectionName)) return false;
    }
    return true;
  };

  if (query.terms.length === 0) {
    const byKey = new Map(items.map((item) => [item.key, item]));
    const seen = new Set<string>();
    const results: QuickOpenResult[] = [];
    const push = (item: QuickOpenItem | undefined) => {
      if (!item || seen.has(item.key) || !allowed(item)) return;
      seen.add(item.key);
      results.push({ item, score: 0, positions: [], parentPositions: [] });
    };
    for (const key of options.recent ?? []) push(byKey.get(key));
    for (const item of items) if (item.kind === 'tab') push(item);
    // Scoped without text: the database's outline (schemas, then tables and views).
    if (scope && !kinds) {
      for (const item of items) if (item.kind === 'schema') push(item);
      for (const item of items) if (item.kind === 'table' || item.kind === 'view') push(item);
    }
    // A chosen filter or connection without text lists its items.
    if (kinds || query.connection) for (const item of items) if (results.length < limit) push(item);
    return results.slice(0, limit);
  }

  const results: QuickOpenResult[] = [];
  for (const item of items) {
    if (!allowed(item)) continue;
    let score = 0;
    let positions: number[] = [];
    const parentPositions: number[][] = item.parents.map(() => []);
    let failed = false;
    let nameMatched = false;
    for (const term of query.terms) {
      if (term.includes('.')) {
        const path = matchPath(term, item);
        if (!path) {
          failed = true;
          break;
        }
        score += path.score;
        positions = positions.concat(path.positions);
        path.parentPositions.forEach((list, index) => (parentPositions[index] = parentPositions[index].concat(list)));
        nameMatched ||= path.positions.length > 0 || term.endsWith('.');
        continue;
      }
      const match = matchTerm(term, item);
      if (!match) {
        failed = true;
        break;
      }
      score += match.score;
      if (match.parentIndex >= 0) {
        parentPositions[match.parentIndex] = parentPositions[match.parentIndex].concat(match.parentPositions);
      } else if (match.positions.length) {
        positions = positions.concat(match.positions);
        nameMatched = true;
      }
    }
    // At least one word must hit the item itself, so "orders" does not list every column of orders.
    if (failed || !nameMatched) continue;
    // Outside ">" and the Commands filter, only commands matching on word starts are mixed in.
    if (item.kind === 'command' && !kinds && score < 500 * query.terms.length) continue;
    score += KIND_WEIGHT[item.kind];
    const recent = recentRank.get(item.key);
    if (recent !== undefined) score += Math.max(0, 120 - recent * 6);
    if (options.activeConnectionId && item.connectionId === options.activeConnectionId) score += 15;
    if (item.disabled) score -= 50;
    results.push({ item, score, positions: [...new Set(positions)].sort((a, b) => a - b), parentPositions });
  }

  results.sort((a, b) => b.score - a.score || a.item.name.length - b.item.name.length || a.item.name.localeCompare(b.item.name));
  return results.slice(0, limit);
}

const RECENT_KEY = 'tiger.quickOpen.recent';
const MAX_RECENT = 30;

/** Recently opened Quick Open items (keys), most recent first. */
export function readRecentKeys(): string[] {
  try {
    const value = JSON.parse(window.localStorage.getItem(RECENT_KEY) ?? '[]') as unknown;
    return Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : [];
  } catch {
    return [];
  }
}

export function rememberRecentKey(key: string): string[] {
  const next = [key, ...readRecentKeys().filter((item) => item !== key)].slice(0, MAX_RECENT);
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Ignore.
  }
  return next;
}
