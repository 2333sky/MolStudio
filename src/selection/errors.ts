/** Shared selection error type; parse errors subclass this. */
export class SelectionError extends Error {
  readonly clauseIndex?: number;
  readonly field?: string;
  constructor(message: string, details?: { clauseIndex?: number; field?: string }) {
    super(message);
    this.name = 'SelectionError';
    this.clauseIndex = details?.clauseIndex;
    this.field = details?.field;
  }
}
