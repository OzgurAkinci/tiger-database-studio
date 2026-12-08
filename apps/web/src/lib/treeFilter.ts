/** Lower case that also folds the Turkish dotted/dotless I, so "musteri" finds "MÜŞTERİ" and "MUSTERI". */
function fold(text: string): string {
  return text.replace(/[İIı]/g, 'i').toLowerCase();
}

/**
 * Name test for the explorer filter, or null when the query is empty. Matching
 * ignores case; `*` and `%` match any characters and `?` / `_` one character
 * (as in other database tools), otherwise the query is found anywhere in the name.
 */
export function nameMatcher(query: string): ((name: string) => boolean) | null {
  const trimmed = fold(query.trim());
  if (!trimmed) return null;

  if (!/[*%?_]/.test(trimmed)) return (name) => fold(name).includes(trimmed);

  const pattern = trimmed
    .split('')
    .map((character) =>
      character === '*' || character === '%'
        ? '.*'
        : character === '?' || character === '_'
          ? '.'
          : character.replace(/[.+^${}()|[\]\\]/g, '\\$&'),
    )
    .join('');
  // Without a leading or trailing wildcard the mask still matches inside the name.
  const regex = new RegExp(pattern);
  return (name) => regex.test(fold(name));
}
