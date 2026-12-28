/**
 * Engine-side viewer port. The studio session owns the domain state and talks
 * to Mol* only through this interface, so command/tool logic stays testable
 * without WebGL or a browser.
 */
import type { AtomRecord } from '../domain/atoms';
import type { FocusInteractionType, MousePreset, RepKind } from '../domain/types';

export interface ViewerAtomRef {
  objectId: string;
  key: string;
}

export interface ViewerLoadedObject {
  /** Raw atom rows extracted from the parsed Mol* structure. */
  rawAtoms: import('../domain/atoms').RawAtom[];
  /** Runtime bond graph as raw-atom index pairs (0-based into rawAtoms). */
  bonds: import('../domain/atoms').RawBond[];
  title?: string;
}

/** Representations every projection has carried since v1 (always present). */
export type CoreRepKind = 'cartoon' | 'sticks' | 'spheres' | 'surface' | 'lines';
/** Representations added later; headless fakes and older projections may omit them. */
export type ExtendedRepKind = Exclude<RepKind, CoreRepKind>;

export interface ViewerProjectionObject {
  objectId: string;
  visible: boolean;
  masks: Record<CoreRepKind, ReadonlySet<string>> & Partial<Record<ExtendedRepKind, ReadonlySet<string>>>;
  /** Per-atom color overrides (hex), latest assignment already applied in domain state. */
  colors: ReadonlyMap<string, string>;
  /**
   * PyMOL atom-level `<rep>_color` overrides: they win over the atom color for
   * that representation only. Absent keys follow the atom color.
   */
  repColors?: ReadonlyMap<RepKind, ReadonlyMap<string, string>>;
  /**
   * PyMOL's object-level color (`CObject::Color`): the lowest-priority layer,
   * inherited only by atoms that carry no atom color for this representation.
   */
  objectColor?: string;
  /** Final label text per atom key. */
  labels: ReadonlyMap<string, string>;
}

export interface ViewerOverlaySegment {
  from: ViewerAtomRef;
  to: ViewerAtomRef;
  label?: string;
  /** Optional value text (e.g. "3.42 Å") drawn at the segment midpoint. */
  text?: string;
  dashed?: boolean;
}

export interface ViewerOverlayMarker {
  x: number;
  y: number;
  z: number;
  label: string;
  color: string;
}

/** A distance/angle/dihedral rendered by Mol*'s native measurement visuals. */
export interface ViewerMeasurement {
  id: string;
  kind: 'distance' | 'angle' | 'dihedral';
  atoms: ViewerAtomRef[];
  /** Live value text, e.g. "3.42 Å" or "109.5°". */
  label: string;
  color: string;
}

export interface ViewerProjectionOverlay {
  id: string;
  kind: string;
  visible: boolean;
  color: string;
  label: string;
  segments: ViewerOverlaySegment[];
  markers: ViewerOverlayMarker[];
  /** Ligand selection for native interaction visuals (interactions only). */
  ligand?: Map<string, Set<string>>;
  cutoff?: number;
  showLabels?: boolean;
  /** Which engine produced this interactions overlay; defaults to native for legacy overlays. */
  engine?: 'native' | 'geometric';
}

export interface ViewerProjection {
  objects: ViewerProjectionObject[];
  /** Exact persistent domain selection; optional for headless/legacy projections. */
  selection?: ReadonlyMap<string, ReadonlySet<string>>;
  overlays: ViewerProjectionOverlay[];
  measurements: ViewerMeasurement[];
  background: string;
  lighting: string;
  graphics?: import('../domain/graphicsSettings').GraphicsSettingsV1;
  clipping: import('../domain/types').ClippingSettings;
  cameraMode: import('../domain/types').CameraProjectionMode;
  stickRadius: number;
}

export interface ViewerAtomHit {
  objectId: string;
  key: string;
  /** Pointer position relative to the viewport container, CSS pixels. */
  cssX: number;
  cssY: number;
  /** Projected atom position relative to the viewport container, CSS pixels. */
  atomX: number;
  atomY: number;
  /** Normalized device depth (smaller is closer). */
  depth: number;
}

export interface ViewerPointerInfo {
  cssX: number;
  cssY: number;
  clientX: number;
  clientY: number;
  button: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  hit?: ViewerAtomHit;
  /**
   * Epoch-ms time of the underlying DOM pointerup, independent of when the
   * click handler actually runs (a busy render thread can delay handlers).
   */
  timeStamp?: number;
}

