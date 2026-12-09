import type { CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete';

import { mongoContext, mongoItems, type MongoCompletionKind } from '../mongoCompletion';
import type { SqlCompletionEnv } from './source';

const TYPES: Record<MongoCompletionKind, string> = {
  collection: 'class',
  method: 'method',
  field: 'property',
  operator: 'keyword',
  helper: 'function',
  keyword: 'keyword',
};

/** Only the current command matters; long scripts are cut to keep scanning cheap. */
const WINDOW = 20_000;

/**
 * mongosh completion: collections from the default database (or getSiblingDB),
 * fields inferred from the collection's sample documents.
 */
export function mongoCompletionSource(getEnv: () => SqlCompletionEnv): CompletionSource {
  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    const start = Math.max(0, context.pos - WINDOW);
    const text = context.state.sliceDoc(start, context.pos);
    const found = mongoContext(text);
    if (!found) return null;
    // Without a typed character only explicit requests (Ctrl+Space) or member access open the list.
    if (found.from === text.length && !context.explicit && !/[.$"']$/.test(text)) return null;

    const env = getEnv();
    const database =
      ('database' in found && found.database) ||
      ('target' in found && found.target?.database) ||
      env.defaultSchemas.find((schema): schema is string => Boolean(schema)) ||
      null;
    const target = 'target' in found ? found.target : null;

    let collections: string[] = [];
    let fields: string[] = [];
    if (env.metadata && database) {
      try {
        if (found.kind === 'db') collections = (await env.metadata.tables(database)).map((table) => table.name);
        if (target && (found.kind === 'key' || found.kind === 'fieldPath')) {
          fields = (await env.metadata.columns(database, target.collection)).map((column) => column.name);
        }
      } catch {
        // Metadata is a hint; methods and operators are still offered.
      }
    }

    const items = mongoItems(found, { collections, fields });
    if (items.length === 0) return null;
    return {
      from: start + found.from,
      options: items.map((item) => ({
        label: item.label,
        type: TYPES[item.kind],
        ...(item.apply !== undefined && { apply: item.apply }),
        ...(item.kind === 'field' && { boost: 2 }),
      })),
      validFor: /^[\w$.]*$/,
    };
  };
}
