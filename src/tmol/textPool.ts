/**
 * Structure text pool.
 *
 * A revision tree keeps the full text of every structure it can display, and
 * the same coordinates keep coming back: a repack that changes nothing, a
 * re-run of the same job, an undo that returns to an earlier revision. Strings
 * are immutable, so one canonical instance per distinct text is enough — every
 * revision that holds the same structure then points at the same memory
 * instead of its own copy.
 *
 * The pool is keyed by content, never by a digest: a structure is only shared
 * when its bytes are equal, so a digest that disagrees with its text can never
 * make two different structures look like one.
 */

/** Distinct texts kept; the least recently used one is dropped first. */
export const TMOL_TEXT_POOL_LIMIT = 32;

const pool = new Map<string, string>();
let hits = 0;
let misses = 0;

function refresh(text: string): void {
  // Map keeps insertion order, so re-inserting marks the text as recent.
  pool.delete(text);
  pool.set(text, text);
}

/** The canonical instance of `text`; equal texts always return the same one. */
export function internStructureText(text: string): string {
  const existing = pool.get(text);
  if (existing !== undefined) {
    hits += 1;
    refresh(existing);
    return existing;
  }
  misses += 1;
  pool.set(text, text);
  while (pool.size > TMOL_TEXT_POOL_LIMIT) {
    const oldest = pool.keys().next();
    if (oldest.done) break;
    pool.delete(oldest.value);
  }
  return text;
}

export interface TextPoolStats {
  /** Distinct texts currently held. */
  entries: number;
  /** Intern requests that reused a text already in the pool. */
  hits: number;
  /** Intern requests that added a text. */
  misses: number;
  /** Characters held, counted once per distinct text. */
  characters: number;
}

export function textPoolStats(): TextPoolStats {
  let characters = 0;
  for (const text of pool.values()) characters += text.length;
  return { entries: pool.size, hits, misses, characters };
}

/** Test helper: forgets every text and the counters. */
export function resetTextPool(): void {
  pool.clear();
  hits = 0;
  misses = 0;
}
