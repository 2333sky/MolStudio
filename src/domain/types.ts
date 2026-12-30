/**
 * Shared contracts between the MolStudio engine layer and the React UI layer.
 * The engine stores/derives all of this state; the UI only reads view state and
 * calls StudioApi methods. UI code must not mutate domain state directly.
 */
import type { GraphicsSettingsPatch, GraphicsSettingsV1 } from './graphicsSettings';

export type ObjectId = string;
export type RepKind =
  | 'cartoon'
  | 'sticks'
  | 'spheres'
  | 'surface'
  | 'lines'
  | 'ribbon'
  | 'labels'
  | 'dots'
  | 'mesh';
export type CommandSource = 'gui' | 'cli' | 'script' | 'recipe' | 'agent';
export type CommandStatus = 'ok' | 'noop' | 'error' | 'cancelled';
export type Compatibility = 'exact' | 'approximate' | 'extension' | 'unsupported' | 'unverified';
export type MousePreset = 'modern' | 'pymol';
export type FocusInteractionType =
  | 'hydrogen-bonds'
  | 'hydrophobic'
  | 'halogen-bonds'
  | 'ionic'
  | 'metal-coordination'
  | 'cation-pi'
  | 'pi-stacking'
  | 'weak-hydrogen-bonds';
export type DrawerTab = 'console' | 'results' | 'script';
export type MeasurementKind = 'distance' | 'angle' | 'dihedral';
export type SelectMode = 'replace' | 'add' | 'subtract' | 'toggle';
export type PickGranularity = 'atom' | 'residue' | 'chain' | 'object';
export type LightingPreset = 'classic' | 'flat' | 'outline' | 'soft-shadows' | 'publication';
export type ClippingMode = 'near' | 'far' | 'slab';
export type CameraProjectionMode = 'perspective' | 'orthographic';

/**
 * View clipping in angstrom along the camera view axis, measured around the
 * camera target: `near` is the distance in front of the target toward the
 * camera, `far` is the distance behind the target. `enabled=false` means off.
 * Kept slab is `-near <= s < far` where `s = dot(fwd, p - target)`; hence
 * `near > far` is a valid asymmetric slab of thickness `near + far` (the plane
 * names are half-depths, not ordered eye distances), and `near == far` is a
 * symmetric slab of thickness `2 * near`. Negative offsets are illegal in the
 * domain (`near` clamped/rejected to `[0.1, 500]`, `far` to `[0, 1000]`).
 * See `docs/graphics/side-view-clipping.md`. Clipping never changes atom sets;
 * it is persisted per project/scene.
 */
export interface ClippingSettings {
  enabled: boolean;
  mode: ClippingMode;
  near: number;
  far: number;
  /** Explicit plane activation (independent near/far planes); omitted in legacy 4-key settings. */
  nearActive?: boolean;
  farActive?: boolean;
}

export interface SceneView {
  id: string;
  name: string;
  createdAt: string;
  hasCamera: boolean;
  clipping: ClippingSettings;
}

export type ToolId =
  | 'pick'
  | 'measure'
  | 'pocket'
  | 'interactions'
  | 'superpose'
  | 'clipping'
  | 'lighting'
  | 'scenes'
  | 'sequence'
  | 'recipes'
  | 'more'
  | 'sasa';

export type TargetRef =
  | { kind: 'all' }
  | { kind: 'current-selection' }
  | { kind: 'object'; objectId: ObjectId }
  | { kind: 'named-selection'; selectionId: string }
  | { kind: 'expression'; expression: string; label?: string }
  | { kind: 'result-row'; resultId: string; rowId: string };

export type OutlinerRowKind = 'all' | 'object' | 'selection' | 'named-selection';

export interface ChainSummary {
  objectId: ObjectId;
  chain: string;
  atomCount: number;
  selectedAtomCount: number;
}

export interface SequenceResidueView {
  resi: string;
  resn: string;
  /** One-letter code ('X' for non-standard residues). */
  code: string;
  selected: boolean;
  /** Hovered by a linked table or chart; never part of the selection. */
  hovered?: boolean;
  polymer: boolean;
}

export interface ChainSequenceView {
  objectId: ObjectId;
  chain: string;
  residues: SequenceResidueView[];
}

export interface SelectionClauseInput {
  objectId?: string;
  chain?: string;
  resi?: string;
  resn?: string;
  name?: string;
  elem?: string;
  connector: 'and' | 'or';
  negate: boolean;
}

export interface SelectionPreview {
  atomCount: number;
  residueCount: number;
  objectCount: number;
}

