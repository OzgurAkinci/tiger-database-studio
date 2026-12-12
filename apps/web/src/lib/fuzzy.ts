/**
 * Fuzzy matching for Quick Open: exact, prefix, substring and subsequence
 * matches, with bonuses for word starts (`ol` → order_lines, `oL` → orderLines).
 */

export interface FuzzyMatch {
  score: number;
  /** Matched character indexes in the text (for highlighting). */
  positions: number[];
}

const SEPARATORS = new Set(['_', '.', '-', ' ', '/', '$', '#', ':', '\\']);

/** Whether a word starts at `index` (start, after a separator, camelCase or a digit run). */
function isBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const previous = text[index - 1];
  const current = text[index];
  if (SEPARATORS.has(previous)) return !SEPARATORS.has(current);
  const previousLower = previous.toLowerCase() === previous && previous.toUpperCase() !== previous;
  const currentUpper = current.toUpperCase() === current && current.toLowerCase() !== current;
  if (previousLower && currentUpper) return true;
  const previousDigit = previous >= '0' && previous <= '9';
  const currentDigit = current >= '0' && current <= '9';
  return previousDigit !== currentDigit;
}

const range = (start: number, length: number) => Array.from({ length }, (_, index) => start + index);

/** Leftmost subsequence positions, preferring word starts when `boundaries` is set. */
function subsequence(query: string, lower: string, text: string, boundaries: boolean): number[] | null {
  const positions: number[] = [];
  let from = 0;
  for (let q = 0; q < query.length; q++) {
    const char = query[q];
    let found = -1;
    if (boundaries) {
      // Continue a run when possible, otherwise jump to the next word start.
      if (positions.length && lower[from] === char) found = from;
      else {
        for (let index = from; index < lower.length; index++) {
          if (lower[index] === char && isBoundary(text, index)) {
            found = index;
            break;
          }
        }
      }
    }
    if (found === -1) found = lower.indexOf(char, from);
    if (found === -1) return null;
    positions.push(found);
    from = found + 1;
  }
  return positions;
}

function subsequenceScore(positions: number[], text: string): number {
  let score = 100;
  for (let index = 0; index < positions.length; index++) {
    const position = positions[index];
    if (isBoundary(text, position)) score += 18;
    if (index > 0) {
      const gap = position - positions[index - 1] - 1;
      score += gap === 0 ? 8 : -Math.min(gap, 10);
    }
  }
  return score - Math.min(positions[0], 20) - (text.length - positions.length) * 0.2;
}

/** Scores `text` against `query` (case-insensitive); null when it does not match. */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  if (!query) return { score: 0, positions: [] };
  const q = query.toLowerCase();
  const lower = text.toLowerCase();
  if (q.length > lower.length) return null;

  if (lower === q) return { score: 1000, positions: range(0, q.length) };
  if (lower.startsWith(q)) {
    return { score: 800 + (q.length / lower.length) * 100, positions: range(0, q.length) };
  }

  const at = lower.indexOf(q);
  if (at > 0) {
    // Prefer a later occurrence at a word start ("cust" in order_customer).
    let start = at;
    for (let index = at; index !== -1; index = lower.indexOf(q, index + 1)) {
      if (isBoundary(text, index)) {
        start = index;
        break;
      }
    }
    // A match inside a word ("ol" in "collection") ranks below word-start acronyms.
    const bonus = isBoundary(text, start) ? 600 : 300;
    return { score: bonus + (q.length / lower.length) * 100 - Math.min(start, 30), positions: range(start, q.length) };
  }

  const candidates = [subsequence(q, lower, text, true), subsequence(q, lower, text, false)].filter(
    (positions): positions is number[] => positions !== null,
  );
  if (candidates.length === 0) return null;
  let best: FuzzyMatch | null = null;
  for (const positions of candidates) {
    const score = subsequenceScore(positions, text);
    if (!best || score > best.score) best = { score, positions };
  }
  const positions = best!.positions;
  // A subsequence must start a word ("ol" is not "tOtaL").
  if (!isBoundary(text, positions[0])) return null;
  // Every letter on a word start or continuing a run: an acronym ("ol" → Order_Lines).
  const strong = positions.every(
    (position, index) => isBoundary(text, position) || (index > 0 && positions[index - 1] === position - 1),
  );
  if (strong) return { score: 500 + best!.score * 0.25, positions };
  // Scattered single letters are noise: at least half of the query must hit word starts or runs.
  const hits = positions.filter(
    (position, index) => isBoundary(text, position) || (index > 0 && positions[index - 1] === position - 1),
  ).length;
  return q.length > 2 && hits < q.length / 2 ? null : best;
}

/** Splits text into plain and highlighted parts for the given positions. */
export function highlightParts(text: string, positions: number[]): Array<{ text: string; match: boolean }> {
  if (positions.length === 0) return [{ text, match: false }];
  const marked = new Set(positions);
  const parts: Array<{ text: string; match: boolean }> = [];
  for (let index = 0; index < text.length; index++) {
    const match = marked.has(index);
    const last = parts.at(-1);
    if (last && last.match === match) last.text += text[index];
    else parts.push({ text: text[index], match });
  }
  return parts;
}