export type ViewerInteractionPointer = ViewerPointerInfo;
export type ViewerContextMenuInfo = ViewerPointerInfo;
export type ViewerPointerIntent = 'navigate' | 'tool';

export interface ViewerCallbacks {
  onPointerMove(info: ViewerPointerInfo): void;
  onPointerLeave(): void;
  /** Primary/secondary/auxiliary click from Mol*'s interaction pipeline. */
  onClick(info: ViewerInteractionPointer): void;
  /** Hover (loci under cursor) from Mol*'s interaction pipeline. */
  onHover(info: ViewerInteractionPointer): void;
  onContextMenu(info: ViewerContextMenuInfo): void;
  onError(message: string): void;
}

export interface ViewerLoadParams {
  name: string;
  format: 'pdb' | 'mmcif';
  sourceText: string;
}

export interface ViewerFocusOptions {
  buffer?: number;
  centerOnly?: boolean;
}

export interface ViewerCaptureOptions {
  filename?: string;
  scale?: number;
  background?: string;
}

export interface ViewerFindAtomRequest {
  cssX: number;
  cssY: number;
  maxDistance?: number;
  predicate?: (atom: AtomRecord) => boolean;
}

export interface ViewerFoundAtom {
  hit: ViewerAtomHit;
  atom: AtomRecord;
  distance: number;
}

/** One ligand–environment contact computed by Mol*'s native NCI providers. */
export interface ViewerNativeInteraction {
  category: string;
  ligandObjectId: string;
  ligandKey: string;
  partnerObjectId: string;
  partnerKey: string;
  /**
   * Closest distance (Å) between the representative atoms of the two
   * interacting features — the pair the table and CSV report — not the
   * distance between feature centroids.
   */
  distance: number;
  /** Full Mol* chemical feature atom keys on the ligand side (sorted). */
  ligandFeatureKeys?: string[];
  /** Full Mol* chemical feature atom keys on the partner side (sorted). */
  partnerFeatureKeys?: string[];
  /** Actual input selection atoms that belonged to the ligand feature (sorted). */
  ligandSelectedKeys?: string[];
  /** True when the input selection matched only a subset of the ligand feature. */
  partialFeatureMatch?: boolean;
  /** True when `ligandKey` (the closest representative atom) was in the input selection. */
  representativeSelected?: boolean;
}

/** One Mol* contact provider and the distance threshold it was run with. */
export interface ViewerInteractionThreshold {
  provider: string;
  enabled: boolean;
  distanceMax: number | null;
}

export interface ViewerPort {
  mount(container: HTMLElement, callbacks: ViewerCallbacks): Promise<void>;
  unmount(): Promise<void>;
  isMounted(): boolean;

  loadObject(objectId: string, params: ViewerLoadParams): Promise<ViewerLoadedObject>;
  removeObject(objectId: string): Promise<void>;
  clearObjects(): Promise<void>;