/** Serialized atom set: stable atom keys scoped to one structure revision. */
export interface AtomSet {
  objectId: ObjectId;
  topologyRevision: string;
  keys: string[];
}

export interface StudioObject {
  id: ObjectId;
  name: string;
  format: 'pdb' | 'mmcif' | 'unknown';
  atomCount: number;
  residueCount: number;
  chains: string[];
  ligandInstances: {
    id: string;
    label: string;
    chain: string;
    resi: string;
    resn: string;
  }[];
  sourceUrl?: string;
  sourceHash?: string;
  revision: number;
  hasLigand: boolean;
  hasPlddt: boolean;
  /** Distinct element symbols present in the object, most abundant first. */
  elements: string[];
  /** True when a rigid Superpose transform is applied to this object's coordinates. */
  superposed: boolean;
}

export interface OutlinerRow {
  id: string;
  kind: OutlinerRowKind;
  label: string;
  depth: 0;
  target: TargetRef;
  visible: boolean;
  /** Hex color for the row's C dot (e.g. "#00ffff"); null means no dot. */
  color: string | null;
  colorMixed: boolean;
  activeReps: RepKind[];
  selectionActive: boolean;
  /** Distinct atom-level `<rep>_color` overrides on this row's atoms (PyMOL's by-rep colors). */
  repColors?: Partial<Record<RepKind, string[]>>;
  /** PyMOL object-level color (`cColorObject`) for object rows; null when unset. */
  objectColor?: string | null;
  atomCount?: number;
  residueCount?: number;
  expression?: string;
  /** Named selections can be shown/highlighted independently of molecule visibility. */
  highlighted?: boolean;
}

export interface SelectionSummary {
  atomCount: number;
  residueCount: number;
  members: AtomSet[];
}

export interface NamedSelectionView {
  id: string;
  name: string;
  expression?: string;
  atomCount: number;
  residueCount: number;
  source: 'mouse' | 'sequence' | 'command' | 'ai' | 'analysis' | 'recipe';
  highlightEnabled: boolean;
}

export interface ResultColumn {
  key: string;
  label: string;
  align?: 'left' | 'right';
}

export interface ResultRowView {
  id: string;
  values: Record<string, string | number>;
  target: TargetRef | null;
}

export interface AnalysisResultView {
  id: string;
  tool: string;
  title: string;
  subtitle: string;
  status: 'ready' | 'stale' | 'running' | 'error' | 'cancelled';
  columns: ResultColumn[];
  rows: ResultRowView[];
  overlayId?: string;
  warnings: string[];
  canExportCsv: boolean;
  canSaveSelection: boolean;
  canShowSticks: boolean;
}

export interface OverlayInfo {
  id: string;
  label: string;
  kind: 'measurement' | 'pocket' | 'interactions' | 'selection' | 'superpose';
  visible: boolean;
  resultId?: string;
  /** Whether per-contact distance labels are drawn in 3D (interactions only). */
  showLabels?: boolean;
}

export interface ConsoleEntry {
  id: string;
  kind: 'command' | 'output' | 'error' | 'info';
  text: string;
  timestamp: number;
  compatibility?: Compatibility;
}

export interface CommandOutcomeView {
  id: string;
  status: CommandStatus;
  compatibility: Compatibility;
  message: string;
  warnings: string[];
  /** Per-residue protonation microstate report emitted by `h_add` (#27). */
  protonationReport?: import('../tools/protonation').ProtonationDecision[];
  /** Per-backbone-N N-terminal policy report emitted by `h_add` (#36). */
  nTerminusReport?: import('../tools/hydrogens').NTerminusDecision[];
  /** 1-based script line / column where a script or parse error occurred. */
  line?: number;
  column?: number;
}

/** JSON event log entry for successful operations that have no exact PML equivalent. */
export interface CommandEventLogEntry {
  id: string;
  timestamp: string;
  source: CommandSource;
  command: string;
  compatibility: Compatibility;
  message: string;
  /** The recorded script line, when one was produced. */
  scriptLine?: string;
  /** Reason this operation cannot be reproduced exactly by a PML round-trip. */
  note: string;
}

export interface ContextAction {
  id: string;
  label: string;
  shortcut?: string;
  divider?: boolean;
  danger?: boolean;
  disabled?: boolean;
}

export interface ContextMenuState {
  x: number;
  y: number;
  title: string;
  subtitle?: string;
  hitKind: 'ligand' | 'residue' | 'atom' | 'blank';
  actions: ContextAction[];
}

