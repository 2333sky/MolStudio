const NUMERIC_LITERAL = /^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/;
const FORMULA_PREFIX = /^[=+\-@\t\r\n]/;

/**
 * Escape a single CSV cell while neutralizing spreadsheet formula injection
 * (`=`, `+`, `-`, `@`, tab, CR, LF — including after leading whitespace) on
 * non-numeric strings. Pure numeric values (including negative scientific
 * measurements like `-3.45`) are preserved as-is.
 */
export function safeCsvCell(value: string | number | undefined | null): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'number') return String(value);
  let text = String(value);
  const trimmed = text.trim();
  const trimmedStart = text.trimStart();
  if (
    !NUMERIC_LITERAL.test(trimmed) &&
    (FORMULA_PREFIX.test(text) || FORMULA_PREFIX.test(trimmedStart))
  ) {
    text = `'${text}`;
  }
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