  project(projection: ViewerProjection): void;
  focusSelection(selection: Map<string, Set<string>>, options?: ViewerFocusOptions): void;
  resetCamera(): void;
  /**
   * Rotate the camera around a screen axis (PyMOL `turn`): 'x' = screen right,
   * 'y' = screen up, 'z' = out of the screen towards the viewer. The target
   * and the camera distance are preserved.
   * Optional: headless fakes may omit it.
   */
  turnCamera?(axis: 'x' | 'y' | 'z', degrees: number): void;
  /**
   * Translate the camera in its own frame, in angstrom (PyMOL `move`): +dx along
   * screen right, +dy along screen up, +dz along the view direction (into the
   * screen). Both the eye and the target move, so the view pans.
   * Optional: headless fakes may omit it.
   */
  moveCamera?(dx: number, dy: number, dz: number): void;
  /**
   * Orient the camera so the selection's principal axes line up with the screen
   * axes and frame it (PyMOL `orient`). Unknown objects/keys are ignored.
   * Optional: headless fakes may omit it.
   */
  orientSelection?(selection: Map<string, Set<string>>): void;
  /** Select the active mouse preset ('modern' | 'pymol'). */
  setMousePreset(preset: MousePreset): void;
  /**
   * Choose which Mol* non-covalent interaction providers run for native
   * click-to-focus visuals and distance labels.
   * Optional: headless fakes may omit it.
   */
  setFocusInteractionTypes?(types: readonly FocusInteractionType[]): void;
  /** 'tool' temporarily disables native click-to-focus while Pick/Measure is active. */
  setPointerIntent(intent: ViewerPointerIntent): void;
  /** Sync Pick granularity ('atom' | 'residue' | 'chain' | 'object') to Mol* interactivity hover/picking. */
  setPickGranularity?(granularity: 'atom' | 'residue' | 'chain' | 'object'): void;
  capturePng(options?: ViewerCaptureOptions): Promise<void>;
  setXRay(selection: Map<string, Set<string>> | null): void;
  /**
   * Project the domain (sele) into Mol*'s native selection manager so the
   * native SelectLoci behavior renders the persistent selection mark.
   * Optional: headless fakes may omit it.
   */
  setSelection?(selection: Map<string, Set<string>> | null): void;
  /**
   * Compute ligand–environment contacts with Mol*'s native non-covalent
   * interaction providers (H-bonds, ionic, hydrophobic, metal, …).
   * Optional: headless fakes fall back to the domain heuristic.
   */
  computeInteractions?(
    ligand: Map<string, Set<string>>,
    cutoff: number,
  ): Promise<ViewerNativeInteraction[]>;
  /**
   * Per-provider thresholds the native computation applies for `cutoff`, so a
   * result can record what was actually used. Optional: absent when the port
   * has no native interaction stack.
   */
  describeInteractionThresholds?(cutoff: number): ViewerInteractionThreshold[];
  /**
   * Per-atom chemical valence hints (`implicitH`, `charge`, `idealGeometry`)
   * computed by Mol*'s `ValenceModelProvider` for one loaded object.
   */
  computeValenceHints?(
    objectId: string,
  ): Promise<Map<string, import('../tools/hydrogens').AtomValenceHint> | null>;

  pickAtomAt(cssX: number, cssY: number): ViewerAtomHit | undefined;
  findAtom(request: ViewerFindAtomRequest): ViewerFoundAtom | undefined;
  projectAtom(objectId: string, key: string): { x: number; y: number } | undefined;

  getCameraSnapshot(): unknown;
  setCameraSnapshot(snapshot: unknown): void;

  /** Hydrophobicity surface overlay (composed surface overpaint; domain colors untouched). */
  setHydrophobicitySurface?(
    options: import('../domain/hydrophobicityScales').HydrophobicitySurfaceOptions,
  ): Promise<import('../domain/hydrophobicityScales').HydrophobicitySurfaceStatus>;
  clearHydrophobicitySurface?(): Promise<
    import('../domain/hydrophobicityScales').HydrophobicitySurfaceStatus
  >;
  getHydrophobicitySurface?(): import('../domain/hydrophobicityScales').HydrophobicitySurfaceStatus;
  getLiveCameraState?(): Record<string, unknown> | null;
  setLiveCameraState?(patch: Record<string, unknown>): void;

  /**
   * Apply validated electrostatic potential surface coloring (PR-E4b).
   * Optional: headless viewer fakes may omit it. Never mutates domain colors.
   */
  applyElectrostaticsSurfaceTheme?(
    options: ElectrostaticSurfaceThemeOptions,
  ): Promise<{ objectIds: string[] }>;
  /** Re-color an already-applied electrostatic surface without solver or geometry rebuild. */
  recolorElectrostaticsSurfaceTheme?(options: {
    paletteId: import('../graphics/electrostatics/palette').PaletteId;
    domain: [number, number];
  }): Promise<boolean>;
  /** Remove electrostatic surface coloring and restore domain surface colors/overpaint. */
  clearElectrostaticsSurfaceTheme?(): Promise<void>;
  /** Inspect live electrostatic surface state (diagnostics/tests). */
  getElectrostaticsSurfaceThemeState?(): {
    active: boolean;
    fieldKey: string | null;
    paletteId: string | null;
    domain: [number, number] | null;
    objectIds: string[];
  };
}

export interface ElectrostaticSurfaceThemeOptions {
  /** Pre-registered key in electrostaticGridStore, OR pass `grid` to register it. */
  fieldKey?: string;
  grid?: import('../domain/electrostatics').ElectrostaticGridV1;
  paletteId: import('../graphics/electrostatics/palette').PaletteId;
  domain: [number, number];
  objectIds: string[];
  /** Objects whose surface representation was enabled just for electrostatics. */
  autoShownObjectIds?: string[];
}