export interface SnapInfo {
  label: string;
  /** Position inside the viewport container, CSS pixels. */
  x: number;
  y: number;
}

export interface InteractionProfile {
  mousePreset: MousePreset;
  autoExpandDrawerOnCliUse: boolean;
  showGhostCommandEcho: boolean;
  enableXRayMeasurePeek: boolean;
  focusInteractionTypes: FocusInteractionType[];
}

export interface LightingSettings {
  preset: LightingPreset;
  background: string; // light theme: 'white' | '#rgb' | '#rrggbb'; legacy 'dark' normalizes to 'white'
}

export interface RecipeInfo {
  id: string;
  title: string;
  category: 'publication' | 'ligand' | 'confidence' | 'comparison';
  description: string;
  available: boolean;
  reason?: string;
}

export interface ToastInfo {
  id: number;
  kind: 'info' | 'success' | 'error' | 'warning';
  message: string;
}

export interface StudioViewState {
  ready: boolean;
  viewerReady: boolean;
  busy: { label: string; progress?: number } | null;

  objects: StudioObject[];
  outliner: OutlinerRow[];
  chains: ChainSummary[];
  /** Per-chain residue sequences for the 1D sequence bar (solvent excluded). */
  sequences: ChainSequenceView[];
  namedSelections: NamedSelectionView[];
  selection: SelectionSummary;
  results: AnalysisResultView[];
  activeResultId: string | null;
  overlays: OverlayInfo[];

  consoleLog: ConsoleEntry[];
  scriptLines: string[];
  commandHistory: string[];
  /** Successful non-exact operations that need a JSON event log note. */
  events: CommandEventLogEntry[];
  /** Last committed GUI/recipe command echoed next to the PyMOL prompt. */
  ghostEcho: string | null;

  activeTool: ToolId | null;
  toolPanel: ToolId | string | null;
  /** Granularity applied to 3D pointer picks (Pick panel syncs via StudioApi). */
  pickGranularity: PickGranularity;
  /** Set operation applied when a pointer pick updates the current selection. */
  pickMode: SelectMode;
  measureKind: MeasurementKind;
  measurePicks: string[];
  snap: SnapInfo | null;
  xrayPeek: boolean;

  profile: InteractionProfile;
  lighting: LightingSettings;
  graphics: GraphicsSettingsV1;
  clipping: ClippingSettings;
  surfaceColoring: import('./surfaceColoring').SurfaceColoringState;
  fieldReports: Record<string, import('./electrostatics/report').ElectrostaticFieldReport>;
  cameraMode: CameraProjectionMode;
  stickRadius: number;
  scenes: SceneView[];
  drawer: { open: boolean; tab: DrawerTab };
  rightCollapsed: boolean;
  sequenceVisible: boolean;

  contextMenu: ContextMenuState | null;
  toast: ToastInfo | null;
  canUndo: boolean;
  canRedo: boolean;
  recipes: RecipeInfo[];
  project: { name: string; dirty: boolean };
  stats: { atoms: number; residues: number; objects: number };
}

export interface SuperposeParams {
  mobileId: ObjectId;
  referenceId: ObjectId;
  /** `sequence` aligns identical residue names per chain; `explicit` uses atom pair expressions. */
  method: 'sequence' | 'explicit';
  fitAtoms: 'backbone' | 'ca';
  /** Explicit atom pairs: each expression must resolve to exactly one atom. */
  explicitPairs?: { mobile: string; reference: string }[];
}

export interface SuperposePreview {
  ok: boolean;
  error?: string;
  pairCount: number;
  rejected: number;
  rmsdBefore: number;
  rmsdAfter: number;
  alignedResidues: number;
  chainPair?: [string, string];
  matchedPairs: { mobileKey: string; referenceKey: string }[];
  transform?: { rotation: number[]; translation: [number, number, number] };
  warnings?: string[];
}

export interface SuperposeOutcome extends SuperposePreview {
  resultId?: string;
  overlayId?: string;
}

export interface PngCaptureOptions {
  filename?: string;
  scale?: number;
  background?: string;
  /** Explicit pixel width (> 0); when only one of width/height is given, aspect ratio is preserved. */
  width?: number;
  /** Explicit pixel height (> 0). */
  height?: number;
  /** Positive dots-per-inch value embedded as a PNG `pHYs` chunk. */
  dpi?: number;
}

export interface StudioApi {
  // Viewer lifecycle
  mountViewer(container: HTMLElement): Promise<void>;
  unmountViewer(): void;

