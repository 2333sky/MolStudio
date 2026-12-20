/**
 * Left-rail extension contract (docs/rail-extensions.md).
 *
 * An external tool contributes exactly one rail button and, optionally, one
 * panel. The registry is plain module state with no import-time side effects:
 * importing this file registers nothing, and a tool only appears once it calls
 * `registerRailExtension()` explicitly (typically from its own module, which
 * `main.tsx` or `toolCatalog.ts` imports once).
 *
 * Scope is deliberately small — this is a contract, not a plugin system: no
 * remote loading, no sandboxing, no discovery. A tool is ordinary TypeScript
 * that ships in this bundle, or in a chunk it lazy-loads through
 * `lazyRailPanel()`.
 */
import {
  Component,
  Suspense,
  createElement,
  lazy,
  useSyncExternalStore,
  type ComponentType,
  type LazyExoticComponent,
  type ReactNode,
} from 'react';
import type { LucideIcon } from 'lucide-react';

/** Groups the rail draws today, in the order it draws them. */
export const RAIL_GROUP_ORDER = ['select', 'analyze', 'view', 'recipe', 'extend'] as const;

export type BuiltinRailGroup = (typeof RAIL_GROUP_ORDER)[number];

/** A built-in group, or any custom group id (`string & {}` keeps the hints). */
export type RailGroupId = BuiltinRailGroup | (string & {});

/** Order used when an extension does not declare one. */
export const DEFAULT_RAIL_ORDER = 100;

export interface RailPanelProps {
  readonly extension: RailExtension;
  /** Closes the pinned panel; the host wires it to `studioApi.openToolPanel(null)`. */
  readonly onClose: () => void;
}

export type RailPanelComponent = ComponentType<RailPanelProps>;

/** `() => import('./HeavyPanel')` — the chunk is only fetched on first render. */
export type RailPanelLoader = () => Promise<{ default: RailPanelComponent }>;

/** A panel component, or one created by `lazyRailPanel()` / `React.lazy()`. */
export type RailPanel = RailPanelComponent | LazyExoticComponent<RailPanelComponent>;

export interface RailExtension {
  /** Unique, stable, kebab-case; also used as the rail's `data-rail-tool`. */
  readonly id: string;
  readonly label: string;
  /** One short line shown in the rail tooltip. */
  readonly hint: string;
  readonly icon: LucideIcon;
  readonly group: RailGroupId;
  /**
   * Ascending inside a group; defaults to {@link DEFAULT_RAIL_ORDER}. Ties keep
   * registration order, so built-ins registered in rail order stay in rail order.
   */
  readonly order?: number;
  /** Panel opened by the rail button; omit for a command-only tool. */
  readonly panel?: RailPanel;
  /** PyMOL-style command line run when the entry is activated without a panel. */
  readonly command?: string;
  /** Extra search terms for the command palette and the More panel. */
  readonly keywords?: readonly string[];
  /** Short marker drawn next to the button, e.g. `EXT` or `BETA`. */
  readonly badge?: string;
}

export interface RailExtensionGroup {
  readonly id: RailGroupId;
  readonly extensions: readonly RailExtension[];
}

