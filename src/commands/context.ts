import type { AtomSelection } from '../domain/atoms';
import type { DomainObject, DomainState } from '../domain/state';
import type { CommandSource, Compatibility, DrawerTab, PngCaptureOptions } from '../domain/types';
import type { ProtonationDecision } from '../tools/protonation';
import type { NTerminusDecision } from '../tools/hydrogens';
import type { PocketAnalysis, PocketOptions } from '../tools/pocket';

export interface ParsedStructureParams {
  objectId: string;
  name: string;
  format: 'pdb' | 'mmcif' | 'unknown';
  sourceText: string;
  sourceUrl?: string;
  sourceHash?: string;
  revision?: number;
  /** When true, validate/parse under a transient viewer id without modifying the live object. */
  probe?: boolean;
}

export interface CommandRunResult {
  status: 'ok' | 'noop';
  message: string;
  warnings?: string[];
  /** Structured per-residue protonation decisions (populated by `h_add`). */
  protonationReport?: ProtonationDecision[];
  /** Structured per-backbone-N N-terminal policy decisions (populated by `h_add`). */
  nTerminusReport?: NTerminusDecision[];
}

export interface CommandContext {
  /** Mutable working state for the current command transaction. */
  readonly state: DomainState;
  readonly source: CommandSource;
  /** Flag that the command mutated domain state (so undo snapshot is kept). */
  markChanged(): void;
  isChanged(): boolean;
  /**
   * True once another commit landed while this command was awaiting (a
   * concurrent command batch, a viewer click, a load). The working copy in
   * `state` is then stale: writing it back would clobber the newer commit, so
   * a long-running command must fail instead of committing its result.
   */
  isStale(): boolean;
  /** Parse + evaluate a selection expression against the current state; keys are pruned to live atoms. */
  resolveSelection(expr: string): AtomSelection;
  /** Build a reproducible PyMOL-like selection expression for an atom selection. */
  selectionText(sel: AtomSelection): string;
  parseStructure(params: ParsedStructureParams): Promise<{ object: DomainObject; warnings: string[] }>;
  focusAtoms(sel: AtomSelection, options?: { buffer?: number; centerOnly?: boolean }): Promise<void>;
  resetCamera(): Promise<void>;
  /**
   * Rotate the camera around a screen axis (PyMOL `turn`): 'x' = screen right,
   * 'y' = screen up, 'z' = out of the screen towards the viewer. The target and
   * the camera distance are preserved. Wired by the session to
   * `ViewerPort.turnCamera`; optional so headless fakes can omit it.
   */
  turnCamera?(axis: 'x' | 'y' | 'z', degrees: number): Promise<void> | void;
  /**
   * Translate the camera in its own frame, in angstrom (PyMOL `move`): +dx along
   * screen right, +dy along screen up, +dz along the view direction. The target
   * moves with the eye, so the view pans without changing the distance. Wired
   * by the session to `ViewerPort.moveCamera`; optional for headless fakes.
   */
  moveCamera?(dx: number, dy: number, dz: number): Promise<void> | void;
  /**
   * Orient the camera so the selection's principal axes line up with the screen
   * axes and frame it (PyMOL `orient`). Unknown objects/keys are ignored. Wired
   * by the session to `ViewerPort.orientSelection`; optional for headless fakes.
   */
  orientSelection?(selection: AtomSelection): Promise<void> | void;
  capturePng(options?: PngCaptureOptions): Promise<void>;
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
  /**
   * Per-provider thresholds the native computation applies for `cutoff`.
   * Optional: returns null / is absent when no native interaction stack is
   * available.
   */
  describeInteractionThresholds?(
    cutoff: number,
  ): import('../engine/types').ViewerInteractionThreshold[] | null;
  /** Per-atom chemical valence hints from Mol*'s ValenceModelProvider (null without a viewer). */
  computeValenceHints?(
    objectId: string,
  ): Promise<Map<string, import('../tools/hydrogens').AtomValenceHint> | null>;
  /**
   * Optional off-main-thread Shrake–Rupley SASA (`objectId -> atomKey -> area`).
   * Optional so lightweight test contexts can fall back to inline computation.
   */
  computeSasa?(
    selection: AtomSelection,
    mode: 'solvent' | 'molecular',
  ): Promise<Map<string, Map<string, number>> | null>;
  /** Optional off-main-thread pocket neighbourhood analysis. */
  computePocket?(
    reference: AtomSelection,
    options: PocketOptions,
  ): Promise<PocketAnalysis | null>;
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