  // Loading structures
  fetchStructure(id: string): Promise<CommandOutcomeView>;
  loadFile(file: File): Promise<CommandOutcomeView>;
  openPdbText(text: string, name?: string): Promise<CommandOutcomeView>;

  // Command console / scripts
  executeCommand(line: string, source?: CommandSource): Promise<CommandOutcomeView>;
  executeScript(text: string, options?: { atomic?: boolean }): Promise<CommandOutcomeView[]>;

  // Selection & targeting
  selectTarget(target: TargetRef, mode?: SelectMode): Promise<void>;
  clearSelection(): Promise<void>;
  saveSelectionAs(name: string): Promise<void>;
  getSelectionPreview(expression: string): SelectionPreview;
  applySelectionExpression(expression: string): Promise<void>;
  saveSelectionExpression(name: string, expression: string): Promise<void>;
  focusTarget(target: TargetRef): Promise<void>;
  highlightTarget(target: TargetRef, on: boolean): void;

  // Representations & colors (GUI entry points share the command layer)
  showRep(target: TargetRef, kind: RepKind): Promise<void>;
  hideRep(target: TargetRef, kind: RepKind): Promise<void>;
  hideEverything(target: TargetRef): Promise<void>;
  setColor(target: TargetRef, color: string): Promise<void>;
  colorRep(target: TargetRef, kind: RepKind, color: string): Promise<void>;
  clearRepColor(target: TargetRef, kind: RepKind): Promise<void>;
  /** Kyte–Doolittle hydrophobicity surface coloring (non-destructive overlay; restores prior state). */
  setHydrophobicitySurface?(
    request?: import('./hydrophobicityScales').HydrophobicitySurfaceRequest,
  ): Promise<import('./hydrophobicityScales').HydrophobicitySurfaceStatus>;
  clearHydrophobicitySurface?(options?: {
    layerId?: string;
  }): Promise<import('./hydrophobicityScales').HydrophobicitySurfaceStatus>;
  getHydrophobicitySurface?(): import('./hydrophobicityScales').HydrophobicitySurfaceStatus;
  /** Cancel any in-flight MLP worker computation without writing a new grid. */
  cancelMlpCompute?(): void;
  /** Ephemeral (non-undoable) MLP worker progress state (0..1 monotonic progress). */
  getMlpComputeStatus?(): import('../stores/mlpComputeStatus').MlpComputeStatus;
  /** Non-destructive palette/range/legend update of active hydrophobicity surfaceColoring. */
  recolorHydrophobicitySurface?(patch: {
    paletteId?: import('./hydrophobicityScales').HydrophobicityPaletteId;
    range?: readonly number[];
    showLegend?: boolean;
    layerId?: string;
    opacity?: number;
  }): Promise<import('./hydrophobicityScales').HydrophobicitySurfaceStatus>;
  updateSurfaceLayer?(
    layerId: string,
    patch: {
      paletteId?: string;
      domain?: readonly number[];
      opacity?: number;
      visible?: boolean;
      showLegend?: boolean;
    },
  ): Promise<void>;
  setSurfaceLayerVisible?(layerId: string, visible: boolean): Promise<void>;
  setSurfaceLayerActive?(layerId: string): Promise<void>;
  removeSurfaceLayer?(layerId: string): Promise<void>;
  clearSurfaceLayers?(kind?: 'electrostatics' | 'hydrophobicity'): Promise<void>;
  /** PyMOL object-level color (`set_object_color`): uncolored atoms inherit it. */
  setObjectColor(objectId: ObjectId, color: string): Promise<void>;
  /** Drop the object-level color so uncolored atoms follow the representation default. */
  clearObjectColor(objectId: ObjectId): Promise<void>;
  removeRepChip(rowId: string, kind: RepKind): Promise<void>;

  // Outliner object management
  setObjectVisible(objectId: ObjectId, visible: boolean): Promise<void>;
  deleteTarget(target: TargetRef): Promise<void>;
  copyObject(objectId: ObjectId): Promise<void>;
  removeHydrogens(objectId: ObjectId): Promise<void>;
  addHydrogens(objectId: ObjectId): Promise<void>;
  renameSelection(selectionId: string, name: string): Promise<void>;
  toggleSelectionHighlight(selectionId: string): void;
  deleteSelection(selectionId: string): Promise<void>;

