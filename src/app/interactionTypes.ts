/**
 * Which interaction types are currently drawn in the 3D scene, per source.
 *
 * The native focus representation (Mol*'s own `Representation.FocusLoci`
 * behavior) and our interactions overlay both draw contacts without going
 * through the domain state, so the legend cannot read them from the store.
 * Each source publishes its types here and the legend renders the union.
 */
import { useSyncExternalStore } from 'react';
import { INTERACTION_TYPE_ORDER } from './interactionColors';

export type InteractionSource = 'focus' | 'overlay';

const bySource = new Map<InteractionSource, readonly string[]>();
const listeners = new Set<() => void>();
let snapshot: readonly string[] = Object.freeze([]);

function rebuild(): void {
  const present = new Set<string>();
  for (const types of bySource.values()) for (const type of types) present.add(type);
  snapshot = Object.freeze(INTERACTION_TYPE_ORDER.filter((type) => present.has(type)));
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** Publish the types `source` currently draws; a no-op when nothing changed. */
export function setInteractionTypes(source: InteractionSource, types: Iterable<string>): void {
  const next = Object.freeze([...new Set(types)]);
  const previous = bySource.get(source);
  if (previous && previous.length === next.length && previous.every((type, i) => type === next[i])) {
    return;
  }
  bySource.set(source, next);
  rebuild();
  notify();
}

export function clearInteractionTypes(source: InteractionSource): void {
  if (!bySource.delete(source)) return;
  rebuild();
  notify();
}

/** Test helper: drops every published source. */
export function resetInteractionTypes(): void {
  if (bySource.size === 0) return;
  bySource.clear();
  rebuild();
  notify();
}

export function getInteractionTypes(): readonly string[] {
  return snapshot;
}

export function subscribeInteractionTypes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useInteractionTypes(): readonly string[] {
  return useSyncExternalStore(subscribeInteractionTypes, getInteractionTypes, getInteractionTypes);
}
