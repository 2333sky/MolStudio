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

import { downloadBlob, readFileText } from '../app/fileIo';
import { clearAutosaveDraft } from '../persistence/autosave';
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
import {
  DEFAULT_HYDROPHOBICITY_SCALE_ID,
  HydrophobicityMapCache,
  idleHydrophobicityStatus,
  hydrophobicityStructureFingerprint,
  isMlpScaleId,
  normalizeHydrophobicityRange,
  defaultPaletteForScale,
  defaultRangeForScale,
  computeHydrophobicityColorGroups,
  getHydrophobicityScale,
  type HydrophobicityPaletteId,
  type HydrophobicitySurfaceRequest,
  type HydrophobicitySurfaceStatus,
} from '../domain/hydrophobicityScales';
import { isMlpFieldConsistentWithKey, type MlpField } from '../domain/mlpField';
import { isMlpCancelledError, mlpCancelledError, planMlpField } from '../domain/mlpFieldJob';
import {
  createMlpComputeRunner,
  type MlpComputeRunner,
  type MlpComputeRun,
} from '../engine/mlpFieldClient';
import {
  getMlpComputeStatus,
  IDLE_MLP_COMPUTE_STATUS,
  setMlpComputeStatus,
  type MlpComputeStatus,
} from './mlpComputeStatus';
import {
  getSurfaceGridCacheStatus,
  setSurfaceGridCacheStatus,
  setSurfaceGridCacheStatusIfCurrent,
} from '../persistence/surfaceGridStatus';
import {
  APP_VERSION,
  MULTI_MODEL_WARNING,
  REP_COLOR_SETTINGS,
} from '../domain/constants';
import {
  computeProfilePatch,
  loadStoredProfile,
  persistProfile,
  sanitizeProfile,
} from './session/profilePersistence';
import { detectMmcifModelCountAsync } from '../domain/mmcif';
import {
  mergePdbAnnotations,
  parsePdbStructureFallback,
  parsePdbText,
} from '../domain/pdb';
import {
  addInterObjectCovalentLink,
  cloneDomain,
  createDomainObject,
  emptyDomain,
  ensureColors,
  ensureMask,
  findObject,
  makeObjectId,
  nextId,
  removeObject,
  resolveColorHex,
  REP_KINDS,
  structureSignature,
  addResult,
  makeOverlay,
  makeResult,
  markStructureChanged,
  type AnalysisResultInternal,
  type DomainObject,
  type DomainState,
  type InterObjectAtomRef,
  type InterObjectCovalentLink,
  type LigandInstance,
  type NamedSelectionInternal,
} from '../domain/state';
import type {
  ClippingSettings,
  CommandEventLogEntry,
  CommandOutcomeView,
  SelectionPreview,
  CommandSource,
  Compatibility,
  ConsoleEntry,
  ContextAction,
  ContextMenuState,
  DrawerTab,
  InteractionProfile,
  LightingPreset,
  MeasurementKind,
  PickGranularity,
  RepKind,
  SelectMode,
  SnapInfo,
  StudioApi,
  StudioViewState,
  SuperposeOutcome,
  SuperposeParams,
  SuperposePreview,
  TargetRef,
  ToastInfo,
  ToolId,
} from '../domain/types';
import { quoteWord, splitScriptLines, splitStatements, stripComment } from '../commands/lexer';
import { parseCommandLine, type ParsedCommand } from '../commands/parser';
import { getCommandSpec } from '../commands/registry';
import {
  RESERVED_SELECTION_NAMES,
  formatAtomRef,
  validateSelectionName,
} from '../commands/helpers';
import { applyDefaultCartoon, detectFormat } from '../commands/handlers/system';
import type {
  CommandContext,
  CommandRunResult,
  ParsedStructureParams,
} from '../commands/context';
import {
  createSelectionEvalContext,
  evaluateSelectionText,
  selectionCounts,
} from '../selection/evaluate';
import {
  applySelectMode,
  compactSelection,
  quoteSel,
  selectionForChain,
  selectionForGranularity,
  selectionForLigandInstance,
  unionResultRows,
} from '../selection/apply';
import {
  resolveTargetSelection,
  selectionToExpression,
  targetToExpression as targetToExpressionPure,
} from '../selection/targets';
import { compileRecipe, type CompiledRecipe } from '../tools/recipes';
import { buildAuditCsv } from '../tools/resultExport';
import {
  buildDomainFromProject,
  parseProjectJson,
  serializeProject,
  type ProjectFile,
} from '../persistence/project';
import { deriveOutliner, deriveProjection, deriveView } from './derive';
import {
  createExternalDxReport,
  ElectrostaticGridError,
  normalizeFieldReport,
  sha256Hex,
  validateElectrostaticGrid,
  type ElectrostaticFieldReport,
  type ElectrostaticGridV1,
} from '../domain/electrostatics';
import { toPdbText } from '../tmol/pdbText';
import {
  atomsBoundingBox,
  type BoundingBox,
} from '../graphics/electrostatics/sampling';
import {
  VIEW_SURFACE_OWNER,
  fieldRepository,
  historyFieldOwner,
  sceneFieldOwner,
  type FieldKind,
} from '../graphics/fields/fieldRepository';
import {
  assembleProjectPackage,
  collectFieldUsages,
  inspectProjectPackage,
  PROJECT_PACKAGE_EXTENSION,
  PROJECT_PACKAGE_MIME,
  ProjectPackageError,
  type MissingResourceRecord,
  type ProjectPackageInspection,
  type ResolvedExportField,
} from '../persistence/projectPackage';
import {
  cloneLayer,
  cloneSurfaceColoring,
  combinedEsLayerId,
  combinedHydroLayerId,
  electrostaticsSurfaceLayers,
  emptySurfaceColoring,
  esLayerIdForObject,
  firstSurfaceLayer,
  hydroLayerIdForObject,
  hydrophobicitySurfaceLayers,
  isSurfaceLayerRevisionCurrent,
  normalizeSurfaceColoring,
  surfaceLayerFieldKey,
  surfaceLayerFieldOwner,
  type ElectrostaticsSurfaceLayer,
  type HydrophobicitySurfaceLayer,
  type SurfaceComputeMode,
  type SurfaceLayerState,
} from '../domain/surfaceColoring';
import {
  emitElectrostaticsSceneRecalled,
  emitElectrostaticsSurfaceCleared,
} from '../graphics/electrostatics/lifecycle';
import type { PaletteId } from '../graphics/electrostatics/palette';
import {
  backgroundToHex,
  isLegacyLightingPresetId,
  legacyLightingToGraphicsSettings,
  mergeGraphicsSettingsPatch,
  syncGraphicsWithViewSettings,
  type GraphicsSettingsPatch,
} from '../domain/graphicsSettings';
import {
  applyGraphicsPreset,
  findGraphicsPreset,
  findLegacyGraphicsPreset,
} from '../graphics/presets';
import { DEFAULT_CLIPPING, clipCommandLine, clippingEquals, normalizeClipping } from '../domain/clipping';
import {
  cloneCameraSnapshot,
  cloneScene,
  isCameraSnapshot,
  parseSceneFile,
  sceneFileChecksum,
  serializeSceneFile,
  type CameraSnapshot,
  type SceneObjectStyle,
  type SceneRecord,
  type SceneFileObjectRef,
} from '../domain/scenes';
import {
  applySuperposeToState,
  buildSuperposePlan,
  previewFromPlan,
  restoreObjectCoordinates,
  superposeRewriteError,
} from '../tools/superposeRun';
import {
  applySceneToState,
  findSceneByName,
  requireSceneById,
  snapshotScene,
} from '../tools/scenesRun';
import { atomIdentity, stripHydrogensFromSource, transformSourceCoordinates } from '../domain/sourceTransform';
import { applyTransformToAtoms } from '../domain/rigid';
import {
  buildEventLogJson,
  buildPmlDocument,
  validatePmlImport,
} from '../scripting/pml';
import { SessionHeadlessCompute } from './session/headlessCompute';
import type {
  ViewerAtomHit,
  ViewerCallbacks,
  ViewerContextMenuInfo,
  ViewerInteractionPointer,
  ViewerPointerInfo,
  ViewerPort,
} from '../engine/types';

const HISTORY_LIMIT = 100;
const SCRIPT_HISTORY_LIMIT = 2000;
const CONSOLE_LIMIT = 500;
const TOAST_DURATION_MS = 4000;
/** Maximum interval between two PyMOL clicks on the same target that counts as a double-click. */
export const PYMOL_DBLCLICK_MS = 250;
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
  targetKey: string;
  at: number;
  before: DomainState;
  beforeActiveResultId: string | null;
  beforeDirty: boolean;
  beforeRedo: UndoEntry[];
  undoEntry: UndoEntry;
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
  /** True once another commit landed while this batch was awaiting. */
  isStale: () => boolean;
  setActiveResult: (id: string | null) => void;
  setCameraSnapshot: (snapshot: unknown) => void;
  /** In atomic batches, irreversible viewer/UI effects are queued until commit. */
  deferEffect: (effect: () => Promise<void>) => boolean;
}

/**
 * A batch whose working copy was cloned before another commit landed can only
 * write back a state the user no longer has: it would resurrect whatever the
 * newer commit removed and file a second undo entry on the same pre-state.
 * The batch is dropped instead.
 */
const STALE_BATCH_MESSAGE =
  'Another change landed while this command was running, so its changes were discarded. Run it again.';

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

import { safeCsvCell } from '../tools/csv';

function csvEscape(value: string | number | undefined): string {
  return safeCsvCell(value);
}



function atomRefExpression(ref: MeasurePickRef): string {
  const terms: string[] = [`object ${quoteSel(ref.objectId)}`];
  if (ref.chain) terms.push(`chain ${quoteSel(ref.chain)}`);
  if (/^-?\d+[A-Za-z]?$/.test(ref.resi)) terms.push(`resi ${ref.resi}`);
  terms.push(`resn ${quoteSel(ref.resn)}`);
  terms.push(`name ${quoteSel(ref.name)}`);
  return `(${terms.join(' and ')})`;
}

interface MlpCommitParams {
  jobId: string;
  scaleId: string;
  paletteId: HydrophobicityPaletteId;
  range: [number, number];
  objectIds: string[];
  target: 'all' | 'selection';
  targetKeys: Record<string, string[]>;
  targetFingerprint: string;
  surfaceType: 'molecular-surface' | 'gaussian-surface';
  probeRadius: number;
  opacity: number;
  showLegend: boolean;
  layerId?: string;
  mode?: SurfaceComputeMode;
  participants?: HydrophobicitySurfaceLayer['participants'];
  replaceLayerIds?: string[];
}

interface MlpJobToken {
  jobId: string;
  objectId: string;
  objectRevision: number;
  selectionSignature: string;
  projectEpoch: number;
  lastProgress: number;
  commit: MlpCommitParams;
}

let mlpJobSeqCounter = 0;

function mlpSelectionSignature(selection: AtomSelection): string {
  const parts: string[] = [];
  for (const [objectId, keys] of selection.entries()) {
    if (keys.size > 0) parts.push(`${objectId}:${Array.from(keys).sort().join(',')}`);
  }
  parts.sort();
  return parts.join('|');
}

export type ViewerAdapterFactory = () => Promise<ViewerPort>;

async function defaultViewerAdapterFactory(): Promise<ViewerPort> {
  const { MolstarAdapter } = await import('../engine/molstarAdapter');
  return new MolstarAdapter();
}

let packageImportOwnerSeq = 0;

export class StudioSession implements StudioApi {
  private readonly createViewer: ViewerAdapterFactory;
  private domain: DomainState = emptyDomain();
  /**
   * Bumped by every assignment to `domain`. A command batch records the epoch
   * it started from, so it can tell that a concurrent commit overtook it.
   */
  private commitEpoch = 0;
  private viewerReady = false;
  private busy: { label: string; progress?: number } | null = null;
  private consoleLog: ConsoleEntry[] = [];
  private scriptLines: string[] = [];
  private events: CommandEventLogEntry[] = [];
  private eventSeq = 0;
  private viewerSignatures = new Map<string, string>();
  private commandHistory: string[] = [];
  private ghostEcho: string | null = null;
  private activeTool: ToolId | null = null;
  private toolPanel: ToolId | string | null = null;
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
  private readonly historyOwnerTokens = new WeakMap<object, string>();
  private historyOwnerSeq = 0;
  /** Tracked FieldRepository pairs (ownerId -> fieldKeys) acquired by this session. */
  private fieldOwnershipRefs = new Map<string, Set<string>>();

  private viewer: ViewerPort | null = null;
  private hydrophobMapCache = new HydrophobicityMapCache();
  private mlpComputeRunner: MlpComputeRunner;
  private projectEpoch = 0;
  private mlpActiveJob: { token: MlpJobToken; run: MlpComputeRun } | null = null;
  private readonly mlpJobStats = { started: 0, committed: 0, cancelled: 0, droppedStale: 0 };
  private mounting = false;
  private mountToken = 0;
  private loadedViewerIds = new Set<string>();
  private readonly headlessCompute = new SessionHeadlessCompute({
    viewerSourceFor: (obj) => this.viewerSourceFor(obj),
  });
  private viewerSyncQueued = false;
  private viewerSyncPromise: Promise<void> | null = null;
  private queuedSyncState: DomainState | null = null;
  private pendingPyMol: PendingPyMolClick | null = null;

  private outcomeSeq = 0;
  private logSeq = 0;
  private toastSeq = 0;
  private readonly listeners = new Set<() => void>();

  constructor(options: { createViewer?: ViewerAdapterFactory; mlpComputeRunner?: MlpComputeRunner } = {}) {
    this.createViewer = options.createViewer ?? defaultViewerAdapterFactory;
    this.mlpComputeRunner = options.mlpComputeRunner ?? createMlpComputeRunner();
    this.log('info', 'MolStudio core ready. Load a structure to begin.');
  }

  /** Test seam: swap the MLP compute runner (cancels any in-flight job first). */
  setMlpComputeRunnerForTests(runner: MlpComputeRunner | null): void {
    this.cancelActiveMlpJob();
    this.mlpComputeRunner = runner ?? createMlpComputeRunner();
  }

  // ---------------------------------------------------------------------------
  // View subscription
  // ---------------------------------------------------------------------------

  workspaceSelection(objectId: string, keys?: string[]): string[] {
    const object = this.domain.objects.find(item => item.id === objectId);
    if (!object) throw new Error('Workspace object was removed');
    if (keys) {
      const valid = new Set(object.atoms.map(atom => atom.key));
      if (keys.some(key => !valid.has(key))) throw new Error('Selection does not match the loaded structure');
      const next: AtomSelection = keys.length ? new Map([[objectId, new Set(keys)]]) : new Map();
      if (!selectionsEqual(next, this.domain.currentSelection)) {
        this.runDomainMutation(work => { work.currentSelection = next; return true; }, true);
      }
    }
    return [...(this.domain.currentSelection.get(objectId) ?? [])].sort();
  }

  pdbSnapshot(objectId: string) {
    const obj = this.domain.objects.find(candidate => candidate.id === objectId);
    if (!obj || obj.superpose || obj.format !== 'pdb') throw new Error('Expected an untransformed PDB object');
    return { text: obj.sourceText, name: obj.name, revision: obj.revision };
  }

  structureSnapshot(objectId: string): {
    text: string;
    format: 'pdb' | 'mmcif';
    name: string;
    revision: number;
  } {
    const obj = this.domain.objects.find(candidate => candidate.id === objectId);
    if (!obj) throw new Error(`Structure object '${objectId}' not found`);
    if (obj.superpose) {
      throw new Error(
        `'${obj.name}' carries a Superpose fit. Restore its coordinates before running a TMol job.`,
      );
    }
    if (obj.format !== 'pdb' && obj.format !== 'mmcif') {
      throw new Error('Expected an untransformed PDB or mmCIF object');
    }
    return { text: obj.sourceText, format: obj.format, name: obj.name, revision: obj.revision };
  }

