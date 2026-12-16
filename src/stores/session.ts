/**
 * StudioSession: the real engine-layer store backing the MolStudio UI.
 *
 * Domain Store SSOT: every mutation happens in a cloned DomainState, is committed
 * transactionally (one undo step per command / script / recipe / GUI mutation),
 * then projected one-way into the Mol* viewer adapter. The session keeps
 * session-level UI state (console, script lines, measure picks, context menu,
 * profile, drawer, ...) alongside the domain and exposes it through
 * `StudioViewState` derived from `deriveView`.
 */

import {
  cloneSelection,
  emptySelection,
  finalizeAtoms,
  selectionIntersect,
  selectionIsEmpty,
  selectionSize,
  selectionsEqual,
  selectionSubtract,
  selectionToggle,
  selectionUnion,
  type AtomRecord,
  type AtomSelection,
} from '../domain/atoms';
import { hashText } from '../domain/hash';
import { parsePdbText } from '../domain/pdb';
import {
  cloneDomain,
  createDomainObject,
  emptyDomain,
  findObject,
  makeObjectId,
  nextId,
  removeObject,
  type AnalysisResultInternal,
  type DomainObject,
  type DomainState,
  type LigandInstance,
  type NamedSelectionInternal,
} from '../domain/state';
import type {
  CommandOutcomeView,
  CommandSource,
  Compatibility,
  ConsoleEntry,
  ContextAction,
  ContextMenuState,
  DrawerTab,
  InteractionProfile,
  LightingPreset,
  MeasurementKind,
  MousePreset,
  PickGranularity,
  RepKind,
  SelectMode,
  SnapInfo,
  StudioApi,
  StudioViewState,
  TargetRef,
  ToastInfo,
  ToolId,
} from '../domain/types';
import { quoteWord, splitStatements, stripComment } from '../commands/lexer';
import { parseCommandLine, type ParsedCommand } from '../commands/parser';
import { getCommandSpec } from '../commands/registry';
import {
  RESERVED_SELECTION_NAMES,
  formatAtomRef,
  validateSelectionName,
} from '../commands/helpers';
import { detectFormat } from '../commands/handlers/system';
import type {
  CommandContext,
  CommandRunResult,
  ParsedStructureParams,
} from '../commands/context';
import { evaluateSelectionText } from '../selection/evaluate';
import { compileRecipe, type CompiledRecipe } from '../tools/recipes';
import {
  buildDomainFromProject,
  parseProjectJson,
  serializeProject,
  type ProjectFile,
} from '../persistence/project';
import { deriveOutliner, deriveProjection, deriveView } from './derive';
import type {
  ViewerAtomHit,
  ViewerCallbacks,
  ViewerPointerInfo,
  ViewerPort,
} from '../engine/types';

const HISTORY_LIMIT = 100;
const SCRIPT_HISTORY_LIMIT = 2000;
const CONSOLE_LIMIT = 500;
const TOAST_DURATION_MS = 4000;
const PYMOL_CLICK_WINDOW_MS = 300;
const PROFILE_STORAGE_KEY = 'molstudio.profile';

const BACKBONE_NAMES = new Set(['N', 'CA', 'C', 'O', 'OXT']);
const MEASURE_REQUIRED: Record<MeasurementKind, number> = { distance: 2, angle: 3, dihedral: 4 };
const PICK_GRANULARITIES: PickGranularity[] = ['atom', 'residue', 'chain', 'object'];
const SELECT_MODES: SelectMode[] = ['replace', 'add', 'subtract', 'toggle'];
const TOOL_IDS: ToolId[] = [
  'pick',
  'measure',
  'pocket',
  'interactions',
  'superpose',
  'clipping',
  'lighting',
  'scenes',
  'sequence',
  'recipes',
  'more',
  'sasa',
];
const DRAWER_TABS: DrawerTab[] = ['console', 'results', 'script'];

const DEFAULT_PROFILE: InteractionProfile = {
  mousePreset: 'modern',
  autoExpandDrawerOnCliUse: true,
  showGhostCommandEcho: true,
  enableXRayMeasurePeek: true,
};

interface UndoEntry {
  domain: DomainState;
  activeResultId: string | null;
}

interface MeasurePickRef {
  objectId: string;
  key: string;
  chain: string;
  resi: string;
  resn: string;
  name: string;
}

interface PendingPyMolClick {
  objectId: string;
  residueKey: string;
  at: number;
  before: DomainState;
  beforeActiveResultId: string | null;
  beforeDirty: boolean;
  beforeRedo: UndoEntry[];
  undoEntry: UndoEntry;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ContextTarget {
  kind: 'blank' | 'ligand' | 'residue';
  selection?: AtomSelection;
  expression?: string;
  objectId?: string;
  chain?: string;
  residueKey?: string;
  atom?: AtomRecord;
}

interface CommandTx {
  markChanged: () => void;
  isChanged: () => boolean;
  setActiveResult: (id: string | null) => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}

function isToolId(value: unknown): value is ToolId {
  return typeof value === 'string' && (TOOL_IDS as string[]).includes(value);
}

function isDrawerTab(value: unknown): value is DrawerTab {
  return typeof value === 'string' && (DRAWER_TABS as string[]).includes(value);
}

function sanitizeProfile(raw: unknown): InteractionProfile {
  const profile: InteractionProfile = { ...DEFAULT_PROFILE };
  if (!raw || typeof raw !== 'object') return profile;
  const rec = raw as Record<string, unknown>;
  if (rec.mousePreset === 'modern' || rec.mousePreset === 'pymol') profile.mousePreset = rec.mousePreset;
  if (typeof rec.autoExpandDrawerOnCliUse === 'boolean') profile.autoExpandDrawerOnCliUse = rec.autoExpandDrawerOnCliUse;
  if (typeof rec.showGhostCommandEcho === 'boolean') profile.showGhostCommandEcho = rec.showGhostCommandEcho;
  if (typeof rec.enableXRayMeasurePeek === 'boolean') profile.enableXRayMeasurePeek = rec.enableXRayMeasurePeek;
  return profile;
}

function loadStoredProfile(): InteractionProfile {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_PROFILE };
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PROFILE };
    return sanitizeProfile(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_PROFILE };
  }
}

function persistProfile(profile: InteractionProfile): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
    }
  } catch {
    // Persistence is best-effort.
  }
}

function quoteSel(value: string): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function selectionForObject(obj: DomainObject): AtomSelection {
  const keys = new Set(obj.atoms.map((atom) => atom.key));
  return keys.size > 0 ? new Map([[obj.id, keys]]) : emptySelection();
}

function selectionForChain(obj: DomainObject, chain: string): AtomSelection {
  const keys = new Set<string>();
  for (const atom of obj.atoms) if (atom.chain === chain) keys.add(atom.key);
  return keys.size > 0 ? new Map([[obj.id, keys]]) : emptySelection();
}

function selectionForResidue(obj: DomainObject, residueKey: string): AtomSelection {
  const keys = new Set<string>();
  for (const atom of obj.atoms) if (atom.residueKey === residueKey) keys.add(atom.key);
  return keys.size > 0 ? new Map([[obj.id, keys]]) : emptySelection();
}

function selectionForLigandInstance(obj: DomainObject, ligand: LigandInstance): AtomSelection {
  const keys = new Set<string>();
  for (const atom of obj.atoms) {
    if (atom.isOrganic && atom.chain === ligand.chain && atom.resi === ligand.resi && atom.resn === ligand.resn) {
      keys.add(atom.key);
    }
  }
  return keys.size > 0 ? new Map([[obj.id, keys]]) : emptySelection();
}

function selectionForGranularity(
  obj: DomainObject,
  atom: AtomRecord,
  granularity: PickGranularity,
): AtomSelection {
  switch (granularity) {
    case 'atom':
      return new Map([[obj.id, new Set([atom.key])]]);
    case 'chain':
      return selectionForChain(obj, atom.chain);
    case 'object':
      return selectionForObject(obj);
    case 'residue':
    default:
      return selectionForResidue(obj, atom.residueKey);
  }
}

function allSelection(state: DomainState): AtomSelection {
  const out: AtomSelection = new Map();
  for (const obj of state.objects) {
    const keys = new Set(obj.atoms.map((atom) => atom.key));
    if (keys.size > 0) out.set(obj.id, keys);
  }
  return out;
}

function compactSelection(sel: AtomSelection): AtomSelection {
  const out: AtomSelection = new Map();
  for (const [objectId, keys] of sel) {
    if (keys.size > 0) out.set(objectId, new Set(keys));
  }
  return out;
}

function mergeSelectionInPlace(target: AtomSelection, source: AtomSelection): void {
  for (const [objectId, keys] of source) {
    let set = target.get(objectId);
    if (!set) {
      set = new Set<string>();
      target.set(objectId, set);
    }
    for (const key of keys) set.add(key);
  }
}

function applySelectMode(base: AtomSelection, delta: AtomSelection, mode: SelectMode): AtomSelection {
  switch (mode) {
    case 'add':
      return compactSelection(selectionUnion(base, delta));
    case 'subtract':
      return compactSelection(selectionSubtract(base, delta));
    case 'toggle':
      return compactSelection(selectionToggle(base, delta));
    case 'replace':
    default:
      return compactSelection(delta);
  }
}

function unionResultRows(result: AnalysisResultInternal): AtomSelection {
  const out: AtomSelection = new Map();
  for (const row of result.rows) mergeSelectionInPlace(out, row.members);
  return out;
}

function describeLoaded(object: DomainObject, name: string): string {
  const chains = object.chains.length;
  return `${name}: ${object.atoms.length} atoms in ${object.residueCount} residues (${chains} chain${chains === 1 ? '' : 's'}).`;
}

