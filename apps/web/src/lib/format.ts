/** Node Buffer serialized to JSON by the service: `{ type: 'Buffer', data: [...] }`. */
export function isSerializedBuffer(value: unknown): value is { type: 'Buffer'; data: number[] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'Buffer' &&
    Array.isArray((value as { data?: unknown }).data)
  );
}

/**
 * Converts a cell value to the text shown in the table.
 */
export function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) {
    return 'NULL';
  }

  if (value instanceof Date) {
    return value.toLocaleString();
  }

  if (isSerializedBuffer(value)) {
    // Binary data (a JSON-serialized Buffer) is shown as hex.
    return `0x${value.data.map((byte) => byte.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  }

  if (typeof value === 'object') {
    return JSON.stringify(value);
  }

  return String(value);
}

export function formatRelativeTime(iso: string, now = Date.now()): string {
  // SQLite CURRENT_TIMESTAMP returns "YYYY-MM-DD HH:MM:SS" (UTC, without Z).
  const normalized = /Z$|[+-]\d\d:?\d\d$/.test(iso)
    ? iso
    : `${iso.replace(' ', 'T')}Z`;

  const time = new Date(normalized).getTime();

  if (Number.isNaN(time)) {
    return iso;
  }

  const seconds = Math.round((now - time) / 1000);

  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;

  return new Date(time).toLocaleString();
}