  getView(): StudioViewState {
    return deriveView({
      domain: this.domain,
      viewerReady: this.viewerReady,
      busy: this.busy,
      consoleLog: this.consoleLog,
      scriptLines: this.scriptLines,
      events: this.events,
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
      hover: this.hoverHighlight,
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

  private recordEvent(
    source: CommandSource,
    command: string,
    compatibility: Compatibility,
    message: string,
    scriptLine?: string,
    note?: string,
  ): void {
    if (compatibility === 'exact') return;
    this.eventSeq += 1;
    const reason =
      note ??
      (compatibility === 'extension'
        ? 'Non-PyMOL extension command; only MolStudio executes it.'
        : compatibility === 'approximate'
          ? 'Approximate MolStudio mapping; not guaranteed PyMOL-equivalent.'
          : compatibility === 'unsupported'
            ? 'Unsupported operation.'
            : 'Unverified operation.');
    this.events = [
      ...this.events,
      {
        id: `evt-${this.eventSeq}`,
        timestamp: new Date().toISOString(),
        source,
        command,
        compatibility,
        message,
        ...(scriptLine ? { scriptLine } : {}),
        note: reason,
      },
    ].slice(-SCRIPT_HISTORY_LIMIT);
  }

  /** Record a successful GUI-initiated operation that has a PML-equivalent line. */
  private recordGuiOperation(line: string, message: string): void {
    const parsed = parseCommandLine(line);
    const spec = parsed ? getCommandSpec(parsed.name) : undefined;
    const compatibility = spec?.compatibility ?? 'extension';
    this.log('command', line, compatibility);
    if (message) this.log('output', message);
    this.appendScript(line, true);
    this.recordEvent('gui', parsed?.name ?? line, compatibility, message, line);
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
      v.setXRay(this.hoverHighlight);
    }
  }

  private updateTransientXRay(): void {
    this.applyTransientXRay(this.viewer);
  }

  /** True when the atom is currently rendered by at least one visible representation. */
  private isAtomShownInProjection(state: DomainState, objectId: string, key: string): boolean {
    if (state.objectVisible.get(objectId) === false) return false;
    const rec = state.masks.get(objectId);
    if (!rec) return false;
    return REP_KINDS.some((kind) => rec[kind]?.has(key) === true);
  }

  /**
   * Drop Measure hover/X-Ray/snap state that points at atoms hidden or removed
   * by a domain change (for example `hide everything` while X-Ray peeking).
   */
  private pruneMeasureTransients(): void {
    let drop = false;
    if (this.measureXray) {
      for (const [objectId, keys] of this.measureXray) {
        const obj = findObject(this.domain, objectId);
        if (!obj) {
          drop = true;
          break;
        }
        for (const key of keys) {
          if (!obj.byKey.has(key) || !this.isAtomShownInProjection(this.domain, objectId, key)) {
            drop = true;
            break;
          }
        }
        if (drop) break;
      }
    }
    if (!drop && this.snapRef) {
      const obj = findObject(this.domain, this.snapRef.objectId);
      if (
        !obj ||
        !obj.byKey.has(this.snapRef.key) ||
        !this.isAtomShownInProjection(this.domain, this.snapRef.objectId, this.snapRef.key)
      ) {
        drop = true;
      }
    }
    if (!drop) return;
    this.snap = null;
    this.snapRef = null;
    this.measureXray = null;
    this.xrayPeek = false;
    this.lastSnapKey = '';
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

  /**
   * The single place where the committed domain is replaced. Every caller goes
   * through here so the commit epoch always moves with the state, and a batch
   * that is still awaiting can see that it has been overtaken.
   */
  private commitDomain(next: DomainState): void {
    if (
      electrostaticsSurfaceLayers(this.domain.surfaceColoring).length > 0 &&
      electrostaticsSurfaceLayers(next.surfaceColoring).length === 0
    ) {
      emitElectrostaticsSurfaceCleared();
    }
    this.domain = next;
    this.commitEpoch += 1;
    if (this.mlpActiveJob && !this.isMlpJobTokenCurrent(this.mlpActiveJob.token, next)) {
      this.cancelActiveMlpJob();
    }
    this.syncFieldOwnership();
  }

  private historyOwnerIdFor(entry: UndoEntry): string {
    let token = this.historyOwnerTokens.get(entry);
    if (!token) {
      token = `${++this.historyOwnerSeq}`;
      this.historyOwnerTokens.set(entry, token);
    }
    return historyFieldOwner(token);
  }

  /** Current domain target atoms matching a hydrophobicity coloring's targetKeys. */
  private mlpTargetAtomsForColoring(coloring: HydrophobicitySurfaceLayer): AtomRecord[] {
    const out: AtomRecord[] = [];
    for (const obj of this.domain.objects) {
      const rawKeys = coloring.targetKeys[obj.id];
      if (!rawKeys || !rawKeys.length) continue;
      const keySet = new Set(rawKeys);
      for (const atom of obj.atoms) if (keySet.has(atom.key)) out.push(atom);
    }
    return out;
  }

  /** Cross-project / cross-structure guard for MLP field reuse on a domain layer. */
  private isMlpColoringTargetCurrent(coloring: HydrophobicitySurfaceLayer): boolean {
    if (!coloring.targetFingerprint) return true;
    return hydrophobicityStructureFingerprint(this.mlpTargetAtomsForColoring(coloring)) === coloring.targetFingerprint;
  }

  /** Currency guard for active ES layer field pinning (stale grids never pinned to active view). */
  private isEsLayerTargetCurrent(layer: ElectrostaticsSurfaceLayer): boolean {
    if (!layer.targetObjectId || !this.domain.objects.some((o) => o.id === layer.targetObjectId)) {
      return false;
    }
    if (!layer.targetFingerprint) return true;
    return this.getElectrostaticsFingerprintForObject(layer.targetObjectId) === layer.targetFingerprint;
  }

  /**
   * Single owner-sync point for field ownership across active view layers
   * (`surface-layer:<layerId>`), saved scenes (`scene:<id>`) and undo/redo
   * entries (`history:<token>`).
   */
  private syncFieldOwnership(): void {
    const desiredByOwner = new Map<string, Set<string>>();
    const addDesired = (owner: string, fieldKey: string | null) => {
      if (!fieldKey) return;
      let set = desiredByOwner.get(owner);
      if (!set) {
        set = new Set();
        desiredByOwner.set(owner, set);
      }
      set.add(fieldKey);
    };

    for (const layer of Object.values(normalizeSurfaceColoring(this.domain.surfaceColoring).layers)) {
      const owner = surfaceLayerFieldOwner(layer.layerId);
      const ok =
        layer.kind === 'electrostatics'
          ? this.isEsLayerTargetCurrent(layer)
          : this.isMlpColoringTargetCurrent(layer);
      if (ok) addDesired(owner, surfaceLayerFieldKey(layer));
    }

    for (const scene of this.domain.scenes) {
      const sc = normalizeSurfaceColoring(scene.surfaceColoring);
      for (const layer of Object.values(sc.layers)) {
        addDesired(sceneFieldOwner(scene.id), surfaceLayerFieldKey(layer));
      }
    }

    const collectEntryKeys = (entry: UndoEntry): string[] => {
      const keys = new Set<string>();
      const addC = (c: DomainState['surfaceColoring'] | undefined) => {
        for (const layer of Object.values(normalizeSurfaceColoring(c).layers)) {
          const k = surfaceLayerFieldKey(layer);
          if (k) keys.add(k);
        }
      };
      addC(entry.domain.surfaceColoring);
      for (const s of entry.domain.scenes) addC(s.surfaceColoring);
      return [...keys];
    };
    for (const entry of this.undoStack) {
      const owner = this.historyOwnerIdFor(entry);
      for (const k of collectEntryKeys(entry)) addDesired(owner, k);
    }
    for (const entry of this.redoStack) {
      const owner = this.historyOwnerIdFor(entry);
      for (const k of collectEntryKeys(entry)) addDesired(owner, k);
    }

    const nextTracked = new Map<string, Set<string>>();
    for (const [owner, keys] of desiredByOwner) {
      const held = new Set<string>();
      for (const key of keys) {
        if (fieldRepository.isHeldBy(key, owner) || fieldRepository.acquire(key, owner)) {
          held.add(key);
        }
      }
      if (held.size > 0) nextTracked.set(owner, held);
    }

    // Release any previously tracked pair that is no longer desired/held.
    for (const [owner, prevKeys] of this.fieldOwnershipRefs) {
      const nextKeys = nextTracked.get(owner);
      for (const key of prevKeys) {
        if (!nextKeys?.has(key)) fieldRepository.release(key, owner);
      }
    }
    this.fieldOwnershipRefs = nextTracked;
    // Legacy single-slot active-view owner is superseded by per-layer owners.
    fieldRepository.releaseOwner(VIEW_SURFACE_OWNER);
  }

  private runDomainMutation(
    fn: (work: DomainState) => boolean,
    undoable = true,
  ): boolean {
    this.commitPendingPyMolClick();
    const before = this.domain;
    const work = cloneDomain(this.domain);
    if (!fn(work)) return false;
    if (undoable) {
      this.undoStack.push({ domain: before, activeResultId: this.activeResultId });
      if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
      this.redoStack = [];
    }
    this.commitDomain(work);
    this.dirty = true;
    this.pruneMeasureTransients();
    if (this.activeResultId !== null && !this.domain.results.some((r) => r.id === this.activeResultId)) {
      this.activeResultId = null;
    }
    this.publish();
    if (this.viewer) this.scheduleViewerSync();
    return true;
  }

  /**
   * Commits a pending PyMOL single click: the first click already mutated the
   * selection and pushed its undo entry, so this only cancels the double-click
   * window and lets any other state change proceed on top of it.
   */
  private commitPendingPyMolClick(): void {
    const pending = this.pendingPyMol;
    if (!pending) return;
    this.pendingPyMol = null;
  }

  // ---------------------------------------------------------------------------
  // Command batch / transaction engine
  // ---------------------------------------------------------------------------

  private async runBatch(
    items: { line: string; source: CommandSource; lineNumber?: number; column?: number }[],
    atomic: boolean,
    allowHistory = true,
  ): Promise<CommandOutcomeView[]> {
    // Any batch that follows a PyMOL click (atomic command, script or recipe)
    // is a separate mutation: commit the pending click before it starts.
    this.commitPendingPyMolClick();
    const outcomes: CommandOutcomeView[] = [];
    let before = this.domain;
    let work = cloneDomain(this.domain);
    /** Commit epoch this batch was cloned from; the batch is stale once it moves. */
    let batchEpoch = this.commitEpoch;
    let stale = false;
    let staleLine: { line: string; lineNumber?: number; column?: number } | null = null;
    let changed = false;
    let activeResultOverride: string | null | undefined;
    const deferredScript: { line: string; echo: boolean }[] = [];
    const deferredCamera: unknown[] = [];
    const deferredEffects: (() => Promise<void>)[] = [];
    let failed = false;
    let cameraBefore: unknown;
    let hasCameraBefore = false;
    const eventStart = this.events.length;

    if (atomic) {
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
      if (this.commitEpoch !== batchEpoch) {
        // Another commit landed while this batch was awaiting. `before` and
        // `work` were cloned from a state that no longer exists, so committing
        // them would undo that change and leave a second undo entry on the
        // same pre-state. Losing this batch's partial work is the safe choice.
        stale = true;
        return;
      }
      this.undoStack.push({ domain: before, activeResultId: this.activeResultId });
      if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
      this.redoStack = [];
      this.commitDomain(work);
      batchEpoch = this.commitEpoch;
      this.dirty = true;
      this.pruneMeasureTransients();
      if (activeResultOverride !== undefined) {
        this.activeResultId = activeResultOverride;
        activeResultOverride = undefined;
      }
      if (this.activeResultId !== null && !this.domain.results.some((r) => r.id === this.activeResultId)) {
        this.activeResultId = null;
      }
      before = this.domain;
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
        const failedOutcome = this.failCommand(item.line, 'unsupported', errorMessage(error));
        if (item.lineNumber !== undefined) failedOutcome.line = item.lineNumber;
        if (item.column !== undefined) {
          const pos = (error as { position?: unknown }).position;
          failedOutcome.column = item.column + (typeof pos === 'number' ? pos : 0);
        }
        outcomes.push(failedOutcome);
        failed = true;
        break;
      }
      if (!parsed) continue;

      const spec = getCommandSpec(parsed.name);
      if (!spec) {
        const unknownOutcome = this.failCommand(
          item.line,
          'unsupported',
          `Unknown command '${parsed.name}'. Run "help" for the command list.`,
        );
        if (item.lineNumber !== undefined) {
          unknownOutcome.line = item.lineNumber;
          unknownOutcome.column = item.column ?? 1;
        }
        outcomes.push(unknownOutcome);
        failed = true;
        break;
      }

      const isHistory = parsed.name === 'undo' || parsed.name === 'redo';
      if (isHistory && !allowHistory) {
        // An atomic script rolls back as one transaction; undo/redo would
        // mutate the shared history stacks and cannot be rolled back with it.
        const failedOutcome = this.failCommand(
          item.line,
          spec.compatibility,
          `'${parsed.name}' cannot run inside an atomic script because it mutates the undo/redo history. Run it as a separate command after the script.`,
        );
        if (item.lineNumber !== undefined) failedOutcome.line = item.lineNumber;
        if (item.column !== undefined) failedOutcome.column = item.column ?? 1;
        outcomes.push(failedOutcome);
        failed = true;
        break;
      }
      if (isHistory) flush();
      if (this.commitEpoch !== batchEpoch) {
        // Another commit landed between two lines of this batch (or the flush
        // above refused an overtaken working copy). `work` no longer describes
        // the scene, so stop instead of running the rest against it.
        stale = true;
        staleLine = item;
        break;
      }

      const lineBefore = cloneDomain(work);
      const tx: CommandTx = {
        markChanged: () => {
          changed = true;
        },
        isChanged: () => changed,
        isStale: () => this.commitEpoch !== batchEpoch,
        setActiveResult: (id) => {
          if (!isHistory) activeResultOverride = id;
        },
        setCameraSnapshot: (snapshot) => {
          if (snapshot) deferredCamera.push(snapshot);
        },
        deferEffect: (effect) => {
          if (!atomic) return false;
          deferredEffects.push(effect);
          return true;
        },
      };
      const ctx = this.makeCommandContext(work, item.source, tx);

      let run: CommandRunResult | void;
      try {
        run = await spec.handler(ctx, parsed.args, parsed.rest);
      } catch (error) {
        work = lineBefore;
        const failedOutcome = this.failCommand(item.line, spec.compatibility, errorMessage(error));
        if (item.lineNumber !== undefined) {
          failedOutcome.line = item.lineNumber;
          failedOutcome.column = item.column ?? 1;
        }
        outcomes.push(failedOutcome);
        failed = true;
        break;
      }

      if (!isHistory && this.commitEpoch !== batchEpoch) {
        // Something else committed while this line was awaiting (a long job, a
        // viewer click, a load). `work` no longer describes the scene, so stop
        // here instead of running the rest of the batch against it.
        stale = true;
        staleLine = item;
        break;
      }
      const result: CommandRunResult = run ?? { status: 'ok', message: '' };
      const outcome: CommandOutcomeView = {
        id: this.nextOutcomeId(),
        status: result.status,
        compatibility: spec.compatibility,
        message: result.message,
        warnings: result.warnings ? [...result.warnings] : [],
        ...(result.protonationReport ? { protonationReport: result.protonationReport } : {}),
        ...(result.nTerminusReport ? { nTerminusReport: result.nTerminusReport } : {}),
        ...(item.lineNumber !== undefined ? { line: item.lineNumber } : {}),
        ...(item.column !== undefined ? { column: item.column } : {}),
      };
      this.log('command', trimmedRaw, spec.compatibility);
      if (result.message) this.log('output', result.message);
      if (result.warnings) {
        for (const warning of result.warnings) this.log('info', warning);
      }
      outcomes.push(outcome);
      if (
        result.status === 'ok' &&
        parsed.name !== 'help' &&
        parsed.name !== 'undo' &&
        parsed.name !== 'redo'
      ) {
        this.recordEvent(item.source, parsed.name, spec.compatibility, result.message, stripped);
      }

      if (isHistory) {
        before = cloneDomain(this.domain);
        work = cloneDomain(this.domain);
        changed = false;
        activeResultOverride = undefined;
        // `undo`/`redo` commit through the session themselves: that is this
        // batch's own work, so the fresh clone is not overtaken.
        batchEpoch = this.commitEpoch;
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
      // The whole batch is rolled back: drop the extension/approximate events
      // recorded for its earlier successful lines so the log matches the
      // committed Domain state (failed lines never record an event).
      this.events.length = eventStart;
      if (hasCameraBefore && this.viewer) {
        try {
          this.viewer.setCameraSnapshot(cameraBefore);
        } catch {
          // Camera rollback is best-effort.
        }
      }
    } else {
      flush();
      if (stale) {
        // flush() refused the overtaken working copy, so nothing this batch
        // did reached the scene; say so instead of reporting its lines as
        // applied.
        const staleOutcome = this.failCommand(
          staleLine?.line ?? '',
          'exact',
          STALE_BATCH_MESSAGE,
        );
        if (staleLine?.lineNumber !== undefined) staleOutcome.line = staleLine.lineNumber;
        if (staleLine?.column !== undefined) staleOutcome.column = staleLine.column;
        outcomes.push(staleOutcome);
      } else {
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
    }

    this.publish();
    if (this.viewer) {
      this.scheduleViewerSync();
      if (!stale && !(failed && atomic) && deferredCamera.length > 0 && this.viewerReady) {
        try {
          await this.requestViewerSync(this.domain);
          this.viewer.setCameraSnapshot(deferredCamera[deferredCamera.length - 1]);
        } catch {
          // Camera restore is best-effort.
        }
      }
    }
    if (!stale && !(failed && atomic) && deferredEffects.length > 0) {
      // Irreversible effects (focus/reset camera, PNG download, file picker)
      // only run once the atomic batch has committed; a failed batch drops
      // them entirely.
      if (this.viewer && this.viewerReady) {
        try {
          await this.requestViewerSync(this.domain);
        } catch {
          // Projection is best-effort; effects still run against the scene.
        }
      }
      for (const effect of deferredEffects) {
        try {
          await effect();
        } catch (error) {
          this.log('error', errorMessage(error));
        }
      }
    }
    return outcomes;
  }

  private makeCommandContext(state: DomainState, source: CommandSource, tx: CommandTx): CommandContext {
    return {
      state,
      source,
      markChanged: () => tx.markChanged(),
      isChanged: () => tx.isChanged(),
      isStale: () => tx.isStale(),
      resolveSelection: (expr) =>
        this.pruneSelection(evaluateSelectionText(expr, createSelectionEvalContext(state)), state),
      selectionText: (sel) => selectionToExpression(sel, state.objects),
      parseStructure: (params) => this.parseStructureFor(params, params.probe === true),
      focusAtoms: async (sel, options) => {
        const selection = cloneSelection(sel);
        if (
          tx.deferEffect(async () => {
            if (!this.viewerReady) return;
            await this.requestViewerSync(this.domain);
            if (this.viewer && this.viewerReady) this.viewer.focusSelection(selection, options);
          })
        ) {
          return;
        }
        if (!this.viewerReady) return;
        // Commands such as `zoom ligand` may run right after `fetch` (or in
        // the same script batch). Wait until the viewer has loaded the
        // objects and received the projection for this batch state, otherwise
        // Mol* has no atom positions yet and silently keeps the old camera.
        await this.requestViewerSync(state);
        if (this.viewer && this.viewerReady) {
          this.viewer.focusSelection(selection, options);
        }
      },
      resetCamera: async () => {
        if (
          tx.deferEffect(async () => {
            if (!this.viewerReady) return;
            await this.requestViewerSync(this.domain);
            if (this.viewer && this.viewerReady) this.viewer.resetCamera();
          })
        ) {
          return;
        }
        if (!this.viewerReady) return;
        await this.requestViewerSync(state);
        if (this.viewer && this.viewerReady) this.viewer.resetCamera();
      },
      turnCamera: async (axis, degrees) => {
        if (
          tx.deferEffect(async () => {
            if (!this.viewerReady) return;
            await this.requestViewerSync(this.domain);
            this.viewer?.turnCamera?.(axis, degrees);
          })
        ) {
          return;
        }
        if (!this.viewerReady) return;
        await this.requestViewerSync(state);
        this.viewer?.turnCamera?.(axis, degrees);
      },
      moveCamera: async (dx, dy, dz) => {
        if (
          tx.deferEffect(async () => {
            if (!this.viewerReady) return;
            await this.requestViewerSync(this.domain);
            this.viewer?.moveCamera?.(dx, dy, dz);
          })
        ) {
          return;
        }
        if (!this.viewerReady) return;
        await this.requestViewerSync(state);
        this.viewer?.moveCamera?.(dx, dy, dz);
      },
      orientSelection: async (sel) => {
        const selection = cloneSelection(sel);
        if (
          tx.deferEffect(async () => {
            if (!this.viewerReady) return;
            await this.requestViewerSync(this.domain);
            this.viewer?.orientSelection?.(selection);
          })
        ) {
          return;
        }
        if (!this.viewerReady) return;
        await this.requestViewerSync(state);
        this.viewer?.orientSelection?.(selection);
      },
      capturePng: async (options) => {
        if (!this.viewer || !this.viewerReady) {
          throw new Error('PNG capture requires the 3D viewer to be mounted.');
        }
        if (
          tx.deferEffect(async () => {
            await this.capturePngInternal(options);
          })
        ) {
          return;
        }
        await this.capturePngInternal(options);
      },
      openFilePicker: () => {
        if (
          tx.deferEffect(async () => {
            this.openFilePicker();
          })
        ) {
          return;
        }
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
      computeInteractions: async (ligand, cutoff) => {
        const v = this.viewer;
        if (v && this.viewerReady && v.isMounted()) {
          if (!v.computeInteractions) return null;
          await this.requestViewerSync(state);
          if (this.viewer !== v || !this.viewerReady || !v.computeInteractions) return null;
          return v.computeInteractions(cloneSelection(ligand), cutoff);
        }
        return this.headlessCompute.computeInteractions(state, ligand, cutoff);
      },
      describeInteractionThresholds: (cutoff) => {
        const v = this.viewer;
        if (v && this.viewerReady && v.isMounted()) {
          if (!v.describeInteractionThresholds) return null;
          return v.describeInteractionThresholds(cutoff);
        }
        return this.headlessCompute.describeInteractionThresholds(cutoff);
      },
      computeValenceHints: async (objectId) => {
        const v = this.viewer;
        if (v && this.viewerReady && v.isMounted()) {
          if (!v.computeValenceHints) return null;
          await this.requestViewerSync(state);
          if (this.viewer !== v || !this.viewerReady || !v.computeValenceHints) return null;
          return v.computeValenceHints(objectId);
        }
        return this.headlessCompute.computeValenceHints(state, objectId);
      },
      getCameraSnapshot: () => {
        if (!this.viewer || !this.viewerReady) return null;
        try {
          return this.viewer.getCameraSnapshot();
        } catch {
          return null;
        }
      },
      setCameraSnapshot: (snapshot) => {
        if (!snapshot) return;
        tx.setCameraSnapshot(snapshot);
      },
      undo: () => this.performUndo(),
      redo: () => this.performRedo(),
    };
  }

  private async parseStructureFor(
    params: ParsedStructureParams,
    probe = false,
  ): Promise<{ object: DomainObject; warnings: string[] }> {
    const format = params.format === 'unknown' ? detectFormat(params.sourceText, params.name) : params.format;
    const v = this.viewer;
    const canUseViewer = !!v && this.viewerReady && v.isMounted();
    // Probe parses validate a source through the real Mol* load path under a
    // transient id that is removed immediately: no bookkeeping, no projection,
    // no camera change, and the committed viewer scene stays untouched.
    const loadId = probe ? `__project_probe__${params.objectId}` : params.objectId;
    if (format === 'pdb') {
      const precheck = parsePdbText(params.sourceText);
      if (!canUseViewer) {
        // Headless/unit fallback: identical pure parser table, no viewer involved.
        const parsed = parsePdbStructureFallback(params.sourceText, params.objectId);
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
            bondTopologyStatus: 'inferred',
            warnings: [...precheck.warnings, ...parsed.warnings.filter((w) => !precheck.warnings.includes(w))],
            title: precheck.title ?? parsed.title,
            hasLigand: precheck.hasLigand || parsed.hasLigand,
            hasPlddt: precheck.hasPlddt,
          },
        });
      }
      const loaded = await v!.loadObject(loadId, {
        name: params.name,
        format: 'pdb',
        sourceText: params.sourceText,
      });
      if (probe) await v!.removeObject(loadId);
      if (this.viewer !== v) {
        throw new Error('The 3D viewer was unmounted while loading the structure.');
      }
      const rawAtoms = mergePdbAnnotations(loaded.rawAtoms, precheck);
      const table = finalizeAtoms(params.objectId, rawAtoms, loaded.bonds ?? []);
      const hasLigand = precheck.hasLigand || table.atoms.some((atom) => atom.isOrganic);
      const created = createDomainObject({
        id: params.objectId,
        name: params.name,
        format: 'pdb',
        sourceText: params.sourceText,
        sourceUrl: params.sourceUrl,
        sourceHash: params.sourceHash,
        revision: params.revision,
        info: {
          table,
          bondTopologyStatus: 'authoritative',
          warnings: precheck.warnings,
          title: precheck.title ?? loaded.title,
          hasLigand,
          hasPlddt: precheck.hasPlddt,
        },
      });
      if (!probe) {
        this.loadedViewerIds.add(params.objectId);
        this.viewerSignatures.set(params.objectId, this.viewerSignature(created.object));
        this.headlessCompute.invalidate(params.objectId);
      }
      return created;
    }
    if (!canUseViewer) {
      const { table, warnings, hasLigand, hasPlddt } = await this.headlessCompute.loadNonViewerMmcif(params, probe);
      const created = createDomainObject({
        id: params.objectId,
        name: params.name,
        format: 'mmcif',
        sourceText: params.sourceText,
        sourceUrl: params.sourceUrl,
        sourceHash: params.sourceHash,
        revision: params.revision,
        info: {
          table,
          bondTopologyStatus: 'authoritative',
          warnings,
          hasLigand,
          hasPlddt,
        },
      });
      return created;
    }
    const loaded = await v!.loadObject(loadId, {
      name: params.name,
      format: 'mmcif',
      sourceText: params.sourceText,
    });
    if (probe) await v!.removeObject(loadId);
    if (this.viewer !== v) {
      throw new Error('The 3D viewer was unmounted while loading the structure.');
    }
    const table = finalizeAtoms(params.objectId, loaded.rawAtoms, loaded.bonds ?? []);
    const hasLigand = table.atoms.some((atom) => atom.isOrganic);
    const hasPlddt =
      /alphafold|esmfold/i.test(params.sourceText.slice(0, 4000)) ||
      /_ma_qa_metric_local\./.test(params.sourceText);
    const warnings: string[] = [];
    if ((await detectMmcifModelCountAsync(params.sourceText)) > 1) warnings.push(MULTI_MODEL_WARNING);
    const created = createDomainObject({
      id: params.objectId,
      name: params.name,
      format: 'mmcif',
      sourceText: params.sourceText,
      sourceUrl: params.sourceUrl,
      sourceHash: params.sourceHash,
      revision: params.revision,
      info: {
        table,
        bondTopologyStatus: 'authoritative',
        warnings,
        title: loaded.title,
        hasLigand,
        hasPlddt,
      },
    });
    if (!probe) {
      this.loadedViewerIds.add(params.objectId);
      this.viewerSignatures.set(params.objectId, this.viewerSignature(created.object));
      this.headlessCompute.invalidate(params.objectId);
    }
    return created;
  }

  // ---------------------------------------------------------------------------
  // Selection expression helpers
  // ---------------------------------------------------------------------------

  private targetExpression(target: TargetRef): string {
    const state = this.domain;
    const sel = this.pruneSelection(resolveTargetSelection(target, state), state);
    if (selectionSize(sel) === 0) throw new Error('The target has no atoms.');
    const expression = targetToExpressionPure(target, state);
    if (!expression) throw new Error('The target has no atoms.');
    return expression;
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

  async executeScript(text: string, options?: { atomic?: boolean }): Promise<CommandOutcomeView[]> {
    const statements = splitScriptLines(text);
    if (statements.length === 0) return [];
    return await this.runBatch(
      statements.map((entry) => ({
        line: entry.line,
        source: 'script' as CommandSource,
        lineNumber: entry.lineNumber,
        column: entry.column,
      })),
      options?.atomic === true,
      options?.atomic !== true,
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
    if (this.redoStack.length > HISTORY_LIMIT) this.redoStack.shift();
    this.commitDomain(entry.domain);
    this.activeResultId =
      entry.activeResultId !== null && this.domain.results.some((r) => r.id === entry.activeResultId)
        ? entry.activeResultId
        : null;
    this.dirty = true;
    this.pruneMeasureTransients();
    return true;
  }

  private performRedo(): boolean {
    const entry = this.redoStack.pop();
    if (!entry) return false;
    this.undoStack.push({ domain: this.domain, activeResultId: this.activeResultId });
    this.commitDomain(entry.domain);
    this.activeResultId =
      entry.activeResultId !== null && this.domain.results.some((r) => r.id === entry.activeResultId)
        ? entry.activeResultId
        : null;
    this.dirty = true;
    this.pruneMeasureTransients();
    return true;
  }

  async undo(): Promise<void> {
    this.commitPendingPyMolClick();
    if (!this.performUndo()) return;
    if (this.viewer?.cancelClippingPreview) void this.viewer.cancelClippingPreview().catch(() => {});
    await this.restoreMlpSurfaceGridForCurrentDomain();
    this.publish();
    if (this.viewer) this.scheduleViewerSync();
    if (electrostaticsSurfaceLayers(this.domain.surfaceColoring).length > 0) emitElectrostaticsSceneRecalled();
  }

  async redo(): Promise<void> {
    this.commitPendingPyMolClick();
    if (!this.performRedo()) return;
    if (this.viewer?.cancelClippingPreview) void this.viewer.cancelClippingPreview().catch(() => {});
    await this.restoreMlpSurfaceGridForCurrentDomain();
    this.publish();
    if (this.viewer) this.scheduleViewerSync();
    if (electrostaticsSurfaceLayers(this.domain.surfaceColoring).length > 0) emitElectrostaticsSceneRecalled();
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
      if (token !== this.mountToken) {
        // A newer mount/unmount superseded this attempt: dispose the orphan.
        try {
          await adapter.unmount();
        } catch {
          // ignore
        }
        return;
      }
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
      this.viewerSignatures.clear();
      this.viewerReady = true;
      this.applyViewerMouseState(adapter);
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
      this.viewerSignatures.clear();
    this.viewerSyncQueued = false;
    this.queuedSyncState = null;
    this.commitPendingPyMolClick();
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

  private viewerSignature(obj: DomainObject): string {
    const sp = obj.superpose;
    const transform = sp
      ? `rigid:${sp.transform.rotation.join(',')}:${sp.transform.translation.join(',')}`
      : 'original';
    return `rev:${obj.revision}|${obj.sourceHash ?? ''}:${structureSignature(obj)}|${transform}`;
  }

  /** Source text and format actually loaded into Mol* (transformed after Superpose). */
  private viewerSourceFor(obj: DomainObject): {
    format: 'pdb' | 'mmcif';
    sourceText: string;
    signature: string;
  } {
    const format = (obj.format === 'unknown' ? detectFormat(obj.sourceText, obj.name) : obj.format) as
      | 'pdb'
      | 'mmcif';
    const signature = this.viewerSignature(obj);
    if (!obj.superpose) {
      return { format, sourceText: obj.sourceText, signature };
    }
    // Superpose prechecks rewrite support before committing (see superposeRun);
    // any failure here is a real error and must not silently show stale coordinates.
    const transformed = transformSourceCoordinates(
      format,
      obj.sourceText,
      obj.superpose.transform,
      obj.atoms.length,
      obj.atoms.map(atomIdentity),
    );
    return { format, sourceText: transformed.text, signature };
  }

  private async syncViewerWith(v: ViewerPort, state: DomainState): Promise<void> {
    const liveIds = new Set(state.objects.map((obj) => obj.id));
    for (const id of Array.from(this.loadedViewerIds)) {
      if (!liveIds.has(id)) {
        if (this.viewer === v) {
          await v.removeObject(id);
          this.loadedViewerIds.delete(id);
          this.viewerSignatures.delete(id);
        }
      }
    }
    for (const obj of state.objects) {
      if (this.viewer !== v) return;
      const source = this.viewerSourceFor(obj);
      if (this.loadedViewerIds.has(obj.id)) {
        if (this.viewerSignatures.get(obj.id) === source.signature) continue;
        await v.removeObject(obj.id);
        if (this.viewer !== v) return;
        await v.loadObject(obj.id, { name: obj.name, format: source.format, sourceText: source.sourceText });
        if (this.viewer !== v) return;
        this.viewerSignatures.set(obj.id, source.signature);
        continue;
      }
      await v.loadObject(obj.id, { name: obj.name, format: source.format, sourceText: source.sourceText });
      if (this.viewer !== v) return;
      this.loadedViewerIds.add(obj.id);
      this.viewerSignatures.set(obj.id, source.signature);
    }
    if (this.viewer !== v) return;
    v.project(deriveProjection(state));
    v.setSelection?.(state.currentSelection);
    this.applyTransientXRay(v);
  }

  // ---------------------------------------------------------------------------
  // Viewer pointer / context-menu callbacks
  // ---------------------------------------------------------------------------

  private pointerIntent(): 'navigate' | 'tool' {
    return this.activeTool === 'pick' || this.activeTool === 'measure' ? 'tool' : 'navigate';
  }

  private applyViewerMouseState(v: ViewerPort | null = this.viewer): void {
    if (!v) return;
    try {
      v.setMousePreset(this.profile.mousePreset);
      v.setFocusInteractionTypes?.(this.profile.focusInteractionTypes);
      v.setPointerIntent(this.pointerIntent());
      v.setPickGranularity?.(this.pickGranularity);
    } catch (error) {
      this.reportViewerError(errorMessage(error));
    }
  }

  private syncViewerPointerIntent(): void {
    const v = this.viewer;
    if (!v) return;
    try {
      v.setPointerIntent(this.pointerIntent());
    } catch (error) {
      this.reportViewerError(errorMessage(error));
    }
  }

  private makeViewerCallbacks(): ViewerCallbacks {
    return {
      onPointerMove: (info) => this.handlePointerMove(info),
      onPointerLeave: () => this.handlePointerLeave(),
      onClick: (info) => this.handleClick(info),
      onHover: () => {
        // Hover feedback is owned by Mol*'s HighlightLoci behavior in the adapter.
      },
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

    // Default: the atom under the cursor is the atom that gets measured. The CA
    // magnet (and the sidechain X-ray peek that goes with it) is opt-in because
    // it replaces the picked atom with a nearby one.
    const magnet = this.profile.enableXRayMeasurePeek;

    let objectId: string | null = null;
    let atom: AtomRecord | null = null;
    if (magnet) {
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
    }
    if (!atom && info.hit) {
      const looked = this.lookupAtom(info.hit);
      if (looked) {
        objectId = looked.object.id;
        atom = looked.atom;
        // Hovering a backbone atom on Cartoon should still show the CA magnet
        // tag even when the nearest CA sits just outside the 24 px magnet
        // radius (common on sparse loops at full-protein zoom).
        if (magnet && atom.isPolymer && BACKBONE_NAMES.has(atom.name) && atom.name !== 'CA') {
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

    let measureXray: Map<string, Set<string>> | null = null;
    if (magnet) {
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
      if (sideKeys.size > 0) measureXray = new Map([[objectId, sideKeys]]);
    }
    const showXray = measureXray !== null;
    this.measureXray = measureXray;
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
    // The clicked atom wins: `info.hit` comes from Mol*'s own pick of the
    // rendered representation, so the loci handed to the measurement manager
    // are exactly the atoms the user clicked. `snapRef` only fills in when the
    // click carried no hit (opt-in CA magnet, or a stale hover).
    if (info.hit) {
      const looked = this.lookupAtom(info.hit);
      if (looked) return { objectId: looked.object.id, atom: looked.atom };
    }
    if (this.snapRef) {
      const obj = findObject(this.domain, this.snapRef.objectId);
      const atom = obj?.byKey.get(this.snapRef.key);
      if (obj && atom) return { objectId: obj.id, atom };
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

  private handleClick(info: ViewerInteractionPointer): void {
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
      // Shift+left adds the clicked target at the active pick granularity; it
      // never focuses the camera. Shift+drag is intercepted by navigation.ts
      // for panning and never reaches this click path.
      if (hit) {
        const delta = this.selectionForGranularitySelection(hit.object, hit.atom, this.pickGranularity);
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
        // PyMOL-style blank click clears (sele), like clicking empty space in
        // the PyMOL viewer; it also ends any pending single-click window so a
        // later click on the same target toggles normally.
        this.commitPendingPyMolClick();
        if (selectionSize(this.domain.currentSelection) > 0) {
          this.runDomainMutation((work) => {
            work.currentSelection = new Map();
            return true;
          }, true);
          return;
        }
        if (hadOverlay) this.publish();
        return;
      }
      this.pymolSingleClick(hit.object, hit.atom, this.pickGranularity, info.timeStamp);
      return;
    }

    // Modern preset mirrors native Mol*: a plain click selects the clicked
    // residue into (sele) (the native SelectLoci mark renders it), the native
    // Camera.FocusLoci behavior focuses it and the native focus representation
    // shows ball-and-stick surroundings with non-covalent interactions. A
    // blank click deselects everything, like Mol*'s clickDeselectAllOnEmpty.
    if (!hit) {
      if (selectionSize(this.domain.currentSelection) > 0) {
        this.runDomainMutation((work) => {
          work.currentSelection = new Map();
          return true;
        }, true);
        return;
      }
      if (hadOverlay) this.publish();
      return;
    }
    const delta = this.selectionForGranularitySelection(hit.object, hit.atom, 'residue');
    if (!selectionsEqual(this.domain.currentSelection, delta)) {
      this.runDomainMutation((work) => {
        work.currentSelection = cloneSelection(delta);
        return true;
      }, true);
      return;
    }
    if (hadOverlay) this.publish();
  }

  private selectionForGranularitySelection(
    obj: DomainObject,
    atom: AtomRecord,
    granularity: PickGranularity,
  ): AtomSelection {
    return selectionForGranularity(obj, atom, granularity);
  }

  private pymolTargetKey(obj: DomainObject, atom: AtomRecord, granularity: PickGranularity): string {
    switch (granularity) {
      case 'atom':
        return `atom:${atom.key}`;
      case 'chain':
        return `chain:${obj.id}:${atom.chain}`;
      case 'object':
        return `object:${obj.id}`;
      case 'residue':
      default:
        return `residue:${obj.id}:${atom.residueKey}`;
    }
  }

  private pymolSingleClick(
    obj: DomainObject,
    atom: AtomRecord,
    granularity: PickGranularity,
    eventTime?: number,
  ): void {
    // Use the pointer event's own timestamp so a slow render between the two
    // clicks does not falsely widen/narrow the double-click window.
    const now = eventTime ?? Date.now();
    const targetKey = this.pymolTargetKey(obj, atom, granularity);
    const delta = selectionForGranularity(obj, atom, granularity);
    const pending = this.pendingPyMol;
    if (
      pending &&
      pending.objectId === obj.id &&
      pending.targetKey === targetKey &&
      now - pending.at <= PYMOL_DBLCLICK_MS
    ) {
      // Second click on the same target within the double-click window:
      // cancel the window, roll back the first click if its undo entry is
      // still on top, and focus the target immediately without toggling again.
      this.pendingPyMol = null;
      if (this.undoStack[this.undoStack.length - 1] === pending.undoEntry) {
        this.undoStack.pop();
        this.commitDomain(pending.before);
        this.activeResultId = pending.beforeActiveResultId;
        this.dirty = pending.beforeDirty;
        this.redoStack = pending.beforeRedo;
      }
      this.contextMenu = null;
      this.contextTarget = null;
      if (this.viewer && this.viewerReady) {
        try {
          this.viewer.focusSelection(cloneSelection(delta), {});
        } catch (error) {
          this.reportViewerError(errorMessage(error));
        }
      }
      this.publish();
      this.scheduleViewerSync();
      return;
    }

    // A pending click on another target (or outside the window) is committed
    // as a normal single click before this click toggles normally.
    this.commitPendingPyMolClick();
    const before = cloneDomain(this.domain);
    const beforeActive = this.activeResultId;
    const beforeDirty = this.dirty;
    const beforeRedo = this.redoStack;
    const work = cloneDomain(this.domain);
    work.currentSelection = compactSelection(selectionToggle(work.currentSelection, delta));
    const undoEntry: UndoEntry = { domain: before, activeResultId: beforeActive };
    this.undoStack.push(undoEntry);
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack = [];
    this.commitDomain(work);
    this.dirty = true;
    if (this.activeResultId !== null && !this.domain.results.some((r) => r.id === this.activeResultId)) {
      this.activeResultId = null;
    }
    const pendingClick: PendingPyMolClick = {
      objectId: obj.id,
      targetKey,
      at: now,
      before,
      beforeActiveResultId: beforeActive,
      beforeDirty,
      beforeRedo,
      undoEntry,
    };
    this.pendingPyMol = pendingClick;
    this.publish();
    this.scheduleViewerSync();
  }

  private handleContextMenu(info: ViewerContextMenuInfo): void {
    const hit = info.hit ? this.lookupAtom(info.hit) : null;
    let menu: ContextMenuState;
    let contextTarget: ContextTarget;

    if (!hit) {
      const actions: ContextAction[] = [
        { id: 'reset-camera', label: 'Reset camera' },
        { id: 'fit-all', label: 'Fit all' },
        { id: 'sep1', label: '', divider: true },
        { id: 'bg-white', label: 'White background' },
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
      const expression = selectionToExpression(selection, this.domain.objects);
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
    this.publish();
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
        // Update both the named 'pocket' selection and (sele) in one atomic batch
        // so the whole action is a single undo step.
        await this.runBatch(
          [
            { line: `select pocket, byres (polymer within 5 of ${expression})`, source: 'gui' },
            { line: 'select sele, pocket', source: 'gui' },
          ],
          true,
        );
        return;
      case 'interactions':
        await this.runGuiCommand(`interactions ${expression}, 5`);
        this.setDrawer(true, 'results');
        return;
      case 'measure-from': {
        const atom = target.atom;
        if (!atom || !target.objectId) return;
        this.commitPendingPyMolClick();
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
        this.syncViewerPointerIntent();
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
        await this.runGuiCommand(`show sticks, ${selectionToExpression(side, this.domain.objects)}`);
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
    this.commitPendingPyMolClick();
    const baseName = rawName.trim().replace(/\.(pdb|ent|cif|mmcif)$/i, '') || 'structure';
    const before = this.domain;
    const work = cloneDomain(this.domain);
    const existingIds = new Set(work.objects.map((obj) => obj.id));
    const objectId = makeObjectId(baseName, existingIds);
    // PyMOL auto-uniquifies repeated object names; keep names addressable by
    // selection expressions / commands instead of creating silent duplicates.
    const existingNames = new Set(work.objects.map((obj) => obj.name.toLowerCase()));
    let displayName = baseName;
    let suffix = 2;
    while (existingNames.has(displayName.toLowerCase())) displayName = `${baseName}-${suffix++}`;
    const format = detectFormat(text, hint ?? rawName);
    try {
      const parsed = await this.parseStructureFor({
        objectId,
        name: displayName,
        format,
        sourceText: text,
        sourceHash: hashText(text),
      });
      work.objects.push(parsed.object);
      work.objectVisible.set(parsed.object.id, true);
      // Default representation (`show cartoon, polymer`) is committed inside the
      // load's own transaction, so a single undo removes the object and its
      // cartoon together. Only this new object is touched.
      applyDefaultCartoon(work, parsed.object);
      this.undoStack.push({ domain: before, activeResultId: this.activeResultId });
      if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
      this.redoStack = [];
      this.commitDomain(work);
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

  /**
   * Explicitly register a cross-object covalent link between two existing
   * objects' atoms (never inferred from distance). Undoable domain mutation;
   * links are runtime-only and not persisted in project schema v1 files.
   */
  addInterObjectCovalentLink(
    a: InterObjectAtomRef,
    b: InterObjectAtomRef,
    options?: { source?: InterObjectCovalentLink['source']; order?: number },
  ): boolean {
    return this.runDomainMutation((work) =>
      addInterObjectCovalentLink(work, {
        a,
        b,
        source: options?.source ?? 'explicit',
        ...(options?.order !== undefined ? { order: options.order } : {}),
      }),
    );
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
    let isZip = /\.zip$/i.test(file.name);
    if (!isZip && typeof file.slice === 'function') {
      try {
        const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
        isZip = head.length === 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 3 && head[3] === 4;
      } catch {
        isZip = false;
      }
    }
    if (isZip) return this.openProjectPackageFile(file);
    let text: string;
    try {
      text = await readFileText(file);
    } catch (error) {
      const message = errorMessage(error);
      this.log('error', message);
      this.publish();
      throw error instanceof Error ? error : new Error(message);
    }
    return this.openProjectText(text);
  }

  async openProjectText(text: string): Promise<void> {
    let project: ProjectFile;
    try {
      project = parseProjectJson(text);
    } catch (error) {
      const message = errorMessage(error);
      this.log('error', message);
      this.publish();
      throw error instanceof Error ? error : new Error(message);
    }

    this.commitPendingPyMolClick();
    const v = this.viewer;
    let cameraBefore: unknown;
    let hasCameraBefore = false;
    if (v) {
      try {
        cameraBefore = v.getCameraSnapshot();
        hasCameraBefore = true;
      } catch {
        hasCameraBefore = false;
      }
    }
    // Structures loaded directly under their final id while parsing. On
    // success they are kept so each structure is loaded into the viewer once;
    // on failure they are removed and the committed scene/camera are restored.
    const directLoaded: string[] = [];
    try {
      const objects: DomainObject[] = [];
      for (const data of project.objects) {
        const format = data.format === 'unknown' ? detectFormat(data.sourceText, data.name) : data.format;
        // An id that already exists in the committed domain or viewer must not
        // be replaced before validation: probe-parse it under a transient id.
        const collision = !!findObject(this.domain, data.id) || this.loadedViewerIds.has(data.id);
        const parsed = await this.parseStructureFor({
          objectId: data.id,
          name: data.name,
          format,
          sourceText: data.sourceText,
          sourceUrl: data.sourceUrl,
          sourceHash: data.sourceHash,
          revision: data.revision,
        }, collision);
        if (!collision && this.loadedViewerIds.has(data.id)) directLoaded.push(data.id);
        objects.push(parsed.object);
      }
      const built = buildDomainFromProject(project, objects);
      // Legacy projects can contain a superpose transform whose source text
      // cannot be rewritten for the viewer (for example a multi-model file
      // saved before rewrite prechecks existed). Reject before committing so
      // the open-project UI reports the reason and the previous project stays.
      for (const obj of built.state.objects) {
        if (!obj.superpose) continue;
        const rewriteError = superposeRewriteError(obj, obj.superpose.transform);
        if (rewriteError) throw new Error(rewriteError);
      }
      this.projectEpoch += 1;
      this.cancelActiveMlpJob();
      fieldRepository.beginProjectEpoch();
      this.commitDomain(built.state);
      this.activeResultId =
        built.activeResultId !== null && built.state.results.some((r) => r.id === built.activeResultId)
          ? built.activeResultId
          : null;
      this.undoStack = [];
      this.redoStack = [];
      this.syncFieldOwnership();
      this.dirty = false;
      this.scriptLines = [];
      this.events = [];
      this.eventSeq = 0;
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
      this.sequenceVisible = project.ui?.sequenceVisible !== false;
      const activeTool = project.ui?.activeTool;
      this.activeTool = isToolId(activeTool) ? activeTool : null;
      this.profile = sanitizeProfile(project.profile);
      persistProfile(this.profile);
      this.applyViewerMouseState(this.viewer);
      // Reconcile the viewer scene: keep structures already loaded with the
      // new source, drop everything else (old objects and probe-parsed ids)
      // so the sync below loads each remaining structure exactly once.
      if (v && this.viewer === v) {
        const liveIds = new Set(this.domain.objects.map((o) => o.id));
        const keep = new Set(directLoaded);
        for (const id of Array.from(this.loadedViewerIds)) {
          if (keep.has(id) && liveIds.has(id)) continue;
          await v.removeObject(id);
          this.loadedViewerIds.delete(id);
          this.viewerSignatures.delete(id);
        }
      }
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
      this.scheduleLegacyMissingFieldCheck(project, fieldRepository.getProjectEpoch());
    } catch (error) {
      const message = errorMessage(error);
      this.log('error', message);
      this.publish();
      if (v && this.viewer === v) {
        for (const id of directLoaded) {
          try {
            await v.removeObject(id);
          } catch {
            // Best effort: the sync below reloads whatever is missing.
          }
          this.loadedViewerIds.delete(id);
          this.viewerSignatures.delete(id);
        }
        if (hasCameraBefore) {
          try {
            v.setCameraSnapshot(cameraBefore);
          } catch {
            // Camera rollback is best-effort.
          }
        }
        void this.requestViewerSync(this.domain);
      }
      throw error instanceof Error ? error : new Error(message);
    }
  }

  serializeCurrentProjectJson(): { projectName: string; json: string } {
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
    return {
      projectName: data.projectName || 'molstudio-project',
      json: JSON.stringify(data, null, 2),
    };
  }

  async saveProject(): Promise<void> {
    this.commitPendingPyMolClick();
    const { projectName, json } = this.serializeCurrentProjectJson();
    downloadBlob(`${slugifyName(projectName)}.molstudio.json`, new Blob([json], {
      type: 'application/json',
    }));
    this.dirty = false;
    void clearAutosaveDraft();
    this.showToast('success', 'Project saved.');
  }

  /**
   * For JSON-only projects (no bundled field binaries): try IndexedDB cache for
   * referenced grids not already in memory and mark genuinely missing fields so
   * existing recovery banners (`es-cache-status` / `hydrophob-cache-status`) show.
   */
  private scheduleLegacyMissingFieldCheck(project: ProjectFile, epoch: number): void {
    const usages = collectFieldUsages({ surfaceColoring: project.surfaceColoring, scenes: project.scenes });
    if (!usages.length) return;
    void (async () => {
      for (const usage of usages) {
        if (fieldRepository.getProjectEpoch() !== epoch) return;
        if (fieldRepository.has(usage.fieldKey)) continue;
        try {
          const kind: FieldKind = usage.kind === 'unknown' ? (usage.fieldKey.startsWith('mlp:') ? 'mlp' : 'es') : usage.kind;
          if (kind === 'es') {
            await fieldRepository.loadFromCache('es', usage.fieldKey, {
              isCurrent: () => fieldRepository.getProjectEpoch() === epoch,
            });
          } else {
            await fieldRepository.loadFromCache('mlp', usage.fieldKey, {
              isCurrent: () => fieldRepository.getProjectEpoch() === epoch,
            });
          }
        } catch {
          // Cache read failure falls through to missing status below.
        }
        if (fieldRepository.getProjectEpoch() !== epoch) return;
        if (!fieldRepository.has(usage.fieldKey)) {
          setSurfaceGridCacheStatus(
            usage.fieldKey,
            'missing',
            `Field resource '${usage.fieldKey}' is missing from browser cache. Use Recalculate or Import .dx to recover.`,
          );
          this.publish();
        }
      }
    })();
  }

  private async resolveFieldForPackageExport(
    fieldKey: string,
    kindHint: FieldKind | 'unknown',
  ): Promise<ResolvedExportField | null> {
    const kind: FieldKind =
      kindHint !== 'unknown'
        ? kindHint
        : (fieldRepository.getMeta(fieldKey)?.kind ?? (fieldKey.startsWith('mlp:') ? 'mlp' : 'es'));
    try {
      if (kind === 'es') {
        let sampler = fieldRepository.peekSampler(fieldKey, true);
        if (!sampler) {
          await fieldRepository.loadFromCache('es', fieldKey, { preferMemory: true }).catch(() => null);
          sampler = fieldRepository.peekSampler(fieldKey, true);
        }
        return sampler ? { fieldKey, kind: 'es', grid: sampler.grid } : null;
      }
      let field = fieldRepository.peekMlpField(fieldKey, true);
      if (!field || !isMlpFieldConsistentWithKey(field, fieldKey)) {
        await fieldRepository
          .loadFromCache('mlp', fieldKey, {
            preferMemory: true,
            validate: (candidate) => isMlpFieldConsistentWithKey(candidate, fieldKey),
          })
          .catch(() => null);
        field = fieldRepository.peekMlpField(fieldKey, true);
      }
      return field ? { fieldKey, kind: 'mlp', field } : null;
    } catch {
      return null;
    }
  }

  async planProjectPackageExport(): Promise<MissingResourceRecord[]> {
    const { json } = this.serializeCurrentProjectJson();
    const usages = collectFieldUsages(JSON.parse(json) as unknown);
    const missing: MissingResourceRecord[] = [];
    for (const usage of usages) {
      const resolved = await this.resolveFieldForPackageExport(usage.fieldKey, usage.kind);
      if (!resolved) missing.push({ fieldKey: usage.fieldKey, kind: usage.kind, usedBy: usage.usedBy });
    }
    return missing;
  }

  async exportProjectPackage(
    options: { allowIncomplete?: boolean; recomputeMissing?: boolean } = {},
  ): Promise<{
    filename: string;
    incomplete: boolean;
    missingResources: MissingResourceRecord[];
    bytes: Uint8Array;
  }> {
    this.commitPendingPyMolClick();
    let { projectName, json } = this.serializeCurrentProjectJson();
    const computeMissing = async (projectJson: string): Promise<MissingResourceRecord[]> => {
      const usages = collectFieldUsages(JSON.parse(projectJson) as unknown);
      const missing: MissingResourceRecord[] = [];
      for (const usage of usages) {
        if (!(await this.resolveFieldForPackageExport(usage.fieldKey, usage.kind))) {
          missing.push({ fieldKey: usage.fieldKey, kind: usage.kind, usedBy: usage.usedBy });
        }
      }
      return missing;
    };

    let missing = await computeMissing(json);
    if (missing.length > 0 && options.recomputeMissing) {
      const missingKeys = new Set(missing.map((m) => m.fieldKey));
      const mlpLayers = hydrophobicitySurfaceLayers(this.domain.surfaceColoring).filter(
        (layer) => isMlpScaleId(layer.scaleId) && layer.fieldKey && missingKeys.has(layer.fieldKey),
      );
      for (const layer of mlpLayers) {
        try {
          await this.setHydrophobicitySurface({
            scaleId: layer.scaleId,
            paletteId: layer.paletteId as HydrophobicityPaletteId,
            range: [layer.domain[0], layer.domain[1]],
            target: layer.target,
            objectIds: [...layer.objectIds],
            showLegend: layer.showLegend,
            replaceLayerIds: [layer.layerId],
          });
        } catch {
          // Recompute failed (cancelled or unavailable); remaining fields stay missing.
        }
      }
      ({ projectName, json } = this.serializeCurrentProjectJson());
      missing = await computeMissing(json);
    }

    if (missing.length > 0 && !options.allowIncomplete) {
      const keys = missing.map((m) => m.fieldKey).join(', ');
      throw new ProjectPackageError(
        'INCOMPLETE_PACKAGE',
        `Export incomplete: missing ${missing.length} field resource(s) (${keys}). Recompute them or explicitly choose to export an incomplete package.`,
        { missingResources: missing },
      );
    }

    const usages = collectFieldUsages(JSON.parse(json) as unknown);
    const resolvedFields: ResolvedExportField[] = [];
    for (const usage of usages) {
      const resolved = await this.resolveFieldForPackageExport(usage.fieldKey, usage.kind);
      if (resolved) resolvedFields.push(resolved);
    }

    const { bytes, manifest } = assembleProjectPackage({ projectJson: json, resolvedFields, missingResources: missing });
    const filename = `${slugifyName(projectName)}${PROJECT_PACKAGE_EXTENSION}`;
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    downloadBlob(filename, new Blob([buffer], { type: PROJECT_PACKAGE_MIME }));
    if (manifest.incomplete) {
      this.showToast(
        'warning',
        `Exported incomplete project package with ${manifest.missingResources.length} missing field resource(s): ${manifest.missingResources.map((m) => m.fieldKey).join(', ')}.`,
      );
    } else {
      this.showToast('success', 'Project package exported.');
    }
    return { filename, incomplete: manifest.incomplete, missingResources: manifest.missingResources, bytes };
  }

  async openProjectPackageFile(file: File): Promise<void> {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch (error) {
      const message = `Failed to read project package file '${file.name}': ${errorMessage(error)}`;
      this.showToast('error', message);
      throw new Error(message);
    }
    return this.openProjectPackageBytes(bytes);
  }

  /**
   * Atomic package import:
   * 1. Verify ZIP bounds, CRC32, SHA-256, manifest schema/version, structure source
   *    files, field dimensions, byte lengths, grid validity and content keys in
   *    memory (`inspectProjectPackage`) — zero session/repository side effects.
   * 2. Register verified fields into #65 FieldRepository with explicit fieldKeys
   *    and persist to IndexedDB. If registration fails, invalidate only newly
   *    added keys and leave current project/domain/undo untouched.
   * 3. Swap domain + scenes atomically via `openProjectText` (which builds all
   *    structures before `commitDomain`, and rolls back viewer state on failure).
   * 4. Re-pin imported grids after epoch bump, re-insert any evicted entries and
   *    surface `missing` recovery state for fields declared incomplete.
   */
  async openProjectPackageBytes(bytes: Uint8Array): Promise<void> {
    let inspection: ProjectPackageInspection;
    try {
      inspection = await inspectProjectPackage(bytes);
    } catch (error) {
      const message = `Project package rejected (current project unchanged): ${errorMessage(error)}`;
      this.showToast('error', message);
      throw error instanceof Error ? error : new Error(message);
    }

    const tempOwner = `package-import:${++packageImportOwnerSeq}`;
    const newlyAdded: string[] = [];
    const persistPromises: Promise<boolean>[] = [];
    try {
      for (const item of inspection.fields) {
        if (!fieldRepository.has(item.fieldKey)) newlyAdded.push(item.fieldKey);
        const res = fieldRepository.register({
          kind: item.kind,
          ...(item.grid ? { grid: item.grid } : {}),
          ...(item.field ? { field: item.field } : {}),
          fieldKey: item.fieldKey,
          persist: true,
          ownerId: tempOwner,
          ...(item.structureFingerprint ? { structureFingerprint: item.structureFingerprint } : {}),
          ...(item.targetFingerprint ? { targetFingerprint: item.targetFingerprint } : {}),
        });
        if (res.persisted) persistPromises.push(res.persisted);
      }
    } catch (error) {
      fieldRepository.releaseOwner(tempOwner);
      for (const key of newlyAdded) fieldRepository.invalidate(key);
      const message = `Project package field registration failed (current project unchanged): ${errorMessage(error)}`;
      this.showToast('error', message);
      throw error instanceof Error ? error : new Error(message);
    }

    await Promise.allSettled(persistPromises);

    try {
      await this.openProjectText(inspection.projectText);
    } catch (error) {
      fieldRepository.releaseOwner(tempOwner);
      for (const key of newlyAdded) {
        if (!fieldRepository.getOwners(key).includes(VIEW_SURFACE_OWNER)) fieldRepository.invalidate(key);
      }
      throw error;
    }

    // `openProjectText` bumped the repository epoch and cleared temporary owners.
    for (const item of inspection.fields) {
      if (!fieldRepository.has(item.fieldKey)) {
        fieldRepository.register({
          kind: item.kind,
          ...(item.grid ? { grid: item.grid } : {}),
          ...(item.field ? { field: item.field } : {}),
          fieldKey: item.fieldKey,
          persist: false,
          ...(item.structureFingerprint ? { structureFingerprint: item.structureFingerprint } : {}),
          ...(item.targetFingerprint ? { targetFingerprint: item.targetFingerprint } : {}),
        });
      }
    }
    this.syncFieldOwnership();
    fieldRepository.releaseOwner(tempOwner);

    const epochAtImport = fieldRepository.getProjectEpoch();
    for (const missing of inspection.missingResources) {
      if (fieldRepository.has(missing.fieldKey)) continue;
      setSurfaceGridCacheStatus(
        missing.fieldKey,
        'missing',
        `Field resource '${missing.fieldKey}' is missing from this package. Use Recalculate or Import .dx to recover.`,
      );
      // Also try IndexedDB in case this browser already has the exact grid cached.
      void (async () => {
        try {
          const kind: FieldKind = missing.kind === 'unknown' ? (missing.fieldKey.startsWith('mlp:') ? 'mlp' : 'es') : missing.kind;
          if (kind === 'es') {
            await fieldRepository.loadFromCache('es', missing.fieldKey, {
              isCurrent: () => fieldRepository.getProjectEpoch() === epochAtImport && !fieldRepository.has(missing.fieldKey),
            });
          } else {
            await fieldRepository.loadFromCache('mlp', missing.fieldKey, {
              isCurrent: () => fieldRepository.getProjectEpoch() === epochAtImport && !fieldRepository.has(missing.fieldKey),
            });
          }
        } catch {
          // Keep missing status.
        }
        if (fieldRepository.getProjectEpoch() !== epochAtImport || fieldRepository.has(missing.fieldKey)) return;
        setSurfaceGridCacheStatus(missing.fieldKey, 'missing');
        this.publish();
      })();
    }

    if (inspection.manifest.incomplete || inspection.missingResources.length > 0) {
      this.showToast(
        'warning',
        `Opened incomplete project package: ${inspection.missingResources.length} field resource(s) missing (${inspection.missingResources.map((m) => m.fieldKey).join(', ') || 'see manifest'}).`,
      );
    } else {
      this.showToast('success', 'Project package opened.');
    }
    this.publish();
  }

  async newProject(): Promise<void> {
    this.commitPendingPyMolClick();
    this.projectEpoch += 1;
    this.cancelActiveMlpJob();
    fieldRepository.beginProjectEpoch();
    this.commitDomain(emptyDomain());
    this.undoStack = [];
    this.redoStack = [];
    this.syncFieldOwnership();
    this.activeResultId = null;
    void clearAutosaveDraft();
    this.scriptLines = [];
    this.events = [];
    this.eventSeq = 0;
    this.ghostEcho = null;
    this.loadedViewerIds.clear();
    this.viewerSignatures.clear();
    this.dirty = false;
    this.busy = null;
    this.activeTool = null;
    this.toolPanel = null;
    this.drawer = { open: false, tab: 'console' };
    this.resetInteractionState();
    this.syncViewerPointerIntent();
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
      this.viewerSignatures.clear();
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
    const delta = this.pruneSelection(resolveTargetSelection(target, this.domain));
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
    const expression = selectionToExpression(this.domain.currentSelection, this.domain.objects);
    this.saveNamedSelection(trimmed, expression, this.domain.currentSelection);
  }

  getSelectionPreview(expression: string): SelectionPreview {
    const sel = evaluateSelectionText(expression, createSelectionEvalContext(this.domain));
    return selectionCounts(sel, this.domain.objects);
  }

  async applySelectionExpression(expression: string): Promise<void> {
    const sel = this.pruneSelection(
      evaluateSelectionText(expression, createSelectionEvalContext(this.domain)),
      this.domain,
    );
    if (selectionsEqual(this.domain.currentSelection, sel)) return;
    this.runDomainMutation((work) => {
      work.currentSelection = cloneSelection(sel);
      return true;
    }, true);
  }

  async saveSelectionExpression(name: string, expression: string): Promise<void> {
    const trimmed = name.trim();
    validateSelectionName(trimmed);
    const sel = this.pruneSelection(
      evaluateSelectionText(expression, createSelectionEvalContext(this.domain)),
      this.domain,
    );
    this.saveNamedSelection(trimmed, expression, sel);
  }

  private saveNamedSelection(name: string, expression: string, members: AtomSelection): void {
    this.runDomainMutation((work) => {
      const existing = work.selections.find((sel) => sel.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        const same = existing.expression === expression && selectionsEqual(existing.members, members);
        if (same && existing.name === name) return false;
        existing.name = name;
        existing.expression = expression;
        existing.members = cloneSelection(members);
        existing.source = 'command';
        return true;
      }
      work.selections.push({
        id: nextId(work, 'selection'),
        name,
        expression,
        source: 'command',
        members: cloneSelection(members),
        highlightEnabled: false,
      });
      return true;
    }, true);
  }

  async focusTarget(target: TargetRef): Promise<void> {
    const sel = this.pruneSelection(resolveTargetSelection(target, this.domain));
    if (selectionSize(sel) === 0 || !this.viewer || !this.viewerReady) return;
    this.viewer.focusSelection(sel, {});
  }

  highlightTarget(target: TargetRef, on: boolean): void {
    if (!on) {
      this.setHoverHighlight(null);
      return;
    }
    this.setHoverHighlight(this.pruneSelection(resolveTargetSelection(target, this.domain)));
  }

  // ---------------------------------------------------------------------------
  // StudioApi: representations & colors
  // ---------------------------------------------------------------------------

  private static readonly REP_KINDS: RepKind[] = [
    'cartoon',
    'sticks',
    'spheres',
    'surface',
    'lines',
    'ribbon',
    'labels',
    'dots',
    'mesh',
  ];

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

  async colorRep(target: TargetRef, kind: RepKind, color: string): Promise<void> {
    const expression = this.targetExpression(target);
    await this.runGuiCommand(`set ${REP_COLOR_SETTINGS[kind]}, ${quoteWord(color)}, ${expression}`);
  }

  async clearRepColor(target: TargetRef, kind: RepKind): Promise<void> {
    const expression = this.targetExpression(target);
    await this.runGuiCommand(`unset ${REP_COLOR_SETTINGS[kind]}, ${expression}`);
  }

  // ---------------------------------------------------------------------------
  // Hydrophobicity / lipophilicity surface coloring (domain-owned; domain atom colors & masks untouched)

  async setHydrophobicitySurface(
    request: HydrophobicitySurfaceRequest = {},
  ): Promise<HydrophobicitySurfaceStatus> {
    const scale = getHydrophobicityScale(request.scaleId ?? DEFAULT_HYDROPHOBICITY_SCALE_ID);
    const paletteId: HydrophobicityPaletteId =
      request.paletteId && HYDROPHOBICITY_PALETTE_IDS.has(request.paletteId)
        ? request.paletteId
        : defaultPaletteForScale(scale.id);
    const range = normalizeHydrophobicityRange(request.range ?? defaultRangeForScale(scale.id));
    const target = request.target ?? 'all';
    const mode: SurfaceComputeMode = request.mode === 'combined' ? 'combined' : 'independent';
    const state = this.domain;
    const explicitIds = request.objectIds ? new Set(request.objectIds) : null;

    const targetKeys: Record<string, string[]> = {};
    for (const obj of state.objects) {
      if (explicitIds ? !explicitIds.has(obj.id) : target === 'all' && state.objectVisible.get(obj.id) === false) continue;
      const sel = target === 'selection' ? state.currentSelection.get(obj.id) : null;
      if (target === 'selection' && (!sel || sel.size === 0)) continue;
      const keys: string[] = [];
      for (const atom of obj.atoms) {
        if (!atom.isPolymer || atom.isSolvent) continue;
        if (sel && !sel.has(atom.key)) continue;
        keys.push(atom.key);
      }
      if (keys.length) targetKeys[obj.id] = keys;
    }

    const objectIds = Object.keys(targetKeys);
    if (objectIds.length === 0) {
      throw new Error(
        target === 'selection'
          ? 'Current selection contains no polymer residues. Select polymer residues before enabling hydrophobicity.'
          : 'No visible polymer objects available for hydrophobicity surface.',
      );
    }

    const prevColoring = state.surfaceColoring;
    const prevLayer =
      firstSurfaceLayer(prevColoring, 'hydrophobicity') ??
      hydrophobicitySurfaceLayers(prevColoring)[0] ??
      null;
    const surfaceType = request.surfaceType ?? prevSurfaceTypeOf(prevLayer);
    const probeRadius = request.probeRadius ?? prevProbeRadiusOf(prevLayer);
    const opacity = request.opacity ?? prevOpacityOf(prevLayer);
    const showLegend = request.showLegend ?? prevLayer?.showLegend ?? true;

    const atomsForKeys = (keysByObj: Record<string, string[]>): AtomRecord[] => {
      const out: AtomRecord[] = [];
      for (const obj of state.objects) {
        const keys = keysByObj[obj.id];
        if (!keys) continue;
        const keySet = new Set(keys);
        for (const atom of obj.atoms) if (keySet.has(atom.key)) out.push(atom);
      }
      return out;
    };

    interface HydroDraft {
      layerId: string;
      ids: string[];
      keys: Record<string, string[]>;
      atoms: AtomRecord[];
      participants: HydrophobicitySurfaceLayer['participants'];
    }
    const drafts: HydroDraft[] = [];
    const mlpOpts = {
      ...(request.maxGridBytes !== undefined ? { maxGridBytes: request.maxGridBytes } : {}),
      ...(request.spacing !== undefined ? { spacing: request.spacing } : {}),
      ...(request.maxDistance !== undefined ? { maxDistance: request.maxDistance } : {}),
      ...(request.gridMargin !== undefined ? { gridMargin: request.gridMargin } : {}),
    };

    if (mode === 'combined') {
      const combinedAtoms = atomsForKeys(targetKeys);
      drafts.push({
        layerId: combinedHydroLayerId(scale.id, objectIds),
        ids: [...objectIds],
        keys: targetKeys,
        atoms: combinedAtoms,
        participants: objectIds.map((id) => ({
          objectId: id,
          revision: findObject(state, id)!.revision,
          fingerprint: hydrophobicityStructureFingerprint(atomsForKeys({ [id]: targetKeys[id]! })),
        })),
      });
    } else {
      for (const objId of objectIds) {
        const obj = findObject(state, objId)!;
        const subKeys = { [objId]: targetKeys[objId]! };
        drafts.push({
          layerId: hydroLayerIdForObject(scale.id, objId),
          ids: [objId],
          keys: subKeys,
          atoms: atomsForKeys(subKeys),
          participants: [{ objectId: objId, revision: obj.revision }],
        });
      }
    }

    const draftIds = drafts.map((d) => d.layerId);
    const replaceIdsBase = (request.replaceLayerIds ?? []).filter((id) => !draftIds.includes(id));

    if (isMlpScaleId(scale.id)) {
      // Validate budget/geometry synchronously for every draft before starting any worker job.
      for (const d of drafts) planMlpField(d.atoms, mlpOpts);
      // Sequential jobs share the single worker slot without superseding each other.
      for (let i = 0; i < drafts.length; i++) {
        const d = drafts[i]!;
        await this.startMlpSurfaceJob(
          {
            scaleId: scale.id,
            paletteId,
            range: [range[0], range[1]],
            objectIds: d.ids,
            target,
            targetKeys: d.keys,
            surfaceType,
            probeRadius,
            opacity,
            showLegend,
            layerId: d.layerId,
            mode,
            participants: d.participants,
            replaceLayerIds: i === 0 ? replaceIdsBase : [],
          },
          d.atoms,
          mlpOpts,
        );
      }
      return this.getHydrophobicitySurface();
    }

    this.cancelActiveMlpJob();

    this.runDomainMutation((work) => {
      const sc = cloneSurfaceColoring(work.surfaceColoring);
      for (const id of replaceIdsBase) delete sc.layers[id];
      for (const d of drafts) {
        sc.layers[d.layerId] = {
          kind: 'hydrophobicity',
          layerId: d.layerId,
          scaleId: scale.id,
          paletteId,
          domain: [range[0], range[1]],
          objectIds: [...d.ids],
          target,
          targetKeys: { ...d.keys },
          surfaceType,
          probeRadius,
          opacity,
          visible: true,
          mode,
          participants: d.participants,
          showLegend,
        };
      }
      sc.activeLayerId = draftIds[draftIds.length - 1] ?? sc.activeLayerId ?? null;
      work.surfaceColoring = sc;
      return true;
    }, true);
    fieldRepository.releaseOwner(VIEW_SURFACE_OWNER);
    return this.getHydrophobicitySurface();
  }

  /**
   * Validate budget/geometry synchronously (before any grid allocation or job
   * post), supersede any previous in-flight MLP job, then compute in a Worker.
   * Rejects with an `AbortError` when cancelled or superseded without touching
   * the existing surfaceColoring or grid store.
   */
  private async startMlpSurfaceJob(
    params: Omit<MlpCommitParams, 'jobId' | 'targetFingerprint'>,
    targetAtoms: readonly AtomRecord[],
    planOptions: Parameters<typeof planMlpField>[1],
  ): Promise<HydrophobicitySurfaceStatus> {
    const plan = planMlpField(targetAtoms, planOptions);
    this.cancelActiveMlpJob();

    const jobId = `mlp-job-${++mlpJobSeqCounter}`;
    const targetObject = findObject(this.domain, params.objectIds[0]!);
    const token: MlpJobToken = {
      jobId,
      objectId: params.objectIds[0]!,
      objectRevision: targetObject?.revision ?? -1,
      selectionSignature: mlpSelectionSignature(this.domain.currentSelection),
      projectEpoch: this.projectEpoch,
      lastProgress: 0,
      commit: { ...params, jobId, targetFingerprint: hydrophobicityStructureFingerprint(targetAtoms) },
    };

    const run = this.mlpComputeRunner(
      { jobId, plan },
      {
        onProgress: (fraction) => {
          if (this.mlpActiveJob?.token.jobId !== jobId) return;
          if (!Number.isFinite(fraction)) return;
          const clamped = Math.min(1, Math.max(0, fraction));
          const next = Math.max(token.lastProgress, clamped);
          if (next === token.lastProgress) return;
          token.lastProgress = next;
          setMlpComputeStatus({
            phase: 'running',
            jobId,
            progress: next,
            objectId: token.objectId,
          });
        },
      },
    );

    this.mlpActiveJob = { token, run };
    this.mlpJobStats.started += 1;
    setMlpComputeStatus({ phase: 'running', jobId, progress: 0, objectId: token.objectId });

    let field: MlpField;
    try {
      field = await run.promise;
    } catch (err) {
      const wasCurrent = this.mlpActiveJob?.token.jobId === jobId;
      if (wasCurrent) {
        this.mlpActiveJob = null;
        if (isMlpCancelledError(err)) this.mlpJobStats.cancelled += 1;
        setMlpComputeStatus(IDLE_MLP_COMPUTE_STATUS);
      }
      if (!wasCurrent && !isMlpCancelledError(err)) throw mlpCancelledError();
      if (isMlpCancelledError(err)) throw err;
      throw err;
    }

    if (
      this.mlpActiveJob?.token.jobId !== jobId ||
      !this.isMlpJobTokenCurrent(token, this.domain)
    ) {
      if (this.mlpActiveJob?.token.jobId === jobId) {
        this.mlpActiveJob = null;
        setMlpComputeStatus(IDLE_MLP_COMPUTE_STATUS);
      }
      this.mlpJobStats.droppedStale += 1;
      throw mlpCancelledError();
    }

    // Valid result: clear active token first so commitDomain's guard does not
    // self-cancel, then atomically store/pin/persist and apply surfaceColoring.
    this.mlpActiveJob = null;
    return this.commitMlpFieldResult(field, token.commit);
  }

  /**
   * Single handoff point for a completed, staleness-verified MLP field into
   * #65 `fieldRepository` (registration, cache persistence and ownership) plus
   * domain `surfaceColoring`. `syncFieldOwnership` in `commitDomain` diffs and
   * releases the superseded field for view/history owners.
   */
  commitMlpFieldResult(field: MlpField, params: MlpCommitParams): HydrophobicitySurfaceStatus {
    const mode: SurfaceComputeMode = params.mode === 'combined' ? 'combined' : 'independent';
    const layerId =
      params.layerId ??
      (mode === 'combined'
        ? combinedHydroLayerId(params.scaleId, params.objectIds)
        : hydroLayerIdForObject(params.scaleId, params.objectIds[0]!));
    const fieldKey = fieldRepository.register({
      kind: 'mlp',
      field,
      persist: true,
      targetFingerprint: params.targetFingerprint,
      structureFingerprint: params.targetFingerprint,
      ownerId: surfaceLayerFieldOwner(layerId),
    }).fieldKey;

    this.runDomainMutation((work) => {
      const sc = cloneSurfaceColoring(work.surfaceColoring);
      for (const id of params.replaceLayerIds ?? []) {
        if (id !== layerId) delete sc.layers[id];
      }
      const layer: HydrophobicitySurfaceLayer = {
        kind: 'hydrophobicity',
        layerId,
        scaleId: params.scaleId,
        paletteId: params.paletteId,
        domain: [params.range[0], params.range[1]],
        objectIds: [...params.objectIds],
        target: params.target,
        targetKeys: { ...params.targetKeys },
        fieldKey,
        ...(mode !== 'combined' ? { targetFingerprint: params.targetFingerprint } : {}),
        surfaceType: params.surfaceType,
        probeRadius: params.probeRadius,
        opacity: params.opacity,
        visible: true,
        mode,
        ...(params.participants ? { participants: params.participants } : {}),
        showLegend: params.showLegend,
      };
      sc.layers[layerId] = layer;
      sc.activeLayerId = layerId;
      work.surfaceColoring = sc;
      return true;
    }, true);
    fieldRepository.releaseOwner(VIEW_SURFACE_OWNER);
    this.mlpJobStats.committed += 1;
    setMlpComputeStatus({
      phase: 'done',
      jobId: params.jobId,
      progress: 1,
      objectId: params.objectIds[0],
    });
    return this.getHydrophobicitySurface();
  }

  /** Cancel the active MLP job (if any) and terminate its worker immediately. */
  cancelMlpCompute(): void {
    this.cancelActiveMlpJob();
  }

  getMlpComputeStatus(): MlpComputeStatus {
    return getMlpComputeStatus();
  }

  /** Diagnostic counters used by unit tests and browser E2E to verify no stale writes. */
  getMlpComputeDebugStats(): { started: number; committed: number; cancelled: number; droppedStale: number; activeJobId: string | null } {
    return {
      ...this.mlpJobStats,
      activeJobId: this.mlpActiveJob?.token.jobId ?? null,
    };
  }

  private cancelActiveMlpJob(): void {
    const active = this.mlpActiveJob;
    if (!active) return;
    this.mlpActiveJob = null;
    try {
      active.run.cancel();
    } catch {
      // ignore runner teardown errors
    }
    this.mlpJobStats.cancelled += 1;
    setMlpComputeStatus(IDLE_MLP_COMPUTE_STATUS);
  }

  private isMlpJobTokenCurrent(token: MlpJobToken, state: DomainState): boolean {
    if (token.projectEpoch !== this.projectEpoch) return false;
    const obj = findObject(state, token.objectId);
    if (!obj || obj.revision !== token.objectRevision) return false;
    if (mlpSelectionSignature(state.currentSelection) !== token.selectionSignature) return false;
    return true;
  }

  async recolorHydrophobicitySurface(patch: {
    paletteId?: HydrophobicityPaletteId;
    range?: readonly number[];
    showLegend?: boolean;
    layerId?: string;
    opacity?: number;
  }): Promise<HydrophobicitySurfaceStatus> {
    const curLayer = patch.layerId
      ? hydrophobicitySurfaceLayers(this.domain.surfaceColoring).find((l) => l.layerId === patch.layerId) ?? null
      : firstSurfaceLayer(this.domain.surfaceColoring, 'hydrophobicity');
    if (!curLayer) return idleHydrophobicityStatus();
    const layerId = curLayer.layerId;
    const paletteId =
      patch.paletteId && HYDROPHOBICITY_PALETTE_IDS.has(patch.paletteId)
        ? patch.paletteId
        : (curLayer.paletteId as HydrophobicityPaletteId);
    const range = patch.range ? normalizeHydrophobicityRange(patch.range) : curLayer.domain;
    const showLegend = patch.showLegend ?? curLayer.showLegend ?? true;
    const opacity = patch.opacity !== undefined ? Math.min(1, Math.max(0, patch.opacity)) : curLayer.opacity;
    this.runDomainMutation((work) => {
      const c = normalizeSurfaceColoring(work.surfaceColoring);
      const target = c.layers[layerId];
      if (!target || target.kind !== 'hydrophobicity') return false;
      if (
        target.paletteId === paletteId &&
        target.domain[0] === range[0] &&
        target.domain[1] === range[1] &&
        (target.showLegend ?? true) === showLegend &&
        target.opacity === opacity
      ) {
        return false;
      }
      c.layers[layerId] = {
        ...target,
        paletteId,
        domain: [range[0], range[1]],
        showLegend,
        opacity,
      };
      work.surfaceColoring = c;
      return true;
    }, false);
    return this.getHydrophobicitySurface();
  }

  async clearHydrophobicitySurface(options?: {
    layerId?: string;
  }): Promise<HydrophobicitySurfaceStatus> {
    this.cancelActiveMlpJob();
    const removeIds = new Set(
      hydrophobicitySurfaceLayers(this.domain.surfaceColoring)
        .filter((l) => !options?.layerId || l.layerId === options.layerId)
        .map((l) => l.layerId),
    );
    if (removeIds.size > 0) {
      this.runDomainMutation((work) => {
        const sc = cloneSurfaceColoring(work.surfaceColoring);
        let changed = false;
        for (const id of removeIds) {
          const l = sc.layers[id];
          if (l && l.kind === 'hydrophobicity') {
            delete sc.layers[id];
            changed = true;
          }
        }
        if (!changed) return false;
        if (sc.activeLayerId && !sc.layers[sc.activeLayerId]) {
          sc.activeLayerId = Object.keys(sc.layers)[0] ?? null;
        }
        work.surfaceColoring = sc;
        return true;
      }, true);
    }
    fieldRepository.releaseOwner(VIEW_SURFACE_OWNER);
    return this.getHydrophobicitySurface();
  }

  getHydrophobicitySurface(): HydrophobicitySurfaceStatus {
    const layer = firstSurfaceLayer(this.domain.surfaceColoring, 'hydrophobicity');
    if (!layer) return idleHydrophobicityStatus();
    return this.computeDomainHydrophobicityStatus(layer);
  }

  private computeDomainHydrophobicityStatus(
    coloring: HydrophobicitySurfaceLayer,
  ): HydrophobicitySurfaceStatus {
    const scale = getHydrophobicityScale(coloring.scaleId);
    const paletteId = (HYDROPHOBICITY_PALETTE_IDS.has(coloring.paletteId as HydrophobicityPaletteId)
      ? coloring.paletteId
      : defaultPaletteForScale(scale.id)) as HydrophobicityPaletteId;
    const range = coloring.domain;
    const objects = coloring.objectIds
      .map((id) => findObject(this.domain, id))
      .filter((o): o is NonNullable<typeof o> => Boolean(o))
      .map((obj) => {
        const keys = new Set(coloring.targetKeys[obj.id] ?? []);
        const atoms = obj.atoms.filter((a) => keys.has(a.key));
        const fingerprint = hydrophobicityStructureFingerprint(atoms, obj.revision);
        const groups = computeHydrophobicityColorGroups(atoms, {
          structureFingerprint: fingerprint,
          scaleId: scale.id,
          paletteId,
          range,
          cache: this.hydrophobMapCache,
        });
        let residueCount = 0;
        let mappedCount = 0;
        const seen = new Set<string>();
        for (const atom of atoms) {
          if (seen.has(atom.residueKey)) continue;
          seen.add(atom.residueKey);
          residueCount += 1;
          if (groups.map.residues.get(atom.residueKey)?.mapped) mappedCount += 1;
        }
        return {
          objectId: obj.id,
          structureFingerprint: fingerprint,
          cacheKey: groups.layerCacheKey,
          cacheHit: groups.cacheHit,
          surfaceRepPresent: false,
          smoothColors: 'off',
          residueCount,
          mappedResidueCount: mappedCount,
          unmappedResidueCount: Math.max(0, residueCount - mappedCount),
          colorLayerCount: 0,
          layerColors: [],
          overpaintRef: null,
        };
      });
    return {
      active: true,
      applied: true,
      scaleId: scale.id,
      scaleVersion: scale.version,
      paletteId,
      range: [range[0], range[1]],
      objectIds: objects.map((o) => o.objectId),
      residueCount: objects.reduce((s, o) => s + o.residueCount, 0),
      mappedResidueCount: objects.reduce((s, o) => s + o.mappedResidueCount, 0),
      unmappedResidueCount: objects.reduce((s, o) => s + o.unmappedResidueCount, 0),
      objects,
      cache: {
        size: this.hydrophobMapCache.size,
        hits: this.hydrophobMapCache.hits,
        misses: this.hydrophobMapCache.misses,
      },
    };
  }

  /** PyMOL object-level color: atoms that were never colored inherit it. */
  async setObjectColor(objectId: string, color: string): Promise<void> {
    const obj = findObject(this.domain, objectId);
    if (!obj) throw new Error(`Object '${objectId}' was not found.`);
    await this.runGuiCommand(`set_object_color ${quoteWord(obj.name)}, ${quoteWord(color)}`);
  }

  async clearObjectColor(objectId: string): Promise<void> {
    const obj = findObject(this.domain, objectId);
    if (!obj) throw new Error(`Object '${objectId}' was not found.`);
    await this.runGuiCommand(`set_object_color ${quoteWord(obj.name)}, none`);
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

  async copyObject(objectId: string): Promise<void> {
    const obj = findObject(this.domain, objectId);
    if (!obj) return;
    let createdName = '';
    let createdId = '';
    this.runDomainMutation((work) => {
      const source = findObject(work, objectId);
      if (!source) return false;
      createdId = makeObjectId(`${source.name}_copy`, new Set(work.objects.map((o) => o.id)));
      const existingNames = new Set(work.objects.map((o) => o.name.toLowerCase()));
      createdName = `${source.name}_copy`;
      let suffix = 2;
      while (existingNames.has(createdName.toLowerCase())) createdName = `${source.name}_copy${suffix++}`;
      const copy: DomainObject = {
        ...source,
        id: createdId,
        name: createdName,
        revision: 1,
        byKey: new Map(source.byKey),
        superpose: source.superpose
          ? {
              ...source.superpose,
              transform: {
                rotation: [...source.superpose.transform.rotation] as typeof source.superpose.transform.rotation,
                translation: [...source.superpose.transform.translation] as typeof source.superpose.transform.translation,
              },
            }
          : undefined,
      };
      work.objects.push(copy);
      work.objectVisible.set(createdId, true);
      const masks = work.masks.get(objectId);
      if (masks) {
        work.masks.set(
          createdId,
          Object.fromEntries(
            REP_KINDS.map((kind) => [kind, new Set(masks[kind] ?? [])]),
          ) as Record<RepKind, Set<string>>,
        );
      }
      const colors = work.colors.get(objectId);
      if (colors) work.colors.set(createdId, new Map(colors));
      // Representation overrides (`cartoon_color`, …) are nested one level
      // deeper than atom colors, so each per-rep map is copied as well.
      const repColors = work.repColors.get(objectId);
      if (repColors) {
        work.repColors.set(
          createdId,
          new Map([...repColors].map(([kind, map]) => [kind, new Map(map)])),
        );
      }
      const objectColor = work.objectColors.get(objectId);
      if (objectColor) work.objectColors.set(createdId, objectColor);
      const labels = work.labels.get(objectId);
      if (labels) work.labels.set(createdId, new Map(labels));
      return true;
    }, true);
    if (createdId) {
      const message = `Copied object '${obj.name}' to '${createdName}'.`;
      this.log('output', message);
      this.recordEvent('gui', 'copy_object', 'extension', message);
      this.showToast('success', message);
      this.publish();
    }
  }

  async removeHydrogens(objectId: string): Promise<void> {
    const obj = findObject(this.domain, objectId);
    if (!obj) return;
    if (!obj.atoms.some((atom) => atom.elem === 'H' || atom.elem === 'D')) {
      this.showToast('info', `Object '${obj.name}' has no hydrogens to remove.`);
      return;
    }
    const stripped = stripHydrogensFromSource(obj.format, obj.sourceText);
    const parsed = await this.parseStructureFor({
      objectId: obj.id,
      name: obj.name,
      format: obj.format,
      sourceText: stripped.text,
      sourceHash: hashText(stripped.text),
      revision: obj.revision + 1,
    });
    const nextObject = parsed.object;
    if (obj.superpose) {
      nextObject.atoms = applyTransformToAtoms(nextObject.atoms, obj.superpose.transform);
      nextObject.byKey = new Map(nextObject.atoms.map((atom) => [atom.key, atom]));
      nextObject.superpose = obj.superpose;
    }
    // The parse already reloaded the stripped source under the same id; drop
    // the bookkeeping so a superposed object reloads via viewerSourceFor.
    this.loadedViewerIds.delete(objectId);
    this.viewerSignatures.delete(objectId);
    this.headlessCompute.invalidate(objectId);
    this.runDomainMutation((work) => {
      const idx = work.objects.findIndex((o) => o.id === objectId);
      if (idx < 0) return false;
      work.objects[idx] = { ...nextObject, superpose: work.objects[idx].superpose };
      const alive = nextObject.byKey;
      const pruneKeys = (keys: Set<string>) => {
        for (const key of Array.from(keys)) if (!alive.has(key)) keys.delete(key);
        return keys.size > 0;
      };
      const masks = work.masks.get(objectId);
      if (masks) for (const kind of REP_KINDS) pruneKeys(masks[kind] ?? new Set<string>());
      const colors = work.colors.get(objectId);
      if (colors) for (const key of Array.from(colors.keys())) if (!alive.has(key)) colors.delete(key);
      const repColors = work.repColors.get(objectId);
      if (repColors) {
        for (const [kind, map] of repColors) {
          for (const key of Array.from(map.keys())) if (!alive.has(key)) map.delete(key);
          if (map.size === 0) repColors.delete(kind);
        }
        if (repColors.size === 0) work.repColors.delete(objectId);
      }
      const labels = work.labels.get(objectId);
      if (labels) for (const key of Array.from(labels.keys())) if (!alive.has(key)) labels.delete(key);
      const current = work.currentSelection.get(objectId);
      if (current && !pruneKeys(current)) work.currentSelection.delete(objectId);
      for (const sel of work.selections) {
        const members = sel.members.get(objectId);
        if (members && !pruneKeys(members)) sel.members.delete(objectId);
      }
      for (const overlay of work.overlays) {
        const members = overlay.members.get(objectId);
        if (members && !pruneKeys(members)) overlay.members.delete(objectId);
      }
      for (const result of work.results) {
        for (const row of result.rows) {
          const members = row.members.get(objectId);
          if (members && !pruneKeys(members)) row.members.delete(objectId);
        }
      }
      const dead = work.measurements.filter(
        (m) => m.atoms.some((a) => a.objectId === objectId && !alive.has(a.key)),
      );
      for (const m of dead) {
        work.measurements = work.measurements.filter((x) => x.id !== m.id);
        work.overlays = work.overlays.filter((o) => o.id !== m.overlayId);
        work.results = work.results.filter((r) => r.id !== m.resultId);
      }
      return true;
    }, true);
    const message = `Removed ${stripped.removed} hydrogen atoms from '${obj.name}'.`;
    this.log('output', message);
    for (const warning of parsed.warnings) this.log('info', warning);
    this.recordEvent('gui', 'remove_hydrogens', 'extension', message);
    this.showToast('success', message);
    this.publish();
  }

  async addHydrogens(objectId: string): Promise<void> {
    const obj = findObject(this.domain, objectId);
    if (!obj) return;
    await this.executeCommand(`h_add ${quoteWord(obj.name)}`, 'gui');
  }

  // ---------------------------------------------------------------------------
  // StudioApi: tools & layout
  // ---------------------------------------------------------------------------

  setActiveTool(tool: ToolId | null): void {
    this.commitPendingPyMolClick();
    if (tool !== 'measure') this.clearMeasureStateFields();
    if (tool !== 'pick') {
      this.contextMenu = null;
      this.contextTarget = null;
    }
    this.activeTool = tool;
    this.syncViewerPointerIntent();
    this.updateTransientXRay();
    this.publish();
  }

  openToolPanel(tool: ToolId | string | null): void {
    this.toolPanel = tool;
    this.publish();
  }

  setPickGranularity(granularity: PickGranularity): void {
    if (!PICK_GRANULARITIES.includes(granularity)) return;
    this.commitPendingPyMolClick();
    this.pickGranularity = granularity;
    this.viewer?.setPickGranularity?.(granularity);
    this.publish();
  }

  setPickMode(mode: SelectMode): void {
    if (!SELECT_MODES.includes(mode)) return;
    this.commitPendingPyMolClick();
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
    const { next, presetChanged, focusTypesChanged } = computeProfilePatch(this.profile, patch);
    if (presetChanged) this.commitPendingPyMolClick();
    this.profile = next;
    persistProfile(next);
    if (presetChanged && this.viewer) {
      try {
        this.viewer.setMousePreset(next.mousePreset);
      } catch (error) {
        this.reportViewerError(errorMessage(error));
      }
    }
    if (focusTypesChanged && this.viewer) {
      try {
        this.viewer.setFocusInteractionTypes?.(next.focusInteractionTypes);
      } catch (error) {
        this.reportViewerError(errorMessage(error));
      }
    }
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

  applyGraphicsPreset(id: string): void {
    const def = findGraphicsPreset(id);
    if (!def) {
      this.showToast('error', `Unknown graphics preset '${id}'.`);
      return;
    }
    this.runDomainMutation((work) => {
      const next = applyGraphicsPreset(work.graphics, def);
      const synced = syncGraphicsWithViewSettings(next, work.lighting.background, work.cameraMode);
      work.graphics = synced;
      if (isLegacyLightingPresetId(def.id)) {
        work.lighting.preset = def.id;
      }
      return JSON.stringify(work.graphics) !== JSON.stringify(this.domain.graphics)
        || (isLegacyLightingPresetId(def.id) && this.domain.lighting.preset !== def.id);
    });
  }

  applyLegacyGraphicsPreset(id: string): void {
    const def = findLegacyGraphicsPreset(id);
    if (!def || !isLegacyLightingPresetId(def.id)) {
      this.showToast('error', `Unknown legacy graphics preset '${id}'.`);
      return;
    }
    const legacyId = def.id;
    this.runDomainMutation((work) => {
      const next = applyGraphicsPreset(work.graphics, def);
      work.lighting.preset = legacyId;
      work.graphics = syncGraphicsWithViewSettings(next, work.lighting.background, work.cameraMode);
      return true;
    });
  }

  updateGraphicsSettings(patch: GraphicsSettingsPatch): void {
    this.runDomainMutation((work) => {
      const next = mergeGraphicsSettingsPatch(work.graphics, patch);
      if (patch.background?.color) {
        const hex = backgroundToHex(patch.background.color);
        work.lighting.background = hex;
      }
      if (patch.camera?.projection) {
        work.cameraMode = patch.camera.projection === 'orthographic' ? 'orthographic' : 'perspective';
      }
      work.graphics = syncGraphicsWithViewSettings(next, work.lighting.background, work.cameraMode);
      return JSON.stringify(work.graphics) !== JSON.stringify(this.domain.graphics)
        || work.lighting.background !== this.domain.lighting.background
        || work.cameraMode !== this.domain.cameraMode;
    });
  }

  resetGraphicsSettings(): void {
    this.runDomainMutation((work) => {
      work.lighting = { preset: 'classic', background: 'white' };
      work.cameraMode = 'perspective';
      work.graphics = syncGraphicsWithViewSettings(
        legacyLightingToGraphicsSettings(work.lighting),
        work.lighting.background,
        'perspective',
      );
      return true;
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
      return selectionToExpression(choices[0].selection, this.domain.objects);
    }
    const current = this.pruneSelection(this.domain.currentSelection);
    if (!selectionIsEmpty(current)) {
      const touching = choices.filter(
        (choice) => selectionSize(selectionIntersect(current, choice.selection)) > 0,
      );
      if (touching.length === 1) {
        const selectedInLigand = selectionIntersect(current, touching[0].selection);
        if (selectionsEqual(selectedInLigand, current)) {
          return selectionToExpression(touching[0].selection, this.domain.objects);
        }
      }
    }
    const labels = choices.map((choice) => choice.label).join(', ');
    throw new Error(
      `Multiple ligands found (${labels}). Select one ligand residue first or pass an explicit selection.`,
    );
  }

  // ---------------------------------------------------------------------------
  // StudioApi: P1 Superpose / Clipping / Scenes / PML
  // ---------------------------------------------------------------------------

  previewSuperpose(params: SuperposeParams): SuperposePreview {
    return previewFromPlan(buildSuperposePlan(this.domain, params));
  }

  async applySuperpose(params: SuperposeParams): Promise<SuperposeOutcome> {
    const plan = buildSuperposePlan(this.domain, params);
    let outcome: SuperposeOutcome = previewFromPlan(plan);
    this.runDomainMutation((work) => {
      const next = applySuperposeToState(work, params, plan);
      outcome = next;
      return next.ok;
    }, true);
    if (!outcome.ok) return outcome;
    if (outcome.resultId) this.setActiveResult(outcome.resultId);
    const mobileName = findObject(this.domain, params.mobileId)?.name ?? params.mobileId;
    const referenceName = findObject(this.domain, params.referenceId)?.name ?? params.referenceId;
    const summary = `Superposed ${mobileName} onto ${referenceName}: ${outcome.pairCount} atom pairs, RMSD ${outcome.rmsdBefore.toFixed(3)} → ${outcome.rmsdAfter.toFixed(3)} Å.`;
    if (params.method === 'explicit') {
      this.recordEvent(
        'gui',
        'superpose',
        'extension',
        summary,
        undefined,
        'Explicit atom pairs were entered in the Superpose panel; replay them from the JSON event log, not from PML.',
      );
      this.publish();
    } else {
      this.recordGuiOperation(
        `superpose ${quoteWord(mobileName)}, ${quoteWord(referenceName)}${params.fitAtoms === 'ca' ? ', fit=ca' : ''}`,
        summary,
      );
      this.publish();
    }
    return outcome;
  }

  async restoreCoordinates(objectId: string): Promise<void> {
    let restoredName = '';
    const changed = this.runDomainMutation((work) => {
      restoredName = restoreObjectCoordinates(work, objectId);
      return true;
    }, true);
    if (changed) {
      const message = `Restored original coordinates for '${restoredName}'.`;
      this.log('info', message);
      this.recordEvent('gui', 'restore_coordinates', 'extension', message);
      this.showToast('success', message);
      this.publish();
    }
  }

  async setClipping(settings: ClippingSettings): Promise<void> {
    const next = normalizeClipping(settings);
    let changed = false;
    this.runDomainMutation((work) => {
      if (clippingEquals(work.clipping, next)) return false;
      work.clipping = next;
      changed = true;
      return true;
    }, true);
    if (changed) {
      this.recordGuiOperation(clipCommandLine(next), `Clipping set: ${clipCommandLine(next)}`);
      this.publish();
    }
    // Flush the exact final position to the viewer right away (canceling any
    // pending rAF preview frame) so drag end never loses the last input. The
    // scheduled viewer sync that follows is then a no-op for clip params.
    if (this.viewer?.commitClippingNow) {
      try {
        await this.viewer.commitClippingNow(next);
      } catch {
        // viewer sync loop will retry the domain clip on next projection
      }
    }
  }

  /** Live non-history clip preview coalesced by the viewer (Side View drag). */
  async previewClipping(settings: ClippingSettings): Promise<unknown> {
    if (!this.viewer?.previewClipping) return { ok: false };
    return this.viewer.previewClipping(normalizeClipping(settings));
  }

  /** Drop an uncommitted live preview without touching domain or undo history. */
  async cancelClippingPreview(): Promise<void> {
    if (this.viewer?.cancelClippingPreview) {
      try {
        await this.viewer.cancelClippingPreview();
      } catch {
        // ignore teardown-time cancellation failures
      }
    }
  }

  async fitClippingToSelection(): Promise<void> {
    const sel = this.pruneSelection(this.domain.currentSelection, this.domain);
    const useSel = selectionSize(sel) > 0 ? sel : null;
    const points: [number, number, number][] = [];
    for (const obj of this.domain.objects) {
      const keys = useSel ? useSel.get(obj.id) : new Set(obj.atoms.map((atom) => atom.key));
      if (!keys || keys.size === 0) continue;
      for (const key of keys) {
        const atom = obj.byKey.get(key);
        if (atom) points.push([atom.x, atom.y, atom.z]);
      }
    }
    if (points.length === 0) throw new Error('Nothing is selected or loaded to fit clipping to.');
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const p of points) {
      for (let i = 0; i < 3; i++) {
        min[i] = Math.min(min[i], p[i]);
        max[i] = Math.max(max[i], p[i]);
      }
    }
    const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
    let radius = 0;
    for (const p of points) {
      radius = Math.max(radius, Math.hypot(p[0] - center[0], p[1] - center[1], p[2] - center[2]));
    }
    radius = Math.max(radius, 0.5);
    const near = Math.max(0.1, Math.min(500, Math.round(radius * 0.25 * 100) / 100 || 0.1));
    const far = Math.max(near, Math.min(1000, Math.round(radius * 2 * 100) / 100 || near));
    const next = normalizeClipping({ enabled: true, mode: 'slab', near, far });
    this.runDomainMutation((work) => {
      work.clipping = next;
      return true;
    }, true);
    this.recordGuiOperation(clipCommandLine(next), `Clipping fit to ${useSel ? 'selection' : 'all atoms'}: ${clipCommandLine(next)}`);
    this.publish();
    if (this.viewer && this.viewerReady) {
      await this.requestViewerSync(this.domain);
      try {
        this.viewer.focusSelection(useSel ? cloneSelection(useSel) : this.allAtomsSelection(), {});
      } catch {
        // Camera fit is best-effort when no scene is visible.
      }
    }
  }

  private allAtomsSelection(): AtomSelection {
    const out: AtomSelection = new Map();
    for (const obj of this.domain.objects) {
      out.set(obj.id, new Set(obj.atoms.map((atom) => atom.key)));
    }
    return out;
  }

  async captureScene(name: string): Promise<string> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Scene name cannot be empty.');
    let sceneId = '';
    this.runDomainMutation((work) => {
      if (work.scenes.some((scene) => scene.name === trimmed)) {
        throw new Error(`Scene '${trimmed}' already exists; choose a different name.`);
      }
      const scene = snapshotScene(work, trimmed, this.liveCameraSnapshot());
      work.scenes.push(scene);
      sceneId = scene.id;
      return true;
    }, true);
    if (sceneId) {
      this.recordGuiOperation(`scene store, ${quoteWord(trimmed)}`, `Stored scene '${trimmed}'.`);
      this.publish();
    }
    return sceneId;
  }

  async recallScene(sceneId: string): Promise<void> {
    let sceneName = '';
    let camera: CameraSnapshot | null = null;
    this.runDomainMutation((work) => {
      const scene = requireSceneById(work, sceneId);
      sceneName = scene.name;
      camera = scene.camera ? cloneCameraSnapshot(scene.camera) : null;
      applySceneToState(work, scene);
      return true;
    }, true);
    this.recordGuiOperation(`scene recall, ${quoteWord(sceneName)}`, `Recalled scene '${sceneName}'.`);
    await this.restoreMlpSurfaceGridForCurrentDomain();
    this.publish();
    if (camera && this.viewer && this.viewerReady) {
      await this.requestViewerSync(this.domain);
      try {
        this.viewer.setCameraSnapshot(camera);
      } catch {
        // Camera restore is best-effort.
      }
    }
    emitElectrostaticsSceneRecalled();
  }

  private liveCameraSnapshot(): unknown {
    if (!this.viewer || !this.viewerReady) return null;
    try {
      return this.viewer.getCameraSnapshot();
    } catch {
      return null;
    }
  }

  /** Camera of the main viewport, for a second viewport to line up with. */
  cameraSnapshot(): unknown {
    return this.liveCameraSnapshot();
  }

  /** Live camera state (including Mol* near/far distances) for Side View. */
  getLiveCameraState(): Record<string, unknown> | null {
    if (!this.viewer || !this.viewerReady) return null;
    try {
      const state = this.viewer.getLiveCameraState
        ? this.viewer.getLiveCameraState()
        : this.viewer.getCameraSnapshot();
      return state && typeof state === 'object' ? (state as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  /** Immediate non-animated camera update that bypasses queued framing and domain undo. */
  setLiveCameraState(patch: Record<string, unknown>): void {
    if (!this.viewer || !this.viewerReady || !patch) return;
    try {
      this.viewer.setLiveCameraState?.(patch);
    } catch {
      // Live camera navigation is best-effort while the viewer is unavailable.
    }
  }

  /** Subscribe to live Mol* camera changes (no polling). */
  subscribeLiveCamera(cb: () => void): () => void {
    if (!this.viewer?.subscribeLiveCamera) return () => {};
    try {
      return this.viewer.subscribeLiveCamera(cb);
    } catch {
      return () => {};
    }
  }

  async renameScene(sceneId: string, name: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Scene name cannot be empty.');
    let oldName = '';
    this.runDomainMutation((work) => {
      const scene = requireSceneById(work, sceneId);
      if (scene.name === trimmed) return false;
      if (work.scenes.some((other) => other.id !== sceneId && other.name === trimmed)) {
        throw new Error(`Scene '${trimmed}' already exists; choose a different name.`);
      }
      oldName = scene.name;
      scene.name = trimmed;
      return true;
    }, true);
    if (oldName) {
      this.recordGuiOperation(
        `scene rename, ${quoteWord(oldName)}, ${quoteWord(trimmed)}`,
        `Renamed scene '${oldName}' to '${trimmed}'.`,
      );
      this.publish();
    }
  }

  async deleteScene(sceneId: string): Promise<void> {
    let removedName = '';
    this.runDomainMutation((work) => {
      const idx = work.scenes.findIndex((scene) => scene.id === sceneId);
      if (idx < 0) throw new Error(`Scene '${sceneId}' was not found.`);
      removedName = work.scenes[idx].name;
      work.scenes.splice(idx, 1);
      return true;
    }, true);
    if (removedName) {
      this.recordGuiOperation(`scene delete, ${quoteWord(removedName)}`, `Deleted scene '${removedName}'.`);
      this.publish();
    }
  }

  exportSceneFile(sceneId: string): string {
    const scene = this.domain.scenes.find((item) => item.id === sceneId);
    if (!scene) throw new Error(`Scene '${sceneId}' was not found.`);
    const refs: SceneFileObjectRef[] = this.domain.objects.map((obj) => ({
      id: obj.id,
      name: obj.name,
      atomCount: obj.atoms.length,
      signature: structureSignature(obj),
    }));
    return serializeSceneFile(scene, refs);
  }

  async importSceneFile(text: string): Promise<string> {
    const payload = parseSceneFile(text);
    const checks = [
      ...payload.objects.map((ref) => ({ label: 'object', ref })),
    ];
    for (const check of checks) {
      const obj = findObject(this.domain, check.ref.id);
      if (!obj) {
        throw new Error(`Scene file object '${check.ref.name}' (${check.ref.id}) is not loaded; load the same structure before importing.`);
      }
      if (obj.name !== check.ref.name || obj.atoms.length !== check.ref.atomCount || structureSignature(obj) !== check.ref.signature) {
        throw new Error(`Scene file object '${check.ref.name}' (${check.ref.id}) does not match the loaded structure (name, atom count or coordinates differ).`);
      }
    }
    const refIds = new Set(payload.objects.map((ref) => ref.id));
    for (const objectId of Object.keys(payload.scene.objects)) {
      if (!refIds.has(objectId)) {
        throw new Error(`Scene file style references object '${objectId}' that is not listed in the file's object fingerprints.`);
      }
    }
    let sceneId = '';
    const imported = cloneScene(payload.scene);
    this.runDomainMutation((work) => {
      if (work.scenes.some((scene) => scene.name === imported.name)) {
        throw new Error(`Scene '${imported.name}' already exists; delete or rename it before importing.`);
      }
      imported.id = nextId(work, 'scene');
      work.scenes.push(imported);
      sceneId = imported.id;
      return true;
    }, true);
    this.recordEvent('gui', 'import_scene', 'extension', `Imported scene '${imported.name}' from a scene file.`);
    this.publish();
    return sceneId;
  }

  exportPml(): string {
    return buildPmlDocument(this.scriptLines, this.events);
  }

  exportEventLog(): string {
    return buildEventLogJson(this.events);
  }

  async importPml(text: string, options?: { atomic?: boolean }): Promise<CommandOutcomeView[]> {
    const issues = validatePmlImport(text);
    if (issues.length > 0) {
      const first = issues[0];
      throw new Error(`PML import rejected at line ${first.line}, column ${first.column}: ${first.message}`);
    }
    return await this.executeScript(text, { atomic: options?.atomic === true });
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

  toggleOverlayLabels(overlayId: string): void {
    this.runDomainMutation((work) => {
      const overlay = work.overlays.find((item) => item.id === overlayId);
      if (!overlay || overlay.kind !== 'interactions') return false;
      overlay.showLabels = !overlay.showLabels;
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
      const result = work.results[idx];
      work.results.splice(idx, 1);
      // Deleting a measurement result removes its 3D annotation too (PyMOL
      // `delete dist01` semantics). Analysis overlays (interactions, pockets)
      // stay independent of their result table.
      const overlayId = result.overlayId;
      const linkedOverlay = overlayId ? work.overlays.find((o) => o.id === overlayId) : undefined;
      if (overlayId && linkedOverlay?.kind === 'measurement') {
        work.overlays = work.overlays.filter((o) => o.id !== overlayId);
        work.measurements = work.measurements.filter((m) => m.overlayId !== overlayId);
      }
      for (const overlay of work.overlays) {
        if (overlay.resultId === resultId) delete overlay.resultId;
      }
      if (this.activeResultId === resultId) this.activeResultId = null;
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
      this.setHoverHighlight(null);
      return;
    }
    const result = this.domain.results.find((item) => item.id === resultId);
    const row = result?.rows.find((item) => item.id === rowId);
    this.setHoverHighlight(row ? this.pruneSelection(row.members) : null);
  }

  highlightResidues(
    residues: readonly { objectId: string; chain: string; resi: string }[] | null,
  ): void {
    if (!residues || residues.length === 0) {
      this.setHoverHighlight(null);
      return;
    }
    const wanted = new Map<string, Set<string>>();
    for (const residue of residues) {
      const keys = wanted.get(residue.objectId) ?? new Set<string>();
      keys.add(`${residue.chain}|${residue.resi}`);
      wanted.set(residue.objectId, keys);
    }
    const members: AtomSelection = new Map();
    for (const [objectId, keys] of wanted) {
      const obj = findObject(this.domain, objectId);
      if (!obj) continue;
      const picked = new Set<string>();
      for (const atom of obj.atoms) {
        if (keys.has(`${atom.chain}|${atom.resi}`)) picked.add(atom.key);
      }
      if (picked.size > 0) members.set(objectId, picked);
    }
    this.setHoverHighlight(this.pruneSelection(members));
  }

  /**
   * One entry point for every hover highlight, so the structure (transient
   * X-ray) and the sequence bar (published view) can never disagree.
   */
  private setHoverHighlight(next: AtomSelection | null): void {
    const normalized = next && selectionSize(next) > 0 ? next : null;
    const previous = this.hoverHighlight;
    const changed =
      (normalized === null) !== (previous === null) ||
      (normalized !== null && previous !== null && !selectionsEqual(normalized, previous));
    this.hoverHighlight = normalized;
    this.applyTransientXRay();
    if (changed) this.publish();
  }

  async focusResultRow(resultId: string, rowId: string): Promise<void> {
    const result = this.domain.results.find((item) => item.id === resultId);
    const row = result?.rows.find((item) => item.id === rowId);
    if (!row) return;
    const sel = this.pruneSelection(row.members);
    if (selectionSize(sel) === 0 || !this.viewer || !this.viewerReady) return;
    // Center on the row without zooming: Mol*'s focusLoci shrinks the camera
    // clip sphere to the locus radius (near/far = distance ∓ radius with
    // clipFar), so a two-atom interaction row clipped the whole structure
    // away. Re-centering keeps the current distance, radius and planes.
    this.viewer.focusSelection(sel, { centerOnly: true });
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
    await this.runGuiCommand(`show sticks, ${selectionToExpression(members, this.domain.objects)}`);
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

  /**
   * Display table plus machine columns and a manifest, so the result can be
   * audited: inputs, parameters, thresholds, both atom ends of every row.
   * A result with no rows still exports — a negative result is a real result.
   */
  exportResultAudit(resultId: string): void {
    const result = this.domain.results.find((item) => item.id === resultId);
    if (!result) return;
    const file = buildAuditCsv({
      result,
      objects: this.domain.objects,
      appVersion: APP_VERSION,
    });
    downloadBlob(file.filename, new Blob([file.csv], { type: 'text/csv;charset=utf-8' }));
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

  // ---------------------------------------------------------------------------
  // Electrostatic potential surface coloring (domain-owned surfaceColoring)

  listElectrostaticsObjects(): Array<{
    objectId: string;
    name: string;
    format: string;
    revision: number;
    atomCount: number;
  }> {
    return this.domain.objects.map((obj) => ({
      objectId: obj.id,
      name: obj.name,
      format: obj.format,
      revision: obj.revision,
      atomCount: obj.atoms.length,
    }));
  }

  /**
   * Exact structure text & fingerprint sent to the electrostatics service.
   * Uses the source text Mol* actually loaded when PDB (including Superpose),
   * or a PDB serialization for mmCIF. Fingerprint matches Python
   * `make_structure_fingerprint`: `sha256:` + sha256 hex of UTF-8 PDB text.
   */
  getElectrostaticsStructureForObject(objectId?: string | null): {
    objectId: string;
    name: string;
    format: 'pdb' | 'mmcif';
    revision: number;
    atomCount: number;
    fingerprint: string;
    pdbText: string;
    bounds: BoundingBox | null;
  } {
    const objects = this.domain.objects;
    const obj = objectId
      ? objects.find((o) => o.id === objectId)
      : objects.find((o) => this.domain.objectVisible.get(o.id) !== false) ?? objects[0];
    if (!obj) {
      throw new Error('Load a protein structure before calculating electrostatic potential.');
    }
    const src = this.viewerSourceFor(obj);
    let pdbText: string;
    if (src.format === 'pdb' && sourceTextMatchesAtomCoords(src.sourceText, obj.atoms)) {
      pdbText = src.sourceText;
    } else {
      try {
        pdbText = toPdbText(obj.atoms);
      } catch {
        pdbText =
          src.sourceText +
          '\nREMARK molstudio-atom-coords ' +
          obj.atoms.map((a) => `${a.x.toFixed(4)},${a.y.toFixed(4)},${a.z.toFixed(4)}`).join(';') +
          '\n';
      }
    }
    return {
      objectId: obj.id,
      name: obj.name,
      format: 'pdb',
      revision: obj.revision,
      atomCount: obj.atoms.length,
      fingerprint: `sha256:${sha256Hex(pdbText)}`,
      pdbText,
      bounds: atomsBoundingBox(obj.atoms),
    };
  }

  /** Cheap current fingerprint + revision for staleness checks (does not mutate state). */
  getElectrostaticsFingerprintForObject(objectId: string): string | null {
    try {
      return this.getElectrostaticsStructureForObject(objectId).fingerprint;
    } catch {
      return null;
    }
  }

  /** Combined structure (shared coordinate frame) for explicit combined ES compute. */
  getCombinedElectrostaticsStructureForObjects(objectIds: string[]): {
    objectId: string;
    objectIds: string[];
    name: string;
    format: 'pdb';
    revision: number;
    atomCount: number;
    fingerprint: string;
    pdbText: string;
    bounds: BoundingBox | null;
  } {
    const ids = new Set(objectIds);
    const objects = this.domain.objects.filter((o) => ids.has(o.id));
    if (!objects.length) {
      throw new Error('Load a protein structure before calculating electrostatic potential.');
    }
    const chunks: string[] = [];
    const allAtoms: AtomRecord[] = [];
    for (const obj of objects) {
      const text = toPdbText(obj.atoms)
        .split('\n')
        .filter((line) => line.trim() !== 'END')
        .join('\n')
        .trimEnd();
      chunks.push(text);
      allAtoms.push(...obj.atoms);
    }
    const pdbText = `${chunks.join('\n')}\nEND\n`;
    return {
      objectId: objects[0]!.id,
      objectIds: objects.map((o) => o.id),
      name: objects.map((o) => o.name).join('+'),
      format: 'pdb',
      revision: objects.reduce((m, o) => Math.max(m, o.revision), 0),
      atomCount: allAtoms.length,
      fingerprint: `sha256:${sha256Hex(pdbText)}`,
      pdbText,
      bounds: atomsBoundingBox(allAtoms),
    };
  }

  /** Sample points ~3 Å around non-hydrogen polymer atoms for surface-oriented auto range. */
  getSurfaceSamplePoints(objectId: string): Array<[number, number, number]> {
    const obj = findObject(this.domain, objectId);
    if (!obj) return [];
    const out: Array<[number, number, number]> = [];
    const d = 3.0;
    for (const a of obj.atoms) {
      if (!a.isPolymer || a.isSolvent || a.isHydrogen) continue;
      out.push(
        [a.x + d, a.y, a.z],
        [a.x - d, a.y, a.z],
        [a.x, a.y + d, a.z],
        [a.x, a.y - d, a.z],
        [a.x, a.y, a.z + d],
        [a.x, a.y, a.z - d],
      );
    }
    return out;
  }

  async applyElectrostaticsSurfaceTheme(options: {
    grid: ElectrostaticGridV1;
    objectIds: string[];
    paletteId: PaletteId;
    rangeR: number;
    offset?: number;
    solverUrl?: string;
    jobId?: string | null;
    sourceKind?: 'solver' | 'external-dx';
    targetFingerprint?: string;
    mode?: SurfaceComputeMode;
    layerId?: string;
  }): Promise<{ objectIds: string[] }> {
    const rangeR = options.rangeR;
    if (!Number.isFinite(rangeR) || rangeR <= 0) {
      throw new Error('Electrostatic range R must be a positive finite number.');
    }
    const objectIds = [...new Set(options.objectIds)];
    if (!objectIds.length) throw new Error('No target object specified for electrostatics surface.');
    const targetObjectId = objectIds[0]!;
    const mode: SurfaceComputeMode = options.mode === 'combined' ? 'combined' : 'independent';
    const layerId =
      options.layerId ??
      (mode === 'combined' ? combinedEsLayerId(objectIds) : esLayerIdForObject(targetObjectId));
    const prevSc = normalizeSurfaceColoring(this.domain.surfaceColoring);
    const prevLayer =
      prevSc.layers[layerId] ?? firstSurfaceLayer(prevSc, 'electrostatics');

    const validated = validateElectrostaticGrid(options.grid);
    const sourceKind =
      options.sourceKind ??
      (validated.provenance?.generator === 'external-openDx-import' ? 'external-dx' : 'solver');
    const domainTargetFp = this.getElectrostaticsFingerprintForObject(targetObjectId);
    if (
      mode !== 'combined' &&
      options.targetFingerprint &&
      domainTargetFp &&
      options.targetFingerprint !== domainTargetFp
    ) {
      throw new ElectrostaticGridError(
        'FINGERPRINT_MISMATCH',
        `Target structure fingerprint '${options.targetFingerprint}' does not match current target '${domainTargetFp}'.`,
      );
    }
    const effectiveTargetFp =
      mode === 'combined'
        ? null
        : domainTargetFp ?? options.targetFingerprint ?? null;
    if (sourceKind !== 'external-dx') {
      const gridFp = validated.structureFingerprint;
      if (!gridFp || gridFp === 'unassigned') {
        throw new ElectrostaticGridError(
          'FINGERPRINT_MISMATCH',
          'Solver electrostatic grid is missing a source structure fingerprint.',
        );
      }
      if (mode !== 'combined' && effectiveTargetFp && gridFp !== effectiveTargetFp) {
        throw new ElectrostaticGridError(
          'FINGERPRINT_MISMATCH',
          `Grid structureFingerprint '${gridFp}' does not match target structure '${effectiveTargetFp}'.`,
        );
      }
    }

    const structureFingerprint = validated.structureFingerprint;
    const fieldKey = fieldRepository.register({
      kind: 'es',
      grid: validated,
      persist: true,
      persistMeta: {
        ...(options.solverUrl ? { solverUrl: options.solverUrl } : {}),
        ...(options.jobId ? { jobId: options.jobId } : {}),
      },
      structureFingerprint,
      ...(effectiveTargetFp ? { targetFingerprint: effectiveTargetFp } : {}),
      ownerId: surfaceLayerFieldOwner(layerId),
    }).fieldKey;

    const showLegend = prevLayer?.showLegend ?? true;
    const layer: ElectrostaticsSurfaceLayer = {
      kind: 'electrostatics',
      layerId,
      fieldKey,
      objectIds: [...objectIds],
      targetObjectId,
      paletteId: options.paletteId,
      domain: [-Math.abs(rangeR), Math.abs(rangeR)],
      offset: options.offset ?? 1.4,
      surfaceType: prevLayer ? prevLayer.surfaceType : 'molecular-surface',
      probeRadius: prevLayer ? prevLayer.probeRadius : 1.4,
      opacity: prevLayer ? prevLayer.opacity : 1,
      visible: prevSc.layers[layerId]?.visible ?? true,
      mode,
      showLegend,
      structureFingerprint,
      ...(effectiveTargetFp ? { targetFingerprint: effectiveTargetFp } : {}),
      participants: objectIds.map((id) => {
        const obj = this.domain.objects.find((o) => o.id === id);
        return {
          objectId: id,
          revision: obj?.revision ?? 0,
          ...(id === targetObjectId && effectiveTargetFp ? { fingerprint: effectiveTargetFp } : {}),
        };
      }),
      sourceKind,
      ...(options.jobId ? { jobId: options.jobId } : {}),
      ...(options.solverUrl ? { solverUrl: options.solverUrl } : {}),
    };
    this.runDomainMutation((work) => {
      const sc = cloneSurfaceColoring(work.surfaceColoring);
      sc.layers[layerId] = layer;
      sc.activeLayerId = layerId;
      work.surfaceColoring = sc;
      const report =
        sourceKind === 'external-dx'
          ? createExternalDxReport(validated)
          : validated.provenance?.report
            ? normalizeFieldReport(validated.provenance.report)
            : null;
      if (report) work.fieldReports = { ...(work.fieldReports ?? {}), [fieldKey]: report };
      return true;
    }, true);
    fieldRepository.releaseOwner(VIEW_SURFACE_OWNER);
    return { objectIds };
  }

  async recolorElectrostaticsSurfaceTheme(options: {
    paletteId: PaletteId;
    rangeR: number;
    layerId?: string;
  }): Promise<boolean> {
    const r = Math.abs(options.rangeR);
    if (!Number.isFinite(r) || r <= 0) return false;
    const cur = options.layerId
      ? normalizeSurfaceColoring(this.domain.surfaceColoring).layers[options.layerId]
      : firstSurfaceLayer(this.domain.surfaceColoring, 'electrostatics');
    if (!cur || cur.kind !== 'electrostatics') return false;
    const layerId = cur.layerId;
    return this.runDomainMutation((work) => {
      const sc = normalizeSurfaceColoring(work.surfaceColoring);
      const layer = sc.layers[layerId];
      if (!layer || layer.kind !== 'electrostatics') return false;
      if (layer.paletteId === options.paletteId && layer.domain[0] === -r && layer.domain[1] === r) {
        return false;
      }
      sc.layers[layerId] = {
        ...layer,
        paletteId: options.paletteId,
        domain: [-r, r],
      };
      work.surfaceColoring = sc;
      return true;
    }, false);
  }

  async clearElectrostaticsSurfaceTheme(options?: {
    hideAutoShownSurface?: boolean;
    layerId?: string;
    targetObjectId?: string;
  }): Promise<void> {
    const curEs = electrostaticsSurfaceLayers(this.domain.surfaceColoring).filter((l) => {
      if (options?.layerId && l.layerId !== options.layerId) return false;
      if (options?.targetObjectId && l.targetObjectId !== options.targetObjectId) return false;
      return true;
    });
    // Explicit full Clear always invalidates in-flight ES runs/recalls and controller ownership.
    if (!options?.layerId && !options?.targetObjectId) {
      emitElectrostaticsSurfaceCleared();
    }
    if (!curEs.length) return;
    const ids = new Set(curEs.map((l) => l.layerId));
    this.runDomainMutation((work) => {
      const sc = cloneSurfaceColoring(work.surfaceColoring);
      let changed = false;
      for (const id of ids) {
        const layer = sc.layers[id];
        if (layer && layer.kind === 'electrostatics') {
          delete sc.layers[id];
          changed = true;
        }
      }
      if (!changed) return false;
      if (sc.activeLayerId && !sc.layers[sc.activeLayerId]) {
        sc.activeLayerId = Object.keys(sc.layers)[0] ?? null;
      }
      work.surfaceColoring = sc;
      return true;
    }, false);
    fieldRepository.releaseOwner(VIEW_SURFACE_OWNER);
  }

  /**
   * Ensure every MLP grid referenced by active domain hydrophobicity layers is
   * available in memory (scene recall / undo / redo / project open).
   */
  async restoreMlpSurfaceGridForCurrentDomain(): Promise<void> {
    const mlpLayers = hydrophobicitySurfaceLayers(this.domain.surfaceColoring).filter(
      (l) => isMlpScaleId(l.scaleId) && l.fieldKey,
    );
    if (!mlpLayers.length) return;
    const epochAtStart = fieldRepository.getProjectEpoch();

    for (const snapshotLayer of mlpLayers) {
      const layerId = snapshotLayer.layerId;
      const fieldKey = snapshotLayer.fieldKey!;
      const isStillCurrent = (): boolean => {
        if (fieldRepository.getProjectEpoch() !== epochAtStart) return false;
        const cur = normalizeSurfaceColoring(this.domain.surfaceColoring).layers[layerId];
        return Boolean(
          cur &&
            cur.kind === 'hydrophobicity' &&
            isMlpScaleId(cur.scaleId) &&
            cur.fieldKey === fieldKey &&
            this.isMlpColoringTargetCurrent(cur),
        );
      };

      if (!this.isMlpColoringTargetCurrent(snapshotLayer)) {
        setSurfaceGridCacheStatus(fieldKey, 'missing');
        this.publish();
        continue;
      }

      const inMem = fieldRepository.peekMlpField(fieldKey);
      if (inMem && isMlpFieldConsistentWithKey(inMem, fieldKey)) {
        fieldRepository.acquire(fieldKey, surfaceLayerFieldOwner(layerId));
        this.syncFieldOwnership();
        const st = getSurfaceGridCacheStatus(fieldKey)?.state;
        if (st === 'missing' || st === 'restoring') {
          void fieldRepository.persist('mlp', fieldKey);
        }
        continue;
      }

      const seq = setSurfaceGridCacheStatus(fieldKey, 'restoring');
      const loaded = await fieldRepository.loadFromCache('mlp', fieldKey, {
        isCurrent: isStillCurrent,
        validate: (candidate) => isMlpFieldConsistentWithKey(candidate, fieldKey),
      });
      if (!isStillCurrent()) continue;

      if (loaded) {
        fieldRepository.acquire(fieldKey, surfaceLayerFieldOwner(layerId));
        this.syncFieldOwnership();
        setSurfaceGridCacheStatusIfCurrent(fieldKey, seq, 'persisted');
        this.publish();
        if (this.viewer) this.scheduleViewerSync();
        continue;
      }
      if (!setSurfaceGridCacheStatusIfCurrent(fieldKey, seq, 'missing')) {
        setSurfaceGridCacheStatus(fieldKey, 'missing');
      }
      this.publish();
    }
  }

  /** Non-undoable legend visibility sync used by the ES store toggle. */
  setElectrostaticsSurfaceLegendVisible(show: boolean, layerId?: string): void {
    const target = layerId
      ? normalizeSurfaceColoring(this.domain.surfaceColoring).layers[layerId]
      : firstSurfaceLayer(this.domain.surfaceColoring, 'electrostatics');
    if (!target || target.kind !== 'electrostatics') return;
    const id = target.layerId;
    this.runDomainMutation((work) => {
      const sc = normalizeSurfaceColoring(work.surfaceColoring);
      const layer = sc.layers[id];
      if (!layer || layer.kind !== 'electrostatics') return false;
      if ((layer.showLegend ?? true) === show) return false;
      sc.layers[id] = { ...layer, showLegend: show };
      work.surfaceColoring = sc;
      return true;
    }, false);
  }

  /** Non-undoable rebind after rehydrating a grid whose storage key was recomputed. */
  rebindElectrostaticsSurfaceFieldKey(oldKey: string, newKey: string): void {
    if (!oldKey || !newKey || oldKey === newKey) return;
    const matching = electrostaticsSurfaceLayers(this.domain.surfaceColoring).filter(
      (l) => l.fieldKey === oldKey,
    );
    if (!matching.length) return;
    const ids = new Set(matching.map((l) => l.layerId));
    this.runDomainMutation((work) => {
      const sc = normalizeSurfaceColoring(work.surfaceColoring);
      let changed = false;
      for (const id of ids) {
        const layer = sc.layers[id];
        if (layer && layer.kind === 'electrostatics' && layer.fieldKey === oldKey) {
          sc.layers[id] = { ...layer, fieldKey: newKey };
          changed = true;
        }
      }
      if (!changed) return false;
      work.surfaceColoring = sc;
      const rep = work.fieldReports?.[oldKey];
      if (rep) work.fieldReports = { ...(work.fieldReports ?? {}), [newKey]: rep };
      return true;
    }, false);
  }

  getFieldReport(fieldKey: string): ElectrostaticFieldReport | undefined {
    return this.domain.fieldReports?.[fieldKey];
  }

  setFieldReport(fieldKey: string, report: ElectrostaticFieldReport): void {
    const norm = normalizeFieldReport(report);
    if (!fieldKey || !norm) return;
    this.runDomainMutation((work) => {
      work.fieldReports = { ...(work.fieldReports ?? {}), [fieldKey]: norm };
      return true;
    }, false);
  }

  // ---------------------------------------------------------------------------
  // Generic surface layer management by layerId

  async updateSurfaceLayer(
    layerId: string,
    patch: {
      paletteId?: string;
      domain?: readonly number[];
      opacity?: number;
      visible?: boolean;
      showLegend?: boolean;
    },
  ): Promise<void> {
    this.runDomainMutation((work) => {
      const sc = normalizeSurfaceColoring(work.surfaceColoring);
      const layer = sc.layers[layerId];
      if (!layer) return false;
      const next: SurfaceLayerState = { ...layer };
      let changed = false;
      if (patch.paletteId !== undefined && patch.paletteId !== layer.paletteId) {
        next.paletteId = patch.paletteId;
        changed = true;
      }
      if (
        patch.domain &&
        patch.domain.length === 2 &&
        Number.isFinite(patch.domain[0]) &&
        Number.isFinite(patch.domain[1]) &&
        patch.domain[1] > patch.domain[0] &&
        (layer.domain[0] !== patch.domain[0] || layer.domain[1] !== patch.domain[1])
      ) {
        next.domain = [patch.domain[0]!, patch.domain[1]!];
        changed = true;
      }
      if (patch.opacity !== undefined) {
        const clamped = Math.min(1, Math.max(0, patch.opacity));
        if (clamped !== layer.opacity) {
          next.opacity = clamped;
          changed = true;
        }
      }
      if (patch.visible !== undefined && patch.visible !== layer.visible) {
        next.visible = patch.visible;
        changed = true;
      }
      if (patch.showLegend !== undefined && patch.showLegend !== layer.showLegend) {
        next.showLegend = patch.showLegend;
        changed = true;
      }
      if (!changed) return false;
      sc.layers[layerId] = next;
      work.surfaceColoring = sc;
      return true;
    }, false);
  }

  async setSurfaceLayerVisible(layerId: string, visible: boolean): Promise<void> {
    this.runDomainMutation((work) => {
      const sc = normalizeSurfaceColoring(work.surfaceColoring);
      const layer = sc.layers[layerId];
      if (!layer || layer.visible === visible) return false;
      sc.layers[layerId] = { ...layer, visible };
      work.surfaceColoring = sc;
      return true;
    }, true);
  }

  async setSurfaceLayerActive(layerId: string): Promise<void> {
    this.runDomainMutation((work) => {
      const sc = normalizeSurfaceColoring(work.surfaceColoring);
      if (!sc.layers[layerId] || sc.activeLayerId === layerId) return false;
      sc.activeLayerId = layerId;
      work.surfaceColoring = sc;
      return true;
    }, false);
  }

  async removeSurfaceLayer(layerId: string): Promise<void> {
    this.runDomainMutation((work) => {
      const sc = cloneSurfaceColoring(work.surfaceColoring);
      if (!sc.layers[layerId]) return false;
      delete sc.layers[layerId];
      if (sc.activeLayerId === layerId || (sc.activeLayerId && !sc.layers[sc.activeLayerId])) {
        sc.activeLayerId = Object.keys(sc.layers)[0] ?? null;
      }
      work.surfaceColoring = sc;
      return true;
    }, true);
  }

  async clearSurfaceLayers(kind?: 'electrostatics' | 'hydrophobicity'): Promise<void> {
    if (kind === 'electrostatics' || !kind) {
      if (!kind && !electrostaticsSurfaceLayers(this.domain.surfaceColoring).length) {
        // fall through to generic removal below
      } else {
        emitElectrostaticsSurfaceCleared();
      }
    }
    this.runDomainMutation((work) => {
      const sc = cloneSurfaceColoring(work.surfaceColoring);
      let changed = false;
      for (const [id, layer] of Object.entries(sc.layers)) {
        if (!kind || layer.kind === kind) {
          delete sc.layers[id];
          changed = true;
        }
      }
      if (!changed) return false;
      if (sc.activeLayerId && !sc.layers[sc.activeLayerId]) {
        sc.activeLayerId = Object.keys(sc.layers)[0] ?? null;
      }
      work.surfaceColoring = sc;
      return true;
    }, true);
    fieldRepository.releaseOwner(VIEW_SURFACE_OWNER);
  }

  isSurfaceLayerStale(layerId: string): boolean {
    const layer = normalizeSurfaceColoring(this.domain.surfaceColoring).layers[layerId];
    if (!layer) return false;
    return !isSurfaceLayerRevisionCurrent(this.domain.objects, layer);
  }

  /** Whether a grid is still present in the bounded in-memory cache. */
  hasCachedElectrostaticGrid(fieldKey: string): boolean {
    return fieldRepository.has(fieldKey, 'es');
  }
}

const HYDROPHOBICITY_PALETTE_IDS = new Set<string>(['lipophilicity', 'blue-red', 'gold-teal']);

function prevSurfaceTypeOf(layer: SurfaceLayerState | null | undefined): 'molecular-surface' | 'gaussian-surface' {
  return layer ? layer.surfaceType : 'molecular-surface';
}
function prevProbeRadiusOf(layer: SurfaceLayerState | null | undefined): number {
  return layer ? layer.probeRadius : 1.4;
}
function prevOpacityOf(layer: SurfaceLayerState | null | undefined): number {
  return layer ? layer.opacity : 1;
}

const sourceCoordCache = new Map<string, Int32Array>();

function extractSourceCoords(sourceText: string): Int32Array {
  const cached = sourceCoordCache.get(sourceText);
  if (cached) return cached;
  const out: number[] = [];
  for (const line of sourceText.split('\n')) {
    if (!line.startsWith('ATOM  ') && !line.startsWith('HETATM')) continue;
    const x = Number(line.slice(30, 38));
    const y = Number(line.slice(38, 46));
    const z = Number(line.slice(46, 54));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    out.push(Math.round(x * 1000), Math.round(y * 1000), Math.round(z * 1000));
  }
  const arr = Int32Array.from(out);
  if (sourceCoordCache.size >= 8) {
    const oldest = sourceCoordCache.keys().next().value;
    if (oldest !== undefined) sourceCoordCache.delete(oldest);
  }
  sourceCoordCache.set(sourceText, arr);
  return arr;
}

function sourceTextMatchesAtomCoords(sourceText: string, atoms: readonly AtomRecord[]): boolean {
  if (!sourceText) return false;
  const coords = extractSourceCoords(sourceText);
  if (coords.length !== atoms.length * 3) return false;
  for (let i = 0; i < atoms.length; i++) {
    const a = atoms[i]!;
    if (
      coords[i * 3] !== Math.round(a.x * 1000) ||
      coords[i * 3 + 1] !== Math.round(a.y * 1000) ||
      coords[i * 3 + 2] !== Math.round(a.z * 1000)
    ) {
      return false;
    }
  }
  return true;
}