function nextAvailableSelectionName(state: DomainState, baseRaw: string): string {
  let base = baseRaw
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!base) base = 'result';
  if (!/^[A-Za-z]/.test(base)) base = `sel_${base}`;
  base = base.slice(0, 48);
  if (RESERVED_SELECTION_NAMES.has(base.toLowerCase())) base = `${base}_sel`;
  const used = new Set(state.selections.map((sel) => sel.name.toLowerCase()));
  let candidate = base;
  let counter = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base}_${counter}`;
    counter += 1;
  }
  return candidate;
}

function slugifyName(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'molstudio';
}

function csvEscape(value: string | number | undefined): string {
  const text = value === undefined || value === null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function downloadBlob(filename: string, blob: Blob): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return;
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file.'));
    reader.readAsText(file);
  });
}

function atomRefExpression(ref: MeasurePickRef): string {
  const terms: string[] = [`object ${quoteSel(ref.objectId)}`];
  if (ref.chain) terms.push(`chain ${quoteSel(ref.chain)}`);
  if (/^-?\d+[A-Za-z]?$/.test(ref.resi)) terms.push(`resi ${ref.resi}`);
  terms.push(`resn ${quoteSel(ref.resn)}`);
  terms.push(`name ${quoteSel(ref.name)}`);
  return `(${terms.join(' and ')})`;
}

export type ViewerAdapterFactory = () => Promise<ViewerPort>;

async function defaultViewerAdapterFactory(): Promise<ViewerPort> {
  const { MolstarAdapter } = await import('../engine/molstarAdapter');
  return new MolstarAdapter();
}

export class StudioSession implements StudioApi {
  private readonly createViewer: ViewerAdapterFactory;
  private domain: DomainState = emptyDomain();
  private viewerReady = false;
  private busy: { label: string; progress?: number } | null = null;
  private consoleLog: ConsoleEntry[] = [];
  private scriptLines: string[] = [];
  private commandHistory: string[] = [];
  private ghostEcho: string | null = null;
  private activeTool: ToolId | null = null;
  private toolPanel: ToolId | null = null;
  private pickGranularity: PickGranularity = 'residue';
  private pickMode: SelectMode = 'replace';
  private measureKind: MeasurementKind = 'distance';
  private measurePicks: string[] = [];
  private measurePickRefs: MeasurePickRef[] = [];
  private snap: SnapInfo | null = null;
  private xrayPeek = false;
  private snapRef: { objectId: string; key: string } | null = null;
  private lastSnapKey = '';
  private measureXray: AtomSelection | null = null;
  private previewSelection: AtomSelection | null = null;
  private hoverHighlight: AtomSelection | null = null;
  private profile: InteractionProfile = loadStoredProfile();
  private drawer: { open: boolean; tab: DrawerTab } = { open: false, tab: 'console' };
  private rightCollapsed = false;
  private sequenceVisible = true;
  private contextMenu: ContextMenuState | null = null;
  private contextTarget: ContextTarget | null = null;
  private toast: ToastInfo | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private activeResultId: string | null = null;
  private dirty = false;
  private undoStack: UndoEntry[] = [];
  private redoStack: UndoEntry[] = [];

  private viewer: ViewerPort | null = null;
  private mounting = false;
  private mountToken = 0;
  private loadedViewerIds = new Set<string>();
  private viewerSyncQueued = false;
  private viewerSyncPromise: Promise<void> | null = null;
  private queuedSyncState: DomainState | null = null;
  private pendingPyMol: PendingPyMolClick | null = null;

  private outcomeSeq = 0;
  private logSeq = 0;
  private toastSeq = 0;
  private readonly listeners = new Set<() => void>();

  constructor(options: { createViewer?: ViewerAdapterFactory } = {}) {
    this.createViewer = options.createViewer ?? defaultViewerAdapterFactory;
    this.log('info', 'MolStudio core ready. Load a structure to begin.');
  }

  // ---------------------------------------------------------------------------
  // View subscription
  // ---------------------------------------------------------------------------

  getView(): StudioViewState {
    return deriveView({
      domain: this.domain,
      viewerReady: this.viewerReady,
      busy: this.busy,
      consoleLog: this.consoleLog,
      scriptLines: this.scriptLines,
      commandHistory: this.commandHistory,
      ghostEcho: this.ghostEcho,
      activeTool: this.activeTool,
      toolPanel: this.toolPanel,
      pickGranularity: this.pickGranularity,
      pickMode: this.pickMode,
      measureKind: this.measureKind,
      measurePicks: this.measurePicks,
      snap: this.snap,
      xrayPeek: this.xrayPeek,
      profile: this.profile,
      drawer: this.drawer,
      rightCollapsed: this.rightCollapsed,
      sequenceVisible: this.sequenceVisible,
      contextMenu: this.contextMenu,
      toast: this.toast,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      activeResultId: this.activeResultId,
      dirty: this.dirty,
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private publish(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        // A broken subscriber must never take down the engine.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Logs, toasts, script and history bookkeeping
  // ---------------------------------------------------------------------------

  private nextOutcomeId(): string {
    this.outcomeSeq += 1;
    return `out-${this.outcomeSeq}`;
  }

  private log(kind: ConsoleEntry['kind'], text: string, compatibility?: Compatibility): void {
    this.logSeq += 1;
    const entry: ConsoleEntry = {
      id: `c-${this.logSeq}`,
      kind,
      text,
      timestamp: Date.now(),
    };
    if (compatibility !== undefined) entry.compatibility = compatibility;
    this.consoleLog = [...this.consoleLog, entry].slice(-CONSOLE_LIMIT);
  }

  private showToast(kind: ToastInfo['kind'], message: string): void {
    this.toastSeq += 1;
    const toast: ToastInfo = { id: this.toastSeq, kind, message };
    this.toast = toast;
    if (this.toastTimer !== null) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      if (this.toast && this.toast.id === toast.id) {
        this.toast = null;
        this.toastTimer = null;
        this.publish();
      }
    }, TOAST_DURATION_MS);
    this.publish();
  }

  private appendScript(line: string, echo: boolean): void {
    this.scriptLines.push(line);
    if (this.scriptLines.length > SCRIPT_HISTORY_LIMIT) {
      this.scriptLines.splice(0, this.scriptLines.length - SCRIPT_HISTORY_LIMIT);
    }
    if (echo) this.ghostEcho = line;
  }

  private recordHistory(line: string): void {
    const last = this.commandHistory[this.commandHistory.length - 1];
    if (last !== line) this.commandHistory.push(line);
    if (this.commandHistory.length > HISTORY_LIMIT) {
      this.commandHistory.splice(0, this.commandHistory.length - HISTORY_LIMIT);
    }
  }

  private noteCommand(line: string, message: string): void {
    this.log('command', line, 'exact');
    if (message) this.log('output', message);
    this.appendScript(line, true);
    this.publish();
  }

  private failCommand(line: string, compatibility: Compatibility, message: string): CommandOutcomeView {
    const trimmed = line.trim();
    if (trimmed) this.log('command', trimmed, compatibility);
    this.log('error', message);
    return {
      id: this.nextOutcomeId(),
      status: 'error',
      compatibility,
      message,
      warnings: [],
    };
  }

  // ---------------------------------------------------------------------------
  // Viewer transient state helpers
  // ---------------------------------------------------------------------------

  private clearMeasureStateFields(): void {
    this.measurePicks = [];
    this.measurePickRefs = [];
    this.snap = null;
    this.snapRef = null;
    this.measureXray = null;
    this.xrayPeek = false;
    this.lastSnapKey = '';
  }

  private resetInteractionState(): void {
    this.clearMeasureStateFields();
    this.previewSelection = null;
    this.hoverHighlight = null;
    this.contextMenu = null;
    this.contextTarget = null;
  }

  private applyTransientXRay(v: ViewerPort | null = this.viewer): void {
    if (!v) return;
    if (this.activeTool === 'measure') {
      v.setXRay(
        this.xrayPeek && this.measureXray && this.profile.enableXRayMeasurePeek
          ? this.measureXray
          : null,
      );
    } else {
      v.setXRay(this.previewSelection ?? this.hoverHighlight);
    }
  }

  private updateTransientXRay(): void {
    this.applyTransientXRay(this.viewer);
  }

  private reportViewerError(message: string): void {
    this.log('error', `3D viewer error: ${message}`);
    this.showToast('error', message);
  }

  // ---------------------------------------------------------------------------
  // Domain mutation helpers
  // ---------------------------------------------------------------------------

  private pruneSelection(sel: AtomSelection, state: DomainState = this.domain): AtomSelection {
    const out: AtomSelection = new Map();
    for (const [objectId, keys] of sel) {
      const obj = findObject(state, objectId);
      if (!obj) continue;
      const kept = new Set<string>();
      for (const key of keys) {
        if (obj.byKey.has(key)) kept.add(key);
      }
      if (kept.size > 0) out.set(objectId, kept);
    }
    return out;
  }

  private runDomainMutation(
    fn: (work: DomainState) => boolean,
    undoable = true,
  ): boolean {
    this.dropPendingPyMol();
    const before = cloneDomain(this.domain);
    const work = cloneDomain(this.domain);
    if (!fn(work)) return false;
    if (undoable) {
      this.undoStack.push({ domain: before, activeResultId: this.activeResultId });
      if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
      this.redoStack = [];
    }
    this.domain = work;
    this.dirty = true;
    if (this.activeResultId !== null && !this.domain.results.some((r) => r.id === this.activeResultId)) {
      this.activeResultId = null;
    }
    this.publish();
    if (this.viewer) this.scheduleViewerSync();
    return true;
  }

  private dropPendingPyMol(): void {
    const pending = this.pendingPyMol;
    if (!pending) return;
    if (pending.timer !== null) clearTimeout(pending.timer);
    this.pendingPyMol = null;
  }

  // ---------------------------------------------------------------------------
  // Command batch / transaction engine
  // ---------------------------------------------------------------------------

  private async runBatch(
    items: { line: string; source: CommandSource }[],
    atomic: boolean,
  ): Promise<CommandOutcomeView[]> {
    const outcomes: CommandOutcomeView[] = [];
    let before = cloneDomain(this.domain);
    let work = cloneDomain(this.domain);
    let changed = false;
    let activeResultOverride: string | null | undefined;
    const deferredScript: { line: string; echo: boolean }[] = [];
    let failed = false;
    let cameraBefore: unknown;
    let hasCameraBefore = false;

    if (atomic) {
      this.dropPendingPyMol();
      if (this.viewer) {
        try {
          cameraBefore = this.viewer.getCameraSnapshot();
          hasCameraBefore = true;
        } catch {
          hasCameraBefore = false;
        }
      }
    }

    const flush = (): void => {
      if (!changed) return;
      this.undoStack.push({ domain: before, activeResultId: this.activeResultId });
      if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
      this.redoStack = [];
      this.domain = work;
      this.dirty = true;
      if (activeResultOverride !== undefined) {
        this.activeResultId = activeResultOverride;
        activeResultOverride = undefined;
      }
      if (this.activeResultId !== null && !this.domain.results.some((r) => r.id === this.activeResultId)) {
        this.activeResultId = null;
      }
      before = cloneDomain(this.domain);
      work = cloneDomain(this.domain);
      changed = false;
    };

    for (const item of items) {
      const trimmedRaw = item.line.trim();
      const stripped = stripComment(item.line).trim();
      if (!stripped) continue;
      if (item.source === 'cli' && trimmedRaw) this.recordHistory(trimmedRaw);

      let parsed: ParsedCommand | null = null;
      try {
        parsed = parseCommandLine(item.line);
      } catch (error) {
        outcomes.push(this.failCommand(item.line, 'unsupported', errorMessage(error)));
        failed = true;
        break;
      }
      if (!parsed) continue;

      const spec = getCommandSpec(parsed.name);
      if (!spec) {
        outcomes.push(
          this.failCommand(
            item.line,
            'unsupported',
            `Unknown command '${parsed.name}'. Run "help" for the command list.`,
          ),
        );
        failed = true;
        break;
      }

      const isHistory = parsed.name === 'undo' || parsed.name === 'redo';
      if (isHistory) flush();

      const lineBefore = cloneDomain(work);
      const tx: CommandTx = {
        markChanged: () => {
          changed = true;
        },
        isChanged: () => changed,
        setActiveResult: (id) => {
          if (!isHistory) activeResultOverride = id;
        },
      };
      const ctx = this.makeCommandContext(work, item.source, tx);

      let run: CommandRunResult | void;
      try {
        run = await spec.handler(ctx, parsed.args, parsed.rest);
      } catch (error) {
        work = lineBefore;
        outcomes.push(this.failCommand(item.line, spec.compatibility, errorMessage(error)));
        failed = true;
        break;
      }

      const result: CommandRunResult = run ?? { status: 'ok', message: '' };
      const outcome: CommandOutcomeView = {
        id: this.nextOutcomeId(),
        status: result.status,
        compatibility: spec.compatibility,
        message: result.message,
        warnings: result.warnings ? [...result.warnings] : [],
      };
      this.log('command', trimmedRaw, spec.compatibility);
      if (result.message) this.log('output', result.message);
      if (result.warnings) {
        for (const warning of result.warnings) this.log('info', warning);
      }
      outcomes.push(outcome);

      if (isHistory) {
        before = cloneDomain(this.domain);
        work = cloneDomain(this.domain);
        changed = false;
        activeResultOverride = undefined;
        continue;
      }

      if (result.status === 'ok' || result.status === 'noop') {
        const scriptable =
          parsed.name !== 'help' &&
          parsed.name !== 'undo' &&
          parsed.name !== 'redo' &&
          !(parsed.name === 'load' && parsed.args.length === 0);
        if (scriptable) {
          const echo = item.source === 'gui' || item.source === 'recipe';
          if (atomic) deferredScript.push({ line: stripped, echo });
          else this.appendScript(stripped, echo);
        }
      }
    }

    if (failed && atomic) {
      if (hasCameraBefore && this.viewer) {
        try {
          this.viewer.setCameraSnapshot(cameraBefore);
        } catch {
          // Camera rollback is best-effort.
        }
      }
    } else {
      flush();
      if (activeResultOverride !== undefined) {
        const next = activeResultOverride;
        activeResultOverride = undefined;
        this.activeResultId =
          next !== null && this.domain.results.some((r) => r.id === next) ? next : null;
      }
      if (!failed) {
        for (const entry of deferredScript) this.appendScript(entry.line, entry.echo);
      }
    }

    this.publish();
    if (this.viewer) this.scheduleViewerSync();
    return outcomes;
  }

  private makeCommandContext(state: DomainState, source: CommandSource, tx: CommandTx): CommandContext {
    return {
      state,
      source,
      markChanged: () => tx.markChanged(),
      isChanged: () => tx.isChanged(),
      resolveSelection: (expr) =>
        this.pruneSelection(
          evaluateSelectionText(expr, {
            objects: state.objects,
            currentSelection: state.currentSelection,
            resolveNamed: (name) => this.resolveNamedInState(state, name),
          }),
          state,
        ),
      selectionText: (sel) => this.selectionExpressionFor(sel, state),
      parseStructure: (params) => this.parseStructureFor(params),
      focusAtoms: async (sel, options) => {
        if (!this.viewerReady) return;
        // Commands such as `zoom ligand` may run right after `fetch` (or in
        // the same script batch). Wait until the viewer has loaded the
        // objects and received the projection for this batch state, otherwise
        // Mol* has no atom positions yet and silently keeps the old camera.
        await this.requestViewerSync(state);
        if (this.viewer && this.viewerReady) {
          this.viewer.focusSelection(cloneSelection(sel), options);
        }
      },
      resetCamera: async () => {
        if (!this.viewerReady) return;
        await this.requestViewerSync(state);
        if (this.viewer && this.viewerReady) this.viewer.resetCamera();
      },
      capturePng: async (options) => {
        await this.capturePngInternal(options);
      },
      openFilePicker: () => {
        this.openFilePicker();
      },
      setActiveResult: (id) => {
        tx.setActiveResult(id);
        if (id) this.drawer = { open: true, tab: 'results' };
      },
      setDrawer: (open, tab) => {
        this.drawer = { open, tab: tab ?? this.drawer.tab };
      },
      notify: (kind, message) => {
        this.showToast(kind, message);
      },
      hasViewer: () => this.viewerReady && this.viewer !== null && this.viewer.isMounted(),
      undo: () => this.performUndo(),
      redo: () => this.performRedo(),
    };
  }

  private resolveNamedInState(state: DomainState, name: string): AtomSelection | undefined {
    const lower = name.toLowerCase();
    const named = state.selections.find(
      (sel) => sel.name.toLowerCase() === lower || sel.id === name || sel.id.toLowerCase() === lower,
    );
    if (named) return cloneSelection(named.members);
    const obj = state.objects.find(
      (object) => object.id.toLowerCase() === lower || object.name.toLowerCase() === lower,
    );
    if (obj) return selectionForObject(obj);
    return undefined;
  }

  private async parseStructureFor(
    params: ParsedStructureParams,
  ): Promise<{ object: DomainObject; warnings: string[] }> {
    const format = params.format === 'unknown' ? detectFormat(params.sourceText, params.name) : params.format;
    if (format === 'pdb') {
      const parsed = parsePdbText(params.sourceText, params.objectId);
      return createDomainObject({
        id: params.objectId,
        name: params.name,
        format: 'pdb',
        sourceText: params.sourceText,
        sourceUrl: params.sourceUrl,
        sourceHash: params.sourceHash,
        revision: params.revision,
        info: {
          table: parsed.table,
          warnings: parsed.warnings,
          title: parsed.title,
          hasLigand: parsed.hasLigand,
          hasPlddt: parsed.hasPlddt,
        },
      });
    }
    const v = this.viewer;
    if (!v || !this.viewerReady) {
      throw new Error('Loading mmCIF structures requires the 3D viewer to be mounted.');
    }
    const loaded = await v.loadObject(params.objectId, {
      name: params.name,
      format: 'mmcif',
      sourceText: params.sourceText,
    });
    if (this.viewer !== v) {
      throw new Error('The 3D viewer was unmounted while loading the structure.');
    }
    this.loadedViewerIds.add(params.objectId);
    const table = finalizeAtoms(params.objectId, loaded.rawAtoms);
    const hasLigand = table.atoms.some((atom) => atom.isOrganic);
    const hasPlddt = /alphafold|esmfold/i.test(params.sourceText.slice(0, 4000));
    return createDomainObject({
      id: params.objectId,
      name: params.name,
      format: 'mmcif',
      sourceText: params.sourceText,
      sourceUrl: params.sourceUrl,
      sourceHash: params.sourceHash,
      revision: params.revision,
      info: {
        table,
        warnings: [],
        title: loaded.title,
        hasLigand,
        hasPlddt,
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Selection expression generation
  // ---------------------------------------------------------------------------

  private selectionExpressionFor(sel: AtomSelection, state: DomainState = this.domain): string {
    const objectParts: string[] = [];
    for (const [objectId, keySet] of sel) {
      if (keySet.size === 0) continue;
      const obj = findObject(state, objectId);
      if (!obj) continue;
      interface Group {
        atoms: AtomRecord[];
        selected: Set<string>;
      }
      const groups = new Map<string, Group>();
      for (const atom of obj.atoms) {
        let group = groups.get(atom.residueKey);
        if (!group) {
          group = { atoms: [], selected: new Set() };
          groups.set(atom.residueKey, group);
        }
        group.atoms.push(atom);
        if (keySet.has(atom.key)) group.selected.add(atom.key);
      }
      const residueTerms: string[] = [];
      for (const group of groups.values()) {
        if (group.selected.size === 0) continue;
        const rep = group.atoms[0];
        const terms: string[] = [];
        if (rep.chain) terms.push(`chain ${quoteSel(rep.chain)}`);
        if (/^-?\d+[A-Za-z]?$/.test(rep.resi)) terms.push(`resi ${rep.resi}`);
        terms.push(`resn ${quoteSel(rep.resn)}`);
        if (group.selected.size < group.atoms.length) {
          const names = Array.from(
            new Set(group.atoms.filter((atom) => group.selected.has(atom.key)).map((atom) => atom.name)),
          ).sort();
          if (names.length > 0) terms.push(`name ${names.map(quoteSel).join('+')}`);
        }
        if (terms.length > 0) residueTerms.push(`(${terms.join(' and ')})`);
      }
      if (residueTerms.length === 0) continue;
      objectParts.push(`(object ${quoteSel(obj.id)} and (${residueTerms.join(' or ')}))`);
    }
    return objectParts.length > 0 ? objectParts.join(' or ') : 'none';
  }

  private resolveTargetSelection(target: TargetRef, state: DomainState = this.domain): AtomSelection {
    switch (target.kind) {
      case 'all':
        return allSelection(state);
      case 'current-selection':
        return cloneSelection(state.currentSelection);
      case 'object': {
        const obj = findObject(state, target.objectId);
        return obj ? selectionForObject(obj) : emptySelection();
      }
      case 'chain': {
        const obj = findObject(state, target.objectId);
        return obj ? selectionForChain(obj, target.chain) : emptySelection();
      }
      case 'ligand': {
        const obj = findObject(state, target.objectId);
        if (!obj) return emptySelection();
        const wanted = [target.ligandId, target.label]
          .filter((value) => typeof value === 'string' && value.length > 0)
          .map((value) => value.toLowerCase());
        const out: AtomSelection = new Map();
        const matches = obj.ligandInstances.filter((lig) => {
          const id = lig.id.toLowerCase();
          const resn = lig.resn.toLowerCase();
          const chainResi = `${lig.chain}:${lig.resi}`.toLowerCase();
          return wanted.some((want) => want === id || want === resn || want === chainResi || want === `${resn} ${chainResi}`);
        });
        for (const lig of matches) mergeSelectionInPlace(out, selectionForLigandInstance(obj, lig));
        return compactSelection(out);
      }
      case 'named-selection': {
        const named = state.selections.find((sel) => sel.id === target.selectionId);
        return named ? cloneSelection(named.members) : emptySelection();
      }
      case 'result-row': {
        const result = state.results.find((r) => r.id === target.resultId);
        const row = result?.rows.find((r) => r.id === target.rowId);
        return row ? cloneSelection(row.members) : emptySelection();
      }
      default:
        return emptySelection();
    }
  }

  private targetExpression(target: TargetRef): string {
    const state = this.domain;
    const sel = this.pruneSelection(this.resolveTargetSelection(target, state), state);
    if (selectionSize(sel) === 0) throw new Error('The target has no atoms.');
    switch (target.kind) {
      case 'all':
        return 'all';
      case 'current-selection':
        return 'sele';
      case 'named-selection': {
        const named = state.selections.find((item) => item.id === target.selectionId);
        if (named) return `(${quoteSel(named.name)})`;
        break;
      }
      case 'object': {
        const obj = findObject(state, target.objectId);
        if (obj && selectionsEqual(sel, selectionForObject(obj))) {
          return `object ${quoteSel(obj.id)}`;
        }
        break;
      }
      case 'chain': {
        const obj = findObject(state, target.objectId);
        if (obj && selectionsEqual(sel, selectionForChain(obj, target.chain))) {
          return `(object ${quoteSel(obj.id)} and chain ${quoteSel(target.chain)})`;
        }
        break;
      }
      case 'ligand': {
        const obj = findObject(state, target.objectId);
        if (obj) {
          const wanted = [target.ligandId, target.label]
            .filter((value) => typeof value === 'string' && value.length > 0)
            .map((value) => value.toLowerCase());
          const matches = obj.ligandInstances.filter((lig) => {
            const id = lig.id.toLowerCase();
            const resn = lig.resn.toLowerCase();
            const chainResi = `${lig.chain}:${lig.resi}`.toLowerCase();
            return wanted.some((want) => want === id || want === resn || want === chainResi);
          });
          if (matches.length === 1) {
            const lig = matches[0];
            const candidate = selectionForLigandInstance(obj, lig);
            if (selectionsEqual(sel, candidate)) {
              const terms: string[] = [`object ${quoteSel(obj.id)}`];
              if (lig.chain) terms.push(`chain ${quoteSel(lig.chain)}`);
              if (/^-?\d+[A-Za-z]?$/.test(lig.resi)) terms.push(`resi ${lig.resi}`);
              terms.push(`resn ${quoteSel(lig.resn)}`);
              return `(${terms.join(' and ')})`;
            }
          }
        }
        break;
      }
      default:
        break;
    }
    return this.selectionExpressionFor(sel, state);
  }

  // ---------------------------------------------------------------------------
  // Command API
  // ---------------------------------------------------------------------------

  async executeCommand(line: string, source: CommandSource = 'cli'): Promise<CommandOutcomeView> {
    if (!stripComment(line).trim()) {
      return {
        id: this.nextOutcomeId(),
        status: 'noop',
        compatibility: 'exact',
        message: '',
        warnings: [],
      };
    }
    const outcomes = await this.runBatch([{ line, source }], true);
    return (
      outcomes[0] ?? {
        id: this.nextOutcomeId(),
        status: 'noop',
        compatibility: 'exact',
        message: '',
        warnings: [],
      }
    );
  }

  async executeScript(text: string): Promise<CommandOutcomeView[]> {
    const lines = splitStatements(text);
    if (lines.length === 0) return [];
    return await this.runBatch(
      lines.map((line) => ({ line, source: 'script' as CommandSource })),
      false,
    );
  }

  private async runGuiCommand(line: string): Promise<CommandOutcomeView> {
    const outcome = await this.executeCommand(line, 'gui');
    if (outcome.status === 'error') throw new Error(outcome.message);
    return outcome;
  }

  async runRecipe(id: string): Promise<void> {
    let recipe: CompiledRecipe;
    try {
      recipe = compileRecipe(id, {
        objects: this.domain.objects,
        currentSelection: this.domain.currentSelection,
      });
    } catch (error) {
      const message = errorMessage(error);
      this.log('error', message);
      this.publish();
      throw error instanceof Error ? error : new Error(message);
    }
    const outcomes = await this.runBatch(
      recipe.commands.map((line) => ({ line, source: 'recipe' as CommandSource })),
      true,
    );
    const failure = outcomes.find((outcome) => outcome.status === 'error');
    if (failure) throw new Error(failure.message);
    if (recipe.openResults) this.setDrawer(true, 'results');
  }

  // ---------------------------------------------------------------------------
  // Undo / redo
  // ---------------------------------------------------------------------------

  private performUndo(): boolean {
    const entry = this.undoStack.pop();
    if (!entry) return false;
    this.redoStack.push({ domain: this.domain, activeResultId: this.activeResultId });
    this.domain = entry.domain;
    this.activeResultId =
      entry.activeResultId !== null && this.domain.results.some((r) => r.id === entry.activeResultId)
        ? entry.activeResultId
        : null;
    this.dirty = true;
    return true;
  }

  private performRedo(): boolean {
    const entry = this.redoStack.pop();
    if (!entry) return false;
    this.undoStack.push({ domain: this.domain, activeResultId: this.activeResultId });
    this.domain = entry.domain;
    this.activeResultId =
      entry.activeResultId !== null && this.domain.results.some((r) => r.id === entry.activeResultId)
        ? entry.activeResultId
        : null;
    this.dirty = true;
    return true;
  }

  async undo(): Promise<void> {
    this.dropPendingPyMol();
    if (!this.performUndo()) return;
    this.publish();
    if (this.viewer) this.scheduleViewerSync();
  }

  async redo(): Promise<void> {
    this.dropPendingPyMol();
    if (!this.performRedo()) return;
    this.publish();
    if (this.viewer) this.scheduleViewerSync();
  }

  // ---------------------------------------------------------------------------
  // Viewer lifecycle & sync
  // ---------------------------------------------------------------------------

  async mountViewer(container: HTMLElement): Promise<void> {
    if (this.mounting || (this.viewer && this.viewerReady)) return;
    this.mounting = true;
    const token = ++this.mountToken;
    try {
      const adapter = await this.createViewer();
      if (token !== this.mountToken) return;
      await adapter.mount(container, this.makeViewerCallbacks());
      if (token !== this.mountToken) {
        try {
          await adapter.unmount();
        } catch {
          // ignore
        }
        return;
      }
      this.viewer = adapter;
      this.loadedViewerIds.clear();
      this.viewerReady = true;
      this.publish();
      this.scheduleViewerSync();
    } catch (error) {
      if (token === this.mountToken) {
        this.viewer = null;
        this.viewerReady = false;
        this.log('error', `Failed to mount the 3D viewer: ${errorMessage(error)}`);
        this.publish();
      }
      throw error;
    } finally {
      if (token === this.mountToken) this.mounting = false;
    }
  }

  unmountViewer(): void {
    this.mountToken += 1;
    this.mounting = false;
    const v = this.viewer;
    this.viewer = null;
    this.viewerReady = false;
    this.loadedViewerIds.clear();
    this.viewerSyncQueued = false;
    this.queuedSyncState = null;
    this.dropPendingPyMol();
    this.resetInteractionState();
    this.publish();
    if (v) {
      void v.unmount().catch(() => {
        // Unmount errors are non-fatal.
      });
    }
  }

  private scheduleViewerSync(): void {
    void this.requestViewerSync();
  }

  /**
   * Queue a viewer sync with the given domain state (defaults to the
   * committed domain). Concurrent callers share the same serialized loop, and
   * awaiting the returned promise waits until the viewer reflects the state.
   */
  private requestViewerSync(state?: DomainState): Promise<void> {
    if (!this.viewer) return Promise.resolve();
    if (state) this.queuedSyncState = state;
    this.viewerSyncQueued = true;
    if (!this.viewerSyncPromise) {
      this.viewerSyncPromise = (async () => {
        try {
          while (this.viewerSyncQueued) {
            this.viewerSyncQueued = false;
            const target = this.viewer;
            if (!target) break;
            const syncState = this.queuedSyncState ?? this.domain;
            this.queuedSyncState = null;
            try {
              await this.syncViewerWith(target, syncState);
            } catch (error) {
              if (this.viewer === target) this.reportViewerError(errorMessage(error));
            }
          }
        } finally {
          this.viewerSyncPromise = null;
        }
      })();
    }
    return this.viewerSyncPromise;
  }

  private async syncViewerWith(v: ViewerPort, state: DomainState): Promise<void> {
    const liveIds = new Set(state.objects.map((obj) => obj.id));
    for (const id of Array.from(this.loadedViewerIds)) {
      if (!liveIds.has(id)) {
        if (this.viewer === v) {
          await v.removeObject(id);
          this.loadedViewerIds.delete(id);
        }
      }
    }
    for (const obj of state.objects) {
      if (this.viewer !== v) return;
      if (this.loadedViewerIds.has(obj.id)) continue;
      const format = obj.format === 'unknown' ? detectFormat(obj.sourceText, obj.name) : obj.format;
      await v.loadObject(obj.id, { name: obj.name, format, sourceText: obj.sourceText });
      if (this.viewer !== v) return;
      this.loadedViewerIds.add(obj.id);
    }
    if (this.viewer !== v) return;
    v.project(deriveProjection(state));
    this.applyTransientXRay(v);
  }

  // ---------------------------------------------------------------------------
  // Viewer pointer / context-menu callbacks
  // ---------------------------------------------------------------------------

  private makeViewerCallbacks(): ViewerCallbacks {
    return {
      onPointerMove: (info) => this.handlePointerMove(info),
      onPointerLeave: () => this.handlePointerLeave(),
      onClick: (info) => {
        void this.handleClick(info);
      },
      onDoubleClick: (info) => this.handleDoubleClick(info),
      onContextMenu: (info) => this.handleContextMenu(info),
      onError: (message) => {
        this.log('error', `3D viewer error: ${message}`);
        this.showToast('error', message);
      },
    };
  }

  private lookupAtom(hit: ViewerAtomHit): { object: DomainObject; atom: AtomRecord } | null {
    const obj = findObject(this.domain, hit.objectId);
    if (!obj) return null;
    const atom = obj.byKey.get(hit.key);
    if (!atom) return null;
    return { object: obj, atom };
  }

  private clearMeasureHover(): void {
    this.snap = null;
    this.snapRef = null;
    this.measureXray = null;
    this.xrayPeek = false;
    this.lastSnapKey = '';
    this.applyTransientXRay();
  }

  private handlePointerMove(info: ViewerPointerInfo): void {
    if (this.activeTool !== 'measure') return;
    const v = this.viewer;
    if (!v || !this.viewerReady) return;

    let objectId: string | null = null;
    let atom: AtomRecord | null = null;
    try {
      const found = v.findAtom({
        cssX: info.cssX,
        cssY: info.cssY,
        maxDistance: 24,
        predicate: (candidate) => candidate.isPolymer && candidate.name === 'CA',
      });
      if (found) {
        objectId = found.hit.objectId;
        atom = found.atom;
      }
    } catch {
      // Snap lookup is best-effort.
    }
    if (!atom && info.hit) {
      const looked = this.lookupAtom(info.hit);
      if (looked) {
        objectId = looked.object.id;
        atom = looked.atom;
        // Hovering a backbone atom on Cartoon should still show the CA magnet
        // tag even when the nearest CA sits just outside the 24 px magnet
        // radius (common on sparse loops at full-protein zoom).
        if (atom.isPolymer && BACKBONE_NAMES.has(atom.name) && atom.name !== 'CA') {
          try {
            const wider = v.findAtom({
              cssX: info.cssX,
              cssY: info.cssY,
              maxDistance: 48,
              predicate: (candidate) => candidate.isPolymer && candidate.name === 'CA',
            });
            if (wider) {
              objectId = wider.hit.objectId;
              atom = wider.atom;
            }
          } catch {
            // Wider CA lookup is best-effort; keep the direct hit.
          }
        }
      }
    }

    if (!atom || !objectId) {
      const had = this.snap !== null || this.xrayPeek || this.snapRef !== null || this.lastSnapKey !== '';
      if (had) {
        this.snap = null;
        this.snapRef = null;
        this.measureXray = null;
        this.xrayPeek = false;
        this.lastSnapKey = '';
        this.applyTransientXRay(v);
        this.publish();
      }
      return;
    }

    const obj = findObject(this.domain, objectId);
    if (!obj) {
      if (this.snap !== null) {
        this.snap = null;
        this.snapRef = null;
        this.measureXray = null;
        this.xrayPeek = false;
        this.lastSnapKey = '';
        this.applyTransientXRay(v);
        this.publish();
      }
      return;
    }

    let px = info.cssX;
    let py = info.cssY;
    try {
      const projected = v.projectAtom(objectId, atom.key);
      if (projected) {
        px = projected.x;
        py = projected.y;
      }
    } catch {
      // Projection is best-effort.
    }
    const label = `Snap → ${formatAtomRef(atom)}`;
    const snap: SnapInfo = { label, x: Math.round(px + 12), y: Math.round(py - 8) };
    const snapRef = { objectId, key: atom.key };

    const nearResidues = new Set<string>();
    for (const other of obj.atoms) {
      const dx = other.x - atom.x;
      const dy = other.y - atom.y;
      const dz = other.z - atom.z;
      if (dx * dx + dy * dy + dz * dz <= 25) nearResidues.add(other.residueKey);
    }
    const sideKeys = new Set<string>();
    for (const other of obj.atoms) {
      if (!nearResidues.has(other.residueKey)) continue;
      if (other.isHydrogen || BACKBONE_NAMES.has(other.name)) continue;
      sideKeys.add(other.key);
    }
    const showXray = this.profile.enableXRayMeasurePeek && sideKeys.size > 0;
    this.measureXray = showXray ? new Map([[objectId, sideKeys]]) : null;
    this.xrayPeek = showXray;
    this.snap = snap;
    this.snapRef = snapRef;
    this.applyTransientXRay(v);

    const fingerprint = `${objectId}|${atom.key}|${label}|${snap.x}|${snap.y}|${showXray}`;
    if (fingerprint !== this.lastSnapKey) {
      this.lastSnapKey = fingerprint;
      this.publish();
    }
  }

  private handlePointerLeave(): void {
    if (this.activeTool !== 'measure') return;
    if (
      this.snap === null &&
      this.snapRef === null &&
      !this.xrayPeek &&
      this.lastSnapKey === '' &&
      this.measureXray === null
    ) {
      return;
    }
    this.clearMeasureHover();
    this.publish();
  }

  private resolveMeasureClickAtom(info: ViewerPointerInfo): { objectId: string; atom: AtomRecord } | null {
    if (this.snapRef) {
      const obj = findObject(this.domain, this.snapRef.objectId);
      const atom = obj?.byKey.get(this.snapRef.key);
      if (obj && atom) return { objectId: obj.id, atom };
    }
    if (info.hit) {
      const looked = this.lookupAtom(info.hit);
      if (looked) return { objectId: looked.object.id, atom: looked.atom };
    }
    return null;
  }

  private handleMeasureClick(info: ViewerPointerInfo): void {
    const target = this.resolveMeasureClickAtom(info);
    if (!target) {
      this.clearMeasureHover();
      this.publish();
      return;
    }
    const atom = target.atom;
    const ref: MeasurePickRef = {
      objectId: target.objectId,
      key: atom.key,
      chain: atom.chain,
      resi: atom.resi,
      resn: atom.resn,
      name: atom.name,
    };
    this.measurePickRefs.push(ref);
    this.measurePicks.push(formatAtomRef(atom));
    const required = MEASURE_REQUIRED[this.measureKind];
    if (this.measurePickRefs.length >= required) {
      const picks = this.measurePickRefs.slice(0, required).map(atomRefExpression);
      const command = `${this.measureKind} ${picks.join(', ')}`;
      this.measurePickRefs = [];
      this.measurePicks = [];
      this.clearMeasureHover();
      this.publish();
      void this.executeCommand(command, 'gui').then((outcome) => {
        if (outcome.status === 'error') this.showToast('error', outcome.message);
      });
      return;
    }
    this.clearMeasureHover();
    this.publish();
  }

  private async handleClick(info: ViewerPointerInfo): Promise<void> {
    if (info.button !== 0) return;
    const hadOverlay = this.contextMenu !== null || this.contextTarget !== null;
    this.contextMenu = null;
    this.contextTarget = null;

    if (this.activeTool === 'measure') {
      this.handleMeasureClick(info);
      return;
    }

    const hit = info.hit ? this.lookupAtom(info.hit) : null;

    if (this.activeTool === 'pick') {
      if (!hit) {
        if (hadOverlay) this.publish();
        return;
      }
      const delta = this.selectionForGranularitySelection(hit.object, hit.atom, this.pickGranularity);
      const next = applySelectMode(this.domain.currentSelection, delta, this.pickMode);
      if (selectionsEqual(this.domain.currentSelection, next)) {
        if (hadOverlay) this.publish();
        return;
      }
      this.runDomainMutation((work) => {
        work.currentSelection = cloneSelection(next);
        return true;
      }, true);
      return;
    }

    if (info.shiftKey) {
      if (hit) {
        const delta = selectionForGranularity(hit.object, hit.atom, 'residue');
        const next = applySelectMode(this.domain.currentSelection, delta, 'add');
        if (!selectionsEqual(this.domain.currentSelection, next)) {
          this.runDomainMutation((work) => {
            work.currentSelection = cloneSelection(next);
            return true;
          }, true);
          return;
        }
      }
      if (hadOverlay) this.publish();
      return;
    }

    if (this.profile.mousePreset === 'pymol') {
      if (!hit) {
        if (hadOverlay) this.publish();
        return;
      }
      this.pymolSingleClick(hit.object, hit.atom, hadOverlay);
      return;
    }

    // Modern preset: plain click only previews transiently.
    if (hit) {
      this.previewSelection = selectionForGranularity(hit.object, hit.atom, 'residue');
    } else {
      this.previewSelection = null;
    }
    this.applyTransientXRay();
    this.publish();
  }

  private selectionForGranularitySelection(
    obj: DomainObject,
    atom: AtomRecord,
    granularity: PickGranularity,
  ): AtomSelection {
    return selectionForGranularity(obj, atom, granularity);
  }

  private pymolSingleClick(obj: DomainObject, atom: AtomRecord, hadOverlay = false): void {
    const residueKey = atom.residueKey;
    const now = Date.now();
    const pending = this.pendingPyMol;
    if (
      pending &&
      pending.objectId === obj.id &&
      pending.residueKey === residueKey &&
      now - pending.at <= PYMOL_CLICK_WINDOW_MS
    ) {
      // Second click of a potential double click: wait for onDoubleClick.
      if (hadOverlay) this.publish();
      return;
    }
    this.dropPendingPyMol();
    const before = cloneDomain(this.domain);
    const beforeActive = this.activeResultId;
    const beforeDirty = this.dirty;
    const beforeRedo = this.redoStack;
    const work = cloneDomain(this.domain);
    const delta = selectionForGranularity(obj, atom, 'residue');
    work.currentSelection = compactSelection(selectionToggle(work.currentSelection, delta));
    const undoEntry: UndoEntry = { domain: before, activeResultId: beforeActive };
    this.undoStack.push(undoEntry);
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack = [];
    this.domain = work;
    this.dirty = true;
    if (this.activeResultId !== null && !this.domain.results.some((r) => r.id === this.activeResultId)) {
      this.activeResultId = null;
    }
    const pendingClick: PendingPyMolClick = {
      objectId: obj.id,
      residueKey,
      at: now,
      before,
      beforeActiveResultId: beforeActive,
      beforeDirty,
      beforeRedo,
      undoEntry,
      timer: null,
    };
    pendingClick.timer = setTimeout(() => {
      if (this.pendingPyMol === pendingClick) {
        this.pendingPyMol = null;
        pendingClick.timer = null;
      }
    }, PYMOL_CLICK_WINDOW_MS);
    this.pendingPyMol = pendingClick;
    this.publish();
    this.scheduleViewerSync();
  }

  private handleDoubleClick(info: ViewerPointerInfo): void {
    if (this.activeTool === 'measure' || this.activeTool === 'pick') return;
    const hit = info.hit ? this.lookupAtom(info.hit) : null;
    if (!hit) return;
    const { object: obj, atom } = hit;
    const pending = this.pendingPyMol;
    if (
      pending &&
      pending.objectId === obj.id &&
      pending.residueKey === atom.residueKey &&
      Date.now() - pending.at <= PYMOL_CLICK_WINDOW_MS
    ) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      this.pendingPyMol = null;
      if (this.undoStack[this.undoStack.length - 1] === pending.undoEntry) {
        this.undoStack.pop();
        this.domain = pending.before;
        this.activeResultId = pending.beforeActiveResultId;
        this.dirty = pending.beforeDirty;
        this.redoStack = pending.beforeRedo;
      }
    }
    this.contextMenu = null;
    this.contextTarget = null;
    if (this.viewer && this.viewerReady) {
      try {
        this.viewer.focusSelection(selectionForGranularity(obj, atom, 'residue'), {});
      } catch (error) {
        this.reportViewerError(errorMessage(error));
        return;
      }
    }
    this.publish();
    this.scheduleViewerSync();
  }

  private handleContextMenu(info: ViewerPointerInfo): void {
    const hit = info.hit ? this.lookupAtom(info.hit) : null;
    let menu: ContextMenuState;
    let contextTarget: ContextTarget;

    if (!hit) {
      const actions: ContextAction[] = [
        { id: 'reset-camera', label: 'Reset camera' },
        { id: 'fit-all', label: 'Fit all' },
        { id: 'sep1', label: '', divider: true },
        { id: 'bg-white', label: 'White background' },
        { id: 'bg-dark', label: 'Dark background' },
        { id: 'sep2', label: '', divider: true },
        { id: 'capture-png', label: 'Capture PNG' },
      ];
      menu = {
        x: info.cssX,
        y: info.cssY,
        title: 'Viewport',
        hitKind: 'blank',
        actions,
      };
      contextTarget = { kind: 'blank' };
    } else {
      const obj = hit.object;
      const atom = hit.atom;
      const selection = selectionForGranularity(obj, atom, 'residue');
      const expression = this.selectionExpressionFor(selection);
      const title = `${atom.resn} ${atom.chain}:${atom.resi}`;
      contextTarget = {
        kind: atom.isOrganic ? 'ligand' : 'residue',
        selection,
        expression,
        objectId: obj.id,
        chain: atom.chain,
        residueKey: atom.residueKey,
        atom,
      };
      if (atom.isOrganic) {
        menu = {
          x: info.cssX,
          y: info.cssY,
          title,
          subtitle: 'Ligand',
          hitKind: 'ligand',
          actions: [
            { id: 'zoom', label: 'Zoom' },
            { id: 'show-sticks', label: 'Show sticks' },
            { id: 'hide', label: 'Hide' },
            { id: 'select-pocket', label: 'Select pocket' },
            { id: 'interactions', label: 'Interactions' },
            { id: 'measure-from', label: 'Measure from here' },
            { id: 'copy-selection', label: 'Copy selection' },
          ],
        };
      } else {
        menu = {
          x: info.cssX,
          y: info.cssY,
          title,
          subtitle: 'Residue',
          hitKind: 'residue',
          actions: [
            { id: 'zoom', label: 'Zoom' },
            { id: 'select-residue', label: 'Select residue' },
            { id: 'select-chain', label: 'Select chain' },
            { id: 'show-sidechain-sticks', label: 'Show sidechain sticks' },
            { id: 'color-residue', label: 'Color residue' },
            { id: 'label-residue', label: 'Label residue' },
            { id: 'measure-from', label: 'Measure from here' },
          ],
        };
      }
    }
    this.contextTarget = contextTarget;
    this.contextMenu = menu;
    this.publish();
  }

  async runContextAction(actionId: string): Promise<void> {
    const target = this.contextTarget;
    if (!target) {
      this.closeContextMenu();
      return;
    }
    this.contextMenu = null;
    try {
      await this.executeContextAction(actionId, target);
    } finally {
      this.contextMenu = null;
      this.contextTarget = null;
      this.publish();
    }
  }

  private async executeContextAction(actionId: string, target: ContextTarget): Promise<void> {
    if (target.kind === 'blank') {
      switch (actionId) {
        case 'reset-camera':
          if (this.viewer) this.viewer.resetCamera();
          return;
        case 'fit-all':
          await this.focusTarget({ kind: 'all' });
          return;
        case 'bg-white':
          await this.runGuiCommand('bg_color white');
          return;
        case 'bg-dark':
          await this.runGuiCommand('bg_color dark');
          return;
        case 'capture-png':
          await this.capturePng({});
          return;
        default:
          return;
      }
    }

    const expression = target.expression;
    if (!expression) return;

    switch (actionId) {
      case 'zoom':
        if (target.selection && this.viewer && this.viewerReady) {
          this.viewer.focusSelection(cloneSelection(target.selection), {});
        }
        return;
      case 'show-sticks':
        await this.runGuiCommand(`show sticks, ${expression}`);
        return;
      case 'hide':
        await this.runGuiCommand(`hide everything, ${expression}`);
        return;
      case 'select-pocket':
        await this.runGuiCommand(`select pocket, byres (polymer within 5 of ${expression})`);
        return;
      case 'interactions':
        await this.runGuiCommand(`interactions ${expression}, 5`);
        this.setDrawer(true, 'results');
        return;
      case 'measure-from': {
        const atom = target.atom;
        if (!atom || !target.objectId) return;
        this.dropPendingPyMol();
        const ref: MeasurePickRef = {
          objectId: target.objectId,
          key: atom.key,
          chain: atom.chain,
          resi: atom.resi,
          resn: atom.resn,
          name: atom.name,
        };
        this.measurePickRefs = [ref];
        this.measurePicks = [formatAtomRef(atom)];
        this.snap = null;
        this.snapRef = null;
        this.measureXray = null;
        this.xrayPeek = false;
        this.lastSnapKey = '';
        this.activeTool = 'measure';
        this.measureKind = 'distance';
        this.updateTransientXRay();
        this.publish();
        return;
      }
      case 'copy-selection': {
        try {
          if (
            typeof navigator !== 'undefined' &&
            navigator.clipboard &&
            typeof navigator.clipboard.writeText === 'function'
          ) {
            await navigator.clipboard.writeText(expression);
            this.showToast('info', 'Selection expression copied.');
          } else {
            this.showToast('warning', 'Clipboard is not available in this environment.');
          }
        } catch {
          this.showToast('warning', 'Could not copy the selection expression.');
        }
        return;
      }
      case 'select-residue': {
        if (!target.selection) return;
        const delta = this.pruneSelection(target.selection);
        if (selectionIsEmpty(delta)) return;
        this.runDomainMutation((work) => {
          work.currentSelection = cloneSelection(delta);
          return true;
        }, true);
        return;
      }
      case 'select-chain': {
        if (!target.objectId || target.chain === undefined) return;
        const obj = findObject(this.domain, target.objectId);
        if (!obj) return;
        const delta = selectionForChain(obj, target.chain);
        if (selectionIsEmpty(delta)) return;
        this.runDomainMutation((work) => {
          work.currentSelection = cloneSelection(delta);
          return true;
        }, true);
        return;
      }
      case 'show-sidechain-sticks': {
        if (!target.objectId || !target.residueKey) return;
        const obj = findObject(this.domain, target.objectId);
        if (!obj) return;
        const keys = new Set<string>();
        for (const atom of obj.atoms) {
          if (atom.residueKey !== target.residueKey) continue;
          if (atom.isHydrogen || BACKBONE_NAMES.has(atom.name)) continue;
          keys.add(atom.key);
        }
        if (keys.size === 0) throw new Error('No sidechain atoms are available for this residue.');
        const side: AtomSelection = new Map([[obj.id, keys]]);
        await this.runGuiCommand(`show sticks, ${this.selectionExpressionFor(side)}`);
        return;
      }
      case 'color-residue':
        await this.runGuiCommand(`color salmon, ${expression}`);
        return;
      case 'label-residue':
        await this.runGuiCommand(`label ${expression}, "%s-%s" % (resn, resi)`);
        return;
      default:
        return;
    }
  }

  // ---------------------------------------------------------------------------
  // StudioApi: loading & fetching
  // ---------------------------------------------------------------------------

  async fetchStructure(id: string): Promise<CommandOutcomeView> {
    this.busy = { label: `Fetching ${id}` };
    this.publish();
    try {
      return await this.executeCommand(`fetch ${quoteWord(id)}`, 'gui');
    } finally {
      this.busy = null;
      this.publish();
    }
  }

  private async loadTextInternal(text: string, rawName: string, hint?: string): Promise<CommandOutcomeView> {
    this.dropPendingPyMol();
    const baseName = rawName.trim().replace(/\.(pdb|ent|cif|mmcif)$/i, '') || 'structure';
    const before = cloneDomain(this.domain);
    const work = cloneDomain(this.domain);
    const existingIds = new Set(work.objects.map((obj) => obj.id));
    const objectId = makeObjectId(baseName, existingIds);
    const format = detectFormat(text, hint ?? rawName);
    try {
      const parsed = await this.parseStructureFor({
        objectId,
        name: baseName,
        format,
        sourceText: text,
        sourceHash: hashText(text),
      });
      work.objects.push(parsed.object);
      work.objectVisible.set(parsed.object.id, true);
      this.undoStack.push({ domain: before, activeResultId: this.activeResultId });
      if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
      this.redoStack = [];
      this.domain = work;
      this.dirty = true;
      const message = `Loaded ${describeLoaded(parsed.object, parsed.object.name)}`;
      this.log('output', message);
      for (const warning of parsed.warnings) this.log('info', warning);
      const outcome: CommandOutcomeView = {
        id: this.nextOutcomeId(),
        status: 'ok',
        compatibility: 'exact',
        message,
        warnings: [...parsed.warnings],
      };
      this.publish();
      if (this.viewer) this.scheduleViewerSync();
      return outcome;
    } catch (error) {
      const message = errorMessage(error);
      this.log('error', message);
      const outcome: CommandOutcomeView = {
        id: this.nextOutcomeId(),
        status: 'error',
        compatibility: 'exact',
        message,
        warnings: [],
      };
      this.publish();
      if (this.viewer) this.scheduleViewerSync();
      return outcome;
    }
  }

  async loadFile(file: File): Promise<CommandOutcomeView> {
    let text: string;
    try {
      text = await readFileText(file);
    } catch (error) {
      const message = `Failed to read ${file.name || 'file'}: ${errorMessage(error)}`;
      this.log('error', message);
      const outcome: CommandOutcomeView = {
        id: this.nextOutcomeId(),
        status: 'error',
        compatibility: 'exact',
        message,
        warnings: [],
      };
      this.publish();
      return outcome;
    }
    return await this.loadTextInternal(text, file.name || 'structure', file.name);
  }

  async openPdbText(text: string, name?: string): Promise<CommandOutcomeView> {
    return await this.loadTextInternal(text, name?.trim() || 'structure', name);
  }

  private openFilePicker(): void {
    if (typeof document === 'undefined') {
      this.log('error', 'File picker is not available in this environment.');
      this.publish();
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdb,.ent,.cif,.mmcif';
    input.style.display = 'none';
    input.addEventListener('change', () => {
      const file = input.files && input.files[0] ? input.files[0] : null;
      input.remove();
      if (file) void this.loadFile(file);
    });
    document.body.appendChild(input);
    input.click();
  }

  // ---------------------------------------------------------------------------
  // StudioApi: project persistence
  // ---------------------------------------------------------------------------

  async openProjectFile(file: File): Promise<void> {
    let text: string;
    let project: ProjectFile;
    try {
      text = await readFileText(file);
      project = parseProjectJson(text);
    } catch (error) {
      const message = errorMessage(error);
      this.log('error', message);
      this.publish();
      throw error instanceof Error ? error : new Error(message);
    }

    this.dropPendingPyMol();
    const v = this.viewer;
    if (v) {
      try {
        await v.clearObjects();
        this.loadedViewerIds.clear();
      } catch (error) {
        const message = errorMessage(error);
        this.log('error', message);
        this.publish();
        await this.recoverViewerAfterProjectFailure(v);
        throw error instanceof Error ? error : new Error(message);
      }
    }

    try {
      const objects: DomainObject[] = [];
      for (const data of project.objects) {
        const format = data.format === 'unknown' ? detectFormat(data.sourceText, data.name) : data.format;
        const parsed = await this.parseStructureFor({
          objectId: data.id,
          name: data.name,
          format,
          sourceText: data.sourceText,
          sourceUrl: data.sourceUrl,
          sourceHash: data.sourceHash,
          revision: data.revision,
        });
        objects.push(parsed.object);
      }
      const built = buildDomainFromProject(project, objects);
      this.domain = built.state;
      this.activeResultId =
        built.activeResultId !== null && built.state.results.some((r) => r.id === built.activeResultId)
          ? built.activeResultId
          : null;
      this.undoStack = [];
      this.redoStack = [];
      this.dirty = false;
      this.scriptLines = [];
      this.ghostEcho = null;
      this.resetInteractionState();
      this.activeTool = null;
      this.toolPanel = null;
      const uiDrawer = project.ui?.drawer;
      this.drawer = {
        open: uiDrawer?.open === true,
        tab: isDrawerTab(uiDrawer?.tab) ? uiDrawer.tab : 'console',
      };
      this.rightCollapsed = project.ui?.rightCollapsed === true;
      this.sequenceVisible = project.ui?.sequenceVisible === true;
      const activeTool = project.ui?.activeTool;
      this.activeTool = isToolId(activeTool) ? activeTool : null;
      this.profile = sanitizeProfile(project.profile);
      persistProfile(this.profile);
      this.log('info', `Opened project '${project.projectName}'.`);
      this.publish();
      if (this.viewer && project.camera !== undefined) {
        try {
          this.viewer.setCameraSnapshot(project.camera);
        } catch {
          // Camera restore is best-effort.
        }
      }
      if (this.viewer) this.scheduleViewerSync();
    } catch (error) {
      const message = errorMessage(error);
      this.log('error', message);
      this.publish();
      if (this.viewer) await this.recoverViewerAfterProjectFailure(this.viewer);
      throw error instanceof Error ? error : new Error(message);
    }
  }

  /**
   * Rebuild the committed (previous) domain in the viewer after a failed
   * project open. The viewer was already cleared and parsing the rejected
   * project may have loaded cells or added ids to `loadedViewerIds`; clear
   * the bookkeeping so the forced sync reloads every committed object.
   */
  private async recoverViewerAfterProjectFailure(viewer: ViewerPort): Promise<void> {
    try {
      await viewer.clearObjects();
    } catch {
      // Best effort: clearing the bookkeeping below still forces a reload.
    }
    if (this.viewer !== viewer) return;
    this.loadedViewerIds.clear();
    void this.requestViewerSync(this.domain);
  }

  async saveProject(): Promise<void> {
    let camera: unknown;
    if (this.viewer) {
      try {
        camera = this.viewer.getCameraSnapshot();
      } catch {
        camera = undefined;
      }
    }
    const data = serializeProject(this.domain, {
      profile: this.profile,
      camera,
      activeResultId: this.activeResultId,
      ui: {
        drawer: { open: this.drawer.open, tab: this.drawer.tab },
        rightCollapsed: this.rightCollapsed,
        sequenceVisible: this.sequenceVisible,
        activeTool: this.activeTool,
      },
    });
    const json = JSON.stringify(data, null, 2);
    downloadBlob(`${slugifyName(data.projectName || 'molstudio-project')}.molstudio.json`, new Blob([json], {
      type: 'application/json',
    }));
    this.dirty = false;
    this.showToast('success', 'Project saved.');
  }

  async newProject(): Promise<void> {
    this.dropPendingPyMol();
    this.domain = emptyDomain();
    this.undoStack = [];
    this.redoStack = [];
    this.activeResultId = null;
    this.scriptLines = [];
    this.ghostEcho = null;
    this.dirty = false;
    this.busy = null;
    this.activeTool = null;
    this.toolPanel = null;
    this.drawer = { open: false, tab: 'console' };
    this.resetInteractionState();
    this.log('info', 'Started a new project.');
    this.publish();
    const v = this.viewer;
    if (!v) return;
    try {
      await v.clearObjects();
    } catch (error) {
      if (this.viewer === v) this.reportViewerError(errorMessage(error));
    }
    if (this.viewer === v) {
      this.loadedViewerIds.clear();
      try {
        v.project(deriveProjection(this.domain));
        this.applyTransientXRay(v);
      } catch (error) {
        this.reportViewerError(errorMessage(error));
      }
    }
    this.publish();
  }

  // ---------------------------------------------------------------------------
  // StudioApi: selection & targeting
  // ---------------------------------------------------------------------------

  async selectTarget(target: TargetRef, mode: SelectMode = 'replace'): Promise<void> {
    const delta = this.pruneSelection(this.resolveTargetSelection(target));
    if (selectionSize(delta) === 0) return;
    const next = applySelectMode(this.domain.currentSelection, delta, mode);
    if (selectionsEqual(this.domain.currentSelection, next)) return;
    this.runDomainMutation((work) => {
      work.currentSelection = cloneSelection(next);
      return true;
    }, true);
  }

  async clearSelection(): Promise<void> {
    if (selectionSize(this.domain.currentSelection) === 0) return;
    this.runDomainMutation((work) => {
      work.currentSelection = new Map();
      return true;
    }, true);
  }

  async saveSelectionAs(name: string): Promise<void> {
    const trimmed = name.trim();
    validateSelectionName(trimmed);
    if (selectionSize(this.domain.currentSelection) === 0) {
      throw new Error('Nothing is selected to save.');
    }
    await this.runGuiCommand(`select ${trimmed}, sele`);
  }

  async focusTarget(target: TargetRef): Promise<void> {
    const sel = this.pruneSelection(this.resolveTargetSelection(target));
    if (selectionSize(sel) === 0 || !this.viewer || !this.viewerReady) return;
    this.viewer.focusSelection(sel, {});
  }

  highlightTarget(target: TargetRef, on: boolean): void {
    if (!on) {
      this.hoverHighlight = null;
    } else {
      const sel = this.pruneSelection(this.resolveTargetSelection(target));
      this.hoverHighlight = selectionSize(sel) > 0 ? sel : null;
    }
    this.applyTransientXRay();
  }

  // ---------------------------------------------------------------------------
  // StudioApi: representations & colors
  // ---------------------------------------------------------------------------

  private static readonly REP_KINDS: RepKind[] = ['cartoon', 'sticks', 'spheres', 'surface', 'lines'];

  async showRep(target: TargetRef, kind: RepKind): Promise<void> {
    const expression = this.targetExpression(target);
    await this.runGuiCommand(`show ${kind}, ${expression}`);
  }

  async hideRep(target: TargetRef, kind: RepKind): Promise<void> {
    const expression = this.targetExpression(target);
    await this.runGuiCommand(`hide ${kind}, ${expression}`);
  }

  async hideEverything(target: TargetRef): Promise<void> {
    if (target.kind === 'all') {
      await this.runGuiCommand('hide everything');
      return;
    }
    const expression = this.targetExpression(target);
    await this.runGuiCommand(`hide everything, ${expression}`);
  }

  async setColor(target: TargetRef, color: string): Promise<void> {
    const expression = this.targetExpression(target);
    await this.runGuiCommand(`color ${quoteWord(color)}, ${expression}`);
  }

  async removeRepChip(rowId: string, kind: RepKind): Promise<void> {
    const row = deriveOutliner(this.domain).find((item) => item.id === rowId);
    if (!row) return;
    await this.hideRep(row.target, kind);
  }

  // ---------------------------------------------------------------------------
  // StudioApi: outliner management
  // ---------------------------------------------------------------------------

  async setObjectVisible(objectId: string, visible: boolean): Promise<void> {
    const obj = findObject(this.domain, objectId);
    if (!obj) return;
    await this.runGuiCommand(`${visible ? 'enable' : 'disable'} ${quoteWord(obj.id)}`);
  }

  async deleteTarget(target: TargetRef): Promise<void> {
    switch (target.kind) {
      case 'current-selection':
        await this.clearSelection();
        return;
      case 'named-selection':
        await this.deleteSelection(target.selectionId);
        return;
      case 'object': {
        const obj = findObject(this.domain, target.objectId);
        if (!obj) return;
        const name = obj.name;
        const atomCount = obj.atoms.length;
        const removed = this.runDomainMutation((work) => {
          if (!findObject(work, target.objectId)) return false;
          removeObject(work, target.objectId);
          return true;
        }, true);
        if (removed) this.noteCommand(`delete ${quoteWord(name)}`, `Deleted object '${name}' (${atomCount} atoms).`);
        return;
      }
      default:
        throw new Error('Deleting this target is not supported from the outliner.');
    }
  }

  async renameSelection(selectionId: string, name: string): Promise<void> {
    const existing = this.domain.selections.find((sel) => sel.id === selectionId);
    if (!existing) throw new Error(`Selection '${selectionId}' was not found.`);
    const newName = name.trim();
    validateSelectionName(newName);
    if (
      this.domain.selections.some(
        (sel) => sel.id !== selectionId && sel.name.toLowerCase() === newName.toLowerCase(),
      )
    ) {
      throw new Error(`A selection named '${newName}' already exists.`);
    }
    if (existing.name === newName) return;
    const oldName = existing.name;
    this.runDomainMutation((work) => {
      const sel = work.selections.find((item) => item.id === selectionId);
      if (!sel) return false;
      sel.name = newName;
      return true;
    }, true);
    this.noteCommand(
      `set_name ${quoteWord(oldName)}, ${quoteWord(newName)}`,
      `Renamed selection '${oldName}' to '${newName}'.`,
    );
  }

  toggleSelectionHighlight(selectionId: string): void {
    this.runDomainMutation((work) => {
      const sel = work.selections.find((item) => item.id === selectionId);
      if (!sel) return false;
      sel.highlightEnabled = !sel.highlightEnabled;
      return true;
    }, false);
  }

  async deleteSelection(selectionId: string): Promise<void> {
    const existing = this.domain.selections.find((sel) => sel.id === selectionId);
    if (!existing) return;
    const name = existing.name;
    const removed = this.runDomainMutation((work) => {
      const idx = work.selections.findIndex((sel) => sel.id === selectionId);
      if (idx < 0) return false;
      work.selections.splice(idx, 1);
      return true;
    }, true);
    if (removed) this.noteCommand(`delete ${quoteWord(name)}`, `Deleted selection '${name}'.`);
  }

  // ---------------------------------------------------------------------------
  // StudioApi: tools & layout
  // ---------------------------------------------------------------------------

  setActiveTool(tool: ToolId | null): void {
    if (tool !== 'measure') this.clearMeasureStateFields();
    if (tool !== 'pick') {
      this.contextMenu = null;
      this.contextTarget = null;
    }
    this.activeTool = tool;
    this.updateTransientXRay();
    this.publish();
  }

  openToolPanel(tool: ToolId | null): void {
    this.toolPanel = tool;
    this.publish();
  }

  setPickGranularity(granularity: PickGranularity): void {
    if (!PICK_GRANULARITIES.includes(granularity)) return;
    this.pickGranularity = granularity;
    this.publish();
  }

  setPickMode(mode: SelectMode): void {
    if (!SELECT_MODES.includes(mode)) return;
    this.pickMode = mode;
    this.publish();
  }

  setMeasureKind(kind: MeasurementKind): void {
    this.measureKind = kind;
    this.clearMeasureStateFields();
    this.updateTransientXRay();
    this.publish();
  }

  cancelMeasure(): void {
    this.clearMeasureStateFields();
    this.updateTransientXRay();
    this.publish();
  }

  setProfile(patch: Partial<InteractionProfile>): void {
    const next: InteractionProfile = { ...this.profile };
    if (patch.mousePreset === 'modern' || patch.mousePreset === 'pymol') {
      if (next.mousePreset !== patch.mousePreset) this.dropPendingPyMol();
      next.mousePreset = patch.mousePreset as MousePreset;
    }
    if (typeof patch.autoExpandDrawerOnCliUse === 'boolean') {
      next.autoExpandDrawerOnCliUse = patch.autoExpandDrawerOnCliUse;
    }
    if (typeof patch.showGhostCommandEcho === 'boolean') {
      next.showGhostCommandEcho = patch.showGhostCommandEcho;
    }
    if (typeof patch.enableXRayMeasurePeek === 'boolean') {
      next.enableXRayMeasurePeek = patch.enableXRayMeasurePeek;
    }
    this.profile = next;
    persistProfile(next);
    if (!next.enableXRayMeasurePeek) {
      this.measureXray = null;
      this.xrayPeek = false;
      this.lastSnapKey = '';
    }
    this.updateTransientXRay();
    this.publish();
  }

  setLightingPreset(preset: LightingPreset): void {
    void this.runGuiCommand(`style lighting, ${preset}`).catch((error) => {
      this.showToast('error', errorMessage(error));
    });
  }

  async setBackground(color: string): Promise<void> {
    await this.runGuiCommand(`bg_color ${quoteWord(color)}`);
  }

  setSequenceVisible(visible: boolean): void {
    this.sequenceVisible = visible;
    this.publish();
  }

  setDrawer(open: boolean, tab?: DrawerTab): void {
    this.drawer = { open, tab: tab ?? this.drawer.tab };
    this.publish();
  }

  setRightCollapsed(collapsed: boolean): void {
    this.rightCollapsed = collapsed;
    this.publish();
  }

  // ---------------------------------------------------------------------------
  // StudioApi: recipes & analyses
  // ---------------------------------------------------------------------------

  async runPocket(options: { cutoff?: number; reference?: TargetRef } = {}): Promise<void> {
    const cutoff = options.cutoff ?? 5;
    let expression: string;
    try {
      expression = options.reference
        ? this.targetExpression(options.reference)
        : this.autoLigandExpression();
    } catch (error) {
      const message = errorMessage(error);
      this.log('error', message);
      this.publish();
      throw error instanceof Error ? error : new Error(message);
    }
    await this.runGuiCommand(`pocket ${expression}, ${cutoff}`);
  }

  async runInteractions(options: { cutoff?: number } = {}): Promise<void> {
    const cutoff = options.cutoff ?? 5;
    let expression: string;
    try {
      const current = this.pruneSelection(this.domain.currentSelection);
      expression = selectionSize(current) > 0 ? 'sele' : this.autoLigandExpression();
    } catch (error) {
      const message = errorMessage(error);
      this.log('error', message);
      this.publish();
      throw error instanceof Error ? error : new Error(message);
    }
    await this.runGuiCommand(`interactions ${expression}, ${cutoff}`);
  }

  private ligandChoices(): { object: DomainObject; ligand: LigandInstance; selection: AtomSelection; label: string }[] {
    const choices: { object: DomainObject; ligand: LigandInstance; selection: AtomSelection; label: string }[] = [];
    for (const object of this.domain.objects) {
      for (const ligand of object.ligandInstances) {
        const selection = selectionForLigandInstance(object, ligand);
        if (selectionSize(selection) === 0) continue;
        choices.push({
          object,
          ligand,
          selection,
          label: `${ligand.resn} ${ligand.chain}:${ligand.resi}`,
        });
      }
    }
    return choices;
  }

  private autoLigandExpression(): string {
    const choices = this.ligandChoices();
    if (choices.length === 0) {
      throw new Error('No ligand found: load a structure containing a non-polymer organic residue.');
    }
    if (choices.length === 1) {
      return this.selectionExpressionFor(choices[0].selection);
    }
    const current = this.pruneSelection(this.domain.currentSelection);
    if (!selectionIsEmpty(current)) {
      const touching = choices.filter(
        (choice) => selectionSize(selectionIntersect(current, choice.selection)) > 0,
      );
      if (touching.length === 1) {
        const selectedInLigand = selectionIntersect(current, touching[0].selection);
        if (selectionsEqual(selectedInLigand, current)) {
          return this.selectionExpressionFor(touching[0].selection);
        }
      }
    }
    const labels = choices.map((choice) => choice.label).join(', ');
    throw new Error(
      `Multiple ligands found (${labels}). Select one ligand residue first or pass an explicit selection.`,
    );
  }

  // ---------------------------------------------------------------------------
  // StudioApi: results & overlays
  // ---------------------------------------------------------------------------

  toggleOverlay(overlayId: string): void {
    this.runDomainMutation((work) => {
      const overlay = work.overlays.find((item) => item.id === overlayId);
      if (!overlay) return false;
      overlay.visible = !overlay.visible;
      return true;
    }, true);
  }

  async deleteOverlay(overlayId: string): Promise<void> {
    this.runDomainMutation((work) => {
      const idx = work.overlays.findIndex((item) => item.id === overlayId);
      if (idx < 0) return false;
      work.overlays.splice(idx, 1);
      work.measurements = work.measurements.filter((m) => m.overlayId !== overlayId);
      for (const result of work.results) {
        if (result.overlayId === overlayId) delete result.overlayId;
      }
      return true;
    }, true);
  }

  async deleteResult(resultId: string): Promise<void> {
    this.runDomainMutation((work) => {
      const idx = work.results.findIndex((item) => item.id === resultId);
      if (idx < 0) return false;
      work.results.splice(idx, 1);
      for (const overlay of work.overlays) {
        if (overlay.resultId === resultId) delete overlay.resultId;
      }
      return true;
    }, true);
  }

  setActiveResult(resultId: string): void {
    if (!resultId) {
      this.activeResultId = null;
      this.publish();
      return;
    }
    if (!this.domain.results.some((result) => result.id === resultId)) return;
    this.activeResultId = resultId;
    this.drawer = { open: true, tab: 'results' };
    this.publish();
  }

  highlightResultRow(resultId: string, rowId: string | null): void {
    if (rowId === null) {
      this.hoverHighlight = null;
    } else {
      const result = this.domain.results.find((item) => item.id === resultId);
      const row = result?.rows.find((item) => item.id === rowId);
      this.hoverHighlight = row ? this.pruneSelection(row.members) : null;
    }
    this.applyTransientXRay();
  }

  async focusResultRow(resultId: string, rowId: string): Promise<void> {
    const result = this.domain.results.find((item) => item.id === resultId);
    const row = result?.rows.find((item) => item.id === rowId);
    if (!row) return;
    const sel = this.pruneSelection(row.members);
    if (selectionSize(sel) === 0 || !this.viewer || !this.viewerReady) return;
    this.viewer.focusSelection(sel, {});
  }

  async addResultRowToSelection(resultId: string, rowId: string): Promise<void> {
    const result = this.domain.results.find((item) => item.id === resultId);
    const row = result?.rows.find((item) => item.id === rowId);
    if (!row) return;
    const delta = this.pruneSelection(row.members);
    if (selectionSize(delta) === 0) return;
    const next = compactSelection(selectionUnion(this.domain.currentSelection, delta));
    this.runDomainMutation((work) => {
      work.currentSelection = cloneSelection(next);
      return true;
    }, true);
  }

  async saveResultSelection(resultId: string): Promise<void> {
    const result = this.domain.results.find((item) => item.id === resultId);
    if (!result) throw new Error(`Result '${resultId}' was not found.`);
    const members = this.pruneSelection(unionResultRows(result));
    if (selectionSize(members) === 0) {
      throw new Error('This result has no rows to save as a selection.');
    }
    let createdName = '';
    const changed = this.runDomainMutation((work) => {
      const target = work.results.find((item) => item.id === resultId);
      if (!target) return false;
      const live = this.pruneSelection(unionResultRows(target), work);
      if (selectionSize(live) === 0) return false;
      const name = nextAvailableSelectionName(work, target.title || 'selection');
      createdName = name;
      const id = nextId(work, 'selection');
      const record: NamedSelectionInternal = {
        id,
        name,
        source: 'analysis',
        members: cloneSelection(live),
        highlightEnabled: false,
      };
      work.selections.push(record);
      return true;
    }, true);
    if (changed) this.showToast('success', `Saved selection '${createdName}'.`);
  }

  async showResultSticks(resultId: string): Promise<void> {
    const result = this.domain.results.find((item) => item.id === resultId);
    if (!result) return;
    const members = this.pruneSelection(unionResultRows(result));
    if (selectionSize(members) === 0) {
      throw new Error('This result has no rows to display.');
    }
    await this.runGuiCommand(`show sticks, ${this.selectionExpressionFor(members)}`);
  }

  exportResultCsv(resultId: string): void {
    const result = this.domain.results.find((item) => item.id === resultId);
    if (!result) return;
    const header = result.columns.map((column) => csvEscape(column.label)).join(',');
    const lines = result.rows.map((row) =>
      result.columns.map((column) => csvEscape(row.values[column.key])).join(','),
    );
    const csv = [header, ...lines].join('\r\n');
    const filename = `${slugifyName(result.title || 'results')}_${resultId}.csv`;
    downloadBlob(filename, new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  }

  // ---------------------------------------------------------------------------
  // StudioApi: capture / context menu / toast / history
  // ---------------------------------------------------------------------------

  private async capturePngInternal(options?: {
    scale?: number;
    background?: string;
    filename?: string;
  }): Promise<void> {
    if (!this.viewer || !this.viewerReady) {
      throw new Error('PNG capture requires the 3D viewer to be mounted.');
    }
    await this.viewer.capturePng(options);
  }

  async capturePng(options?: { scale?: number; background?: string; filename?: string }): Promise<void> {
    try {
      await this.capturePngInternal(options);
    } catch (error) {
      const message = errorMessage(error);
      this.log('error', message);
      this.publish();
      throw error instanceof Error ? error : new Error(message);
    }
  }

  closeContextMenu(): void {
    if (this.contextMenu === null && this.contextTarget === null) return;
    this.contextMenu = null;
    this.contextTarget = null;
    this.publish();
  }

  dismissToast(): void {
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.toast = null;
    this.publish();
  }
}