  // History & project persistence
  undo(): Promise<void>;
  redo(): Promise<void>;
  newProject(): Promise<void>;
  saveProject(): Promise<void>;
  openProjectFile(file: File): Promise<void>;
  /** Portable project package (issue #67): ZIP archive with fields + manifest + project JSON. */
  planProjectPackageExport?(): Promise<import('../persistence/projectPackage').MissingResourceRecord[]>;
  exportProjectPackage?(options?: {
    allowIncomplete?: boolean;
    recomputeMissing?: boolean;
  }): Promise<{
    filename: string;
    incomplete: boolean;
    missingResources: import('../persistence/projectPackage').MissingResourceRecord[];
  }>;
  openProjectPackageFile?(file: File): Promise<void>;
  openProjectPackageBytes?(bytes: Uint8Array): Promise<void>;
  capturePng(options?: PngCaptureOptions): Promise<void>;

  // Tools & layout
  setActiveTool(tool: ToolId | null): void;
  openToolPanel(tool: ToolId | string | null): void;
  setPickGranularity(granularity: PickGranularity): void;
  setPickMode(mode: SelectMode): void;
  setMeasureKind(kind: MeasurementKind): void;
  cancelMeasure(): void;

  setProfile(patch: Partial<InteractionProfile>): void;
  setLightingPreset(preset: LightingPreset): void;
  setBackground(color: string): Promise<void>;
  applyGraphicsPreset(id: string): void;
  applyLegacyGraphicsPreset(id: string): void;
  updateGraphicsSettings(patch: GraphicsSettingsPatch): void;
  resetGraphicsSettings(): void;
  setSequenceVisible(visible: boolean): void;
  setDrawer(open: boolean, tab?: DrawerTab): void;
  setRightCollapsed(collapsed: boolean): void;

  runRecipe(id: string): Promise<void>;
  runPocket(options?: { cutoff?: number; reference?: TargetRef }): Promise<void>;
  runInteractions(options?: { cutoff?: number }): Promise<void>;

  // P1: Superpose, Clipping, Scenes, PML
  previewSuperpose(params: SuperposeParams): SuperposePreview;
  applySuperpose(params: SuperposeParams): Promise<SuperposeOutcome>;
  restoreCoordinates(objectId: ObjectId): Promise<void>;
  setClipping(settings: ClippingSettings): Promise<void>;
  /** Non-history live preview of clipping, batched with requestAnimationFrame. */
  previewClipping?(settings: ClippingSettings): Promise<unknown>;
  /** Cancel an uncommitted clipping preview and restore the domain clip. */
  cancelClippingPreview?(): Promise<void>;
  fitClippingToSelection(): Promise<void>;
  /** Live Mol* camera state including near/far distances, for Side View sync. */
  getLiveCameraState(): Record<string, unknown> | null;
  /** Immediate non-animated camera patch that bypasses queued framing/undo. */
  setLiveCameraState(patch: Record<string, unknown>): void;
  /** Subscribe to live Mol* camera changes (no polling); returns unsubscribe. */
  subscribeLiveCamera?(cb: () => void): () => void;
  captureScene(name: string): Promise<string>;
  recallScene(sceneId: string): Promise<void>;
  renameScene(sceneId: string, name: string): Promise<void>;
  deleteScene(sceneId: string): Promise<void>;
  exportSceneFile(sceneId: string): string;
  importSceneFile(text: string): Promise<string>;
  exportPml(): string;
  exportEventLog(): string;
  importPml(text: string, options?: { atomic?: boolean }): Promise<CommandOutcomeView[]>;

  // Results & overlays
  toggleOverlay(overlayId: string): void;
  toggleOverlayLabels(overlayId: string): void;
  deleteOverlay(overlayId: string): Promise<void>;
  deleteResult(resultId: string): Promise<void>;
  setActiveResult(resultId: string): void;
  highlightResultRow(resultId: string, rowId: string | null): void;
  /** Hover-highlight whole residues by chain and number; null clears it. */
  highlightResidues(residues: readonly { objectId: string; chain: string; resi: string }[] | null): void;
  focusResultRow(resultId: string, rowId: string): Promise<void>;
  addResultRowToSelection(resultId: string, rowId: string): Promise<void>;
  saveResultSelection(resultId: string): Promise<void>;
  showResultSticks(resultId: string): Promise<void>;
  exportResultCsv(resultId: string): void;
  /** Display table plus machine columns and a manifest for auditing the result. */
  exportResultAudit(resultId: string): void;

  // Context menu & toast
  runContextAction(actionId: string): Promise<void>;
  closeContextMenu(): void;
  dismissToast(): void;
}
