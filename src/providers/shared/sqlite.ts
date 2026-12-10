/**
 * Escape a string value for safe single-quoted SQLite literals.
 */
export function sqlEscape(value: string): string {
  return String(value ?? "").replace(/\0/g, "").replace(/'/g, "''");
}

/**
 * Parse the trailing integer emitted by `SELECT changes();` in sqlite3 output.
 */
export function parseSqliteChanges(output: string): number {
  const lines = output.trim().split(/\r?\n/).filter(Boolean);
  const last = lines[lines.length - 1] ?? "";
  const n = parseInt(last.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
