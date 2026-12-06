/**
 * SQL snippets: typing a trigger in the editor and pressing Tab (or picking it
 * from the suggestion list) inserts the body. `${name}` fields in the body are
 * filled in order with Tab; `${}` is an empty field where the cursor stops.
 */

export interface Snippet {
  trigger: string;
  body: string;
  description: string;
}

export const DEFAULT_SNIPPETS: Snippet[] = [
  { trigger: 'sel', body: 'SELECT * FROM ${}', description: 'SELECT * FROM' },
  { trigger: 'selw', body: 'SELECT *\nFROM ${table}\nWHERE ${condition}', description: 'SELECT … WHERE' },
  { trigger: 'cnt', body: 'SELECT COUNT(*) FROM ${}', description: 'Row count' },
  {
    trigger: 'ins',
    body: 'INSERT INTO ${table} (${columns})\nVALUES (${values})',
    description: 'INSERT INTO … VALUES',
  },
  {
    trigger: 'upd',
    body: 'UPDATE ${table}\nSET ${column} = ${value}\nWHERE ${condition}',
    description: 'UPDATE … SET … WHERE',
  },
  { trigger: 'del', body: 'DELETE FROM ${table}\nWHERE ${condition}', description: 'DELETE … WHERE' },
  { trigger: 'jn', body: 'JOIN ${table} ON ${condition}', description: 'JOIN … ON' },
  { trigger: 'lj', body: 'LEFT JOIN ${table} ON ${condition}', description: 'LEFT JOIN … ON' },
  {
    trigger: 'gb',
    body: 'SELECT ${column}, COUNT(*)\nFROM ${table}\nGROUP BY ${column}\nORDER BY 2 DESC',
    description: 'Group and count',
  },
  {
    trigger: 'ct',
    body: 'CREATE TABLE ${name} (\n  id ${INTEGER} PRIMARY KEY,\n  ${}\n)',
    description: 'CREATE TABLE',
  },
];

export const SNIPPET_TRIGGER = /^[A-Za-z_][\w]{0,29}$/;
const MAX_SNIPPETS = 200;

export function normalizeSnippets(raw: unknown): Snippet[] {
  if (!Array.isArray(raw)) return DEFAULT_SNIPPETS;

  const seen = new Set<string>();
  const snippets: Snippet[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const { trigger, body, description } = item as Record<string, unknown>;
    if (typeof trigger !== 'string' || !SNIPPET_TRIGGER.test(trigger)) continue;
    if (typeof body !== 'string' || !body.trim()) continue;
    if (seen.has(trigger.toLowerCase())) continue;
    seen.add(trigger.toLowerCase());
    snippets.push({
      trigger,
      body: body.slice(0, 5000),
      description: typeof description === 'string' ? description.slice(0, 100) : '',
    });
    if (snippets.length >= MAX_SNIPPETS) break;
  }
  return snippets;
}

/** Snippet matching the trigger (case-insensitive). */
export function findSnippet(snippets: Snippet[], word: string): Snippet | undefined {
  const lower = word.toLowerCase();
  return snippets.find((snippet) => snippet.trigger.toLowerCase() === lower);
}

/** Removes field markers for previews: "${table}" → "table". */
export function snippetPreview(body: string): string {
  return body.replace(/\$\{(\d+:)?([^}]*)\}/g, '$2');
}