interface Entry {
  readonly extension: RailExtension;
  readonly seq: number;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let nextSeq = 0;
let snapshot: readonly RailExtension[] = Object.freeze([]);
let groupSnapshot: readonly RailExtensionGroup[] = Object.freeze([]);

function groupRank(group: RailGroupId): number {
  const index = (RAIL_GROUP_ORDER as readonly string[]).indexOf(group);
  return index === -1 ? RAIL_GROUP_ORDER.length : index;
}

function compareEntries(a: Entry, b: Entry): number {
  const rankA = groupRank(a.extension.group);
  const rankB = groupRank(b.extension.group);
  if (rankA !== rankB) return rankA - rankB;
  // Custom groups follow the built-in ones alphabetically, so the rail layout
  // never depends on which tool happened to register first.
  if (rankA === RAIL_GROUP_ORDER.length && a.extension.group !== b.extension.group) {
    return a.extension.group < b.extension.group ? -1 : 1;
  }
  const order =
    (a.extension.order ?? DEFAULT_RAIL_ORDER) - (b.extension.order ?? DEFAULT_RAIL_ORDER);
  if (order !== 0) return order;
  return a.seq - b.seq;
}

/** Rebuilds both cached snapshots; sorting groups the entries contiguously. */
function rebuild(): void {
  const sorted = [...entries.values()].sort(compareEntries).map((entry) => entry.extension);
  const groups: Array<{ id: RailGroupId; extensions: RailExtension[] }> = [];
  for (const extension of sorted) {
    const last = groups[groups.length - 1];
    if (last && last.id === extension.group) last.extensions.push(extension);
    else groups.push({ id: extension.group, extensions: [extension] });
  }
  snapshot = Object.freeze(sorted);
  groupSnapshot = Object.freeze(
    groups.map((group) => ({
      id: group.id,
      extensions: Object.freeze(group.extensions),
    })),
  );
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

const noop = () => {};

/**
 * Registers one rail extension and returns a disposer. The first registration
 * of an id wins: a duplicate is reported and ignored instead of throwing, so a
 * misbehaving tool cannot take the workbench down at import time. Call
 * `unregisterRailExtension(id)` first when a replacement is intended.
 */
export function registerRailExtension(extension: RailExtension): () => void {
  const id = typeof extension?.id === 'string' ? extension.id.trim() : '';
  if (!id) {
    console.warn('[MolStudio rail] ignored an extension without an id');
    return noop;
  }
  if (entries.has(id)) {
    console.warn(
      `[MolStudio rail] duplicate extension id "${id}" ignored; the first registration wins`,
    );
    return noop;
  }
  entries.set(id, { extension, seq: nextSeq++ });
  rebuild();
  notify();

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    // Only remove our own registration: a rejected duplicate's disposer must
    // never unregister the extension that won.
    if (entries.get(id)?.extension !== extension) return;
    entries.delete(id);
    rebuild();
    notify();
  };
}

/** Removes an extension by id; returns whether anything was removed. */
export function unregisterRailExtension(id: string): boolean {
  if (!entries.delete(id)) return false;
  rebuild();
  notify();
  return true;
}

/** Test/HMR helper: drops every registration. */
export function resetRailExtensions(): void {
  if (entries.size === 0) return;
  entries.clear();
  rebuild();
  notify();
}

export function hasRailExtension(id: string): boolean {
  return entries.has(id);
}

export function getRailExtension(id: string): RailExtension | undefined {
  return entries.get(id)?.extension;
}

/**
 * Stable, frozen snapshot: the same array reference is returned until the
 * registry changes, so it is safe as a `useSyncExternalStore` snapshot and as
 * a `useMemo` dependency. Treat it as read-only and copy before sorting.
 */
export function getRailExtensions(): readonly RailExtension[] {
  return snapshot;
}

/** The same extensions, grouped contiguously in rail order. */
export function getRailExtensionGroups(): readonly RailExtensionGroup[] {
  return groupSnapshot;
}

export function subscribeRailExtensions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Re-renders the caller whenever a tool registers or unregisters. */
export function useRailExtensions(): readonly RailExtension[] {
  return useSyncExternalStore(subscribeRailExtensions, getRailExtensions, getRailExtensions);
}

/** Same, already grouped for the rail. */
export function useRailExtensionGroups(): readonly RailExtensionGroup[] {
  return useSyncExternalStore(
    subscribeRailExtensions,
    getRailExtensionGroups,
    getRailExtensionGroups,
  );
}

/**
 * Wraps a dynamic import so a heavy algorithm UI is code-split. `React.lazy`
 * does not call the loader until the panel is first rendered.
 */
export function lazyRailPanel(loader: RailPanelLoader): LazyExoticComponent<RailPanelComponent> {
  return lazy(loader);
}

/** The renderable panel of an extension, or `null` for a command-only tool. */
export function resolveRailPanel(extension: RailExtension): RailPanelComponent | null {
  return (extension.panel as RailPanelComponent | undefined) ?? null;
}

interface BoundaryProps {
  readonly extensionId: string;
  readonly label: string;
  readonly children?: ReactNode;
}

interface BoundaryState {
  readonly error: Error | null;
}

/** Keeps one broken third-party panel from unmounting the workbench. */
class PanelErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown): void {
    console.error(`[MolStudio rail] extension panel "${this.props.extensionId}" failed`, error);
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children ?? null;
    return createElement(
      'div',
      { role: 'alert', 'data-rail-extension-error': this.props.extensionId },
      createElement('p', null, `${this.props.label} could not be opened.`),
      createElement('p', null, this.state.error.message),
    );
  }
}

export interface RailExtensionPanelProps {
  readonly extension: RailExtension;
  readonly onClose: () => void;
  /** Shown while a lazy panel chunk is loading. */
  readonly fallback?: ReactNode;
}

/**
 * Renders an extension panel behind a Suspense boundary and an error boundary.
 * Returns `null` for a command-only extension.
 */
export function RailExtensionPanel({ extension, onClose, fallback }: RailExtensionPanelProps) {
  const Panel = resolveRailPanel(extension);
  if (!Panel) return null;
  return createElement(
    PanelErrorBoundary,
    { key: extension.id, extensionId: extension.id, label: extension.label },
    createElement(
      Suspense,
      {
        fallback:
          fallback ??
          createElement('p', { role: 'status' }, `Loading ${extension.label}…`),
      },
      createElement(Panel, { extension, onClose }),
    ),
  );
}
