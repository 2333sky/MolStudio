import type { AtomSelection } from '../domain/atoms';
import type { DomainObject, DomainState } from '../domain/state';
import type { CommandSource, Compatibility, DrawerTab } from '../domain/types';

export interface ParsedStructureParams {
  objectId: string;
  name: string;
  format: 'pdb' | 'mmcif' | 'unknown';
  sourceText: string;
  sourceUrl?: string;
  sourceHash?: string;
  revision?: number;
}

export interface CommandRunResult {
  status: 'ok' | 'noop';
  message: string;
  warnings?: string[];
}

export interface CommandContext {
  /** Mutable working state for the current command transaction. */
  readonly state: DomainState;
  readonly source: CommandSource;
  /** Flag that the command mutated domain state (so undo snapshot is kept). */
  markChanged(): void;
  isChanged(): boolean;
  /** Parse + evaluate a selection expression against the current state; keys are pruned to live atoms. */
  resolveSelection(expr: string): AtomSelection;
  /** Build a reproducible PyMOL-like selection expression for an atom selection. */
  selectionText(sel: AtomSelection): string;
  parseStructure(params: ParsedStructureParams): Promise<{ object: DomainObject; warnings: string[] }>;
  focusAtoms(sel: AtomSelection, options?: { buffer?: number; centerOnly?: boolean }): Promise<void>;
  resetCamera(): Promise<void>;
  capturePng(options?: { filename?: string; scale?: number; background?: string }): Promise<void>;
  openFilePicker(): void;
  setActiveResult(resultId: string | null): void;
  setDrawer(open: boolean, tab?: DrawerTab): void;
  notify(kind: 'info' | 'success' | 'error' | 'warning', message: string): void;
  /** True when a viewer is mounted/ready enough to accept camera commands immediately. */
  hasViewer(): boolean;
  /**
   * Mol* native non-covalent interaction contacts for a ligand selection.
   * Returns null when no viewer is mounted (headless fallback path).
   */
  computeInteractions(
    ligand: AtomSelection,
    cutoff: number,
  ): Promise<import('../engine/types').ViewerNativeInteraction[] | null>;
  /** Current Mol* camera snapshot (null when no viewer is mounted). */
  getCameraSnapshot(): unknown | null;
  /** Restore a Mol* camera snapshot (no-op without a viewer). */
  setCameraSnapshot(snapshot: unknown): void;
  /** Undo/redo hooks used by the `undo`/`redo` commands; return false when unavailable. */
  undo(): boolean;
  redo(): boolean;
}

export type CommandHandler = (
  ctx: CommandContext,
  args: string[],
  rest: string,
) => Promise<CommandRunResult | void> | CommandRunResult | void;

export interface CommandSpec {
  name: string;
  summary: string;
  usage: string;
  compatibility: Compatibility;
  phase: 'p0' | 'extension' | 'p1';
  details?: string;
  handler: CommandHandler;
}
