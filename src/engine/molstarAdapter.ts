/**
 * Real Mol* v5 viewer adapter (engine layer).
 *
 * Owns a single PluginUIContext, loads structures through Mol*'s own
 * trajectory parsers (PDB and mmCIF), extracts RawAtom rows for the domain
 * store, and projects the domain state (masks, colors, labels, overlays)
 * one-way into the Mol* state tree. All user-facing physics (rotate/pan/zoom)
 * and picking are handled here by projecting atoms to screen space.
 */
import { createElement, type FC } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createPluginUI } from 'molstar/lib/mol-plugin-ui/index.js';
import type { PluginUIContext } from 'molstar/lib/mol-plugin-ui/context.js';
import type { ViewportScreenshotHelper } from 'molstar/lib/mol-plugin/util/viewport-screenshot.js';
import { DefaultPluginUISpec } from 'molstar/lib/mol-plugin-ui/spec.js';
import { Viewport } from 'molstar/lib/mol-plugin-ui/viewport.js';
import { Bond, StructureElement, StructureProperties, Unit, type Structure } from 'molstar/lib/mol-model/structure.js';
import { OrderedSet } from 'molstar/lib/mol-data/int.js';
import { Loci } from 'molstar/lib/mol-model/loci.js';
import { PluginBehaviors } from 'molstar/lib/mol-plugin/behavior.js';
import { StructureFocusRepresentation } from 'molstar/lib/mol-plugin/behavior/dynamic/selection/structure-focus-representation.js';
import { Binding } from 'molstar/lib/mol-util/binding.js';
import { ButtonsType, ModifiersKeys } from 'molstar/lib/mol-util/input/input-observer.js';
import { Vec2 } from 'molstar/lib/mol-math/linear-algebra.js';
import { BoundaryHelper } from 'molstar/lib/mol-math/geometry/boundary-helper.js';
import { StateTransforms } from 'molstar/lib/mol-plugin-state/transforms.js';
import { StateSelection } from 'molstar/lib/mol-state/index.js';
import { createStructureRepresentationParams } from 'molstar/lib/mol-plugin-state/helpers/structure-representation-params.js';
import {
  changeCameraRotation,
  layingTransform,
} from 'molstar/lib/mol-plugin-state/manager/focus-camera/orient-axes.js';
import { computeInteractions, ContactProviderParams } from 'molstar/lib/mol-model-props/computed/interactions/interactions.js';
import { InteractionsProvider } from 'molstar/lib/mol-model-props/computed/interactions.js';
import { Task } from 'molstar/lib/mol-task/index.js';
import { Color } from 'molstar/lib/mol-util/color/index.js';
import { MarkerAction } from 'molstar/lib/mol-util/marker-action.js';
import 'molstar/build/viewer/molstar.css';

import { atomPositionsByKey, finalizeAtoms, makeAtomKey, normalizeResi, type AtomRecord, type RawAtom, type RawBond } from '../domain/atoms';
import { normalizeBackgroundSetting } from '../domain/lighting';
import { computePngPixelDimensions, embedPngDpiChunk } from '../domain/pngOptions';
import {
  defaultGraphicsSettings,
  legacyLightingToGraphicsSettings,
  normalizeGraphicsSettings,
  syncGraphicsWithViewSettings,
  type GraphicsSettingsV1,
} from '../domain/graphicsSettings';
import {
  applyGraphicsToCanvasDraft,
  graphicsViewFingerprint,
} from '../graphics/molstarProps';
import {
  DEFAULT_CLIPPING,
  buildClipPlaneParam,
  clipCommandLine,
  clippingEquals,
  clippingFarActive,
  clippingNearActive,
  normalizeClipping,
  summarizeClippingDurations,
  type ClipPlaneParam,
  type ClippingCommitOutcome,
  type ClippingPerfCounters,
} from '../domain/clipping';
import { ClipBatchScheduler } from './clipBatchScheduler';
import { SurfaceRenderer } from './surfaceRenderer';
import {
  STICK_JUNCTION_REP_TYPE,
  STICK_JUNCTION_SUB_VISUAL,
  ensureStickJunctionRepresentation,
} from './stickJunction';
import {
  emptySurfaceColoring,
  normalizeSurfaceColoring,
  orderedSurfaceLayers,
  type ElectrostaticsSurfaceLayer,
  type HydrophobicitySurfaceLayer,
  type SurfaceColoringState,
  type SurfaceLayerState,
} from '../domain/surfaceColoring';
import { getMlpGrid, isMlpFieldConsistentWithKey } from '../domain/mlpField';
import {
  DEFAULT_FOCUS_INTERACTION_TYPES,
  DEFAULT_STICK_RADIUS,
  normalizeFocusInteractionTypes,
} from '../domain/constants';
import type {
  CameraProjectionMode,
  ClippingSettings,
  FocusInteractionType,
  MousePreset,
  RepKind,
} from '../domain/types';
import type { AtomValenceHint } from '../tools/hydrogens';
import type {
  ViewerAtomHit,
  ViewerCallbacks,
  ViewerContextMenuInfo,
  ViewerCaptureOptions,
  ViewerFocusOptions,
  ViewerFoundAtom,
  ViewerInteractionPointer,
  ViewerLoadParams,
  ViewerFindAtomRequest,
  ViewerLoadedObject,
  ViewerMeasurement,
  ViewerNativeInteraction,
  ViewerPointerInfo,
  ViewerPointerIntent,
  ViewerPort,
  ViewerProjection,
  ViewerProjectionObject,
} from './types';
import {
  ELECTROSTATICS_THEME_NAME,
  registerElectrostaticsColorTheme,
} from '../graphics/electrostatics/theme';
import {
  electrostaticGridStore,
  isEsGridValidForSurfaceColoring,
} from '../graphics/electrostatics/sampling';
import { normalizePaletteId } from '../graphics/electrostatics/palette';
import {
  HYDROPHOBICITY_KD_THEME_NAME,
  HYDROPHOBICITY_MLP_THEME_NAME,
  clearHydrophobicityKdAtoms,
  ensureHydrophobicityKdAtoms,
  registerHydrophobicityColorThemes,
} from '../graphics/surfaceProperties/hydrophobicity/colorThemes';
import {
  VIEW_ADAPTER_SURFACE_OWNER,
  fieldRepository,
} from '../graphics/fields/fieldRepository';
import { hydrophobicityStructureFingerprint } from '../domain/hydrophobicityScales';
import {
  getSurfaceGridCacheStatus,
  setSurfaceGridCacheStatus,
} from '../persistence/surfaceGridStatus';
import {
  emitElectrostaticsSceneRecalled,
  hasElectrostaticsSceneRecallSubscribers,
} from '../graphics/electrostatics/lifecycle';
import {
  applyAnnotationShape,
  buildDashesShape,
  buildMarkersShape,
  buildTextShape,
  type AnnotationMarker,
  type AnnotationSegment,
  type AnnotationText,
} from './annotations';
import {
  attachStructureSecondaryStructure,
  buildInteractionProviders,
  collectFocusInteractions,
  collectObjectInteractions,
  computeStructureValenceHints,
  computeTargetedInteractions,
  describeInteractionThresholds as describeMolstarInteractionThresholds,
  extractStructureData,
  targetUnitIdsForKeys,
  type ExtractedUnitRange,
  type RawInteractionsGraph,
} from './molstarCore';
import { cartoonAtomMarkers } from './selectionMarkers';
import { configureViewportNavigation } from './navigation';
import { interactionColor } from '../app/interactionColors';
import { clearInteractionTypes, setInteractionTypes } from '../app/interactionTypes';

/**
 * Representations projected as Mol* structure representations. `labels` is
 * deliberately absent: PyMOL labels carry per-atom text, which Mol*'s `label`
 * representation cannot render, so labels stay on the native annotation layer
 * (see syncAnnotations) and are gated by the `labels` mask instead.
 */
const REP_KINDS: RepKind[] = [
  'cartoon',
  'sticks',
  'spheres',
  'surface',
  'lines',
  'ribbon',
  'dots',
  'mesh',
];
const REP_TRANSFORM: Record<Exclude<RepKind, 'labels'>, string> = {
  cartoon: 'cartoon',
  sticks: STICK_JUNCTION_REP_TYPE,
  spheres: 'spacefill',
  surface: 'molecular-surface',
  lines: 'line',
  // PyMOL `ribbon` ≈ Mol* backbone cylinders (no smooth spline ribbon exists).
  ribbon: 'backbone',
  // PyMOL `dots` is a dot surface; Mol* draws one point per atom.
  dots: 'point',
  // PyMOL `mesh` is a wireframe surface: same provider as `surface`, wireframe visual.
  mesh: 'molecular-surface',
};

function embedDataUriDpi(uri: string, dpi: number | undefined): string {
  if (dpi === undefined || !Number.isFinite(dpi) || dpi <= 0) return uri;
  const prefix = 'data:image/png;base64,';
  if (!uri.startsWith(prefix)) return uri;
  try {
    const binary = atob(uri.slice(prefix.length));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const updated = embedPngDpiChunk(bytes, dpi);
    if (updated === bytes) return uri;
    let outBinary = '';
    for (let i = 0; i < updated.length; i += 0x8000) {
      outBinary += String.fromCharCode(...updated.subarray(i, i + 0x8000));
    }
    return prefix + btoa(outBinary);
  } catch {
    return uri;
  }
}

/** Interaction overlay ligand sticks use their own physical-scaled factor, independent of PyMOL `stick_radius`. */
const INTERACTION_OVERLAY_STICK_SIZE_FACTOR = 0.2;
/** Matches `ball-and-stick`'s default `sizeAspectRatio` so overlay stick thickness is unchanged. */
const INTERACTION_OVERLAY_STICK_SIZE_ASPECT_RATIO = 2 / 3;

/** Mol* `polymer-and-ligand` preset opacity for water (`ball-and-stick` with `alpha: 0.6`). */
const MOLSTAR_PRESET_WATER_ALPHA = 0.6;

/**
 * Shared pure Stick (`stick-junction`) params for polymer/organic stick contexts
 * (pure-stick `sticks` component, native focus target/surroundings, X-ray peek,
 * native interaction overlay sticks): single full-radius cylinders
 * (`multipleBonds: 'off'`, `aromaticBonds: false`) joined by junction spheres
 * equal to the stick radius (`sizeParams.value`), never `element-sphere` or vdW
 * balls. Callers keep their own color/overpaint layers.
 */
function createPureStickRepresentationParams(
  plugin: PluginUIContext,
  radius: number,
  extraTypeParams: Record<string, unknown> = {},
): any {
  ensureStickJunctionRepresentation(plugin.representation.structure.registry);
  return createStructureRepresentationParams(plugin, undefined, {
    type: STICK_JUNCTION_REP_TYPE as any,
    size: 'uniform',
    sizeParams: { value: radius },
    typeParams: {
      visuals: ['intra-bond', 'inter-bond', STICK_JUNCTION_SUB_VISUAL],
      sizeFactor: 1,
      sizeAspectRatio: 1,
      multipleBonds: 'off',
      aromaticBonds: false,
      ...extraTypeParams,
    },
  } as any);
}

/** Per-kind representation params layered over the provider defaults. */
const REP_TYPE_PARAMS: Partial<Record<Exclude<RepKind, 'labels'>, Record<string, unknown>>> = {
  // Mol* 5.14 enables `solidInterior` (stencil mark/fill cap passes with depth test
  // disabled near the camera plane) by default on surface/backbone meshes. MolStudio
  // does not use those caps, and the extra passes are costly on software GL.
  ribbon: { visuals: ['polymer-backbone-cylinder'], solidInterior: false },
  surface: { solidInterior: false },
  mesh: { visuals: ['molecular-surface-wireframe'], solidInterior: false },
};

/** Surface-like reps are computed on the full structure and masked afterwards. */
function isSurfaceLike(kind: RepKind): boolean {
  return kind === 'surface' || kind === 'mesh';
}

/**
 * Atom-drawing cells of Mol*'s native focus representation (the
 * `StructureFocusRepresentation` behavior). The interaction cell
 * (`structure-focus-surr-nci-repr`) is deliberately absent: it draws contact
 * cylinders colored by interaction type, which the domain colours must not
 * override.
 */
const FOCUS_REPR_TAGS = ['structure-focus-target-repr', 'structure-focus-surr-repr'] as const;
const FOCUS_REPR_TAG_SET: Set<string> = new Set(FOCUS_REPR_TAGS);

/** Tag of Mol*'s native focus non-covalent interaction representation cell. */
const FOCUS_NCI_REPR_TAG = 'structure-focus-surr-nci-repr';

/** Tag of the overpaint layer MolStudio keeps under each native focus cell. */
const FOCUS_OVERPAINT_TAG = 'ms-focus-overpaint';

/**
 * Builds the `InteractionsProvider` `providers` map for click-to-focus: every
 * enabled provider keeps Mol*'s own default geometry thresholds, and disabled
 * providers are explicitly switched off.
 */
export function buildFocusInteractionProviders(
  enabled: readonly FocusInteractionType[],
): Record<string, { name: 'on' | 'off'; params: Record<string, unknown> }> {
  const enabledSet = new Set<string>(enabled);
  const providers: Record<string, { name: 'on' | 'off'; params: Record<string, unknown> }> = {};
  for (const key of Object.keys(ContactProviderParams)) {
    if (!enabledSet.has(key)) {
      providers[key] = { name: 'off', params: {} };
      continue;
    }
    const paramDef = (ContactProviderParams as Record<string, any>)[key];
    const onParams = paramDef.map('on').defaultValue as Record<string, unknown>;
    providers[key] = {
      name: 'on',
      params: { ...onParams },
    };
  }
  return providers;
}

/**
 * Provider params Mol* itself uses when the focus representation computes its
 * contacts: the `InteractionsProvider` props attached to the structure (our own
 * interactions overlay may have published a tool cutoff there). Mirroring them
 * keeps the labels describing exactly the cylinders Mol* draws.
 */
function focusInteractionProps(structure: Structure): any {
  try {
    return InteractionsProvider.props(structure);
  } catch {
    return {};
  }
}

/** One contact drawn by Mol*'s native focus representation, with its closest atom pair. */
interface FocusContact {
  /** Exactly what `interactionTypeLabel()` returns for the contact. */
  category: string;
  aKey: string;
  bKey: string;
  distance: number;
}

interface AdapterRecord {
  objectId: string;
  name: string;
  format: 'pdb' | 'mmcif';
  rootRef: string;
  /** All Mol* cells created for this object (raw data, trajectory, model, structure). */
  createdRefs: string[];
  structure: Structure;
  atoms: AtomRecord[];
  rawAtoms: RawAtom[];
  posByKey: ReadonlyMap<string, { x: number; y: number; z: number }>;
  /** Final atom keys indexed by the element index inside each atomic unit. */
  atomsByUnit: Map<Unit, string[]>;
  /** Model data object; units cloned by representations keep the same model. */
  model: any;
  /** Fallback lookup: Mol* element index → final atom key (for cloned units). */
  keyByElement: Map<number, string>;
  /** Extracted unit slice ranges matching `atoms` (used by ValenceModel hints). */
  unitRanges?: ExtractedUnitRange[];
}

interface KindNodes {
  /** Refs in deletion order (children first, parent last). */
  refs: string[];
  /** Mask (+ stick radius) signature: a change rebuilds the representation. */
  signature: string;
  /** Color signature: a change only updates the overpaint, never the geometry. */
  colorSignature: string;
  /** Overpaint cell ref when one is attached, else null. */
  overpaintRef: string | null;
}

interface ObjectNodes {
  /** Per-representation nodes so a mask/color change only rebuilds affected reps. */
  kinds: Partial<Record<RepKind, KindNodes>>;
  visible: boolean;
}

function objectNodeRefs(nodes: ObjectNodes): string[] {
  const refs: string[] = [];
  for (const kind of REP_KINDS) refs.push(...(nodes.kinds[kind]?.refs ?? []));
  return refs;
}

// Maps a domain key back to the Mol* atom identity. Known limitation: domain
// keys made unique with a "#N" suffix (duplicate PDB atoms sharing chain/resi/
// resn/name/altloc) all collapse to the same base key here, so Mol*-side
// lookups cannot distinguish those duplicates and resolve to the first match.
function stripDuplicateSuffix(key: string): string {
  return key.indexOf('#') === -1 ? key : key.replace(/#\d+$/, '');
}

function sortNumericIndices(indices: number[]): number[] {
  for (let i = 1; i < indices.length; i++) {
    if (indices[i - 1]! > indices[i]!) {
      indices.sort((a, b) => a - b);
      break;
    }
  }
  return indices;
}

/** 32-bit FNV-1a over UTF-16 code units + length framing + avalanche. Module-level (inlinable, no closures). */
function hashKeyString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  }
  h = Math.imul(h ^ s.length, 0x85ebca6b);
  h ^= h >>> 15;
  return (h ^ (h >>> 13)) >>> 0;
}

/** Selection identity digest for KD index invalidation (`target === 'selection'`). */
function selectionIdentityFor(rawTarget: readonly string[] | undefined): string {
  if (!rawTarget || rawTarget.length === 0) return 'selection:empty';
  const sorted = rawTarget.map(stripDuplicateSuffix).sort();
  const joined = sorted.join('\n');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < joined.length; i++) {
    const c = joined.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  return `selection:${sorted.length}:${h1.toString(16)}:${h2.toString(16)}`;
}

/** Validate an MLP field's shape and content-addressed key (never trust raw key alone). */
/** Per-grid-object cache of successful `isEsGridValidForSurfaceColoring` checks. */
const esColoringGridCheckCache = new WeakMap<object, string>();

/** Screen-space grid cell size in CSS px for CPU picking (larger than max query radius 48px). */
const PICK_CACHE_CELL = 64;

interface PickProjectionCacheEntry {
  atomsRef: readonly AtomRecord[];
  camKey: string;
  proj: Array<{ x: number; y: number; depth: number } | null>;
  cells: Map<string, number[]>;
}

function domButtonFromFlag(flag: number): number {
  if (flag === ButtonsType.Flag.Primary) return 0;
  if (flag === ButtonsType.Flag.Auxilary) return 1;
  if (flag === ButtonsType.Flag.Secondary) return 2;
  return 3;
}

/**
 * Mol* v5's Color.fromHexString expects a `0xRRGGBB` numeric string (it calls
 * parseInt directly), so parse CSS-style `#rrggbb` / `#rgb` values here.
 */
function parseHexColor(hex: string): Color {
  const value = hex.startsWith('#') ? hex.slice(1) : hex;
  if (/^[0-9a-fA-F]{3}$/.test(value)) {
    const expanded = `${value[0]}${value[0]}${value[1]}${value[1]}${value[2]}${value[2]}`;
    return Color(parseInt(expanded, 16));
  }
  if (/^[0-9a-fA-F]{6}$/.test(value)) {
    return Color(parseInt(value, 16));
  }
  return Color(0xffffff);
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function fmt(n: number): string {
  return (Math.round(n * 10) / 10).toString();
}

// ---------------------------------------------------------------------------
// Camera frame math (shared by turn / move / orient)

type Vec3Like = [number, number, number];

/** Screen frame of a camera: right (screen x), up (screen y), eye (out of the screen). */
interface CameraFrame {
  right: Vec3Like;
  up: Vec3Like;
  eye: Vec3Like;
}

function cross3(a: Vec3Like, b: Vec3Like): Vec3Like {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function dot3(a: Vec3Like, b: Vec3Like): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalize3(v: Vec3Like): Vec3Like | undefined {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!(len > 0) || !Number.isFinite(len)) return undefined;
  return [v[0] / len, v[1] / len, v[2] / len];
}

/**
 * Screen frame of the camera whose eye offset from the target is `offset` and
 * whose up vector is `up`. Matches Mol*'s own view matrix (`Mat4.lookAt`):
 * right = normalize(up × eye), up = eye × right.
 */
function cameraFrame(offset: Vec3Like, up: Vec3Like): CameraFrame | undefined {
  const eye = normalize3(offset);
  if (!eye) return undefined;
  const right = normalize3(cross3(up, eye));
  if (!right) return undefined;
  return { right, up: cross3(eye, right), eye };
}

/** Rotate `v` around the unit axis `k` by `angle` radians (right-hand rule). */
function rotateAround(v: Vec3Like, k: Vec3Like, angle: number): Vec3Like {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const kDotV = dot3(k, v);
  const kCrossV = cross3(k, v);
  return [
    v[0] * c + kCrossV[0] * s + k[0] * kDotV * (1 - c),
    v[1] * c + kCrossV[1] * s + k[1] * kDotV * (1 - c),
    v[2] * c + kCrossV[2] * s + k[2] * kDotV * (1 - c),
  ];
}

export class MolstarAdapter implements ViewerPort {
  private plugin: PluginUIContext | undefined;
  private reactRoot: Root | undefined;
  private container: HTMLElement | undefined;
  private mountEl: HTMLDivElement | undefined;
  private styleEl: HTMLStyleElement | undefined;
  private callbacks: ViewerCallbacks | undefined;
  private listeners: { target: EventTarget; type: string; handler: EventListener; options?: AddEventListenerOptions }[] = [];

  private records = new Map<string, AdapterRecord>();
  private objectNodes = new Map<string, ObjectNodes>();
  /** Dedicated domain surface-coloring reps owned by SurfaceRenderer; exposed as the exact Map reference. */
  private readonly surfaceRenderer = new SurfaceRenderer({
    getPlugin: () => this.plugin,
    getRecords: () => this.records,
    getObjectVisible: () => this.objectVisible,
    getCurrentClipParam: () => this.currentClipParam(),
    deleteRefs: (refs) => this.deleteRefs(refs),
    bundleForStructure: (structure, keys) => this.bundleForStructure(structure, keys),
    getEsGrid: (fieldKey) => electrostaticGridStore.peek(fieldKey)?.grid,
    isEsGridValid: (grid, layer) => isEsGridValidForSurfaceColoring(grid, layer),
    getMlpGrid: (fieldKey) => getMlpGrid(fieldKey),
    requestEsGridReload: (fieldKey) => this.requestEsGridReload(fieldKey),
    requestMlpGridReload: (fieldKey) => this.requestMlpGridReload(fieldKey),
    syncFieldOwnership: () => this.syncAdapterFieldOwnership(),
    setClipSignatures: (repRef, sig) => {
      this.appliedClipSignatures.set(repRef, sig);
      this.lastSubmittedClipSig.set(repRef, sig);
    },
    reportError: (message) => this.reportError(message),
  });
  private get coloringNodes() {
    return this.surfaceRenderer.coloringNodes;
  }
  private appliedClipSignatures = new Map<string, string>();
  /** Last clip signature submitted to the builder per ref (cleared on failure). */
  private lastSubmittedClipSig = new Map<string, string>();
  /** Latest batch id submitted for each representation ref (rejects stale completions). */
  private lastSubmittedClipBatch = new Map<string, number>();
  private clipBatchSeq = 0;
  private clipGeneration = 0;
  private clipPreview: ClippingSettings | null = null;
  private previewClipScheduler: ClipBatchScheduler<ClippingSettings> | null = null;
  private lastClipBatchUpdated = 0;
  private lastClipBatchPromise: Promise<ClippingCommitOutcome> | null = null;
  private clipPerfRaw = {
    clipBatchCommits: 0,
    clipCommitFailures: 0,
    normalRepCommits: 0,
    dedicatedSurfaceCommits: 0,
    normalRepNodeUpdates: 0,
    dedicatedSurfaceNodeUpdates: 0,
    geometryRebuilds: 0,
    frameDurationsMs: [] as number[],
    frameIntervalsMs: [] as number[],
    lastFrameStartMs: null as number | null,
  };
  private liveCameraListeners = new Set<() => void>();
  private esGridReloadInFlight = new Set<string>();
  private mlpGridReloadInFlight = new Set<string>();
  private get kdIndexedObjects() {
    return this.surfaceRenderer.kdIndexedObjects;
  }
  private surfaceColoring: SurfaceColoringState = emptySurfaceColoring();
  private adapterOwnedFieldKeys = new Set<string>();
  /** Native annotation shapes (labels / lines / markers) keyed by node id. */
  private annotationNodes = new Map<string, { refs: string[]; signature: string }>();
  /** Mol* native measurement visuals (distance/angle/dihedral) keyed by measurement id. */
  private measurementNodes = new Map<string, { refs: string[]; signature: string }>();
  /** Mol* native interaction visuals (interactions representation + sticks) keyed by overlay id. */
  private interactionNodes = new Map<string, { refs: string[]; signature: string }>();
  /** Per-structure base-key → element positions index (built once at load). */
  private structureKeyIndex = new WeakMap<Structure, Map<string, { unit: Unit; element: number }[]>>();
  /** Per-structure set of base keys that are the trace (cartoon) atom of their residue. */
  private traceAnchorKeys = new WeakMap<Structure, Set<string>>();
  /** Per-atom-array key/baseKey → sticks sub-bundle class (`main` pure stick, `water` solvent, `ion` metal/inorganic). */
  private stickAtomClassByAtoms = new WeakMap<
    AtomRecord[],
    Map<string, 'main' | 'water' | 'ion'>
  >();
  private latestProjection: ViewerProjection | null = null;
  private objectVisible = new Map<string, boolean>();
  private pendingProjection: ViewerProjection | null = null;
  private syncing = false;

  private background = '#ffffff';
  private lighting = 'classic';
  private graphicsSettings: GraphicsSettingsV1 = defaultGraphicsSettings();
  private appliedViewKey: string | null = null;
  private clipping: ClippingSettings = DEFAULT_CLIPPING;
  private cameraMode: CameraProjectionMode = 'perspective';
  private stickRadius = DEFAULT_STICK_RADIUS;
  private appliedCameraKey: string | null = null;

  private xrayRefs: string[] = [];
  private xraySignature = '';
  private xraySelection: Map<string, Set<string>> | null = null;
  private xrayGeneration = 0;
  /**
   * Mol* state-tree commits must not overlap: deleting the previous preview
   * while the next one is being built leaves the new representation stuck in
   * `processing`. All X-ray mutations run through this serial queue; each
   * request carries a generation so superseded builds clean up after themselves.
   */
  private xrayQueue: Promise<void> = Promise.resolve();

  /**
   * Mol*'s native focus representation draws stick surroundings/target plus
   * non-covalent interactions, but its contacts carry no distance labels. The
   * labels below are native annotation text shapes under the focused structure
   * cell, rebuilt whenever the focus entry changes and dropped when it clears.
   * State-tree mutations run through a serial queue (as X-ray does) and every
   * request carries a generation, so a superseded focus never leaves stale text
   * or a stale legend behind.
   */
  private focusLabelRefs: string[] = [];
  private focusLabelSignature = '';
  private focusLabelObjectId: string | undefined;
  private focusLabelGeneration = 0;
  private focusLabelQueue: Promise<void> = Promise.resolve();
  private lastFocusEntry: { loci?: unknown } | undefined;
  private lastFocusObjectId: string | undefined;
  private focusLabelsSuppressed = false;

  /**
   * Domain colours for Mol*'s native focus representation: one overpaint layer
   * under each of its atom-drawing cells, kept in step with the projection.
   * Mol* creates those cells itself (and recreates their sub-structure on every
   * focus change), so the layers are re-synced after each state update through
   * a serial queue; the per-cell signature keeps an unchanged sync commit-free.
   */
  private focusColorApplied = new Map<string, string>();
  private focusColorQueue: Promise<void> = Promise.resolve();
  private focusColorScheduled = false;
  private focusColorDirty = false;
  private focusColorStateSub: { unsubscribe(): void } | undefined;
  private focusColorStructureToken = new WeakMap<Structure, number>();
  private focusColorTokenSeq = 0;

  private pendingCamera: { snapshot?: unknown } | undefined;
  private cameraCommitSub: { unsubscribe(): void } | undefined;
  private sceneFramed = false;
  /**
   * Set when the project's scene is emptied (clearObjects / removing the last
   * object): the next visible scene should be framed, matching Mol*'s
   * auto-reset behaviour that we disable via `manualReset` after the first
   * scene. Cleared as soon as any camera request is applied.
   */
  private autoFramePending = false;

  private pointerDown: {
    x: number;
    y: number;
    clientX: number;
    clientY: number;
    moved: number;
    button: number;
  } | null = null;
  private rightMenuRequest: {
    clientX: number;
    clientY: number;
    button: number;
    shiftKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    metaKey: boolean;
  } | null = null;
  private pendingRightClick = false;
  private ignoreNextContextMenu = false;
  private interactionSubs: { unsubscribe(): void }[] = [];
  private mousePreset: MousePreset = 'modern';
  private focusInteractionTypes: FocusInteractionType[] = [...DEFAULT_FOCUS_INTERACTION_TYPES];
  private pointerIntent: ViewerPointerIntent = 'navigate';
  private behaviorQueue: Promise<void> = Promise.resolve();
  private lastPointerUpAt = 0;

  private requirePlugin(): PluginUIContext {
    if (!this.plugin) throw new Error('3D viewer is not mounted.');
    return this.plugin;
  }

  isMounted(): boolean {
    return !!this.plugin;
  }

  async mount(container: HTMLElement, callbacks: ViewerCallbacks): Promise<void> {
    if (this.plugin) await this.unmount();
    this.container = container;
    this.callbacks = callbacks;
    container.classList.add('molstudio-viewport-host');
    const computed = window.getComputedStyle(container);
    if (computed.position === 'static') container.style.position = 'relative';
    container.style.overflow = 'hidden';

    const style = document.createElement('style');
    style.textContent = [
      '.molstudio-viewport-host .msp-logo{display:none!important}',
      '.molstudio-viewport-host .msp-plugin{position:absolute!important;inset:0!important;width:100%!important;height:100%!important}',
      '.molstudio-viewport-host .msp-layout-main{width:100%!important;height:100%!important}',
      '.molstudio-viewport-host .msp-viewport{position:absolute!important;inset:0!important;width:100%!important;height:100%!important}',
    ].join('\n');
    container.appendChild(style);
    this.styleEl = style;

    const mount = document.createElement('div');
    mount.className = 'molstudio-molstar-root';
    mount.style.cssText = 'position:absolute;inset:0;';
    container.appendChild(mount);
    this.mountEl = mount;

    const baseSpec = DefaultPluginUISpec();
    const MinimalViewport: FC = () => createElement(Viewport);
    // Native Mol* interaction behaviors are kept enabled:
    // - SelectLoci renders the persistent selection mark; its click bindings
    //   are emptied because the studio session owns selection semantics and
    //   pushes the domain (sele) through `setSelection`.
    // - Representation.FocusLoci + StructureFocusRepresentation give the
    //   Modern preset its native click behaviour: pure stick target,
    //   surroundings and non-covalent interaction visuals around the focus.
    // HighlightLoci stays disabled: its hover subscription re-marks on every
    // pointer move (very expensive under software GL).
    const disabledBehaviors = new Set([
      'representation-highlight-loci',
      'camera-axis-helper',
    ]);
    // Built-in transformers expose their name on `definition.name` (with the
    // `transformer.name` fallback for custom behaviors).
    const behaviorName = (entry: any): string =>
      entry?.transformer?.definition?.name ?? entry?.transformer?.name ?? '';
    const baseBehaviors: any[] = ((baseSpec as any).behaviors ?? []).filter(
      (entry: any) => !disabledBehaviors.has(behaviorName(entry)),
    );
    const spec: any = {
      ...baseSpec,
      behaviors: baseBehaviors,
      layout: {
        ...((baseSpec as any).layout ?? {}),
        initial: {
          ...(((baseSpec as any).layout ?? {}).initial ?? {}),
          isExpanded: false,
          showControls: false,
        },
      },
      components: {
        ...((baseSpec as any).components ?? {}),
        hideTaskOverlay: true,
        disableDragOverlay: true,
        controls: { top: 'none', left: 'none', right: 'none', bottom: 'none' },
        viewport: {
          ...(((baseSpec as any).components ?? {}).viewport ?? {}),
          view: MinimalViewport,
        },
      },
    };

    try {
      const plugin = await createPluginUI({
        target: mount,
        render: (component, rootContainer) => {
          this.reactRoot = createRoot(rootContainer as HTMLElement);
          this.reactRoot.render(component);
        },
        spec,
      });
      this.plugin = plugin;
      this.surfaceRenderer.attach();
      try {
        registerElectrostaticsColorTheme(plugin);
        registerHydrophobicityColorThemes(plugin);
        ensureStickJunctionRepresentation(plugin.representation.structure.registry);
      } catch (err) {
        this.reportError(`Failed to register surface color themes: ${errMessage(err)}`);
      }
      // SelectLoci keeps its native selection marking (and re-marks rebuilt
      // representations) but never selects on its own: the studio session owns
      // click semantics and pushes (sele) through setSelection.
      await plugin.state.updateBehavior(PluginBehaviors.Representation.SelectLoci, {
        bindings: {
          clickSelect: Binding.Empty,
          clickSelectOnly: Binding.Empty,
          clickToggle: Binding.Empty,
          clickToggleExtend: Binding.Empty,
          clickDeselect: Binding.Empty,
          clickDeselectAllOnEmpty: Binding.Empty,
        },
        mark: true,
      } as any);
      // Explicit focus/zoom commands can arrive before Mol* has committed any
      // geometry (e.g. a script that zooms right after loading). Mol* drops
      // camera reset requests while the scene is empty, so keep the request
      // pending until the scene is ready and re-apply it then.
      this.sceneFramed = false;
      this.autoFramePending = false;
      this.cameraCommitSub = plugin.canvas3d?.commited.subscribe(() => this.handleSceneCommit());
      this.interactionSubs.push(
        plugin.behaviors.interaction.click.subscribe((ev: any) => this.handleMolstarClick(ev)),
        plugin.behaviors.interaction.hover.subscribe((ev: any) => this.handleMolstarHover(ev)),
      );
      const cameraStateSub = plugin.canvas3d?.camera?.stateChanged?.subscribe?.(() => {
        this.syncClippingPlanes();
        this.notifyLiveCameraListeners();
      });
      if (cameraStateSub) this.interactionSubs.push(cameraStateSub);
      // The native focus representation draws interactions without distance
      // labels; follow its focus entry to label exactly what it draws.
      this.subscribeFocusLabels();
      // The focus representation is Mol*'s own cells: re-apply the domain
      // colours whenever Mol* rebuilds or updates them.
      this.subscribeFocusColors();
    } catch (err) {
      this.cleanupDom();
      this.container = undefined;
      this.callbacks = undefined;
      throw err;
    }

    // Mol* auto-adjusts the trackball min/max distance from the visible scene
    // radius on every camera reset; when that runs while the scene is empty or
    // mid-reload (radius 0), it clamps the camera to maxDistance = 20 and
    // breaks zoom/restore. Our own camera queue owns framing instead.
    try {
      this.plugin.canvas3d?.setProps({ trackball: { autoAdjustMinMaxDistance: { name: 'off' } } } as any);
    } catch {
      // ignore; only affects extreme-distance clamping
    }
    // Mol*'s default selection mark is a bright green emissive glow. Use the
    // same soft pink family as hover highlighting so selection reads as a
    // gentle tint, never a spotlight.
    try {
      this.plugin.canvas3d?.setProps({
        renderer: {
          colorMarker: true,
          selectColor: Color.fromNormalizedRgb(1.0, 0.4, 0.6),
          selectStrength: 0.25,
        },
      } as any);
    } catch {
      // ignore; only affects selection tint
    }
    // Mol* 5.14 draws marking in a separate multi-sampled overlay pass that
    // re-renders full-scene depth and mask geometry for every sample whenever
    // anything is marked. With `colorMarker` on and `marking` off, Mol* tints
    // highlighted/selected objects directly in the scene material shader with
    // the same colors above and no extra geometry passes.
    try {
      this.plugin.canvas3d?.setProps({ marking: { enabled: false } } as any);
    } catch {
      // ignore; material color marker still falls back gracefully
    }
    // Mol* 5.14 removed the fence-sync GPU throttle and defaults to temporal
    // multi-sampling, so a single state change queues 5 full-scene renders
    // back-to-back (restarting on any mark/camera change). Under software GL
    // that floods the command queue and blocks the main thread for tens of
    // seconds. SMAA postprocessing antialiasing remains active for smooth edges.
    try {
      this.plugin.canvas3d?.setProps({ multiSample: { mode: 'off' } } as any);
    } catch {
      // ignore; postprocessing antialiasing still applies
    }
    // Mol* ships a corner orientation gizmo by default; the studio UI does not
    // use it, so keep the viewport free of the RGB axes helper.
    try {
      this.plugin.canvas3d?.setProps({ camera: { helper: { axes: { name: 'off', params: {} } } } } as any);
    } catch {
      // ignore; only affects the corner axes helper
    }

    this.appliedViewKey = null;
    this.attachListeners();
    if (this.plugin.canvas3d) configureViewportNavigation(this.plugin.canvas3d);
    this.applyViewSettings();
    this.syncFocusBehavior();
    this.syncFocusStickRepresentation();
  }

  /** Idempotent teardown of Mol* plugin, subscriptions, schedulers and surface nodes. */
  async dispose(): Promise<void> {
    await this.unmount();
  }

  async unmount(): Promise<void> {
    this.clipGeneration++;
    this.clipPreview = null;
    this.previewClipScheduler?.dispose();
    this.previewClipScheduler = null;
    this.surfaceRenderer.dispose();
    this.detachListeners();
    for (const sub of this.interactionSubs) {
      try {
        sub.unsubscribe();
      } catch {
        // ignore subscription teardown failures
      }
    }
    this.interactionSubs = [];
    // The focus labels die with the plugin, so the legend must follow.
    this.dropFocusInteractionLabels();
    // The focus overpaint cells die with the plugin too.
    try {
      this.focusColorStateSub?.unsubscribe();
    } catch {
      // ignore subscription teardown failures
    }
    this.focusColorStateSub = undefined;
    this.focusColorApplied.clear();
    this.focusColorScheduled = false;
    this.focusColorDirty = false;
    this.focusColorQueue = Promise.resolve();
    this.behaviorQueue = Promise.resolve();
    this.pendingCamera = undefined;
    this.sceneFramed = false;
    this.autoFramePending = false;
    try {
      this.cameraCommitSub?.unsubscribe();
    } catch {
      // ignore subscription teardown failures
    }
    this.cameraCommitSub = undefined;
    this.xrayGeneration++;
    this.xraySignature = '';
    this.xraySelection = null;
    try {
      await this.xrayQueue;
    } catch {
      // the queue reports its own failures
    }
    this.xrayQueue = Promise.resolve();
    const plugin = this.plugin;
    this.plugin = undefined;
    try {
      if (plugin) await plugin.clear();
    } catch {
      // ignore clear failures during teardown
    }
    try {
      this.reactRoot?.unmount();
    } catch {
      // ignore unmount failures
    }
    this.reactRoot = undefined;
    try {
      if (plugin) await plugin.dispose();
    } catch {
      // ignore dispose failures
    }
    this.cleanupDom();
    this.records.clear();
    this.objectNodes.clear();
    this.coloringNodes.clear();
    this.appliedClipSignatures.clear();
    this.lastSubmittedClipSig.clear();
    this.lastSubmittedClipBatch.clear();
    this.esGridReloadInFlight.clear();
    this.mlpGridReloadInFlight.clear();
    fieldRepository.releaseOwner(VIEW_ADAPTER_SURFACE_OWNER);
    this.adapterOwnedFieldKeys.clear();
    this.kdIndexedObjects.clear();
    this.liveCameraListeners.clear();
    this.surfaceColoring = emptySurfaceColoring();
    this.appliedCameraKey = null;
    this.appliedViewKey = null;
    clearHydrophobicityKdAtoms();
    this.xrayRefs = [];
    this.xraySignature = '';
    this.xraySelection = null;
    this.latestProjection = null;
    this.objectVisible.clear();
    this.pendingProjection = null;
    this.syncing = false;
    this.annotationNodes.clear();
    this.measurementNodes.clear();
    this.interactionNodes.clear();
    if (this.container) {
      this.container.classList.remove('molstudio-viewport-host');
      this.container.style.background = '';
    }
    this.container = undefined;
    this.callbacks = undefined;
  }

  private cleanupDom(): void {
    this.mountEl?.remove();
    this.styleEl?.remove();
    this.mountEl = undefined;
    this.styleEl = undefined;
  }

  private reportError(message: string): void {
    this.callbacks?.onError(message);
  }

  // ---------------------------------------------------------------------------
  // DOM input listeners

  private addListener(
    target: EventTarget,
    type: string,
    handler: EventListener,
    options?: boolean | AddEventListenerOptions,
  ): void {
    const normalized: AddEventListenerOptions | undefined =
      options === true ? { capture: true } : options === false || options === undefined ? undefined : options;
    target.addEventListener(type, handler, normalized);
    this.listeners.push({ target, type, handler, options: normalized });
  }

  private detachListeners(): void {
    for (const { target, type, handler, options } of this.listeners) {
      target.removeEventListener(type, handler, options);
    }
    this.listeners = [];
    this.pointerDown = null;
    this.rightMenuRequest = null;
    this.pendingRightClick = false;
    this.ignoreNextContextMenu = false;
  }

  private pointerInfo(ev: MouseEvent): ViewerPointerInfo | undefined {
    const container = this.container;
    if (!container) return undefined;
    const rect = container.getBoundingClientRect();
    const cssX = ev.clientX - rect.left;
    const cssY = ev.clientY - rect.top;
    // Use Mol*'s GPU pick (`canvas3d.identify`) whenever the 3D canvas is live:
    // it is O(1), respects 3D occlusion, and avoids O(N) CPU projection on every
    // pointermove. Fall back to screen-space picking only in headless/mock tests.
    const hasGpuPick = typeof this.plugin?.canvas3d?.identify === 'function';
    const hit = hasGpuPick
      ? this.identifyHit(ev.clientX, ev.clientY, cssX, cssY)
      : this.pickAtomAt(cssX, cssY);
    return {
      cssX,
      cssY,
      clientX: ev.clientX,
      clientY: ev.clientY,
      button: ev.button,
      shiftKey: ev.shiftKey,
      ctrlKey: ev.ctrlKey,
      altKey: ev.altKey,
      metaKey: ev.metaKey,
      hit,
    };
  }

  private clientPointer(ev: MouseEvent): ViewerPointerInfo | undefined {
    const container = this.container;
    if (!container) return undefined;
    const rect = container.getBoundingClientRect();
    return {
      cssX: ev.clientX - rect.left,
      cssY: ev.clientY - rect.top,
      clientX: ev.clientX,
      clientY: ev.clientY,
      button: ev.button,
      shiftKey: ev.shiftKey,
      ctrlKey: ev.ctrlKey,
      altKey: ev.altKey,
      metaKey: ev.metaKey,
    };
  }

  private attachListeners(): void {
    const container = this.container;
    if (!container) return;

    const menuRequest = (ev: MouseEvent) => ({
      clientX: ev.clientX,
      clientY: ev.clientY,
      button: ev.button,
      shiftKey: ev.shiftKey,
      ctrlKey: ev.ctrlKey,
      altKey: ev.altKey,
      metaKey: ev.metaKey,
    });
    const openContextMenu = (request: NonNullable<typeof this.rightMenuRequest>): void => {
      const rect = container.getBoundingClientRect();
      const cssX = request.clientX - rect.left;
      const cssY = request.clientY - rect.top;
      const info: ViewerPointerInfo = {
        ...request,
        cssX,
        cssY,
        hit: this.identifyHit(request.clientX, request.clientY, cssX, cssY),
      };
      this.callbacks?.onContextMenu(info);
    };
    const onPointerDown: EventListener = (raw) => {
      const ev = raw as PointerEvent;
      const rect = container.getBoundingClientRect();
      this.rightMenuRequest = null;
      this.pendingRightClick = false;
      this.ignoreNextContextMenu = false;
      this.pointerDown = {
        x: ev.clientX - rect.left,
        y: ev.clientY - rect.top,
        clientX: ev.clientX,
        clientY: ev.clientY,
        moved: 0,
        button: ev.button,
      };
    };
    const onPointerMove: EventListener = (raw) => {
      const ev = raw as PointerEvent;
      if (this.pointerDown) {
        const rect = container.getBoundingClientRect();
        const dx = ev.clientX - rect.left - this.pointerDown.x;
        const dy = ev.clientY - rect.top - this.pointerDown.y;
        this.pointerDown.moved = Math.max(this.pointerDown.moved, Math.hypot(dx, dy));
      }
      const info = this.pointerInfo(ev);
      if (info) this.callbacks?.onPointerMove(info);
    };
    const onPointerUp: EventListener = (raw) => {
      const ev = raw as PointerEvent;
      // Record the input time of every pointerup: Mol*'s click handler can run
      // much later when the render thread is busy, and the PyMOL double-click
      // window must compare input times, not handler times.
      this.lastPointerUpAt = Date.now() - performance.now() + ev.timeStamp;
      const gesture = this.pointerDown;
      if (!gesture) return;
      this.pointerDown = null;
      if (gesture.button !== 2) return;
      if (gesture.moved >= 4) {
        // A right-drag pans the camera natively; it must not open the menu.
        // Linux Chromium delivers contextmenu at mousedown, so it is already
        // held in rightMenuRequest; on platforms that deliver it after
        // pointerup, remember to ignore that single trailing event.
        if (!this.rightMenuRequest) this.ignoreNextContextMenu = true;
        this.rightMenuRequest = null;
        this.pendingRightClick = false;
        return;
      }
      if (this.rightMenuRequest) {
        const request = this.rightMenuRequest;
        this.rightMenuRequest = null;
        openContextMenu(request);
      } else {
        // The platform fires contextmenu after pointerup; wait for it.
        this.pendingRightClick = true;
      }
    };
    const onPointerLeave: EventListener = () => {
      this.callbacks?.onPointerLeave();
    };
    const onContextMenu: EventListener = (raw) => {
      raw.preventDefault();
      const ev = raw as MouseEvent;
      if (this.pointerDown?.button === 2) {
        // decision pending until pointerup knows whether this became a drag
        this.rightMenuRequest = menuRequest(ev);
        return;
      }
      this.rightMenuRequest = null;
      if (this.pendingRightClick) {
        this.pendingRightClick = false;
        openContextMenu(menuRequest(ev));
        return;
      }
      if (this.ignoreNextContextMenu) {
        this.ignoreNextContextMenu = false;
        return;
      }
      openContextMenu(menuRequest(ev));
    };

    // Suppress browser middle-button autoscroll, but do not cancel pointerdown
    // or stop propagation: the native InputObserver must see mousedown/up.
    this.addListener(container, 'mousedown', (raw) => {
      const ev = raw as MouseEvent;
      if (ev.button === 1 && ev.target === this.plugin?.canvas3dContext?.canvas) ev.preventDefault();
    }, true);
    this.addListener(container, 'pointerdown', onPointerDown, true);
    this.addListener(container, 'pointermove', onPointerMove);
    this.addListener(container, 'pointerup', onPointerUp, true);
    this.addListener(container, 'pointerleave', onPointerLeave);
    this.addListener(container, 'contextmenu', onContextMenu);
    const canvas = container.querySelector('canvas');
    if (canvas) {
      this.addListener(canvas, 'webglcontextlost', (raw) => {
        raw.preventDefault();
      });
      this.addListener(canvas, 'webglcontextrestored', () => {
        // WebGL context loss resets GPU postprocessing pipelines; invalidate the
        // view-settings cache and re-apply the full GraphicsSettingsV1 to Mol*.
        this.appliedViewKey = null;
        this.appliedCameraKey = null;
        try {
          this.applyViewSettings();
        } catch {
          // ignore: applyViewSettings reports its own errors
        }
        try {
          this.plugin?.canvas3d?.requestDraw();
        } catch {
          // ignore
        }
      });
    }
  }

  /**
   * Wheel click: make the point under the cursor the centre of the view. A
   * picked atom's own position wins; without an atom the clicked pixel is
   * projected onto the plane through the current target, so any click can
   * define the centre. Distance and clipping planes stay as they are.
   */
  private handleMiddleClick(info: ViewerInteractionPointer): void {
    const record = info.hit ? this.records.get(info.hit.objectId) : undefined;
    const position = info.hit && record ? this.positionOfKey(record, info.hit.key) : undefined;
    const centre = position
      ? ([position.x, position.y, position.z] as [number, number, number])
      : this.worldPointAtScreen(info.clientX, info.clientY);
    if (centre) this.centerCameraOn(centre);
  }

  /**
   * World point under a screen pixel on the plane through the camera target.
   * The scale is measured by projecting one unit along the screen axes, so it
   * holds for any zoom, viewport size and device pixel ratio.
   */
  private worldPointAtScreen(clientX: number, clientY: number): [number, number, number] | undefined {
    const plugin = this.plugin;
    const camera: any = plugin?.canvas3d?.camera;
    const canvas = plugin?.canvas3dContext?.canvas as HTMLCanvasElement | undefined;
    if (!camera || !canvas) return undefined;
    const snap = camera.getSnapshot() as any;
    if (!snap) return undefined;
    const rect = canvas.getBoundingClientRect();
    const vp = camera.viewport as { width: number; height: number } | undefined;
    if (!vp || !(vp.width > 0) || !(rect.width > 0)) return undefined;
    const target = snap.target as number[];
    const position = snap.position as number[];
    const up = Array.isArray(snap.up) ? (snap.up as number[]) : [0, 1, 0];
    let ex = position[0] - target[0];
    let ey = position[1] - target[1];
    let ez = position[2] - target[2];
    const eyeLen = Math.hypot(ex, ey, ez);
    if (!(eyeLen > 0)) return undefined;
    ex /= eyeLen;
    ey /= eyeLen;
    ez /= eyeLen;
    // Screen-left vector from eye direction and up.
    let lx = ey * up[2] - ez * up[1];
    let ly = ez * up[0] - ex * up[2];
    let lz = ex * up[1] - ey * up[0];
    const leftLen = Math.hypot(lx, ly, lz);
    if (!(leftLen > 0)) return undefined;
    lx /= leftLen;
    ly /= leftLen;
    lz /= leftLen;

    const cssPerVp = rect.width / vp.width;
    const centre = this.projectViewport(target[0], target[1], target[2]);
    const left = this.projectViewport(target[0] + lx, target[1] + ly, target[2] + lz);
    const above = this.projectViewport(target[0] + up[0], target[1] + up[1], target[2] + up[2]);
    if (!centre || !left || !above) return undefined;
    const pxPerUnitX = Math.abs(left.x - centre.x) * cssPerVp;
    const pxPerUnitY = Math.abs(above.y - centre.y) * cssPerVp;
    if (!(pxPerUnitX > 0) || !(pxPerUnitY > 0)) return undefined;
    const dx = (clientX - (rect.left + rect.width / 2)) / pxPerUnitX;
    const dy = (clientY - (rect.top + rect.height / 2)) / pxPerUnitY;
    return [
      target[0] - lx * dx - up[0] * dy,
      target[1] - ly * dx - up[1] * dy,
      target[2] - lz * dx - up[2] * dy,
    ];
  }

  private projectViewport(x: number, y: number, z: number): { x: number; y: number } | undefined {
    const cam: any = this.plugin?.canvas3d?.camera;
    if (!cam) return undefined;
    const out: any = [0, 0, 0, 0];
    try {
      cam.project(out, [x, y, z]);
    } catch {
      return undefined;
    }
    if (!out || !(out[3] > 0)) return undefined;
    return { x: out[0], y: out[1] };
  }

  /** Position of an atom key, tolerating the duplicate suffix of cloned units. */
  private positionOfKey(record: AdapterRecord, key: string): { x: number; y: number; z: number } | undefined {
    const direct = record.posByKey.get(key);
    if (direct) return direct;
    const base = stripDuplicateSuffix(key);
    for (const [candidate, pos] of record.posByKey) {
      if (stripDuplicateSuffix(candidate) === base) return pos;
    }
    return undefined;
  }

  private focusBehaviorParams(preset: MousePreset, intent: ViewerPointerIntent): any {
    const empty = Binding.Empty;
    if (intent === 'tool' || preset === 'pymol') {
      return {
        minRadius: 8,
        extraRadius: 4,
        durationMs: 250,
        bindings: {
          clickCenterFocus: empty,
          clickCenterFocusSelectMode: empty,
          clickResetCameraOnEmpty: empty,
          clickResetCameraOnEmptySelectMode: empty,
        },
      };
    }
    const primary = Binding([Binding.Trigger(ButtonsType.Flag.Primary, ModifiersKeys.create())]);
    return {
      minRadius: 8,
      extraRadius: 4,
      durationMs: 250,
      bindings: {
        clickCenterFocus: primary,
        clickCenterFocusSelectMode: empty,
        clickResetCameraOnEmpty: primary,
        clickResetCameraOnEmptySelectMode: empty,
      },
    };
  }

  /**
   * Bindings for the native Representation.FocusLoci behavior, which drives
   * `managers.structure.focus` and therefore the native focus representation
   * (pure stick target + surroundings + non-covalent interactions).
   * Only the Modern navigate preset focuses on click, exactly like Mol*.
   */
  private representationFocusParams(preset: MousePreset, intent: ViewerPointerIntent): any {
    const empty = Binding.Empty;
    const active = preset === 'modern' && intent === 'navigate';
    const primary = active
      ? Binding([Binding.Trigger(ButtonsType.Flag.Primary, ModifiersKeys.create())])
      : empty;
    return {
      bindings: {
        clickFocus: primary,
        clickFocusAdd: empty,
        clickFocusExtend: empty,
        clickFocusSelectMode: empty,
        clickFocusAddSelectMode: empty,
        clickFocusExtendSelectMode: empty,
      },
    };
  }

  /**
   * Re-binds Mol*'s native FocusLoci behavior after a preset or pointer-intent
   * change. Tool mode clears all bindings so Pick/Measure clicks never fight
   * the native camera reset; navigate mode restores the active preset.
   */
  setMousePreset(preset: MousePreset): void {
    this.mousePreset = preset;
    this.syncFocusBehavior();
    this.syncInteractivityGranularity();
  }

  /**
   * Selects which Mol* non-covalent interaction providers run for click-to-focus.
   * Updates every loaded root structure's `InteractionsProvider` props (which
   * `[Focus] Surroundings` inherits on attach), refreshes any live focus NCI
   * representation cell, and rebuilds focus distance labels + legend.
   */
  setFocusInteractionTypes(types: readonly FocusInteractionType[]): void {
    this.focusInteractionTypes = normalizeFocusInteractionTypes(types);
    const providers = buildFocusInteractionProviders(this.focusInteractionTypes);
    for (const record of this.records.values()) {
      this.applyFocusProvidersToStructure(record.structure, providers);
    }
    this.refreshFocusInteractionVisuals();
    if (this.lastFocusEntry) {
      this.focusLabelSignature = '';
      this.handleFocusEntry(this.lastFocusEntry);
    }
  }

  private applyFocusProvidersToStructure(
    structure: Structure,
    providers: Record<string, { name: 'on' | 'off'; params: Record<string, unknown> }>,
  ): void {
    try {
      InteractionsProvider.set(structure, { providers } as any);
    } catch {
      // Minimal/fake structures in headless tests may lack Mol* property storage.
    }
  }

  private refreshFocusInteractionVisuals(): void {
    this.behaviorQueue = this.behaviorQueue
      .then(async () => {
        const plugin = this.plugin;
        if (!plugin) return;
        const state = plugin.state?.data;
        if (!state || typeof state.select !== 'function' || typeof state.build !== 'function') return;
        const nciCells = state.select(
          StateSelection.Generators.root.subtree().withTag(FOCUS_NCI_REPR_TAG),
        );
        if (!nciCells || nciCells.length === 0) return;
        const b = state.build();
        let updated = false;
        for (const cell of nciCells) {
          const oldParams = cell.transform?.params as Record<string, any> | undefined;
          if (!oldParams || !oldParams.type) continue;
          // Passing a fresh shallow `type` object bypasses Mol*'s shallowEqual
          // check on transform params so StructureRepresentation3D.update runs,
          // re-attaches InteractionsProvider from the updated root props, and
          // redraws the cylinders in-place.
          b.to(cell.transform.ref).update({
            ...oldParams,
            type: { ...oldParams.type },
          });
          updated = true;
        }
        if (updated) await b.commit();
      })
      .catch((err) => {
        this.reportError(`Failed to update focus interactions: ${errMessage(err)}`);
      });
  }

  private pickGranularity: 'atom' | 'residue' | 'chain' | 'object' = 'residue';

  setPointerIntent(intent: ViewerPointerIntent): void {
    this.pointerIntent = intent;
    this.syncFocusBehavior();
    this.syncInteractivityGranularity();
  }

  setPickGranularity(granularity: 'atom' | 'residue' | 'chain' | 'object'): void {
    this.pickGranularity = granularity;
    this.syncInteractivityGranularity();
  }

  private syncInteractivityGranularity(): void {
    const interactivity: any = this.plugin?.managers?.interactivity;
    if (!interactivity || typeof interactivity.setProps !== 'function') return;
    const usePick = this.pointerIntent === 'tool' || this.mousePreset === 'pymol';
    const molstarGranularity = !usePick
      ? 'residue'
      : this.pickGranularity === 'atom'
        ? 'element'
        : this.pickGranularity === 'chain'
          ? 'chain'
          : this.pickGranularity === 'object'
            ? 'structure'
            : 'residue';
    try {
      interactivity.setProps({ granularity: molstarGranularity });
    } catch {
      // ignore on minimal test stubs
    }
  }

  /**
   * Pushes the domain (sele) into Mol*'s native selection manager. The native
   * SelectLoci behavior marks it on every representation (and re-marks rebuilt
   * representations), so the selection stays visible in both mouse presets.
   *
   * For partial-residue selections on cartoon-only atoms, `cartoonAtomMarkers`
   * renders a subtle PyMOL-style atom dot instead; excluding those keys here
   * prevents Mol*'s per-residue cartoon ribbon from lighting up the entire
   * residue when only a single atom is selected.
   */
  setSelection(selection: Map<string, Set<string>> | null): void {
    const plugin = this.plugin;
    if (!plugin) return;
    const selects: any = plugin.managers.interactivity?.lociSelects;
    if (!selects) return;
    try {
      selects.deselectAll();
      if (!selection) return;
      for (const [objId, keys] of selection) {
        const record = this.records.get(objId);
        if (!record || keys.size === 0) continue;
        let markKeys: ReadonlySet<string> = keys;
        const projObj = this.latestProjection?.objects.find((o) => o.objectId === objId);
        if (projObj) {
          const dotMarkers = cartoonAtomMarkers(projObj, record.atoms, keys);
          if (dotMarkers.length > 0) {
            const dotKeys = new Set(dotMarkers.map((m) => m.label).filter((l): l is string => Boolean(l)));
            const filtered = new Set<string>();
            for (const k of keys) {
              if (!dotKeys.has(k)) filtered.add(k);
            }
            markKeys = filtered;
          }
        }
        if (markKeys.size === 0) continue;
        const loci = this.lociForStructure(record.structure, markKeys);
        // The session has already resolved Atom / Residue / Chain / Object
        // into exact keys; disable Mol*'s extra granularity expansion here.
        if (loci && !Loci.isEmpty(loci)) selects.select({ loci }, false);
      }
    } catch (err) {
      this.reportError(`Failed to highlight selection: ${errMessage(err)}`);
    }
  }

  private syncFocusBehavior(): void {
    // Snapshot the params when the change is requested: several synchronous
    // calls (e.g. preset + pointer intent) must each apply their own bindings
    // in order rather than all reading the latest fields.
    const preset = this.mousePreset;
    const intent = this.pointerIntent;
    const cameraParams = this.focusBehaviorParams(preset, intent);
    const reprParams = this.representationFocusParams(preset, intent);
    this.behaviorQueue = this.behaviorQueue
      .then(async () => {
        const plugin = this.plugin;
        if (!plugin) return;
        await plugin.state.updateBehavior(PluginBehaviors.Camera.FocusLoci, cameraParams);
        await plugin.state.updateBehavior(PluginBehaviors.Representation.FocusLoci, reprParams);
        if (preset !== 'modern' || intent !== 'navigate') {
          // PyMOL/tool modes never show the Modern focus representation.
          plugin.managers.structure.focus.clear();
        }
      })
      .catch((err) => {
        this.reportError(`Failed to configure mouse preset: ${errMessage(err)}`);
      });
  }

  /**
   * Aligns Mol*'s native `StructureFocusRepresentation` behavior (Modern
   * click-to-focus) with pure Stick: both target and surroundings use
   * `stick-junction` at the current PyMOL `stickRadius` instead of Mol*'s
   * hardcoded `ball-and-stick` defaults (vdW-scaled spheres with sizeFactor
   * 0.22/0.16). Non-covalent contact cylinders (`nciParams`) and bindings are
   * left to their dedicated behaviors. Runs on `behaviorQueue` so it never
   * interleaves state-tree mutations with FocusLoci binding updates.
   */
  private syncFocusStickRepresentation(): void {
    this.behaviorQueue = this.behaviorQueue
      .then(async () => {
        const plugin = this.plugin;
        if (!plugin || this.plugin !== plugin) return;
        if (typeof plugin.state?.updateBehavior !== 'function') return;
        const targetParams = createPureStickRepresentationParams(plugin, this.stickRadius, {
          excludeTypes: ['hydrogen-bond', 'metal-coordination'],
        });
        const surroundingsParams = createPureStickRepresentationParams(plugin, this.stickRadius, {
          excludeTypes: ['hydrogen-bond', 'metal-coordination'],
        });
        // Pass a recipe (not a plain params object): updateBehavior's create branch
        // forwards params to mutative's `produce`, where a plain object would be
        // treated as patch-options and return `[state, patches]` instead of params.
        await plugin.state.updateBehavior(StructureFocusRepresentation as any, (p: any) => {
          p.targetParams = targetParams;
          p.surroundingsParams = surroundingsParams;
        });
      })
      .catch((err) => {
        this.reportError(`Failed to configure focus stick representation: ${errMessage(err)}`);
      });
  }

  private handleMolstarClick(ev: any): void {
    const info = this.interactionPointer(ev);
    if (!info) return;
    // Mol* now owns the entire native drag/click sequence for every mouse
    // button, so a middle drag pans and only a stationary click reaches here.
    if (info.button === 1) {
      this.callbacks?.onClick({ ...info, timeStamp: this.lastPointerUpAt || undefined });
      this.handleMiddleClick(info);
      return;
    }
    // Unsupported, nonempty native loci (e.g. a contact cylinder/label)
    // are not blank canvas. Clearing the domain selection here would
    // contradict Mol*'s own distinction between focus and empty click.
    const loci = ev?.current?.loci;
    if (!info.hit && loci && !Loci.isEmpty(loci)) return;
    // Camera focus and the focus representation are handled by Mol*'s native
    // Camera.FocusLoci / Representation.FocusLoci behaviors; the persistent
    // selection mark comes from the native SelectLoci behavior driven by
    // setSelection. The session receives the click for its own semantics.
    this.callbacks?.onClick({ ...info, timeStamp: this.lastPointerUpAt || undefined });
  }

  private handleMolstarHover(ev: any): void {
    const info = this.interactionPointer(ev);
    if (info) this.callbacks?.onHover(info);
  }

  private interactionPointer(ev: any): ViewerInteractionPointer | undefined {
    const container = this.container;
    const canvas = this.plugin?.canvas3dContext?.canvas;
    const page = ev?.page;
    if (!container || !canvas || !page) return undefined;
    const canvasRect = canvas.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const pageX = Number(page[0]) || 0;
    const pageY = Number(page[1]) || 0;
    const cssX = canvasRect.left - containerRect.left + pageX;
    const cssY = canvasRect.top - containerRect.top + pageY;
    const mods = ev?.modifiers ?? {};
    return {
      cssX,
      cssY,
      clientX: canvasRect.left + pageX,
      clientY: canvasRect.top + pageY,
      button: domButtonFromFlag(Number(ev?.button) || 0),
      shiftKey: !!mods.shift,
      ctrlKey: !!mods.control,
      altKey: !!mods.alt,
      metaKey: !!mods.meta,
      hit: this.hitFromLoci(ev?.current?.loci, cssX, cssY),
    };
  }

  private identifyHit(clientX: number, clientY: number, cssX: number, cssY: number): ViewerAtomHit | undefined {
    const canvas3d: any = this.plugin?.canvas3d;
    const canvas = this.plugin?.canvas3dContext?.canvas;
    if (!canvas3d || !canvas) return undefined;
    try {
      const rect = canvas.getBoundingClientRect();
      // Mol* Canvas3D.identify returns a PickData ({ id, position }); getLoci
      // takes the PickingId, not the PickData wrapper.
      const pick = canvas3d.identify(Vec2.create(clientX - rect.left, clientY - rect.top));
      if (!pick || !pick.id) return undefined;
      const reprLoci = canvas3d.getLoci(pick.id);
      return this.hitFromLoci(reprLoci?.loci, cssX, cssY);
    } catch {
      return undefined;
    }
  }

  private hitFromLoci(loci: any, cssX: number, cssY: number): ViewerAtomHit | undefined {
    // FocusLoci normalizes native bond hits to structure-element loci.
    // Use the same conversion before resolving the nearest endpoint; a
    // stick/bond click must not focus successfully but clear (sele).
    if (Bond.isLoci(loci)) loci = Bond.toStructureElementLoci(loci);
    if (!loci || loci.kind !== 'element-loci' || !Array.isArray(loci.elements)) return undefined;
    let best: { dist: number; hit: ViewerAtomHit } | undefined;
    for (const element of loci.elements) {
      const unit = element?.unit as Unit | undefined;
      const indices = element?.indices;
      if (!unit || !indices) continue;
      let record: AdapterRecord | undefined;
      let keys: string[] | undefined;
      for (const candidate of this.records.values()) {
        const candidateKeys = candidate.atomsByUnit.get(unit);
        if (candidateKeys) {
          record = candidate;
          keys = candidateKeys;
          break;
        }
      }
      // Representations such as partial-unit sticks clone units with new ids;
      // resolve those via the shared model and the model element index.
      let byElement = false;
      if (!record && Unit.isAtomic(unit) && unit.model) {
        for (const candidate of this.records.values()) {
          if (candidate.model && candidate.model === unit.model) {
            record = candidate;
            byElement = true;
            break;
          }
        }
      }
      if (!record || (!keys && !byElement)) continue;
      if (this.objectVisible.get(record.objectId) === false) continue;
      const count = OrderedSet.size(indices as any);
      for (let i = 0; i < count; i++) {
        const atomIndex = Number(OrderedSet.getAt(indices as any, i));
        const key = byElement
          ? record.keyByElement.get((unit as Unit.Atomic).elements[atomIndex])
          : keys![atomIndex];
        if (!key) continue;
        const pos = record.posByKey.get(key);
        if (!pos) continue;
        const proj = this.projectPoint(pos.x, pos.y, pos.z);
        if (!proj) continue;
        const dist = Math.hypot(proj.x - cssX, proj.y - cssY);
        if (!best || dist < best.dist) {
          best = {
            dist,
            hit: {
              objectId: record.objectId,
              key,
              cssX,
              cssY,
              atomX: proj.x,
              atomY: proj.y,
              depth: proj.depth,
            },
          };
        }
      }
    }
    return best?.hit;
  }

  // ---------------------------------------------------------------------------
  // Loading

  async loadObject(objectId: string, params: ViewerLoadParams): Promise<ViewerLoadedObject> {
    const plugin = this.requirePlugin();
    if (this.records.has(objectId)) {
      // Reloading an existing object keeps the current framing; only an
      // externally removed/cleared scene asks for the next scene to be framed.
      await this.removeObjectInternal(objectId);
    }
    const created: any[] = [];
    try {
      const data = await plugin.builders.data.rawData({
        data: params.sourceText,
        label: params.name,
      });
      created.push(data);
      const traj = await plugin.builders.structure.parseTrajectory(data, params.format);
      created.push(traj);
      const model = await plugin.builders.structure.createModel(traj);
      created.push(model);
      const structureSel = await plugin.builders.structure.createStructure(model);
      created.push(structureSel);
      const structure = structureSel.obj?.data as Structure | undefined;
      if (!structure) throw new Error('Failed to build a Mol* structure from the input.');
      await plugin.runTask(
        Task.create('molstudio-secondary-structure', (runtime) =>
          attachStructureSecondaryStructure(structure, runtime, plugin.managers.asset),
        ),
      );
      const { rawAtoms, bonds, unitRanges } = this.extractRawAtoms(structure, params.format);
      if (!rawAtoms.length) throw new Error('No atoms were found in the structure.');
      const table = finalizeAtoms(objectId, rawAtoms, bonds);
      const posByKey = atomPositionsByKey(table.byKey);
      const atomsByUnit = new Map<Unit, string[]>();
      const keyByElement = new Map<number, string>();
      for (const range of unitRanges) {
        const keys = new Array<string>(range.length);
        for (let i = 0; i < range.length; i++) {
          const atom = table.atoms[range.start + i]!;
          keys[i] = atom.key;
        }
        atomsByUnit.set(range.unit, keys);
        if (Unit.isAtomic(range.unit)) {
          for (let i = 0; i < range.length; i++) {
            keyByElement.set(range.unit.elements[i]!, table.atoms[range.start + i]!.key);
          }
        }
      }
      const keyIndex = new Map<string, { unit: Unit; element: number }[]>();
      for (const [unit, unitKeys] of atomsByUnit) {
        for (let i = 0; i < unitKeys.length; i++) {
          const base = stripDuplicateSuffix(unitKeys[i]);
          const list = keyIndex.get(base);
          if (list) list.push({ unit, element: i });
          else keyIndex.set(base, [{ unit, element: i }]);
        }
      }
      this.structureKeyIndex.set(structure, keyIndex);
      this.records.set(objectId, {
        objectId,
        name: params.name,
        format: params.format,
        rootRef: structureSel.ref,
        createdRefs: created.map((c) => c?.ref).filter((r): r is string => typeof r === 'string' && r.length > 0),
        structure,
        atoms: table.atoms,
        rawAtoms,
        posByKey,
        atomsByUnit,
        model: model.obj?.data,
        keyByElement,
        unitRanges,
      });
      this.applyFocusProvidersToStructure(
        structure,
        buildFocusInteractionProviders(this.focusInteractionTypes),
      );
      return { rawAtoms, bonds };
    } catch (err) {
      // Best-effort cleanup of partially created nodes (children first).
      try {
        const b = plugin.state.data.build();
        for (let i = created.length - 1; i >= 0; i--) {
          const ref = created[i]?.ref;
          if (ref) {
            try {
              b.delete(ref);
            } catch {
              // ignore individual delete failure
            }
          }
        }
        await b.commit();
      } catch {
        // ignore cleanup failures
      }
      throw new Error(errMessage(err));
    }
  }

  private extractRawAtoms(structure: Structure, format?: 'pdb' | 'mmcif'): {
    rawAtoms: RawAtom[];
    bonds: RawBond[];
    unitRanges: { unit: Unit; start: number; length: number }[];
  } {
    return extractStructureData(structure, format);
  }

  async removeObject(objectId: string): Promise<void> {
    await this.removeObjectInternal(objectId);
    if (this.records.size === 0) this.autoFramePending = true;
  }

  private async removeObjectInternal(objectId: string): Promise<void> {
    const plugin = this.plugin;
    const record = this.records.get(objectId);
    if (!plugin || !record) return;
    this.records.delete(objectId);
    this.objectVisible.delete(objectId);
    // Atom markers are children of the structure being removed. Forget their
    // cached signature so reloading the same object recreates them.
    this.annotationNodes.delete(`atom-selection:${objectId}`);
    // Focus labels hang under the structure cell that is about to disappear,
    // so they go with it — never delete them in a second, racing commit.
    if (this.focusLabelObjectId === objectId) this.dropFocusInteractionLabels();
    // Same for the overpaint layers under its native focus cells.
    this.forgetFocusColors(record.rootRef);
    if (this.latestProjection) {
      this.latestProjection = {
        ...this.latestProjection,
        objects: this.latestProjection.objects.filter((o) => o.objectId !== objectId),
      };
    }
    const nodes = this.objectNodes.get(objectId);
    this.objectNodes.delete(objectId);
    const refs = nodes ? objectNodeRefs(nodes) : [];
    for (const [nodeKey, node] of [...this.coloringNodes]) {
      if (node.objectId !== objectId) continue;
      this.coloringNodes.delete(nodeKey);
      if (!refs.includes(node.repRef)) refs.push(node.repRef);
      if (!refs.includes(node.compRef)) refs.push(node.compRef);
    }
    for (const kdKey of [...this.kdIndexedObjects]) {
      if (kdKey === objectId || kdKey.endsWith(`::${objectId}`)) {
        this.kdIndexedObjects.delete(kdKey);
        clearHydrophobicityKdAtoms(kdKey);
      }
    }
    refs.push(record.rootRef);
    // Include the source-data/model cells too: deleting only the structure
    // cell leaves orphaned raw-data/trajectory/model nodes behind.
    for (const ref of [...record.createdRefs].reverse()) {
      if (!refs.includes(ref)) refs.push(ref);
    }
    await this.deleteRefs(refs);
  }

  async clearObjects(): Promise<void> {
    const ids = [...this.records.keys()];
    for (const id of ids) {
      await this.removeObjectInternal(id);
    }
    await this.clearXRay();
    this.autoFramePending = true;
  }

  private async deleteRefs(refs: string[], plugin = this.plugin): Promise<void> {
    if (!plugin || refs.length === 0) return;
    const refSet = new Set(refs);
    for (const ref of refSet) {
      this.appliedClipSignatures.delete(ref);
      this.lastSubmittedClipSig.delete(ref);
    }
    for (const [id, node] of [...this.coloringNodes]) {
      if (refSet.has(node.repRef) || refSet.has(node.compRef)) {
        this.coloringNodes.delete(id);
      }
    }
    try {
      const b = plugin.state.data.build();
      for (const ref of refs) {
        try {
          b.delete(ref as any);
        } catch {
          // ignore missing ref
        }
      }
      await b.commit();
    } catch (err) {
      this.reportError(`Failed to update 3D scene: ${errMessage(err)}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Projection of domain state into Mol* state tree

  project(projection: ViewerProjection): void {
    this.latestProjection = projection;
    this.syncFocusLabelSuppression();
    this.background = projection.background || '#ffffff';
    this.lighting = projection.lighting || 'classic';
    const nextClip = normalizeClipping(projection.clipping);
    if (!clippingEquals(nextClip, this.clipping)) {
      this.clipPreview = null;
      this.previewClipScheduler?.cancelPending();
    }
    this.clipping = nextClip;
    this.surfaceColoring = normalizeSurfaceColoring(projection.surfaceColoring);
    this.syncAdapterFieldOwnership();
    this.cameraMode = projection.cameraMode === 'orthographic' ? 'orthographic' : 'perspective';
    const baseGraphics = projection.graphics
      ? normalizeGraphicsSettings(projection.graphics)
      : legacyLightingToGraphicsSettings({ preset: this.lighting, background: this.background });
    this.graphicsSettings = syncGraphicsWithViewSettings(baseGraphics, this.background, this.cameraMode);
    const nextStickRadius = Number.isFinite(projection.stickRadius)
      ? Math.min(3, Math.max(0.02, projection.stickRadius))
      : DEFAULT_STICK_RADIUS;
    const stickRadiusChanged = nextStickRadius !== this.stickRadius;
    this.stickRadius = nextStickRadius;
    if (stickRadiusChanged) {
      this.syncFocusStickRepresentation();
      if (this.xraySelection) {
        const activeXray = this.xraySelection;
        this.xraySignature = '';
        this.setXRay(activeXray);
      }
    }
    this.objectVisible.clear();
    for (const obj of projection.objects) {
      this.objectVisible.set(obj.objectId, obj.visible);
    }
    this.applyViewSettings();
    this.scheduleProjectionSync();
  }

  private scheduleProjectionSync(): void {
    if (!this.plugin || !this.latestProjection) return;
    this.pendingProjection = this.latestProjection;
    if (!this.syncing) {
      this.syncing = true;
      const loop = this.runProjectionLoop().finally(() => {
        if (this.projectionLoopPromise === loop) this.projectionLoopPromise = null;
      });
      this.projectionLoopPromise = loop;
    }
  }

  private projectionLoopPromise: Promise<void> | null = null;

  /** Resolve once the projection diff loop (including surface builds) is idle. */
  async waitForProjectionIdle(): Promise<void> {
    while (this.projectionLoopPromise) {
      await this.projectionLoopPromise;
    }
  }

  private async runProjectionLoop(): Promise<void> {
    while (this.pendingProjection) {
      const next = this.pendingProjection;
      this.pendingProjection = null;
      try {
        await this.syncProjection(next);
      } catch (err) {
        this.reportError(`3D projection failed: ${errMessage(err)}`);
      }
    }
    this.syncing = false;
  }

  private atomStickClassMap(atoms: AtomRecord[]): Map<string, 'main' | 'water' | 'ion'> {
    let map = this.stickAtomClassByAtoms.get(atoms);
    if (map) return map;
    map = new Map<string, 'main' | 'water' | 'ion'>();
    for (const atom of atoms) {
      const cls: 'main' | 'water' | 'ion' =
        atom.isPolymer || atom.isOrganic ? 'main' : atom.isSolvent ? 'water' : 'ion';
      const base = stripDuplicateSuffix(atom.key);
      if (!map.has(base)) map.set(base, cls);
      map.set(atom.key, cls);
    }
    this.stickAtomClassByAtoms.set(atoms, map);
    return map;
  }

  /**
   * Non-stick keys (`!isPolymer && !isOrganic` — water/solvent, metal/inorganic)
   * in BOTH `masks.sticks` and `masks.spheres`. Those keys are drawn by `spheres`
   * (`spacefill`) while the overlap lasts, so they are kept out of the native
   * `ball-and-stick` water/ion bundles to avoid drawing two ball styles at once.
   * Stick atoms (`main` class) are never excluded: pure sticks and spacefill can
   * overlay freely like PyMOL. Domain masks keep exact set semantics.
   */
  private sticksSpheresOverlap(obj: ViewerProjectionObject, record: AdapterRecord): Set<string> {
    const overlap = new Set<string>();
    const sticks = obj.masks.sticks;
    const spheres = obj.masks.spheres;
    if (!sticks || sticks.size === 0 || !spheres || spheres.size === 0) return overlap;
    const sphereBase = new Set<string>();
    for (const k of spheres) sphereBase.add(stripDuplicateSuffix(k));
    const classes = this.atomStickClassMap(record.atoms);
    for (const key of sticks) {
      const base = stripDuplicateSuffix(key);
      if (!sphereBase.has(base)) continue;
      const cls = classes.get(key) ?? classes.get(base) ?? 'main';
      if (cls === 'main') continue;
      overlap.add(key);
    }
    return overlap;
  }

  /**
   * Partition `masks.sticks` into disjoint sub-bundles:
   * - `main`: polymer/organic stick atoms → pure `stick-junction` (sticks only);
   * - `water`: solvent atoms not drawn by `masks.spheres` → native Mol* `ball-and-stick`
   *   with preset opacity `alpha: 0.6`;
   * - `ion`: metal/inorganic atoms not drawn by `masks.spheres` → native Mol* `ball-and-stick`
   *   with default opaque `alpha` (`1`).
   */
  private sticksParts(
    obj: ViewerProjectionObject,
    record: AdapterRecord,
  ): { main: Set<string>; water: Set<string>; ion: Set<string> } {
    const main = new Set<string>();
    const water = new Set<string>();
    const ion = new Set<string>();
    const sticks = obj.masks.sticks;
    if (sticks && sticks.size > 0) {
      const overlap = this.sticksSpheresOverlap(obj, record);
      const classes = this.atomStickClassMap(record.atoms);
      for (const key of sticks) {
        const base = stripDuplicateSuffix(key);
        const cls = classes.get(key) ?? classes.get(base) ?? 'main';
        if (cls === 'main') {
          main.add(key);
        } else if (!overlap.has(key)) {
          if (cls === 'water') water.add(key);
          else ion.add(key);
        }
      }
    }
    return { main, water, ion };
  }

  private sticksSubRefs(objectId: string): Record<
    'main' | 'water' | 'ion',
    { comp: string; rep: string; over: string }
  > {
    return {
      main: {
        comp: `ms/proj/${objectId}/sticks/comp`,
        rep: this.repRefFor(objectId, 'sticks'),
        over: this.overpaintRefFor(objectId, 'sticks'),
      },
      water: {
        comp: `ms/proj/${objectId}/sticks-water/comp`,
        rep: `ms/proj/${objectId}/sticks-water/rep`,
        over: `ms/proj/${objectId}/sticks-water/overpaint`,
      },
      ion: {
        comp: `ms/proj/${objectId}/sticks-ion/comp`,
        rep: `ms/proj/${objectId}/sticks-ion/rep`,
        over: `ms/proj/${objectId}/sticks-ion/overpaint`,
      },
    };
  }

  private hashKeySummary(keys: Iterable<string>): { count: number; sum1: number; sum2: number } {
    let sum1 = 0;
    let sum2 = 0;
    let count = 0;
    for (const key of keys) {
      count++;
      let h = 0x811c9dc5;
      for (let i = 0; i < key.length; i++) {
        h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
      }
      sum1 = (sum1 + h) >>> 0;
      sum2 = (sum2 + Math.imul(h ^ (h >>> 16), 0x9e3779b1)) >>> 0;
    }
    return { count, sum1, sum2 };
  }

  private maskSignature(obj: ViewerProjectionObject, kind: RepKind, record?: AdapterRecord): string {
    // Order-independent hash + count (avoids sorting and serializing 1M keys
    // on every projection emit). Only invalidates geometry cells, never colors.
    const { count, sum1, sum2 } = this.hashKeySummary(obj.masks[kind] ?? []);
    const base = `m${count}:${sum1.toString(36)}:${sum2.toString(36)}`;
    if (kind !== 'sticks') return base;
    // For `sticks`, overlap with `masks.spheres` also shapes the component bundle
    // (excluded vdW balls are rendered by `spheres` instead), so include its hash
    // whenever the caller supplies `record` so show/hide spheres rebuilds sticks.
    if (!record) return `${base}:r${this.stickRadius}`;
    const overlap = this.hashKeySummary(this.sticksSpheresOverlap(obj, record));
    return `${base}:r${this.stickRadius}:b${overlap.count}:${overlap.sum1.toString(36)}:${overlap.sum2.toString(36)}`;
  }

  private colorSignature(obj: ViewerProjectionObject, kind: RepKind): string {
    // Insertion order matters: duplicate-suffixed keys collapse to one base key
    // and the newest assignment wins, so a reorder must invalidate the cell.
    // Inline local-var rolling hash avoids multi-MB JSON strings and closures.
    let h1 = 0x811c9dc5 | 0;
    let h2 = 0x9e3779b9 | 0;
    h1 = Math.imul(h1 ^ obj.colors.size, 0x01000193);
    h2 = Math.imul(h2 ^ obj.colors.size, 0x85ebca6b);
    for (const [key, hex] of obj.colors) {
      const k = hashKeyString(key);
      const v = hashKeyString(hex);
      h1 = Math.imul(h1 ^ k, 0x01000193);
      h1 = Math.imul(h1 ^ v, 0x01000193);
      h2 = Math.imul(h2 ^ k, 0x85ebca6b);
      h2 = Math.imul(h2 ^ v, 0x85ebca6b);
    }
    const repColors = obj.repColors?.get(kind);
    const repSize = repColors?.size ?? 0;
    h1 = Math.imul(h1 ^ (repSize ^ 0x5bd1e995), 0x01000193);
    h2 = Math.imul(h2 ^ repSize, 0x85ebca6b);
    if (repColors) {
      for (const [key, hex] of repColors) {
        const k = hashKeyString(key);
        const v = hashKeyString(hex);
        h1 = Math.imul(h1 ^ k, 0x01000193);
        h1 = Math.imul(h1 ^ v, 0x01000193);
        h2 = Math.imul(h2 ^ k, 0x85ebca6b);
        h2 = Math.imul(h2 ^ v, 0x85ebca6b);
      }
    }
    if (obj.objectColor == null) {
      h1 = Math.imul(h1 ^ 0x3c6ef372, 0x01000193);
      h2 = Math.imul(h2 ^ 0x3c6ef372, 0x85ebca6b);
    } else {
      const o = hashKeyString(obj.objectColor);
      h1 = Math.imul(h1 ^ (o ^ 0x7f4a7c15), 0x01000193);
      h2 = Math.imul(h2 ^ o, 0x85ebca6b);
    }
    return `c:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
  }

  private overpaintRefFor(objectId: string, kind: RepKind): string {
    return `ms/proj/${objectId}/${kind}/overpaint`;
  }

  /** PyMOL's object-level color layer for this object, if one is set. */
  private objectColorLayer(
    obj: ViewerProjectionObject,
    record: AdapterRecord,
  ): { hex: string; keys: Iterable<string> } | null {
    if (!obj.objectColor) return null;
    const atoms = record.atoms;
    return {
      hex: obj.objectColor,
      keys: {
        *[Symbol.iterator]() {
          for (const atom of atoms) yield atom.key;
        },
      },
    };
  }

  private repRefFor(objectId: string, kind: RepKind): string {
    return `ms/proj/${objectId}/${kind}/rep`;
  }

  private async syncProjection(projection: ViewerProjection): Promise<void> {
    const plugin = this.plugin;
    if (!plugin) return;
    const byId = new Map(projection.objects.map((o) => [o.objectId, o]));
    // Objects removed from the projection: delete all their rep nodes.
    const staleRefs: string[] = [];
    for (const objId of this.objectNodes.keys()) {
      if (!this.records.get(objId) || !byId.get(objId)) {
        const nodes = this.objectNodes.get(objId)!;
        staleRefs.push(...objectNodeRefs(nodes));
        this.objectNodes.delete(objId);
      }
    }
    if (staleRefs.length > 0) await this.deleteRefs(staleRefs);

    for (const obj of projection.objects) {
      const record = this.records.get(obj.objectId);
      if (!record) continue;
      let nodes = this.objectNodes.get(obj.objectId);
      if (!nodes) {
        nodes = { kinds: {}, visible: obj.visible };
        this.objectNodes.set(obj.objectId, nodes);
      }
      if (!obj.visible) {
        const refs = objectNodeRefs(nodes);
        if (refs.length > 0) await this.deleteRefs(refs);
        nodes.kinds = {};
        nodes.visible = false;
        continue;
      }
      if (!nodes.visible) {
        nodes.kinds = {};
        nodes.visible = true;
      }
      // Fine-grained diff: a mask (or stick radius) change rebuilds the
      // representation; a color-only change just updates the overpaint in
      // place, so coloring can never delete the cartoon/geometry.
      for (const kind of REP_KINDS) {
        const maskKeys = obj.masks[kind];
        const wantedMask = maskKeys && maskKeys.size > 0 ? this.maskSignature(obj, kind, record) : null;
        const existing = nodes.kinds[kind];
        if (wantedMask === null) {
          if (existing) {
            await this.deleteRefs(existing.refs);
            delete nodes.kinds[kind];
          }
          continue;
        }
        const wantedColor = this.colorSignature(obj, kind);
        if (!existing || existing.signature !== wantedMask) {
          if (existing) {
            await this.deleteRefs(existing.refs);
            delete nodes.kinds[kind];
          }
          try {
            const refs = await this.rebuildKind(obj, record, kind);
            const overRef = this.overpaintRefFor(obj.objectId, kind);
            nodes.kinds[kind] = {
              refs,
              signature: wantedMask,
              colorSignature: wantedColor,
              overpaintRef:
                kind === 'sticks'
                  ? (refs.find((r) => r.endsWith('/overpaint')) ?? null)
                  : refs.includes(overRef)
                    ? overRef
                    : null,
            };
          } catch (err) {
            this.reportError(`Failed to render ${record.name}: ${errMessage(err)}`);
          }
          continue;
        }
        if (existing.colorSignature !== wantedColor) {
          try {
            await this.updateOverpaint(obj, record, kind, existing);
            existing.colorSignature = wantedColor;
          } catch (err) {
            this.reportError(`Failed to recolor ${record.name}: ${errMessage(err)}`);
          }
        }
      }
    }
    await this.syncAnnotations(projection);
    await this.syncMeasurements(projection);
    await this.syncNativeInteractions(projection);
    await this.syncSurfaceColoring(projection);
    // A colour change must reach a live focus representation too.
    await this.scheduleFocusOverpaint();
    this.syncClippingPlanes();
  }

  private async rebuildKind(
    obj: ViewerProjectionObject,
    record: AdapterRecord,
    kind: RepKind,
  ): Promise<string[]> {
    const plugin = this.requirePlugin();
    const refs: string[] = [];
    const maskKeys = obj.masks[kind];
    if (!maskKeys || maskKeys.size === 0) return refs;
    if (kind === 'labels') return refs;
    if (kind === 'sticks') return this.rebuildSticksKind(obj, record);
    const repType = REP_TRANSFORM[kind];
    const typeParams: Record<string, unknown> = { ...(REP_TYPE_PARAMS[kind] ?? {}) };
    typeParams.clip = this.currentClipParam();
    const repParams = createStructureRepresentationParams(plugin, undefined, {
      type: repType as any,
      ...(Object.keys(typeParams).length > 0 ? { typeParams } : {}),
    } as any);
    if (isSurfaceLike(kind)) {
      const bundle = this.bundleForStructure(record.structure, maskKeys);
      if (!bundle) return refs;
      const repRef = this.repRefFor(record.objectId, kind);
      const b = plugin.state.data.build();
      b.to(record.rootRef).apply(
        StateTransforms.Representation.StructureRepresentation3D as any,
        repParams as any,
        { ref: repRef },
      );
      const maskBase = new Set([...maskKeys].map(stripDuplicateSuffix));
      const complement = new Set<string>();
      for (const atom of record.atoms) {
        const base = stripDuplicateSuffix(atom.key);
        if (!maskBase.has(base)) complement.add(base);
      }
      if (complement.size > 0) {
        const compBundle = this.bundleForStructure(record.structure, complement);
        if (compBundle) {
          const transRef = `ms/proj/${record.objectId}/${kind}/transparency`;
          b.to(repRef).apply(
            StateTransforms.Representation.TransparencyStructureRepresentation3DFromBundle as any,
            { layers: [{ bundle: compBundle, value: 1 }] } as any,
            { ref: transRef },
          );
          refs.unshift(transRef);
        }
      }
      const domainLayers = this.colorLayers(
        record.structure,
        obj.colors,
        null,
        kind,
        obj.repColors?.get(kind),
        this.objectColorLayer(obj, record),
      );
      const layers = domainLayers;
      if (layers.length > 0) {
        const overRef = this.overpaintRefFor(record.objectId, kind);
        b.to(repRef).apply(
          StateTransforms.Representation.OverpaintStructureRepresentation3DFromBundle as any,
          { layers } as any,
          { ref: overRef },
        );
        refs.unshift(overRef);
      }
      await b.commit();
      this.appliedClipSignatures.set(repRef, JSON.stringify(typeParams.clip));
      this.lastSubmittedClipSig.set(repRef, JSON.stringify(typeParams.clip));
      refs.push(repRef);
    } else {
      const bundleKeys = maskKeys;
      const bundle = this.bundleForStructure(record.structure, bundleKeys);
      if (!bundle) return refs;
      const compRef = `ms/proj/${record.objectId}/${kind}/comp`;
      const repRef = this.repRefFor(record.objectId, kind);
      const b = plugin.state.data.build();
      b.to(record.rootRef).apply(
        StateTransforms.Model.StructureComponent as any,
        {
          type: { name: 'bundle', params: bundle },
          nullIfEmpty: undefined,
          label: `${record.name} ${kind}`,
        } as any,
        { ref: compRef },
      );
      b.to(compRef).apply(
        StateTransforms.Representation.StructureRepresentation3D as any,
        repParams as any,
        { ref: repRef },
      );
      await b.commit();
      this.appliedClipSignatures.set(repRef, JSON.stringify(typeParams.clip));
      this.lastSubmittedClipSig.set(repRef, JSON.stringify(typeParams.clip));
      refs.push(repRef, compRef);
      // Overpaint bundles are resolved against the root structure by the
      // overpaint transform, so build them from the root structure as well
      // (matching the surface branch). Building from the component
      // sub-structure would mix hash/unit ids and only paint some atoms.
      const layers = this.colorLayers(
        record.structure,
        obj.colors,
        bundleKeys,
        kind,
        obj.repColors?.get(kind),
        this.objectColorLayer(obj, record),
      );
      if (layers.length > 0) {
        const overRef = this.overpaintRefFor(record.objectId, kind);
        const b2 = plugin.state.data.build();
        b2.to(repRef).apply(
          StateTransforms.Representation.OverpaintStructureRepresentation3DFromBundle as any,
          { layers } as any,
          { ref: overRef },
        );
        await b2.commit();
        refs.unshift(overRef);
      }
    }
    // Deletion order: refs were built with children unshifted and parents pushed,
    // so reverse order would delete parents first. Reorder to children-first:
    refs.sort((a, b) => refDepth(b) - refDepth(a));
    return refs;
  }

  /**
   * Domain `sticks` split into Mol* native sub-representations on disjoint bundles:
   * - polymer/organic stick atoms → pure `stick-junction` at `stickRadius` (cylinders
   *   + equal-radius junction spheres, never vdW balls or `element-sphere`);
   * - water/solvent → Mol*'s native `ball-and-stick` (`size: 'physical'`, native
   *   `element-sphere` + `intra-bond` + `inter-bond` defaults) at preset `alpha: 0.6`
   *   like Mol*'s `polymer-and-ligand` preset water;
   * - metal/inorganic ions → Mol*'s native `ball-and-stick` with default `alpha: 1`
   *   like Mol*'s `ion` preset.
   * Water/ion keys already drawn by `masks.spheres` (`spacefill`) are excluded so
   * they never draw twice; `hide spheres` hands them back to `ball-and-stick`.
   */
  private async rebuildSticksKind(
    obj: ViewerProjectionObject,
    record: AdapterRecord,
  ): Promise<string[]> {
    const plugin = this.requirePlugin();
    ensureStickJunctionRepresentation(plugin.representation.structure.registry);
    const parts = this.sticksParts(obj, record);
    const subRefs = this.sticksSubRefs(obj.objectId);
    const clip = this.currentClipParam();

    const specs: Array<{
      part: 'main' | 'water' | 'ion';
      keys: Set<string>;
      params: any;
    }> = [];
    if (parts.main.size > 0) {
      specs.push({
        part: 'main',
        keys: parts.main,
        params: createPureStickRepresentationParams(plugin, this.stickRadius, { clip }),
      });
    }
    if (parts.water.size > 0) {
      specs.push({
        part: 'water',
        keys: parts.water,
        params: createStructureRepresentationParams(plugin, undefined, {
          type: 'ball-and-stick',
          size: 'physical',
          colorParams: { carbonColor: { name: 'element-symbol', params: {} } },
          typeParams: { alpha: MOLSTAR_PRESET_WATER_ALPHA, clip },
        } as any),
      });
    }
    if (parts.ion.size > 0) {
      specs.push({
        part: 'ion',
        keys: parts.ion,
        params: createStructureRepresentationParams(plugin, undefined, {
          type: 'ball-and-stick',
          size: 'physical',
          colorParams: { carbonColor: { name: 'element-symbol', params: {} } },
          typeParams: { clip },
        } as any),
      });
    }

    const refs: string[] = [];
    for (const spec of specs) {
      const bundle = this.bundleForStructure(record.structure, spec.keys);
      if (!bundle) continue;
      const { comp, rep, over } = subRefs[spec.part];
      const b = plugin.state.data.build();
      b.to(record.rootRef).apply(
        StateTransforms.Model.StructureComponent as any,
        {
          type: { name: 'bundle', params: bundle },
          nullIfEmpty: undefined,
          label: `${record.name} ${spec.part === 'main' ? 'sticks' : spec.part}`,
        } as any,
        { ref: comp },
      );
      b.to(comp).apply(
        StateTransforms.Representation.StructureRepresentation3D as any,
        spec.params as any,
        { ref: rep },
      );
      await b.commit();
      this.appliedClipSignatures.set(rep, JSON.stringify(clip));
      this.lastSubmittedClipSig.set(rep, JSON.stringify(clip));
      refs.push(rep, comp);

      const layers = this.colorLayers(
        record.structure,
        obj.colors,
        spec.keys,
        'sticks',
        obj.repColors?.get('sticks'),
        this.objectColorLayer(obj, record),
      );
      if (layers.length > 0) {
        const b2 = plugin.state.data.build();
        b2.to(rep).apply(
          StateTransforms.Representation.OverpaintStructureRepresentation3DFromBundle as any,
          { layers } as any,
          { ref: over },
        );
        await b2.commit();
        refs.unshift(over);
      }
    }
    refs.sort((a, b) => refDepth(b) - refDepth(a));
    return refs;
  }

  /**
   * Apply a color-only change without touching the representation geometry.
   * The overpaint cell is updated in place (or added/removed), so the cartoon
   * or any other representation is never deleted and rebuilt just to recolor.
   */
  private async updateOverpaint(
    obj: ViewerProjectionObject,
    record: AdapterRecord,
    kind: RepKind,
    nodes: KindNodes,
  ): Promise<void> {
    if (kind === 'sticks') {
      await this.updateSticksOverpaint(obj, record, nodes);
      return;
    }
    const plugin = this.requirePlugin();
    const maskKeys = obj.masks[kind];
    const restrictKeys = maskKeys ?? new Set<string>();
    const domainLayers = this.colorLayers(
      record.structure,
      obj.colors,
      isSurfaceLike(kind) ? null : restrictKeys,
      kind,
      obj.repColors?.get(kind),
      this.objectColorLayer(obj, record),
    );
    const layers = domainLayers;
    const overRef = this.overpaintRefFor(obj.objectId, kind);
    const repRef = this.repRefFor(obj.objectId, kind);
    if (layers.length === 0) {
      if (nodes.overpaintRef) {
        await this.deleteRefs([nodes.overpaintRef]);
        nodes.refs = nodes.refs.filter((ref) => ref !== nodes.overpaintRef);
        nodes.overpaintRef = null;
      }
      return;
    }
    const b = plugin.state.data.build();
    if (nodes.overpaintRef) {
      b.to(nodes.overpaintRef as any).update({ layers } as any);
    } else {
      b.to(repRef as any).apply(
        StateTransforms.Representation.OverpaintStructureRepresentation3DFromBundle as any,
        { layers } as any,
        { ref: overRef },
      );
      nodes.overpaintRef = overRef;
      nodes.refs.unshift(overRef);
    }
    await b.commit();
  }

  /** Per-sub-rep overpaint reconciliation for `sticks` (pure stick, water, ion). */
  private async updateSticksOverpaint(
    obj: ViewerProjectionObject,
    record: AdapterRecord,
    nodes: KindNodes,
  ): Promise<void> {
    const plugin = this.requirePlugin();
    const parts = this.sticksParts(obj, record);
    const subRefs = this.sticksSubRefs(obj.objectId);
    const overSet = new Set(Object.values(subRefs).map((r) => r.over));
    const toDelete: string[] = [];
    let b: ReturnType<typeof plugin.state.data.build> | null = null;
    let dirty = false;

    for (const part of ['main', 'water', 'ion'] as const) {
      const { rep, over } = subRefs[part];
      const keys = parts[part];
      const layers =
        keys.size === 0
          ? []
          : this.colorLayers(
              record.structure,
              obj.colors,
              keys,
              'sticks',
              obj.repColors?.get('sticks'),
              this.objectColorLayer(obj, record),
            );
      const hasCell = nodes.refs.includes(over);
      if (layers.length === 0) {
        if (hasCell) {
          toDelete.push(over);
          nodes.refs = nodes.refs.filter((r) => r !== over);
        }
        continue;
      }
      if (!nodes.refs.includes(rep)) continue;
      if (!b) b = plugin.state.data.build();
      if (hasCell) {
        b.to(over as any).update({ layers } as any);
      } else {
        b.to(rep as any).apply(
          StateTransforms.Representation.OverpaintStructureRepresentation3DFromBundle as any,
          { layers } as any,
          { ref: over },
        );
        nodes.refs.unshift(over);
      }
      dirty = true;
    }

    if (dirty && b) await b.commit();
    if (toDelete.length > 0) await this.deleteRefs(toDelete);
    nodes.overpaintRef =
      nodes.refs.find((r) => overSet.has(r) && r === subRefs.main.over) ??
      nodes.refs.find((r) => overSet.has(r)) ??
      null;
  }

  private keyAtLocation(structure: Structure, unit: Unit, elementIndex: any): string {
    const loc = StructureElement.Location.create(structure, unit, elementIndex);
    const chain = String(StructureProperties.chain.auth_asym_id(loc) ?? '');
    const resSeq = Number(StructureProperties.residue.auth_seq_id(loc));
    const insRaw = String(StructureProperties.residue.pdbx_PDB_ins_code(loc) ?? '');
    const insCode = insRaw && insRaw !== '.' && insRaw !== '?' ? insRaw : '';
    const resi = normalizeResi(Number.isFinite(resSeq) ? resSeq : 0, insCode);
    const resn = String(StructureProperties.atom.label_comp_id(loc) ?? '');
    const name = String(StructureProperties.atom.auth_atom_id(loc) || StructureProperties.atom.label_atom_id(loc) || '');
    const altRaw = String(StructureProperties.atom.label_alt_id(loc) ?? '');
    const altloc = altRaw && altRaw !== '.' && altRaw !== '?' ? altRaw : '';
    return makeAtomKey({ chain, resi, resn, name, altloc });
  }

  private lociForStructure(structure: Structure, keys: ReadonlySet<string>): StructureElement.Loci | undefined {
    if (!structure || !Array.isArray((structure as any).units)) return undefined;
    const desired = new Set<string>();
    for (const key of keys) desired.add(stripDuplicateSuffix(key));
    if (desired.size === 0) return undefined;
    const groups: { unit: Unit; indices: number[] }[] = [];
    const indexed = this.structureKeyIndex.get(structure);
    if (indexed) {
      // Fast path: prebuilt key index avoids recomputing per-atom key strings.
      const perUnit = new Map<Unit, number[]>();
      for (const key of desired) {
        const hits = indexed.get(key);
        if (!hits) continue;
        for (const hit of hits) {
          const list = perUnit.get(hit.unit);
          if (list) list.push(hit.element);
          else perUnit.set(hit.unit, [hit.element]);
        }
      }
      for (const [unit, indices] of perUnit) {
        groups.push({ unit, indices: sortNumericIndices(indices) });
      }
    } else {
      for (const unit of structure.units) {
        if (!Unit.isAtomic(unit)) continue;
        const elements = unit.elements;
        const indices: number[] = [];
        for (let i = 0; i < elements.length; i++) {
          const key = stripDuplicateSuffix(this.keyAtLocation(structure, unit, elements[i]));
          if (desired.has(key)) indices.push(i);
        }
        if (indices.length > 0) groups.push({ unit, indices });
      }
    }
    if (groups.length === 0) return undefined;
    try {
      return StructureElement.Loci(
        structure,
        // Mol* brands UnitIndex as a number; the values built above are valid indices.
        groups.map((g) => ({ unit: g.unit, indices: OrderedSet.ofSortedArray(g.indices) as any })),
      );
    } catch {
      return undefined;
    }
  }

  /** Build a bundle for keys (base keys or duplicate-suffixed keys; suffixes are stripped). */
  private bundleForStructure(structure: Structure, keys: ReadonlySet<string>): StructureElement.Bundle | undefined {
    const loci = this.lociForStructure(structure, keys);
    if (!loci) return undefined;
    try {
      return StructureElement.Bundle.fromLoci(loci);
    } catch {
      return undefined;
    }
  }

  /**
   * Build a bundle for keys that are ALREADY stripped base keys. Avoids the
   * intermediate Set of stripped keys on large pre-grouped color layers.
   */
  private bundleForBaseKeys(
    structure: Structure,
    baseKeys: Iterable<string>,
  ): StructureElement.Bundle | undefined {
    const indexed = this.structureKeyIndex.get(structure);
    if (!indexed) {
      const set = baseKeys instanceof Set ? baseKeys : new Set(baseKeys);
      return this.bundleForStructure(structure, set);
    }
    if (!structure || !Array.isArray((structure as any).units)) return undefined;
    const perUnit = new Map<Unit, number[]>();
    for (const base of baseKeys) {
      const hits = indexed.get(base);
      if (!hits) continue;
      for (const hit of hits) {
        const list = perUnit.get(hit.unit);
        if (list) list.push(hit.element);
        else perUnit.set(hit.unit, [hit.element]);
      }
    }
    if (perUnit.size === 0) return undefined;
    const groups: { unit: Unit; indices: number[] }[] = [];
    for (const [unit, indices] of perUnit) {
      groups.push({ unit, indices: sortNumericIndices(indices) });
    }
    try {
      return StructureElement.Bundle.fromLoci(
        StructureElement.Loci(
          structure,
          groups.map((g) => ({ unit: g.unit, indices: OrderedSet.ofSortedArray(g.indices) as any })),
        ),
      );
    } catch {
      return undefined;
    }
  }

  /**
   * Mol* paints the cartoon per residue: the overpaint marking of a residue is
   * resolved through its trace atom (`derived.residue.traceElementIndex`), and
   * later layers win. Per-atom layers therefore fight each other and the last
   * layer that touches a residue decides its color. PyMOL instead takes the
   * cartoon color from the residue's trace atom, so only trace atoms go into
   * cartoon layers and every residue lands in exactly one layer.
   */
  private isTraceAtom(unit: Unit, elementIndex: number): boolean {
    if (!Unit.isAtomic(unit)) return false;
    const atomIndex = unit.elements[elementIndex];
    if (atomIndex === undefined) return false;
    const hierarchy = unit.model.atomicHierarchy;
    const residueIndex = hierarchy.residueAtomSegments.index[atomIndex];
    if (residueIndex === undefined || residueIndex < 0) return false;
    return hierarchy.derived.residue.traceElementIndex[residueIndex] === atomIndex;
  }

  private traceAnchorsFor(structure: Structure): Set<string> {
    const cached = this.traceAnchorKeys.get(structure);
    if (cached) return cached;
    const anchors = new Set<string>();
    const indexed = this.structureKeyIndex.get(structure);
    if (indexed) {
      for (const [base, hits] of indexed) {
        if (hits.some((hit) => this.isTraceAtom(hit.unit, hit.element))) anchors.add(base);
      }
    } else {
      for (const unit of structure.units) {
        if (!Unit.isAtomic(unit)) continue;
        for (let i = 0; i < unit.elements.length; i++) {
          if (!this.isTraceAtom(unit, i)) continue;
          anchors.add(stripDuplicateSuffix(this.keyAtLocation(structure, unit, unit.elements[i])));
        }
      }
    }
    this.traceAnchorKeys.set(structure, anchors);
    return anchors;
  }

  private colorLayers(
    structure: Structure,
    colors: ReadonlyMap<string, string>,
    restrictKeys: ReadonlySet<string> | null,
    kind: RepKind,
    repOverrides?: ReadonlyMap<string, string>,
    objectColor?: { hex: string; keys: Iterable<string> } | null,
  ): { bundle: StructureElement.Bundle; color: Color; clear: boolean }[] {
    if (colors.size === 0 && (!repOverrides || repOverrides.size === 0) && !objectColor) return [];
    let restrict: Set<string> | null = null;
    if (restrictKeys) {
      restrict = new Set<string>();
      for (const key of restrictKeys) restrict.add(stripDuplicateSuffix(key));
    }
    const anchors = kind === 'cartoon' ? this.traceAnchorsFor(structure) : null;
    const layers: { bundle: StructureElement.Bundle; color: Color; clear: boolean }[] = [];
    // PyMOL's object color is the lowest-priority layer, so it goes first:
    // atom colors and `<rep>_color` overrides are appended after it and win.
    if (objectColor) {
      const keys = new Set<string>();
      for (const key of objectColor.keys) {
        const base = stripDuplicateSuffix(key);
        if (restrict && !restrict.has(base)) continue;
        if (anchors && !anchors.has(base)) continue;
        keys.add(base);
      }
      const bundle = this.bundleForBaseKeys(structure, keys);
      if (bundle) layers.push({ bundle, color: parseHexColor(objectColor.hex), clear: false });
    }
    // Collapse to one hex per base key, newest assignment wins: later overpaint
    // layers win, so a base key must never appear in two atom-color layers.
    const finalHex = new Map<string, string>();
    for (const [key, hex] of colors) {
      const base = stripDuplicateSuffix(key);
      if (restrict && !restrict.has(base)) continue;
      finalHex.delete(base);
      finalHex.set(base, hex);
    }
    if (repOverrides) {
      for (const [key, hex] of repOverrides) {
        const base = stripDuplicateSuffix(key);
        if (restrict && !restrict.has(base)) continue;
        finalHex.delete(base);
        finalHex.set(base, hex);
      }
    }
    const byColor = new Map<string, string[]>();
    for (const [base, hex] of finalHex) {
      if (anchors && !anchors.has(base)) continue;
      let list = byColor.get(hex);
      if (!list) {
        list = [];
        byColor.set(hex, list);
      }
      list.push(base);
    }
    for (const [hex, baseKeys] of byColor) {
      const bundle = this.bundleForBaseKeys(structure, baseKeys);
      if (!bundle) continue;
      const color = parseHexColor(hex);
      layers.push({ bundle, color, clear: false });
    }
    return layers;
  }

  // ---------------------------------------------------------------------------
  // Background and lighting

  private backgroundHex(): string {
    // Light theme only: legacy 'dark' values normalize to white.
    const value = normalizeBackgroundSetting(this.background);
    if (/^#[0-9a-f]{6}$/.test(value)) return value;
    if (/^#[0-9a-f]{3}$/.test(value)) {
      return `#${value[1]}${value[1]}${value[2]}${value[2]}${value[3]}${value[3]}`;
    }
    return '#ffffff';
  }

  private applyViewSettings(): void {
    const hex = this.backgroundHex();
    if (this.container) {
      this.container.style.background = hex;
    }
    const plugin = this.plugin;
    if (!plugin?.canvas3d) return;
    const graphics = syncGraphicsWithViewSettings(this.graphicsSettings, hex, this.cameraMode);
    const key = graphicsViewFingerprint(graphics, hex);
    if (this.appliedViewKey !== key) {
      this.appliedViewKey = key;
      try {
        // Canvas3D.setProps accepts a recipe function and runs it through immer;
        // mutate the draft in place (returning a fresh object triggers immer's
        // "no draft" warning and drops untouched props). All SubSchema/ObjectList
        // params are written as complete objects (never partial params).
        plugin.canvas3d.setProps((draft: any) => {
          applyGraphicsToCanvasDraft(draft, graphics, hex);
        });
      } catch (err) {
        this.appliedViewKey = null;
        this.reportError(`Failed to apply graphics view settings: ${errMessage(err)}`);
      }
    }
    this.applyCameraProjection();
  }

  /**
   * Applies camera projection mode and FOV only. View clipping is expressed as
   * Mol* `clip` plane objects on representation `type.params` (see
   * `currentClipParam`/`syncClippingPlanes`), never by rewriting `radius`,
   * `radiusMax`, `minNear`, `minFar` or `clipFar`, so orbit/zoom distances stay
   * owned by Mol* and the user.
   */
  private applyCameraProjection(): void {
    const plugin = this.plugin;
    const canvas3d: any = plugin?.canvas3d;
    const camera: any = canvas3d?.camera;
    if (this.container) {
      this.container.dataset.cameraMode = this.cameraMode;
      this.container.dataset.clipping = clipCommandLine(this.effectiveClipping());
    }
    if (!plugin || !canvas3d || !camera) return;
    const targetFov = this.graphicsSettings.camera?.fov;
    const key = JSON.stringify([this.cameraMode, targetFov ?? null]);
    if (key !== this.appliedCameraKey) {
      try {
        const state: any = camera.state ?? {};
        const patch: Record<string, unknown> = {};
        if (state.mode !== this.cameraMode) patch.mode = this.cameraMode;
        if (
          typeof targetFov === 'number' &&
          Number.isFinite(targetFov) &&
          targetFov > 0 &&
          Math.abs(Number(state.fov) - targetFov) > 1e-6
        ) {
          patch.fov = targetFov;
        }
        this.appliedCameraKey = key;
        if (Object.keys(patch).length > 0) {
          camera.setState(patch, 0);
        }
      } catch (err) {
        this.reportError(`Failed to apply camera mode: ${errMessage(err)}`);
      }
    }
    this.syncClippingPlanes();
  }

  // ---------------------------------------------------------------------------
  // Camera, picking and X-ray

  /**
   * Scene bounding radius estimated from the visible render objects. The
   * `boundingSphereVisible` value captured on the canvas3d handle is a raw
   * Sphere3D object: it only refreshes when Mol*'s scene getter is read, so it
   * can stay stale (radius 0) after a scene is cleared and rebuilt.
   */
  private visibleSceneSphere(): { center: [number, number, number]; radius: number; count: number } {
    const canvas3d: any = this.plugin?.canvas3d;
    const renderObjects: any[] = canvas3d?.getRenderObjects?.() ?? [];
    const spheres: { x: number; y: number; z: number; r: number }[] = [];
    for (const ro of renderObjects) {
      if (!ro?.state?.visible) continue;
      if (!ro.values?.drawCount?.ref?.value) continue;
      const bs = ro.values?.boundingSphere?.ref?.value;
      if (!bs || !(bs.radius > 0)) continue;
      const c = bs.center ?? [0, 0, 0];
      spheres.push({ x: Number(c[0]) || 0, y: Number(c[1]) || 0, z: Number(c[2]) || 0, r: Number(bs.radius) });
    }
    if (spheres.length === 0) return { center: [0, 0, 0], radius: 0, count: 0 };
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (const s of spheres) {
      cx += s.x;
      cy += s.y;
      cz += s.z;
    }
    cx /= spheres.length;
    cy /= spheres.length;
    cz /= spheres.length;
    let radius = 0;
    for (const s of spheres) {
      radius = Math.max(radius, Math.hypot(s.x - cx, s.y - cy, s.z - cz) + s.r);
    }
    return { center: [cx, cy, cz], radius, count: spheres.length };
  }

  private isSceneReady(): boolean {
    const canvas3d: any = this.plugin?.canvas3d;
    const reprCount = canvas3d?.reprCount?.value;
    if (typeof reprCount === 'number' && reprCount <= 0) return false;
    return this.visibleSceneSphere().count > 0;
  }

  private handleSceneCommit(): void {
    const plugin = this.plugin;
    const canvas3d: any = plugin?.canvas3d;
    if (!plugin || !canvas3d) return;
    if (!this.isSceneReady()) {
      this.notifyLiveCameraListeners();
      return;
    }
    if (!this.sceneFramed) {
      // The first visible scene was just framed by Mol*'s automatic reset.
      // From now on the app owns camera changes: disable Mol*'s automatic
      // reset-on-scene-change (which otherwise undoes zoom/focus as later
      // geometry commits) and keep its scene-radius bookkeeping up to date.
      this.sceneFramed = true;
      try {
        canvas3d.setProps({ camera: { manualReset: true } });
      } catch {
        // ignore; camera still works, only auto-reset protection is lost
      }
    }
    const camera: any = canvas3d.camera;
    const sceneSphere = this.visibleSceneSphere();
    const factor = Number(canvas3d.props?.sceneRadiusFactor ?? 1);
    if (camera && sceneSphere.radius > 0) {
      const radiusMax = Math.max(sceneSphere.radius * factor, 0.01);
      if (Math.abs(camera.state.radiusMax - radiusMax) > 1e-3) {
        camera.setState({ radiusMax }, 0);
      }
    }
    this.syncClippingPlanes();
    if (!this.flushPendingCamera() && this.autoFramePending) {
      // A cleared project got its first visible scene: frame it through
      // Mol*'s camera manager. Mol*'s reset-on-scene-change is disabled after
      // the first scene (`manualReset`), so the app issues the reset explicitly.
      if (this.frameVisibleScene()) this.autoFramePending = false;
    }
    this.notifyLiveCameraListeners();
  }

  /**
   * Frames the current visible scene through Mol*'s native camera manager so
   * radius limits and transition state stay owned by Mol*.
   */
  private frameVisibleScene(): boolean {
    const plugin = this.plugin;
    const canvas3d: any = plugin?.canvas3d;
    const camera: any = canvas3d?.camera;
    if (!plugin || !canvas3d || !camera) return false;
    const sphere = this.visibleSceneSphere();
    if (sphere.count === 0 || !(sphere.radius > 0)) return false;
    try {
      const manager: any = plugin.managers.camera;
      if (typeof manager?.focusSphere === 'function') {
        manager.focusSphere(
          { center: sphere.center, radius: sphere.radius },
          { minRadius: 0, extraRadius: 0, durationMs: 0 },
        );
        return true;
      }
      const focus = camera.getFocus(sphere.center, sphere.radius);
      const factor = Number(canvas3d.props?.sceneRadiusFactor ?? 1);
      const radiusMax = Math.max(sphere.radius * factor, 0.01);
      camera.setState({ ...focus, radiusMax }, 0);
      return true;
    } catch (err) {
      this.reportError(`Failed to frame scene: ${errMessage(err)}`);
      return false;
    }
  }

  /**
   * Applies an explicit saved camera snapshot immediately (project restore).
   * Focus and blank-click resets no longer go through this path; they are
   * delegated to Mol*'s camera manager.
   */
  private applyCameraSnapshot(snapshot: unknown): boolean {
    const plugin = this.plugin;
    const canvas3d: any = plugin?.canvas3d;
    const camera: any = canvas3d?.camera;
    if (!plugin || !canvas3d || !camera || snapshot === undefined || snapshot === null) return false;
    try {
      camera.setState(snapshot as any, 0);
    } catch (err) {
      this.reportError(`Failed to apply camera: ${errMessage(err)}`);
      return false;
    }
    this.syncClippingPlanes();
    this.notifyLiveCameraListeners();
    return true;
  }

  private flushPendingCamera(): boolean {
    const pending = this.pendingCamera;
    if (!pending || !this.plugin?.canvas3d) return false;
    if (!this.isSceneReady()) return false;
    if (!this.applyCameraSnapshot(pending.snapshot)) return false;
    this.pendingCamera = undefined;
    this.autoFramePending = false;
    return true;
  }

  private queueCamera(snapshot: unknown): void {
    this.pendingCamera = { snapshot };
    this.flushPendingCamera();
  }

  private getProjectionFrame():
    | {
        cam: any;
        vp: { x: number; y: number; width: number; height: number };
        sx: number;
        sy: number;
        offsetX: number;
        offsetY: number;
        canvasHeight: number;
      }
    | undefined {
    const plugin = this.plugin;
    const container = this.container;
    const camera = plugin?.canvas3d?.camera;
    if (!plugin || !container || !camera) return undefined;
    const canvas = container.querySelector('canvas') as HTMLCanvasElement | null;
    if (!canvas) return undefined;
    const cam: any = camera;
    const vp = cam.viewport as { x: number; y: number; width: number; height: number };
    if (!vp || vp.width <= 0 || vp.height <= 0) return undefined;
    const canvasRect = canvas.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    return {
      cam,
      vp,
      sx: canvasRect.width / vp.width,
      sy: canvasRect.height / vp.height,
      offsetX: canvasRect.left - containerRect.left,
      offsetY: canvasRect.top - containerRect.top,
      canvasHeight: canvasRect.height,
    };
  }

  private projectPointWithFrame(
    frame: NonNullable<ReturnType<MolstarAdapter['getProjectionFrame']>>,
    x: number,
    y: number,
    z: number,
  ): { x: number; y: number; depth: number } | undefined {
    const out: any = [0, 0, 0, 0];
    try {
      frame.cam.project(out, [x, y, z]);
    } catch {
      return undefined;
    }
    if (!out || out[3] <= 0) return undefined;
    const cssX = frame.offsetX + (out[0] - frame.vp.x) * frame.sx;
    const cssY = frame.offsetY + frame.canvasHeight - (out[1] - frame.vp.y) * frame.sy;
    return { x: cssX, y: cssY, depth: out[2] };
  }

  private projectPoint(x: number, y: number, z: number): { x: number; y: number; depth: number } | undefined {
    const frame = this.getProjectionFrame();
    if (!frame) return undefined;
    return this.projectPointWithFrame(frame, x, y, z);
  }

  /**
   * Per-record screen projection cache + spatial grid for CPU picking.
   * Keyed weakly by record object so replaced/reloaded/deleted records never
   * retain stale cache entries. At most one camera projection is retained per
   * live record (replaced wholesale when `camKey` or `record.atoms` changes).
   */
  private pickCache = new WeakMap<object, PickProjectionCacheEntry>();
  /** Camera key seen by the previous CPU pick call; used to detect active camera motion. */
  private lastPickCamKey: string | null = null;

  private visibleKeySet(objectId: string): Set<string> | undefined {
    const proj = this.latestProjection;
    if (!proj) return undefined;
    const obj = proj.objects.find((o) => o.objectId === objectId);
    if (!obj) return undefined;
    const union = new Set<string>();
    for (const kind of REP_KINDS) {
      for (const key of obj.masks[kind] ?? []) union.add(stripDuplicateSuffix(key));
    }
    return union;
  }

  /**
   * Numeric camera + CSS viewport key for projection caching. Mol* Camera mutates
   * `projectionView` in place (same object reference across camera moves), so
   * reference equality is never sufficient. Returns undefined when numeric
   * matrices are unavailable, in which case callers use the uncached path.
   */
  private pickCameraKey(frame: NonNullable<ReturnType<MolstarAdapter['getProjectionFrame']>>): string | undefined {
    const read16 = (source: unknown): number[] | undefined => {
      if (!source || typeof source !== 'object') return undefined;
      const arr = source as ArrayLike<unknown>;
      if (typeof arr.length !== 'number' || arr.length < 16) return undefined;
      const out: number[] = [];
      for (let i = 0; i < 16; i++) {
        const v = arr[i];
        if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
        out.push(v === 0 ? 0 : v); // normalize -0
      }
      return out;
    };
    const pv = read16(frame.cam?.projectionView);
    let matrixValues: number[];
    if (pv) {
      matrixValues = pv;
    } else {
      const proj = read16(frame.cam?.projection);
      const view = read16(frame.cam?.view);
      if (!proj || !view) return undefined;
      matrixValues = [...proj, ...view];
    }
    const scalars = [
      frame.vp.x,
      frame.vp.y,
      frame.vp.width,
      frame.vp.height,
      frame.sx,
      frame.sy,
      frame.offsetX,
      frame.offsetY,
      frame.canvasHeight,
    ];
    for (const v of scalars) if (!Number.isFinite(v)) return undefined;
    return [...matrixValues, ...scalars.map((v) => (v === 0 ? 0 : v))].join(',');
  }

  private getPickProjectionEntry(
    record: AdapterRecord,
    frame: NonNullable<ReturnType<MolstarAdapter['getProjectionFrame']>>,
    camKey: string,
  ): PickProjectionCacheEntry {
    const cached = this.pickCache.get(record);
    if (cached && cached.atomsRef === record.atoms && cached.camKey === camKey) return cached;
    const atoms = record.atoms;
    const proj = new Array<{ x: number; y: number; depth: number } | null>(atoms.length);
    const cells = new Map<string, number[]>();
    for (let i = 0; i < atoms.length; i++) {
      const atom = atoms[i]!;
      const p = this.projectPointWithFrame(frame, atom.x, atom.y, atom.z);
      if (!p) {
        proj[i] = null;
        continue;
      }
      proj[i] = { x: p.x, y: p.y, depth: p.depth };
      const cx = Math.floor(p.x / PICK_CACHE_CELL);
      const cy = Math.floor(p.y / PICK_CACHE_CELL);
      const key = `${cx}:${cy}`;
      const bucket = cells.get(key);
      if (bucket) bucket.push(i);
      else cells.set(key, [i]);
    }
    const entry: PickProjectionCacheEntry = { atomsRef: atoms, camKey, proj, cells };
    this.pickCache.set(record, entry);
    return entry;
  }

  private pickInternal(
    cssX: number,
    cssY: number,
    maxDistance: number,
    predicate?: (atom: AtomRecord) => boolean,
  ): ViewerFoundAtom | undefined {
    const frame = this.getProjectionFrame();
    const camKey =
      frame && maxDistance >= 0 && Number.isFinite(maxDistance) && Number.isFinite(cssX) && Number.isFinite(cssY)
        ? this.pickCameraKey(frame)
        : undefined;
    // During continuous camera motion, rebuilding an all-atom screen grid every
    // frame is wasted work (especially for selective predicates like CA-only
    // magnet searches that would otherwise project only CA atoms). Serve those
    // moving frames from the uncached O(N) loop instead, and build/refresh the
    // cache once the camera holds still (or on cold start). Cached coordinates
    // are never served for a different camera key.
    const cameraMoving = camKey !== undefined && this.lastPickCamKey !== null && this.lastPickCamKey !== camKey;
    this.lastPickCamKey = camKey ?? null;
    let best: { hit: ViewerAtomHit; atom: AtomRecord; distance: number; depth: number } | undefined;

    if (!frame || !camKey || cameraMoving) {
      // Uncached path (no live projection frame, non-matrix camera mock, or
      // in-flight camera motion): keep
      // original per-atom projectPoint / projectPointWithFrame behavior verbatim.
      for (const record of this.records.values()) {
        if (this.objectVisible.get(record.objectId) === false) continue;
        const visible = this.visibleKeySet(record.objectId);
        // A visible object whose every representation mask is empty has no
        // atoms left to pick or snap to (e.g. after "hide everything").
        if (visible && visible.size === 0) continue;
        for (const atom of record.atoms) {
          if (predicate && !predicate(atom)) continue;
          if (visible && !visible.has(stripDuplicateSuffix(atom.key))) continue;
          const proj = frame
            ? this.projectPointWithFrame(frame, atom.x, atom.y, atom.z)
            : this.projectPoint(atom.x, atom.y, atom.z);
          if (!proj) continue;
          const dist = Math.hypot(proj.x - cssX, proj.y - cssY);
          if (dist > maxDistance) continue;
          if (
            !best ||
            dist < best.distance - 0.01 ||
            (Math.abs(dist - best.distance) <= 0.01 && proj.depth < best.depth)
          ) {
            best = {
              distance: dist,
              depth: proj.depth,
              atom,
              hit: {
                objectId: record.objectId,
                key: atom.key,
                cssX,
                cssY,
                atomX: proj.x,
                atomY: proj.y,
                depth: proj.depth,
              },
            };
          }
        }
      }
      if (!best) return undefined;
      return { hit: best.hit, atom: best.atom, distance: best.distance };
    }

    // Equivalence proof for the spatial grid: any atom with non-null projection p
    // and hypot(p.x - cssX, p.y - cssY) <= maxDistance satisfies
    // cssX - maxDistance <= p.x <= cssX + maxDistance (and similarly for y). By
    // monotonicity of Math.floor, its cell (floor(p.x/CELL), floor(p.y/CELL)) lies
    // inside [minCx, maxCx] x [minCy, maxCy], so it is collected. Null-projection
    // atoms are skipped by the original loop anyway. Sorting candidate indices
    // ascending restores exact record.atoms traversal order for tie-breaking.
    const minCx = Math.floor((cssX - maxDistance) / PICK_CACHE_CELL);
    const maxCx = Math.floor((cssX + maxDistance) / PICK_CACHE_CELL);
    const minCy = Math.floor((cssY - maxDistance) / PICK_CACHE_CELL);
    const maxCy = Math.floor((cssY + maxDistance) / PICK_CACHE_CELL);
    const cellSpan = (maxCx - minCx + 1) * (maxCy - minCy + 1);

    for (const record of this.records.values()) {
      if (this.objectVisible.get(record.objectId) === false) continue;
      const visible = this.visibleKeySet(record.objectId);
      if (visible && visible.size === 0) continue;
      const entry = this.getPickProjectionEntry(record, frame, camKey);
      let candidates: number[];
      if (!Number.isFinite(cellSpan) || cellSpan > entry.proj.length * 2) {
        // Degenerate / huge radius: scanning cached non-null projections in index
        // order avoids walking millions of empty grid cells.
        candidates = [];
        for (let i = 0; i < entry.proj.length; i++) if (entry.proj[i]) candidates.push(i);
      } else {
        candidates = [];
        for (let cy = minCy; cy <= maxCy; cy++) {
          for (let cx = minCx; cx <= maxCx; cx++) {
            const bucket = entry.cells.get(`${cx}:${cy}`);
            if (bucket) for (const idx of bucket) candidates.push(idx);
          }
        }
        candidates.sort((a, b) => a - b);
      }

      for (const i of candidates) {
        const atom = record.atoms[i]!;
        if (predicate && !predicate(atom)) continue;
        if (visible && !visible.has(stripDuplicateSuffix(atom.key))) continue;
        const proj = entry.proj[i];
        if (!proj) continue;
        const dist = Math.hypot(proj.x - cssX, proj.y - cssY);
        if (dist > maxDistance) continue;
        if (
          !best ||
          dist < best.distance - 0.01 ||
          (Math.abs(dist - best.distance) <= 0.01 && proj.depth < best.depth)
        ) {
          best = {
            distance: dist,
            depth: proj.depth,
            atom,
            hit: {
              objectId: record.objectId,
              key: atom.key,
              cssX,
              cssY,
              atomX: proj.x,
              atomY: proj.y,
              depth: proj.depth,
            },
          };
        }
      }
    }
    if (!best) return undefined;
    return { hit: best.hit, atom: best.atom, distance: best.distance };
  }

  pickAtomAt(cssX: number, cssY: number): ViewerAtomHit | undefined {
    return this.pickInternal(cssX, cssY, 14)?.hit;
  }

  findAtom(request: ViewerFindAtomRequest): ViewerFoundAtom | undefined {
    return this.pickInternal(request.cssX, request.cssY, request.maxDistance ?? 24, request.predicate);
  }

  projectAtom(objectId: string, key: string): { x: number; y: number } | undefined {
    const record = this.records.get(objectId);
    if (!record) return undefined;
    const pos = this.positionOfKey(record, key);
    if (!pos) return undefined;
    const proj = this.projectPoint(pos.x, pos.y, pos.z);
    return proj ? { x: proj.x, y: proj.y } : undefined;
  }

  private lociBoundingSphere(loci: Loci[]): { center: [number, number, number]; radius: number } | undefined {
    const spheres: any[] = [];
    for (const locus of loci) {
      const sphere = Loci.getBoundingSphere(locus);
      if (sphere) spheres.push(sphere);
    }
    if (spheres.length === 0) return undefined;
    if (spheres.length === 1) {
      const s = spheres[0];
      return { center: [s.center[0], s.center[1], s.center[2]], radius: s.radius };
    }
    const helper = new BoundaryHelper('14');
    helper.reset();
    for (const s of spheres) helper.includeSphere(s);
    helper.finishedIncludeStep();
    for (const s of spheres) helper.radiusSphere(s);
    const merged = helper.getSphere();
    return { center: [merged.center[0], merged.center[1], merged.center[2]], radius: merged.radius };
  }

  /**
   * Shifts the camera target to `center` through Mol*'s camera manager, keeping
   * the current distance, radius and clipping planes (the `center` command and
   * the PyMOL middle click both centre without zooming).
   */
  private centerCameraOn(center: [number, number, number]): boolean {
    const plugin = this.plugin;
    const snap = plugin?.canvas3d?.camera.getSnapshot() as any;
    if (!plugin || !snap) return false;
    const [tx, ty, tz] = center;
    const target = snap.target as number[];
    const position = snap.position as number[];
    const manager: any = plugin.managers.camera;
    manager.setSnapshot(
      {
        ...snap,
        target: [tx, ty, tz],
        position: [position[0] + (tx - target[0]), position[1] + (ty - target[1]), position[2] + (tz - target[2])],
      },
      0,
    );
    this.syncClippingPlanes();
    this.notifyLiveCameraListeners();
    return true;
  }

  focusSelection(selection: Map<string, Set<string>>, options?: ViewerFocusOptions): void {
    const plugin = this.plugin;
    if (!plugin) return;
    const loci: Loci[] = [];
    for (const [objId, keys] of selection) {
      const record = this.records.get(objId);
      if (!record || keys.size === 0) continue;
      const elementLoci = this.lociForStructure(record.structure, keys);
      if (elementLoci) loci.push(elementLoci as any);
    }
    if (loci.length === 0) return;
    const manager: any = plugin.managers.camera;
    const buffer = Math.max(0, options?.buffer ?? 0);
    try {
      if (options?.centerOnly) {
        const sphere = this.lociBoundingSphere(loci);
        if (sphere) this.centerCameraOn(sphere.center);
        return;
      }
      manager.focusLoci(loci.length === 1 ? loci[0] : loci, {
        minRadius: 0,
        extraRadius: buffer,
        durationMs: 0,
      });
      this.syncClippingPlanes();
      this.notifyLiveCameraListeners();
    } catch (err) {
      this.reportError(`Failed to focus selection: ${errMessage(err)}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Camera primitives for the PyMOL view commands (turn / move / orient)

  /** Screen frame of the live camera, or undefined when it is degenerate. */
  private currentCameraFrame(): { snap: any; frame: CameraFrame } | undefined {
    const camera: any = this.plugin?.canvas3d?.camera;
    if (!camera) return undefined;
    let snap: any;
    try {
      snap = camera.getSnapshot();
    } catch {
      return undefined;
    }
    if (!snap) return undefined;
    const target = snap.target as Vec3Like;
    const position = snap.position as Vec3Like;
    const up = (Array.isArray(snap.up) ? snap.up : [0, 1, 0]) as Vec3Like;
    const frame = cameraFrame(
      [position[0] - target[0], position[1] - target[1], position[2] - target[2]],
      [up[0], up[1], up[2]],
    );
    return frame ? { snap, frame } : undefined;
  }

  /**
   * PyMOL `turn`: rotates the camera around a screen axis, keeping the target
   * and the camera distance. Right-handed about the axis as it points to the
   * viewer (x = screen right, y = screen up, z = out of the screen), so
   * `turn z, 90` rolls the view a quarter turn counter-clockwise.
   */
  turnCamera(axis: 'x' | 'y' | 'z', degrees: number): void {
    if (!Number.isFinite(degrees) || degrees === 0) return;
    const current = this.currentCameraFrame();
    const camera: any = this.plugin?.canvas3d?.camera;
    if (!current || !camera) return;
    const { snap, frame } = current;
    const angle = (degrees * Math.PI) / 180;
    const k = axis === 'x' ? frame.right : axis === 'y' ? frame.up : frame.eye;
    const target = snap.target as Vec3Like;
    const position = snap.position as Vec3Like;
    const up = (Array.isArray(snap.up) ? snap.up : [0, 1, 0]) as Vec3Like;
    const offset = rotateAround(
      [position[0] - target[0], position[1] - target[1], position[2] - target[2]],
      k,
      angle,
    );
    const newUp = rotateAround([up[0], up[1], up[2]], k, angle);
    try {
      camera.setState(
        {
          position: [target[0] + offset[0], target[1] + offset[1], target[2] + offset[2]],
          target: [target[0], target[1], target[2]],
          up: newUp,
        },
        0,
      );
    } catch (err) {
      this.reportError(`Failed to turn camera: ${errMessage(err)}`);
    }
    this.syncClippingPlanes();
    this.notifyLiveCameraListeners();
  }

  /**
   * PyMOL `move`: translates the camera in its own frame (Å). +dx along screen
   * right, +dy along screen up, +dz along the view direction; the target moves
   * with the eye, so the view pans without changing the camera distance.
   */
  moveCamera(dx: number, dy: number, dz: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) return;
    if (dx === 0 && dy === 0 && dz === 0) return;
    const current = this.currentCameraFrame();
    const camera: any = this.plugin?.canvas3d?.camera;
    if (!current || !camera) return;
    const { snap, frame } = current;
    const target = snap.target as Vec3Like;
    const position = snap.position as Vec3Like;
    // The view direction points from the eye to the target: -eye.
    const shift: Vec3Like = [
      frame.right[0] * dx + frame.up[0] * dy - frame.eye[0] * dz,
      frame.right[1] * dx + frame.up[1] * dy - frame.eye[1] * dz,
      frame.right[2] * dx + frame.up[2] * dy - frame.eye[2] * dz,
    ];
    try {
      camera.setState(
        {
          position: [position[0] + shift[0], position[1] + shift[1], position[2] + shift[2]],
          target: [target[0] + shift[0], target[1] + shift[1], target[2] + shift[2]],
        },
        0,
      );
    } catch (err) {
      this.reportError(`Failed to move camera: ${errMessage(err)}`);
    }
    this.syncClippingPlanes();
    this.notifyLiveCameraListeners();
  }

  /**
   * PyMOL `orient`: aligns the selection's principal axes with the screen axes
   * and frames it. The rotation comes from Mol*'s own PCA helper (largest
   * spread on screen x, smallest along the view), so the result is a canonical,
   * deterministic orientation; only the camera changes.
   */
  orientSelection(selection: Map<string, Set<string>>): void {
    const camera: any = this.plugin?.canvas3d?.camera;
    if (!camera) return;
    const coords: number[] = [];
    for (const [objId, keys] of selection) {
      const record = this.records.get(objId);
      if (!record) continue;
      for (const key of keys) {
        const pos = record.posByKey.get(key);
        if (pos) coords.push(pos.x, pos.y, pos.z);
      }
    }
    if (coords.length === 0) return;
    try {
      const { rotation, origin } = layingTransform(coords);
      const snap = camera.getSnapshot() as any;
      if (!snap) return;
      const rotated = changeCameraRotation(snap, rotation) as any;
      const origin3: Vec3Like = [origin[0], origin[1], origin[2]];
      const rotatedTarget = rotated.target as Vec3Like;
      const rotatedPosition = rotated.position as Vec3Like;
      const up = rotated.up as Vec3Like;
      const dir = normalize3([
        rotatedTarget[0] - rotatedPosition[0],
        rotatedTarget[1] - rotatedPosition[1],
        rotatedTarget[2] - rotatedPosition[2],
      ]);
      if (!dir) return;
      let radius = 0;
      for (let i = 0; i < coords.length; i += 3) {
        const d = Math.hypot(
          coords[i]! - origin3[0],
          coords[i + 1]! - origin3[1],
          coords[i + 2]! - origin3[2],
        );
        if (d > radius) radius = d;
      }
      const r = Math.max(radius, 0.01);
      const distance =
        typeof camera.getTargetDistance === 'function'
          ? Number(camera.getTargetDistance(r))
          : Math.hypot(
              rotatedPosition[0] - rotatedTarget[0],
              rotatedPosition[1] - rotatedTarget[1],
              rotatedPosition[2] - rotatedTarget[2],
            );
      if (!Number.isFinite(distance) || !(distance > 0)) return;
      // The transition clamps `radius` to `radiusMax`, so it has to grow too.
      const radiusMax = Math.max(Number(snap.radiusMax) || 0, r);
      camera.setState(
        {
          position: [origin3[0] - dir[0] * distance, origin3[1] - dir[1] * distance, origin3[2] - dir[2] * distance],
          target: origin3,
          up: [up[0], up[1], up[2]],
          radius: r,
          radiusMax,
        },
        0,
      );
    } catch (err) {
      this.reportError(`Failed to orient selection: ${errMessage(err)}`);
    }
    this.syncClippingPlanes();
    this.notifyLiveCameraListeners();
  }

  resetCamera(): void {
    const plugin = this.plugin;
    if (!plugin) return;
    try {
      plugin.managers.camera.reset(undefined, 0);
      this.syncClippingPlanes();
      this.notifyLiveCameraListeners();
    } catch (err) {
      this.reportError(`Failed to reset camera: ${errMessage(err)}`);
    }
  }

  getCameraSnapshot(): unknown {
    const camera: any = this.plugin?.canvas3d?.camera;
    if (!camera) return null;
    try {
      return camera.getSnapshot();
    } catch {
      return null;
    }
  }

  setCameraSnapshot(snapshot: unknown): void {
    if (!this.plugin || !snapshot) return;
    this.queueCamera(snapshot);
  }

  /** Live camera snapshot plus derived Mol* near/far plane distances for Side View. */
  getLiveCameraState(): Record<string, unknown> | null {
    const camera: any = this.plugin?.canvas3d?.camera;
    if (!camera) return null;
    try {
      const snap = camera.getSnapshot();
      const sphere = this.visibleSceneSphere();
      const vw = Number(camera.viewport?.width);
      const vh = Number(camera.viewport?.height);
      const near = Number(camera.near);
      const far = Number(camera.far);
      return {
        ...snap,
        position: Array.from(snap.position as ArrayLike<number>),
        target: Array.from(snap.target as ArrayLike<number>),
        up: Array.from(snap.up as ArrayLike<number>),
        ...(Number.isFinite(near) ? { near } : {}),
        ...(Number.isFinite(far) ? { far } : {}),
        nearClipActive: clippingNearActive(this.clipping),
        farClipActive: clippingFarActive(this.clipping),
        nearOffset: this.clipping.near,
        farOffset: this.clipping.far,
        viewportAspect: vw > 0 && vh > 0 ? vw / vh : 1,
        ...(sphere.count > 0 ? { sceneCenter: [...sphere.center], sceneRadius: sphere.radius } : {}),
      };
    } catch {
      return null;
    }
  }

  /** Immediate camera patch (durationMs = 0) that does not queue framing or touch undo history. */
  setLiveCameraState(patch: Record<string, unknown>): void {
    const camera: any = this.plugin?.canvas3d?.camera;
    if (!camera || !patch) return;
    const keys = [
      'mode', 'fov', 'position', 'up', 'target', 'radius', 'radiusMax',
      'fog', 'clipFar', 'minNear', 'minFar',
    ];
    const clean: Record<string, unknown> = {};
    for (const key of keys) {
      if (patch[key] !== undefined) clean[key] = patch[key];
    }
    if (Object.keys(clean).length === 0) return;
    try {
      camera.setState(clean, 0);
      this.syncClippingPlanes();
      this.notifyLiveCameraListeners();
    } catch (err) {
      this.reportError(`Failed to update live camera: ${errMessage(err)}`);
    }
  }

  subscribeLiveCamera(cb: () => void): () => void {
    this.liveCameraListeners.add(cb);
    return () => {
      this.liveCameraListeners.delete(cb);
    };
  }

  private notifyLiveCameraListeners(): void {
    for (const cb of [...this.liveCameraListeners]) {
      try {
        cb();
      } catch {
        // ignore listener errors so one bad subscriber cannot break camera sync
      }
    }
  }

  async capturePng(options?: ViewerCaptureOptions): Promise<void> {
    const plugin = this.requirePlugin();
    const helper = plugin.helpers.viewportScreenshot;
    if (!helper) {
      throw new Error('Screenshot is not available: the Mol* viewport screenshot helper is missing.');
    }
    const dataUri = await this.captureImageDataUri(helper, options);
    const filename = options?.filename?.trim() || 'molstudio.png';
    const a = document.createElement('a');
    a.href = dataUri;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  /**
   * Render the viewport screenshot with the requested scale/background.
   * Mol*'s screenshot helper reads the current scene background and a
   * resolution setting, so both are temporarily overridden and restored in
   * `finally` before the PNG download is triggered.
   */
  private async captureImageDataUri(
    helper: ViewportScreenshotHelper,
    options?: ViewerCaptureOptions,
  ): Promise<string> {
    const scale = options?.scale;
    const useScale = typeof scale === 'number' && Number.isFinite(scale) && scale > 0 && scale !== 1;
    const hasExplicitDim =
      (typeof options?.width === 'number' && Number.isFinite(options.width) && options.width > 0) ||
      (typeof options?.height === 'number' && Number.isFinite(options.height) && options.height > 0);
    const pixelSize =
      hasExplicitDim || useScale
        ? (() => {
            const base = helper.getSizeAndViewport();
            return computePngPixelDimensions(
              base.width,
              base.height,
              options?.width,
              options?.height,
              scale,
            );
          })()
        : null;
    const useCustomRes = pixelSize !== null;
    const background =
      options?.background === undefined ? undefined : normalizeBackgroundSetting(options.background);
    if (!useCustomRes && background === undefined) {
      return embedDataUriDpi(await helper.getImageDataUri(), options?.dpi);
    }

    const previousValues = helper.behaviors.values.value;
    if (useCustomRes) {
      helper.behaviors.values.next({
        ...previousValues,
        resolution: {
          name: 'custom',
          params: {
            width: pixelSize.width,
            height: pixelSize.height,
          },
        },
      });
    }
    const previousBackground = this.background;
    if (background !== undefined) {
      this.background = background;
      this.appliedViewKey = null;
      this.applyViewSettings();
    }
    try {
      const uri = await helper.getImageDataUri();
      return embedDataUriDpi(uri, options?.dpi);
    } finally {
      if (background !== undefined) {
        this.background = previousBackground;
        this.appliedViewKey = null;
        this.applyViewSettings();
      }
      if (useCustomRes) helper.behaviors.values.next(previousValues);
    }
  }

  // ---------------------------------------------------------------------------
  // Native non-covalent interactions (Mol* computed providers)

  /**
   * Runs Mol*'s NCI providers for one object. Overridable so the aggregation in
   * `computeInteractions` can be exercised without a live Mol* structure.
   */
  protected async runInteractionProviders(
    record: AdapterRecord,
    providers: Record<string, { name: 'on' | 'off'; params: Record<string, unknown> }>,
    targetUnitIds?: ReadonlySet<number>,
  ): Promise<any> {
    const plugin = this.requirePlugin();
    return plugin.runTask(
      Task.create('molstudio-interactions', async (runtime) => {
        const ctx = { runtime, assetManager: plugin.managers.asset, errorContext: plugin.errorContext } as any;
        if (targetUnitIds && targetUnitIds.size > 0) {
          const targeted = await computeTargetedInteractions(
            ctx,
            record.structure,
            { providers } as any,
            targetUnitIds,
          );
          if (targeted) return targeted;
        }
        return computeInteractions(ctx, record.structure, { providers } as any);
      }),
    );
  }

  /**
   * Ligand–environment contacts from Mol*'s native NCI stack (hydrogen bonds,
   * ionic, hydrophobic, metal coordination, halogen bonds, cation-pi,
   * pi-stacking). Delegates feature extraction, partial-selection attribution,
   * closest representative pair selection, and per-object de-duplication to
   * `collectObjectInteractions` in `molstarCore.ts`.
   */
  async computeInteractions(
    ligand: Map<string, Set<string>>,
    cutoff: number,
  ): Promise<ViewerNativeInteraction[]> {
    const out: ViewerNativeInteraction[] = [];
    const providers = buildInteractionProviders(cutoff);
    for (const [objId, ligandKeys] of ligand) {
      const record = this.records.get(objId);
      if (!record || ligandKeys.size === 0) continue;
      const targetUnitIds = targetUnitIdsForKeys(record.atomsByUnit, ligandKeys);
      const interactions = await this.runInteractionProviders(record, providers, targetUnitIds);
      out.push(
        ...collectObjectInteractions(
          objId,
          record.structure.units,
          record.atomsByUnit,
          record.posByKey,
          interactions as RawInteractionsGraph,
          ligandKeys,
        ),
      );
    }
    out.sort((a, b) => {
      if (a.distance !== b.distance) return a.distance - b.distance;
      if (a.category !== b.category) return a.category.localeCompare(b.category);
      if (a.ligandObjectId !== b.ligandObjectId) return a.ligandObjectId.localeCompare(b.ligandObjectId);
      if (a.ligandKey !== b.ligandKey) return a.ligandKey.localeCompare(b.ligandKey);
      if (a.partnerObjectId !== b.partnerObjectId) return a.partnerObjectId.localeCompare(b.partnerObjectId);
      return a.partnerKey.localeCompare(b.partnerKey);
    });
    return out;
  }

  /**
   * Per-provider distance thresholds Mol* will apply for `cutoff`, read from the
   * same table the computation uses, so results can record what was actually
   * applied instead of restating it.
   */
  describeInteractionThresholds(
    cutoff: number,
  ): { provider: string; enabled: boolean; distanceMax: number | null }[] {
    return describeMolstarInteractionThresholds(cutoff);
  }

  /**
   * Per-atom chemical valence hints (`implicitH`, `charge`, `idealGeometry`)
   * computed by Mol*'s `ValenceModelProvider` for one loaded object.
   */
  async computeValenceHints(objectId: string): Promise<Map<string, AtomValenceHint> | null> {
    const record = this.records.get(objectId);
    if (!record || !record.unitRanges) return null;
    const plugin = this.plugin;
    const table = { atoms: record.atoms, byKey: new Map(), chains: [], residueCount: 0, bonds: [] };
    if (plugin) {
      return plugin.runTask(
        Task.create('molstudio-valence-model', (runtime) =>
          computeStructureValenceHints(record.structure, record.unitRanges!, table, runtime),
        ),
      );
    }
    return computeStructureValenceHints(record.structure, record.unitRanges, table);
  }

  // ---------------------------------------------------------------------------
  // Local X-ray (sidechain sticks around hovered measurement atom)

  setXRay(selection: Map<string, Set<string>> | null): void {
    this.xraySelection = selection;
    const parts: string[] = [];
    if (selection) {
      for (const [objId, keys] of [...selection.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        if (!keys.size) continue;
        parts.push(`${objId}:${[...keys].sort().join(',')}`);
      }
    }
    const signature = parts.join(';');
    if (signature === this.xraySignature) return;
    this.xraySignature = signature;
    const generation = ++this.xrayGeneration;
    const previous = this.xrayRefs;
    this.xrayRefs = [];
    const plugin = this.plugin;
    const task = async () => {
      if (previous.length > 0) await this.deleteRefs(previous, plugin);
      if (
        !selection ||
        parts.length === 0 ||
        !plugin ||
        this.plugin !== plugin ||
        this.xrayGeneration !== generation
      ) {
        return;
      }
      const newRefs: string[] = [];
      try {
        for (const [objId, keys] of selection) {
          if (this.plugin !== plugin || this.xrayGeneration !== generation) break;
          const record = this.records.get(objId);
          if (!record || keys.size === 0) continue;
          const bundle = this.bundleForStructure(record.structure, keys);
          if (!bundle) continue;
          // Unique refs per request: a newer hover request must not collide
          // with (and delete) the cells of a still-building previous request.
          const compRef = `ms/xray/${objId}/${generation}/comp`;
          const repRef = `ms/xray/${objId}/${generation}/rep`;
          const repParams = createPureStickRepresentationParams(plugin, this.stickRadius);
          const b = plugin.state.data.build();
          b.to(record.rootRef).apply(
            StateTransforms.Model.StructureComponent as any,
            {
              type: { name: 'bundle', params: bundle },
              nullIfEmpty: undefined,
              label: 'X-ray peek',
            } as any,
            { ref: compRef },
          );
          b.to(compRef).apply(
            StateTransforms.Representation.StructureRepresentation3D as any,
            repParams as any,
            { ref: repRef },
          );
          await b.commit();
          newRefs.push(repRef, compRef);
        }
        if (newRefs.length > 0) {
          if (this.plugin === plugin && this.xraySignature === signature && this.xrayGeneration === generation) {
            this.xrayRefs = newRefs;
          } else {
            // A newer request superseded this one while building.
            await this.deleteRefs(newRefs, plugin);
          }
        }
      } catch (err) {
        if (newRefs.length > 0) await this.deleteRefs(newRefs, plugin);
        throw err;
      }
    };
    this.xrayQueue = this.xrayQueue.then(task).catch((err) => {
      this.reportError(`Failed to render measurement preview: ${errMessage(err)}`);
    });
  }

  private async clearXRay(): Promise<void> {
    this.xraySelection = null;
    this.xraySignature = '';
    this.xrayGeneration++;
    const refs = this.xrayRefs;
    this.xrayRefs = [];
    const plugin = this.plugin;
    const task = async () => {
      if (refs.length > 0) await this.deleteRefs(refs, plugin);
    };
    this.xrayQueue = this.xrayQueue.then(task).catch((err) => {
      this.reportError(`Failed to update 3D scene: ${errMessage(err)}`);
    });
    await this.xrayQueue;
  }

  // ---------------------------------------------------------------------------
  // Native focus interaction labels
  //
  // Mol*'s own `Representation.FocusLoci` behavior draws the focused residue,
  // its surroundings and the non-covalent interactions between them, but its
  // dashed cylinders carry no distance labels. These labels mirror exactly the
  // contacts that representation draws: one text shape per contact, at the
  // midpoint of its closest atom pair, in that contact's interaction-type color.

  /** Follows Mol*'s focus entry; the labels exist only while a focus does. */
  private subscribeFocusLabels(): void {
    const focus: any = (this.plugin as any)?.managers?.structure?.focus;
    const current = focus?.behaviors?.current;
    if (!current || typeof current.subscribe !== 'function') return;
    this.interactionSubs.push(current.subscribe((entry: any) => this.handleFocusEntry(entry)));
  }

  /** Maps a picked focus entry back to the domain atom keys it covers. */
  private keysFromLoci(loci: any): { objectId: string; keys: Set<string> } | undefined {
    if (!loci || loci.kind !== 'element-loci' || !Array.isArray(loci.elements)) return undefined;
    let objectId: string | undefined;
    const keys = new Set<string>();
    for (const element of loci.elements) {
      const unit = element?.unit as Unit | undefined;
      const indices = element?.indices;
      if (!unit || !indices) continue;
      let record: AdapterRecord | undefined;
      let unitKeys: string[] | undefined;
      for (const candidate of this.records.values()) {
        const candidateKeys = candidate.atomsByUnit.get(unit);
        if (candidateKeys) {
          record = candidate;
          unitKeys = candidateKeys;
          break;
        }
      }
      // Representations such as partial-unit sticks clone units with new ids;
      // resolve those via the shared model and the model element index.
      let byElement = false;
      if (!record && Unit.isAtomic(unit) && unit.model) {
        for (const candidate of this.records.values()) {
          if (candidate.model && candidate.model === unit.model) {
            record = candidate;
            byElement = true;
            break;
          }
        }
      }
      if (!record || (!unitKeys && !byElement)) continue;
      if (this.objectVisible.get(record.objectId) === false) continue;
      // One focus entry labels one object; ignore loci that straddle objects.
      if (objectId && objectId !== record.objectId) continue;
      const count = OrderedSet.size(indices as any);
      for (let i = 0; i < count; i++) {
        const atomIndex = Number(OrderedSet.getAt(indices as any, i));
        const key = byElement
          ? record.keyByElement.get((unit as Unit.Atomic).elements[atomIndex])
          : unitKeys![atomIndex];
        if (!key) continue;
        objectId = record.objectId;
        keys.add(key);
      }
    }
    if (!objectId || keys.size === 0) return undefined;
    return { objectId, keys };
  }

  /**
   * A new (or cleared) focus entry: drop the previous labels and rebuild them
   * for the new focus. The NCI computation is slow, so it runs outside the
   * serial mutation queue while a generation counter drops superseded results.
   */
  private handleFocusEntry(entry: { loci?: unknown } | undefined): void {
    const plugin = this.plugin;
    if (!plugin) return;
    this.lastFocusEntry = entry;
    // Mol* rebuilds the focus cells on its own state update; the queued sync
    // also runs after that update (see subscribeFocusColors).
    void this.scheduleFocusOverpaint();
    const target = entry ? this.keysFromLoci(entry.loci) : undefined;
    this.lastFocusObjectId = target?.objectId;
    this.focusLabelsSuppressed = this.overlayLabelsObject(target?.objectId);
    if (this.focusLabelsSuppressed) {
      // Our own interactions overlay already labels this object: drawing the
      // focus labels too would stack two numbers on the same contact.
      this.clearFocusInteractionLabels();
      return;
    }
    const signature = target ? JSON.stringify([target.objectId, [...target.keys].sort()]) : '';
    if (signature && signature === this.focusLabelSignature) return;
    const generation = ++this.focusLabelGeneration;
    const previous = this.focusLabelRefs;
    this.focusLabelRefs = [];
    this.focusLabelSignature = signature;
    this.focusLabelObjectId = target?.objectId;
    const computed = target
      ? this.computeFocusContacts(plugin, target).catch((err) => {
          this.reportError(`Failed to label focus interactions: ${errMessage(err)}`);
          return [] as FocusContact[];
        })
      : Promise.resolve([] as FocusContact[]);
    const task = async () => {
      if (previous.length > 0) await this.deleteRefs(previous, plugin);
      // Nothing is drawn until the new labels commit: never leave a stale legend.
      clearInteractionTypes('focus');
      if (!target || this.plugin !== plugin || this.focusLabelGeneration !== generation) return;
      const contacts = await computed;
      if (this.plugin !== plugin || this.focusLabelGeneration !== generation) return;
      const { entries, types } = this.focusLabelEntries(target, contacts);
      if (entries.length === 0) return;
      const refs = await this.applyFocusLabels(plugin, target.objectId, entries);
      if (this.plugin !== plugin || this.focusLabelGeneration !== generation) {
        // A newer focus superseded this one while the shape was committing.
        if (refs.length > 0) await this.deleteRefs(refs, plugin);
        return;
      }
      this.focusLabelRefs = refs;
      if (refs.length > 0) setInteractionTypes('focus', types);
    };
    this.focusLabelQueue = this.focusLabelQueue.then(task).catch((err) => {
      this.reportError(`Failed to render focus interaction labels: ${errMessage(err)}`);
    });
  }

  /** Drops every focus label and its published types (focus cleared / object gone). */
  private clearFocusInteractionLabels(): void {
    const plugin = this.plugin;
    const previous = this.focusLabelRefs;
    this.dropFocusInteractionLabels();
    if (previous.length === 0) return;
    const task = async () => {
      await this.deleteRefs(previous, plugin);
    };
    this.focusLabelQueue = this.focusLabelQueue.then(task).catch((err) => {
      this.reportError(`Failed to clear focus interaction labels: ${errMessage(err)}`);
    });
  }

  /**
   * Forgets the focus labels without touching the state tree: used when their
   * parent cell is going away anyway (object removed) or the plugin is being
   * disposed, so a late delete can never race another commit or a dead plugin.
   */
  private dropFocusInteractionLabels(): void {
    this.focusLabelRefs = [];
    this.focusLabelSignature = '';
    this.focusLabelObjectId = undefined;
    this.focusLabelGeneration++;
    clearInteractionTypes('focus');
  }

  private readonly focusInteractionsCache = new WeakMap<
    object,
    { propsKey: string; graph: RawInteractionsGraph }
  >();

  /**
   * Contacts the native focus representation draws for `target`: every contact
   * with at least one atom in the focused selection, in either direction.
   */
  private async computeFocusContacts(
    plugin: PluginUIContext,
    target: { objectId: string; keys: Set<string> },
  ): Promise<FocusContact[]> {
    const record = this.records.get(target.objectId);
    if (!record || target.keys.size === 0) return [];
    const props = focusInteractionProps(record.structure);
    let propsKey = '';
    try {
      propsKey = JSON.stringify(props);
    } catch {
      propsKey = String(Date.now());
    }
    const cached = this.focusInteractionsCache.get(record.structure);
    let interactions: RawInteractionsGraph;
    if (cached && cached.propsKey === propsKey) {
      interactions = cached.graph;
    } else {
      interactions = (await plugin.runTask(
        Task.create('molstudio-focus-interactions', (runtime) =>
          computeInteractions(
            { runtime, assetManager: plugin.managers.asset, errorContext: plugin.errorContext } as any,
            record.structure,
            props,
          ),
        ),
      )) as RawInteractionsGraph;
      this.focusInteractionsCache.set(record.structure, { propsKey, graph: interactions });
    }
    const units: Unit[] = (record.structure as any)?.units ?? [];
    return collectFocusInteractions(
      units,
      record.atomsByUnit,
      record.posByKey,
      interactions,
      target.keys,
    );
  }

  /** True while a visible interactions overlay already labels `objectId`. */
  private overlayLabelsObject(objectId: string | undefined): boolean {
    if (!objectId) return false;
    for (const overlay of this.latestProjection?.overlays ?? []) {
      if (overlay.kind !== 'interactions' || !overlay.visible || !overlay.showLabels) continue;
      if (overlay.segments.some((seg) => seg.from.objectId === objectId || seg.to.objectId === objectId)) {
        return true;
      }
    }
    return false;
  }

  /** Keeps the focus labels in step with overlays that appear or disappear. */
  private syncFocusLabelSuppression(): void {
    const suppressed = this.overlayLabelsObject(this.lastFocusObjectId);
    if (suppressed === this.focusLabelsSuppressed) return;
    this.focusLabelsSuppressed = suppressed;
    if (suppressed) {
      this.clearFocusInteractionLabels();
      return;
    }
    if (this.lastFocusEntry) {
      this.focusLabelSignature = '';
      this.handleFocusEntry(this.lastFocusEntry);
    }
  }

  /** Atom pairs our own interactions overlay already labels (never draw twice). */
  private overlayLabelPairs(objectId: string): Set<string> {
    const pairs = new Set<string>();
    for (const overlay of this.latestProjection?.overlays ?? []) {
      if (overlay.kind !== 'interactions' || !overlay.visible || !overlay.showLabels) continue;
      for (const seg of overlay.segments) {
        if (!seg.text || seg.from.objectId !== objectId || seg.to.objectId !== objectId) continue;
        const [first, second] =
          seg.from.key < seg.to.key ? [seg.from.key, seg.to.key] : [seg.to.key, seg.from.key];
        pairs.add(`${first}|${second}`);
      }
    }
    return pairs;
  }

  /** Label text per drawn contact: Å to two decimals at the contact midpoint. */
  private focusLabelEntries(
    target: { objectId: string; keys: Set<string> },
    contacts: FocusContact[],
  ): { entries: AnnotationText[]; types: string[] } {
    const entries: AnnotationText[] = [];
    const types: string[] = [];
    const record = this.records.get(target.objectId);
    if (!record) return { entries, types };
    const covered = this.overlayLabelPairs(target.objectId);
    for (const contact of contacts) {
      const a = record.posByKey.get(contact.aKey);
      const b = record.posByKey.get(contact.bKey);
      if (!a || !b) continue;
      const [first, second] =
        contact.aKey < contact.bKey ? [contact.aKey, contact.bKey] : [contact.bKey, contact.aKey];
      if (covered.has(`${first}|${second}`)) continue;
      entries.push({
        text: contact.distance.toFixed(2),
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2,
        z: (a.z + b.z) / 2,
        color: interactionColor(contact.category),
      });
      if (!types.includes(contact.category)) types.push(contact.category);
    }
    return { entries, types };
  }

  private async applyFocusLabels(
    plugin: PluginUIContext,
    objectId: string,
    entries: AnnotationText[],
  ): Promise<string[]> {
    // Strictly the focused object's own cell: the labels belong to its atoms,
    // so they must never fall back to another structure.
    const record = this.records.get(objectId);
    if (!record) return [];
    const shape = buildTextShape(entries, 0.8);
    if (!shape) return [];
    const b = plugin.state.data.build();
    const refs = applyAnnotationShape(b, record.rootRef, 'ms/anno/focus/text', shape, {
      sizeFactor: 0.8,
      borderWidth: 0.3,
      borderColor: Color(0xffffff),
      background: false,
    });
    try {
      await b.commit();
    } catch (err) {
      await this.deleteRefs(refs, plugin);
      this.reportError(`Failed to render focus interaction labels: ${errMessage(err)}`);
      return [];
    }
    return refs;
  }

  // ---------------------------------------------------------------------------
  // Domain colours for Mol*'s native focus representation
  //
  // The focus representation is built by Mol*'s `StructureFocusRepresentation`
  // behavior, so MolStudio cannot colour it through its own representation
  // cells. Instead an overpaint layer hangs under each atom-drawing focus cell
  // and mirrors `colorLayers()` (atom colour → `sticks_color` → object colour),
  // so a colour change is visible on the focused residue even when the user
  // never showed sticks of their own.

  /**
   * Mol* creates and updates the focus cells inside its own state update, which
   * is not awaited by the focus subscription. Re-syncing after every state
   * update is what keeps the layers alive across focus changes; an unchanged
   * sync commits nothing, so the event never feeds itself.
   */
  private subscribeFocusColors(): void {
    const changed: any = (this.plugin as any)?.state?.data?.events?.changed;
    if (!changed || typeof changed.subscribe !== 'function') return;
    this.focusColorStateSub = changed.subscribe(() => {
      void this.scheduleFocusOverpaint();
    });
  }

  /** Queues one sync; repeated triggers while a sync is pending coalesce. */
  private scheduleFocusOverpaint(): Promise<void> {
    this.focusColorDirty = true;
    if (!this.focusColorScheduled) {
      this.focusColorScheduled = true;
      this.focusColorQueue = this.focusColorQueue
        .then(async () => {
          this.focusColorScheduled = false;
          if (!this.focusColorDirty) return;
          this.focusColorDirty = false;
          await this.syncFocusOverpaint();
        })
        .catch((err) => {
          this.focusColorScheduled = false;
          this.reportError(`Failed to color the focus representation: ${errMessage(err)}`);
        });
    }
    return this.focusColorQueue;
  }

  private focusColorTokenFor(structure: Structure): number {
    let token = this.focusColorStructureToken.get(structure);
    if (token === undefined) {
      token = ++this.focusColorTokenSeq;
      this.focusColorStructureToken.set(structure, token);
    }
    return token;
  }

  /** Forgets the layers of a structure cell that is about to disappear. */
  private forgetFocusColors(rootRef: string): void {
    const plugin = this.plugin;
    if (!plugin) return;
    try {
      const refs = StateSelection.findUniqueTagsInSubtree(
        plugin.state.data.tree,
        rootRef,
        FOCUS_REPR_TAG_SET,
      ) as Record<string, string | undefined>;
      for (const tag of FOCUS_REPR_TAGS) {
        const ref = refs[tag];
        if (ref) this.focusColorApplied.delete(ref);
      }
    } catch {
      // the cells go away with their parent anyway
    }
  }

  /**
   * Creates, updates or drops the overpaint layer under every native focus
   * representation of every loaded object. Unrestricted on purpose: the focus
   * representation also draws atoms no MolStudio representation mask covers.
   */
  private async syncFocusOverpaint(): Promise<void> {
    const plugin = this.plugin;
    if (!plugin) return;
    const state: any = plugin.state.data;
    const tree = state.tree;
    if (!tree) return;
    const byId = new Map((this.latestProjection?.objects ?? []).map((o) => [o.objectId, o]));
    const b = state.build();
    let changed = false;
    const live = new Set<string>();
    for (const record of this.records.values()) {
      let refs: Record<string, string | undefined>;
      try {
        refs = StateSelection.findUniqueTagsInSubtree(tree, record.rootRef, FOCUS_REPR_TAG_SET) as Record<
          string,
          string | undefined
        >;
      } catch {
        continue;
      }
      const reprRefs = FOCUS_REPR_TAGS.map((tag) => refs[tag]).filter((ref): ref is string => !!ref);
      if (reprRefs.length === 0) continue;
      const obj = byId.get(record.objectId);
      // The signature is derived from the domain colours only, so an unchanged
      // projection never rebuilds a layer (and never re-triggers the state event).
      const signature = obj
        ? JSON.stringify([this.focusColorTokenFor(record.structure), this.colorSignature(obj, 'sticks')])
        : '';
      let layers: { bundle: StructureElement.Bundle; color: Color; clear: boolean }[] | undefined;
      for (const reprRef of reprRefs) {
        live.add(reprRef);
        let existing: string | undefined;
        try {
          existing = StateSelection.findTagInSubtree(tree, reprRef, FOCUS_OVERPAINT_TAG);
        } catch {
          existing = undefined;
        }
        if (existing && this.focusColorApplied.get(reprRef) === signature) continue;
        layers =
          layers ??
          (obj
            ? this.colorLayers(
                record.structure,
                obj.colors,
                null,
                'sticks',
                obj.repColors?.get('sticks'),
                this.objectColorLayer(obj, record),
              )
            : []);
        if (layers.length === 0) {
          if (existing) {
            b.delete(existing);
            changed = true;
          }
          this.focusColorApplied.delete(reprRef);
          continue;
        }
        if (existing) {
          b.to(existing).update({ layers } as any);
        } else {
          b.to(reprRef).apply(
            StateTransforms.Representation.OverpaintStructureRepresentation3DFromBundle as any,
            { layers } as any,
            { tags: FOCUS_OVERPAINT_TAG } as any,
          );
        }
        this.focusColorApplied.set(reprRef, signature);
        changed = true;
      }
    }
    for (const ref of [...this.focusColorApplied.keys()]) {
      if (!live.has(ref)) this.focusColorApplied.delete(ref);
    }
    if (!changed) return;
    try {
      await b.commit();
    } catch (err) {
      this.reportError(`Failed to color the focus representation: ${errMessage(err)}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Native annotations (labels, measurement/interaction lines, pocket markers)
  //
  // Everything is a real Mol* shape attached under the structure cell, so it
  // is rigidly fixed to the atoms — camera moves never drag or lag it.

  private annotationParentRef(objectId: string | undefined): string | null {
    if (objectId) {
      const record = this.records.get(objectId);
      if (record) return record.rootRef;
    }
    // Fall back to the first loaded structure so orphan overlays still render.
    const first = this.records.values().next().value;
    return first ? first.rootRef : null;
  }

  private async syncAnnotations(projection: ViewerProjection): Promise<void> {
    const plugin = this.plugin;
    if (!plugin) return;

    interface Spec {
      parentRef: string;
      signature: string;
      nonPickable?: boolean;
      shapes: {
        suffix: string;
        shape:
          | NonNullable<ReturnType<typeof buildTextShape>>
          | NonNullable<ReturnType<typeof buildMarkersShape>>
          | NonNullable<ReturnType<typeof buildDashesShape>>;
        params: Record<string, unknown>;
      }[];
    }
    const specs = new Map<string, Spec>();

    const posOf = (objectId: string, key: string): { x: number; y: number; z: number } | undefined =>
      this.records.get(objectId)?.posByKey.get(key);

    // Native Mol* sphere annotations supply an atom-level visual when a
    // cartoon is the only visible geometry for a selected atom. They are
    // deliberately not selectable or focusable; the exact domain/native
    // selection remains owned by setSelection, independent of this marker.
    for (const obj of projection.objects) {
      const record = this.records.get(obj.objectId);
      if (!record) continue;
      const markers = cartoonAtomMarkers(obj, record.atoms, projection.selection?.get(obj.objectId));
      if (!markers.length) continue;
      const shape = buildMarkersShape(markers);
      if (!shape) continue;
      specs.set(`atom-selection:${obj.objectId}`, {
        parentRef: record.rootRef,
        signature: JSON.stringify(markers),
        nonPickable: true,
        // Subtle PyMOL-style selection dot (0.25 Å) rather than an oversized sphere,
        // following the atom through camera, clipping, screenshots and transforms.
        shapes: [{ suffix: 'atoms', shape, params: { sizeFactor: 0.25 } }],
      });
    }

    // Atom labels (residue-level labels land on the CA atom only — the label
    // command enforces that; here every labeled atom gets one fixed text).
    // The `labels` representation mask gates what is drawn, so `show labels` /
    // `hide labels` toggle the text without touching the stored label strings,
    // and `label_color` overrides the default ink per atom.
    for (const obj of projection.objects) {
      if (!obj.visible || obj.labels.size === 0) continue;
      const record = this.records.get(obj.objectId);
      if (!record) continue;
      const labelMask = obj.masks.labels;
      const labelColors = obj.repColors?.get('labels');
      const entries: AnnotationText[] = [];
      const sig: [string, string, string][] = [];
      for (const [key, text] of [...obj.labels.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        if (!labelMask || !labelMask.has(key)) continue;
        const pos = record.posByKey.get(key);
        if (!pos) continue;
        const color = labelColors?.get(key);
        entries.push({ text, x: pos.x, y: pos.y, z: pos.z, ...(color ? { color } : {}) });
        sig.push([key, text, color ?? '']);
      }
      if (entries.length === 0) continue;
      const shape = buildTextShape(entries, 0.9);
      if (!shape) continue;
      specs.set(`label:${obj.objectId}`, {
        parentRef: record.rootRef,
        signature: JSON.stringify(sig),
        shapes: [{ suffix: 'text', shape, params: { sizeFactor: 0.9, borderWidth: 0.3, borderColor: Color(0xffffff), background: false } }],
      });
    }

    // Overlay geometry: optional distance labels next to the native
    // interaction visuals, plus pocket markers. Measurements and interaction
    // dashes/cylinders are drawn by Mol* itself (syncMeasurements /
    // syncNativeInteractions), so no lines are hand-drawn here.
    for (const overlay of projection.overlays) {
      if (!overlay.visible) continue;
      let parentObjectId: string | undefined;

      if (overlay.kind === 'interactions') {
        const isGeometric = overlay.engine === 'geometric';
        const lineTexts: AnnotationText[] = [];
        const lineSegments: AnnotationSegment[] = [];
        const lineSig: unknown[] = [isGeometric ? 'geometric' : 'native', !!overlay.showLabels];
        for (const seg of overlay.segments) {
          const from = posOf(seg.from.objectId, seg.from.key);
          const to = posOf(seg.to.objectId, seg.to.key);
          if (!from || !to) continue;
          parentObjectId = parentObjectId ?? seg.from.objectId;
          const color = interactionColor(seg.label, overlay.color);
          if (isGeometric) {
            lineSegments.push({
              from: [from.x, from.y, from.z],
              to: [to.x, to.y, to.z],
              color,
              label: seg.label ?? overlay.label,
            });
            lineSig.push(['dash', seg.from.objectId, seg.from.key, seg.to.objectId, seg.to.key, color]);
          }
          if (overlay.showLabels && seg.text) {
            lineTexts.push({
              text: seg.text,
              x: (from.x + to.x) / 2,
              y: (from.y + to.y) / 2,
              z: (from.z + to.z) / 2,
              color,
            });
            lineSig.push(['text', seg.from.objectId, seg.from.key, seg.to.objectId, seg.to.key, seg.text, color]);
          }
        }
        const parentRef = this.annotationParentRef(parentObjectId);
        const shapes: Spec['shapes'] = [];
        if (parentRef) {
          if (isGeometric) {
            const dashShape = buildDashesShape(lineSegments);
            if (dashShape) shapes.push({ suffix: 'dashes', shape: dashShape, params: {} });
          }
          if (overlay.showLabels) {
            const textShape = buildTextShape(lineTexts, 0.8);
            if (textShape) {
              shapes.push({
                suffix: 'text',
                shape: textShape,
                params: { sizeFactor: 0.8, borderWidth: 0.3, borderColor: Color(0xffffff), background: false },
              });
            }
          }
        }
        if (parentRef && shapes.length > 0) {
          specs.set(`overlay:${overlay.id}`, {
            parentRef,
            signature: JSON.stringify(lineSig),
            shapes,
          });
        }
      }

      if (overlay.markers.length > 0) {
        const markers: AnnotationMarker[] = [];
        const markerTexts: AnnotationText[] = [];
        const markerSig: unknown[] = [];
        for (const m of overlay.markers) {
          markers.push({ x: m.x, y: m.y, z: m.z, color: m.color, label: m.label });
          markerTexts.push({ text: m.label, x: m.x, y: m.y, z: m.z, color: m.color });
          markerSig.push([m.x, m.y, m.z, m.color, m.label]);
        }
        const markerParentRef = this.annotationParentRef(parentObjectId);
        if (markerParentRef) {
          const shapes: Spec['shapes'] = [];
          const sphereShape = buildMarkersShape(markers);
          if (sphereShape) shapes.push({ suffix: 'markers', shape: sphereShape, params: { sizeFactor: 0.35 } });
          const textShape = buildTextShape(markerTexts, 0.8);
          if (textShape) shapes.push({ suffix: 'text', shape: textShape, params: { sizeFactor: 0.8, borderWidth: 0.3, borderColor: Color(0xffffff), background: false } });
          if (shapes.length > 0) {
            specs.set(`markers:${overlay.id}`, {
              parentRef: markerParentRef,
              signature: JSON.stringify(markerSig),
              shapes,
            });
          }
        }
      }
    }

    // Diff against the live annotation nodes; rebuild only what changed.
    const staleRefs: string[] = [];
    for (const [id, node] of this.annotationNodes) {
      const spec = specs.get(id);
      if (!spec || spec.signature !== node.signature) {
        staleRefs.push(...node.refs);
        this.annotationNodes.delete(id);
      }
    }
    if (staleRefs.length > 0) await this.deleteRefs(staleRefs);

    const toBuild = [...specs.entries()].filter(([id]) => !this.annotationNodes.has(id));
    if (toBuild.length === 0) return;
    const b = plugin.state.data.build();
    for (const [id, spec] of toBuild) {
      const refs: string[] = [];
      for (const part of spec.shapes) {
        refs.push(...applyAnnotationShape(b, spec.parentRef, `ms/anno/${id}/${part.suffix}`, part.shape, part.params));
      }
      this.annotationNodes.set(id, { refs, signature: spec.signature });
    }
    try {
      await b.commit();
      for (const [id, spec] of toBuild) {
        if (!spec.nonPickable) continue;
        const refs = this.annotationNodes.get(id)?.refs ?? [];
        for (const ref of refs) {
          const repr = (plugin.state.data.cells.get(ref)?.obj?.data as any)?.repr;
          // This is Mol*'s own Representation.State, not a renderer override.
          repr?.setState({ pickable: false, markerActions: MarkerAction.None });
        }
      }
    } catch (err) {
      // Roll back bookkeeping so the next sync retries the failed shapes.
      for (const [id] of toBuild) this.annotationNodes.delete(id);
      this.reportError(`Failed to render annotations: ${errMessage(err)}`);
    }
  }

  /**
   * Measurements use Mol*'s native measurement visuals (dashed depth-aware
   * lines / arcs / sectors with a value label), created through the structure
   * measurement manager so they behave exactly like the viewer's own
   * distance/angle/dihedral objects and disappear cleanly when deleted.
   */
  private measurementStructureToken = new WeakMap<Structure, number>();
  private measurementTokenSeq = 0;

  private async syncMeasurements(projection: ViewerProjection): Promise<void> {
    const plugin = this.plugin;
    if (!plugin) return;
    const manager = plugin.managers.structure.measurement;

    interface MeasSpec {
      signature: string;
      kind: ViewerMeasurement['kind'];
      loci: StructureElement.Loci[];
      label: string;
      color: Color;
    }
    const specs = new Map<string, MeasSpec>();
    for (const m of projection.measurements) {
      const needed = m.kind === 'distance' ? 2 : m.kind === 'angle' ? 3 : 4;
      if (m.atoms.length < needed) continue;
      const loci: StructureElement.Loci[] = [];
      const tokens: number[] = [];
      let complete = true;
      for (const ref of m.atoms.slice(0, needed)) {
        const record = this.records.get(ref.objectId);
        const lociOne = record
          ? this.lociForStructure(record.structure, new Set([ref.key]))
          : undefined;
        if (!record || !lociOne || Loci.isEmpty(lociOne)) {
          complete = false;
          break;
        }
        let token = this.measurementStructureToken.get(record.structure);
        if (token === undefined) {
          token = ++this.measurementTokenSeq;
          this.measurementStructureToken.set(record.structure, token);
        }
        tokens.push(token);
        loci.push(lociOne);
      }
      if (!complete) continue;
      specs.set(m.id, {
        // Structure tokens force a rebuild when a structure is reloaded under
        // the same object id (the old visual's dependsOn cell is gone).
        signature: JSON.stringify([m.kind, m.atoms, m.label, m.color, tokens]),
        kind: m.kind,
        loci,
        label: m.label,
        color: parseHexColor(m.color),
      });
    }

    const staleRefs: string[] = [];
    for (const [id, node] of this.measurementNodes) {
      const spec = specs.get(id);
      if (!spec || spec.signature !== node.signature) {
        staleRefs.push(...node.refs);
        this.measurementNodes.delete(id);
      }
    }
    if (staleRefs.length > 0) await this.deleteRefs(staleRefs);

    for (const [id, spec] of specs) {
      if (this.measurementNodes.has(id)) continue;
      const labelParams = {
        textColor: spec.color,
        textSize: 1.4,
        background: true,
        backgroundColor: Color(0xffffff),
        backgroundOpacity: 0.85,
        borderWidth: 0.06,
        borderColor: Color(0xffffff),
      };
      try {
        const added =
          spec.kind === 'distance'
            ? await manager.addDistance(spec.loci[0], spec.loci[1], {
                customText: spec.label,
                labelParams,
                visualParams: { linesColor: spec.color, dashLength: 0.2, linesSize: 0.12 },
              })
            : spec.kind === 'angle'
              ? await manager.addAngle(spec.loci[0], spec.loci[1], spec.loci[2], {
                  customText: spec.label,
                  labelParams,
                  visualParams: { color: spec.color, linesSize: 0.1 },
                })
              : await manager.addDihedral(spec.loci[0], spec.loci[1], spec.loci[2], spec.loci[3], {
                  customText: spec.label,
                  labelParams,
                  visualParams: { color: spec.color, linesSize: 0.1 },
                });
        if (added) {
          this.measurementNodes.set(id, {
            refs: [added.representation.ref, added.selection.ref],
            signature: spec.signature,
          });
        }
      } catch (err) {
        this.reportError(`Failed to render measurement: ${errMessage(err)}`);
      }
    }
  }

  /**
   * Ligand–environment contacts rendered by Mol*'s own non-covalent
   * interactions representation (`InteractionsRepresentationProvider`: dashed
   * cylinders colored by the `interaction-type` theme, with Mol*'s own hover
   * labels) — the same visuals the viewer uses for its focus representation.
   *
   * One component per (overlay, object) holds the ligand plus the contacting
   * residues, so those atoms are shown as sticks by default and the contact
   * computation runs on exactly that pocket. The tool's cutoff is published as
   * the structure's `InteractionsProvider` params, which the representation's
   * `ensureCustomProperties` hook picks up when it attaches the property.
   */
  private interactionStructureToken = new WeakMap<Structure, number>();
  /** Per-structure atom key → residue index, built once per loaded structure. */
  private residueIndexes = new WeakMap<
    Structure,
    { residueOf: Map<string, string>; atomsOf: Map<string, string[]> }
  >();

  /** Expand atom keys to every atom of their residues (whole sidechains). */
  private expandKeysToResidues(
    record: AdapterRecord,
    keys: Iterable<string>,
  ): { atoms: Set<string>; residues: Set<string> } {
    let index = this.residueIndexes.get(record.structure);
    if (!index) {
      const residueOf = new Map<string, string>();
      const atomsOf = new Map<string, string[]>();
      for (const atom of record.atoms) {
        residueOf.set(atom.key, atom.residueKey);
        const list = atomsOf.get(atom.residueKey);
        if (list) list.push(atom.key);
        else atomsOf.set(atom.residueKey, [atom.key]);
      }
      index = { residueOf, atomsOf };
      this.residueIndexes.set(record.structure, index);
    }
    const atoms = new Set<string>();
    const residues = new Set<string>();
    for (const key of keys) {
      const residue = index.residueOf.get(key) ?? index.residueOf.get(stripDuplicateSuffix(key));
      if (residue === undefined) {
        atoms.add(key);
        continue;
      }
      residues.add(residue);
      for (const atomKey of index.atomsOf.get(residue) ?? [key]) atoms.add(atomKey);
    }
    return { atoms, residues };
  }

  private async syncNativeInteractions(projection: ViewerProjection): Promise<void> {
    const plugin = this.plugin;
    if (!plugin) return;

    interface NativeSpec {
      signature: string;
      rootRef: string;
      structure: Structure;
      bundle: StructureElement.Bundle;
      providers: Record<string, { name: 'on' | 'off'; params: Record<string, unknown> }>;
      includeNativeNci: boolean;
    }
    const specs = new Map<string, NativeSpec>();

    for (const overlay of projection.overlays) {
      if (!overlay.visible || overlay.kind !== 'interactions') continue;
      const cutoff = overlay.cutoff ?? 4;
      const includeNativeNci = overlay.engine !== 'geometric';
      // Ligand + both ends of every listed contact; the residues around them
      // are what the native representation needs to build complete features.
      const wanted = new Map<string, Set<string>>();
      const want = (objectId: string, key: string): void => {
        const set = wanted.get(objectId);
        if (set) set.add(key);
        else wanted.set(objectId, new Set([key]));
      };
      for (const [objId, ligandKeys] of overlay.ligand ?? []) {
        for (const key of ligandKeys) want(objId, key);
      }
      for (const seg of overlay.segments) {
        want(seg.from.objectId, seg.from.key);
        want(seg.to.objectId, seg.to.key);
      }
      for (const [objId, keys] of wanted) {
        const record = this.records.get(objId);
        if (!record || keys.size === 0) continue;
        if (this.objectVisible.get(objId) === false) continue;
        const { atoms, residues } = this.expandKeysToResidues(record, keys);
        const bundle = this.bundleForStructure(record.structure, atoms);
        if (!bundle || bundle.elements.length === 0) continue;
        let token = this.interactionStructureToken.get(record.structure);
        if (token === undefined) {
          token = ++this.measurementTokenSeq;
          this.interactionStructureToken.set(record.structure, token);
        }
        specs.set(`${overlay.id}:${objId}`, {
          signature: JSON.stringify([objId, [...residues].sort(), cutoff, token, includeNativeNci]),
          rootRef: record.rootRef,
          structure: record.structure,
          bundle,
          providers: buildInteractionProviders(cutoff),
          includeNativeNci,
        });
      }
    }

    const staleRefs: string[] = [];
    const removedObjIds = new Set<string>();
    for (const [id, node] of this.interactionNodes) {
      const spec = specs.get(id);
      if (!spec || spec.signature !== node.signature) {
        staleRefs.push(...node.refs);
        this.interactionNodes.delete(id);
        const sep = id.indexOf(':');
        if (sep >= 0) removedObjIds.add(id.slice(sep + 1));
      }
    }
    if (staleRefs.length > 0) await this.deleteRefs(staleRefs);
    if (removedObjIds.size > 0) {
      const activeObjIds = new Set<string>();
      for (const id of specs.keys()) {
        const sep = id.indexOf(':');
        if (sep >= 0) activeObjIds.add(id.slice(sep + 1));
      }
      let restoredAny = false;
      const focusProviders = buildFocusInteractionProviders(this.focusInteractionTypes);
      for (const objId of removedObjIds) {
        if (activeObjIds.has(objId)) continue;
        const record = this.records.get(objId);
        if (!record) continue;
        this.applyFocusProvidersToStructure(record.structure, focusProviders);
        restoredAny = true;
      }
      if (restoredAny) this.refreshFocusInteractionVisuals();
    }

    const toBuild = [...specs.entries()].filter(([id]) => !this.interactionNodes.has(id));
    for (const [id, spec] of toBuild) {
      const compRef = `ms/inter/${id}/comp`;
      const sticksRef = `ms/inter/${id}/sticks`;
      const nciRef = `ms/inter/${id}/nci`;
      try {
        if (spec.includeNativeNci) {
          // The representation attaches Mol*'s `InteractionsProvider` lazily and
          // reads its params from the parent structure, so the tool's cutoff has
          // to be published there before the cells are committed.
          InteractionsProvider.set(spec.structure, { providers: spec.providers } as any);
        }
        ensureStickJunctionRepresentation(plugin.representation.structure.registry);
        const sticksParams = createStructureRepresentationParams(plugin, undefined, {
          type: STICK_JUNCTION_REP_TYPE as any,
          size: 'physical',
          typeParams: {
            visuals: ['intra-bond', 'inter-bond', STICK_JUNCTION_SUB_VISUAL],
            sizeFactor: INTERACTION_OVERLAY_STICK_SIZE_FACTOR,
            sizeAspectRatio: INTERACTION_OVERLAY_STICK_SIZE_ASPECT_RATIO,
            multipleBonds: 'off',
            aromaticBonds: false,
          },
        } as any);
        const b = plugin.state.data.build();
        b.to(spec.rootRef).apply(
          StateTransforms.Model.StructureComponent as any,
          {
            type: { name: 'bundle', params: spec.bundle },
            nullIfEmpty: undefined,
            label: 'Ligand interactions',
          } as any,
          { ref: compRef },
        );
        b.to(compRef).apply(
          StateTransforms.Representation.StructureRepresentation3D as any,
          sticksParams as any,
          { ref: sticksRef },
        );
        const refs: string[] = [];
        if (spec.includeNativeNci) {
          const nciParams = createStructureRepresentationParams(plugin, undefined, {
            type: 'interactions' as any,
          } as any);
          b.to(compRef).apply(
            StateTransforms.Representation.StructureRepresentation3D as any,
            nciParams as any,
            { ref: nciRef },
          );
          refs.push(nciRef);
        }
        refs.push(sticksRef, compRef);
        await b.commit();
        // Children first so deletion never orphans a parent cell.
        this.interactionNodes.set(id, {
          refs,
          signature: spec.signature,
        });
      } catch (err) {
        this.reportError(`Failed to render interactions: ${errMessage(err)}`);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Domain-owned surface coloring (ES potential / KD hydrophobicity / MLP) and
  // camera-relative `clip` plane objects on representation `type.params`.

  private coloringRefsFor(objectId: string, layerId: string): { compRef: string; repRef: string } {
    const seg = encodeURIComponent(layerId);
    return {
      compRef: `ms/proj/${objectId}/surface-coloring/${seg}/comp`,
      repRef: `ms/proj/${objectId}/surface-coloring/${seg}/rep`,
    };
  }

  private effectiveClipping(): ClippingSettings {
    return this.clipPreview ?? this.clipping;
  }

  private currentClipParam(settings?: ClippingSettings): ClipPlaneParam {
    const camera: any = this.plugin?.canvas3d?.camera;
    const snap = camera?.getSnapshot?.() ?? camera?.state ?? {};
    return buildClipPlaneParam(settings ?? this.effectiveClipping(), {
      position: snap.position,
      target: snap.target,
    });
  }

  /**
   * Push the current camera-relative clip planes onto every live visible
   * representation `type.params.clip` (domain reps and dedicated
   * surface-coloring reps) without touching overpaint, transparency, comp cells
   * or camera radius/clipFar. Builder cell updates run synchronously; cached
   * `appliedClipSignatures` entries are recorded ONLY after `commit()` succeeds.
   */
  private syncClippingPlanes(): void {
    const clip = this.currentClipParam();
    void this.submitClipBatch(clip, JSON.stringify(clip));
  }

  private collectClipUpdateTargets(sig: string): { ref: string; kind: 'normal' | 'surface' }[] {
    const plugin = this.plugin;
    if (!plugin) return [];
    const candidates: { ref: string; kind: 'normal' | 'surface' }[] = [];
    for (const [objectId, nodes] of this.objectNodes) {
      if (!nodes.visible || this.objectVisible.get(objectId) === false) continue;
      for (const kind of Object.keys(nodes.kinds) as RepKind[]) {
        const kindNodes = nodes.kinds[kind];
        if (!kindNodes) continue;
        for (const ref of kindNodes.refs) {
          if (ref.endsWith('/comp') || ref.endsWith('/overpaint') || ref.endsWith('/transparency')) continue;
          candidates.push({ ref, kind: 'normal' });
        }
      }
    }
    for (const node of this.coloringNodes.values()) {
      const objectId = node.objectId;
      if (this.objectVisible.get(objectId) === false) continue;
      const objNodes = this.objectNodes.get(objectId);
      if (objNodes && !objNodes.visible) continue;
      candidates.push({ ref: node.repRef, kind: 'surface' });
    }

    const toUpdate: { ref: string; kind: 'normal' | 'surface' }[] = [];
    for (const candidate of candidates) {
      if (this.lastSubmittedClipSig.get(candidate.ref) === sig) continue;
      const cell = plugin.state.data.cells?.get(candidate.ref as any) as any;
      const params = cell?.transform?.params;
      if (!params || !params.type) continue;
      toUpdate.push(candidate);
    }
    return toUpdate;
  }

  /**
   * Execute one Mol* state batch updating `type.params.clip` on all visible
   * targets that need it. Never rejects; failures leave cached signatures dirty.
   */
  private async submitClipBatch(clip: ClipPlaneParam, sig: string): Promise<ClippingCommitOutcome> {
    const plugin = this.plugin;
    this.lastClipBatchUpdated = 0;
    if (!plugin) return { ok: true, updated: 0, committed: false };
    const targets = this.collectClipUpdateTargets(sig);
    if (targets.length === 0) return { ok: true, updated: 0, committed: false };

    let b: any;
    try {
      b = plugin.state.data.build();
      if (typeof b.to !== 'function') return { ok: false, updated: 0, committed: false };
    } catch (err) {
      this.reportError(`Failed to update clipping planes: ${errMessage(err)}`);
      return { ok: false, updated: 0, committed: false };
    }

    const batchId = ++this.clipBatchSeq;
    const generation = this.clipGeneration;
    const geomBefore = new Map<string, string>();
    for (const target of targets) {
      geomBefore.set(target.ref, this.clipGeometryFingerprint(plugin, target.ref));
    }
    try {
      for (const target of targets) {
        b.to(target.ref as any).update((draft: any) => ({
          ...draft,
          type: {
            ...draft?.type,
            params: { ...draft?.type?.params, clip },
          },
        }));
        this.lastSubmittedClipBatch.set(target.ref, batchId);
        this.lastSubmittedClipSig.set(target.ref, sig);
      }
    } catch (err) {
      for (const target of targets) {
        if (this.lastSubmittedClipSig.get(target.ref) === sig) this.lastSubmittedClipSig.delete(target.ref);
      }
      this.reportError(`Failed to update clipping planes: ${errMessage(err)}`);
      return { ok: false, updated: 0, committed: false };
    }

    const perf = this.clipPerfRaw;
    perf.clipBatchCommits++;
    let touchesNormal = false;
    let touchesSurface = false;
    for (const target of targets) {
      if (target.kind === 'normal') {
        perf.normalRepNodeUpdates++;
        touchesNormal = true;
      } else {
        perf.dedicatedSurfaceNodeUpdates++;
        touchesSurface = true;
      }
    }
    if (touchesNormal) perf.normalRepCommits++;
    if (touchesSurface) perf.dedicatedSurfaceCommits++;
    this.lastClipBatchUpdated = targets.length;

    const startMs = performance.now();
    if (perf.lastFrameStartMs !== null) {
      pushCappedSample(perf.frameIntervalsMs, startMs - perf.lastFrameStartMs);
    }
    perf.lastFrameStartMs = startMs;

    let commitPromise: Promise<unknown>;
    try {
      commitPromise = Promise.resolve(b.commit());
    } catch (err) {
      commitPromise = Promise.reject(err);
    }
    const pluginAtCommit = plugin;
    this.lastClipBatchPromise = commitPromise.then(
      () => {
        pushCappedSample(perf.frameDurationsMs, performance.now() - startMs);
        for (const target of targets) {
          const before = geomBefore.get(target.ref) ?? '';
          const after = this.clipGeometryFingerprint(this.plugin, target.ref);
          if (before && after && before !== after) {
            perf.geometryRebuilds++;
          }
          // Transactional + supersession-safe signature cache: only record the
          // committed signature if this mount/batch is still the latest write.
          if (
            this.plugin === pluginAtCommit &&
            this.clipGeneration === generation &&
            this.lastSubmittedClipBatch.get(target.ref) === batchId
          ) {
            this.appliedClipSignatures.set(target.ref, sig);
          }
        }
        return { ok: true, updated: targets.length, committed: true };
      },
      (err: unknown) => {
        pushCappedSample(perf.frameDurationsMs, performance.now() - startMs);
        perf.clipCommitFailures++;
        for (const target of targets) {
          if (this.lastSubmittedClipSig.get(target.ref) === sig) {
            this.lastSubmittedClipSig.delete(target.ref);
          }
        }
        this.reportError(`Failed to update clipping planes: ${errMessage(err)}`);
        return { ok: false, updated: 0, committed: false };
      },
    );
    return this.lastClipBatchPromise;
  }

  private clipGeometryFingerprint(plugin: PluginUIContext | undefined, ref: string): string {
    const cell = plugin?.state?.data?.cells?.get(ref as any) as any;
    const repr = cell?.obj?.data?.repr;
    if (!repr) return '';
    const ids = Array.isArray(repr.renderObjects)
      ? repr.renderObjects.map((ro: any) => String(ro?.id ?? '')).join(',')
      : '';
    return `${Number(repr.geometryVersion ?? -1)}|${ids}`;
  }

  private getPreviewClipScheduler(): ClipBatchScheduler<ClippingSettings> {
    if (!this.previewClipScheduler) {
      this.previewClipScheduler = new ClipBatchScheduler<ClippingSettings>({
        commit: async (settings) => {
          if (!this.plugin) return { ok: false };
          const clip = this.currentClipParam(settings);
          return this.submitClipBatch(clip, JSON.stringify(clip));
        },
      });
    }
    return this.previewClipScheduler;
  }

  /**
   * Queue a non-history live clip preview for animation-frame batched commit.
   * Multiple calls in one frame coalesce to a single Mol* state transaction.
   */
  previewClipping(settings: ClippingSettings): Promise<ClippingCommitOutcome> {
    if (!this.plugin) return Promise.resolve({ ok: false, updated: 0, committed: false });
    this.clipPreview = normalizeClipping(settings);
    if (this.container) this.container.dataset.clipping = clipCommandLine(this.clipPreview);
    this.getPreviewClipScheduler().schedule(this.clipPreview);
    return Promise.resolve({ ok: true, updated: 0, committed: false });
  }

  /**
   * Flush the exact clip position now (cancels pending rAF preview), clearing
   * preview state. Resolves after the final batch commit has been attempted.
   */
  async commitClippingNow(settings?: ClippingSettings): Promise<ClippingCommitOutcome> {
    if (!this.plugin) return { ok: false, updated: 0, committed: false };
    const target = settings ? normalizeClipping(settings) : this.effectiveClipping();
    this.clipping = target;
    this.clipPreview = null;
    if (this.container) this.container.dataset.clipping = clipCommandLine(target);
    const result = await this.getPreviewClipScheduler().flushNow(target);
    const inFlight = this.lastClipBatchPromise ? await this.lastClipBatchPromise : null;
    if (!result.ok && inFlight && !inFlight.ok) return inFlight;
    if (inFlight && !result.committed) return { ...inFlight, updated: this.lastClipBatchUpdated };
    return { ok: result.ok, updated: this.lastClipBatchUpdated, committed: result.committed };
  }

  /** Cancel queued preview frames and restore live reps to committed domain clip. */
  async cancelClippingPreview(): Promise<ClippingCommitOutcome> {
    this.clipPreview = null;
    this.previewClipScheduler?.cancelPending();
    if (!this.plugin) return { ok: true, updated: 0, committed: false };
    if (this.container) this.container.dataset.clipping = clipCommandLine(this.clipping);
    const clip = this.currentClipParam();
    return this.submitClipBatch(clip, JSON.stringify(clip));
  }

  /** Explicit retry entry point: flushes dirty scheduled preview or re-submits current clip. */
  async retryPendingClip(): Promise<ClippingCommitOutcome> {
    if (!this.plugin) return { ok: false, updated: 0, committed: false };
    if (this.previewClipScheduler?.isDirty) {
      const result = await this.previewClipScheduler.flushNow();
      return { ok: result.ok, updated: this.lastClipBatchUpdated, committed: result.committed };
    }
    const clip = this.currentClipParam();
    return this.submitClipBatch(clip, JSON.stringify(clip));
  }

  getClippingPerfCounters(): ClippingPerfCounters {
    const p = this.clipPerfRaw;
    return {
      clipBatchCommits: p.clipBatchCommits,
      clipCommitFailures: p.clipCommitFailures,
      normalRepCommits: p.normalRepCommits,
      dedicatedSurfaceCommits: p.dedicatedSurfaceCommits,
      normalRepNodeUpdates: p.normalRepNodeUpdates,
      dedicatedSurfaceNodeUpdates: p.dedicatedSurfaceNodeUpdates,
      geometryRebuilds: p.geometryRebuilds,
      frameDurationsMs: [...p.frameDurationsMs],
      frameIntervalsMs: [...p.frameIntervalsMs],
      summary: summarizeClippingDurations(p.frameDurationsMs),
      intervalSummary: summarizeClippingDurations(p.frameIntervalsMs),
    };
  }

  resetClippingPerfCounters(): void {
    const p = this.clipPerfRaw;
    p.clipBatchCommits = 0;
    p.clipCommitFailures = 0;
    p.normalRepCommits = 0;
    p.dedicatedSurfaceCommits = 0;
    p.normalRepNodeUpdates = 0;
    p.dedicatedSurfaceNodeUpdates = 0;
    p.geometryRebuilds = 0;
    p.frameDurationsMs = [];
    p.frameIntervalsMs = [];
    p.lastFrameStartMs = null;
  }

  private async syncSurfaceColoring(projection: ViewerProjection): Promise<void> {
    return this.surfaceRenderer.syncSurfaceColoring(projection, this.surfaceColoring);
  }

  private polymerKeysForRecord(record: AdapterRecord): string[] {
    return this.surfaceRenderer.polymerKeysForRecord(record);
  }

  private planSurfaceColoring(
    layer: SurfaceLayerState,
    objectId: string,
    record: AdapterRecord,
  ) {
    return this.surfaceRenderer.planSurfaceColoring(layer, objectId, record);
  }

  private isMlpColoringTargetCurrent(coloring: HydrophobicitySurfaceLayer): boolean {
    return this.surfaceRenderer.isMlpColoringTargetCurrent(coloring);
  }

  private esLayersWithFieldKey(fieldKey: string): ElectrostaticsSurfaceLayer[] {
    return orderedSurfaceLayers(normalizeSurfaceColoring(this.surfaceColoring)).filter(
      (l): l is ElectrostaticsSurfaceLayer => l.kind === 'electrostatics' && l.fieldKey === fieldKey,
    );
  }

  private mlpLayersWithFieldKey(fieldKey: string): HydrophobicitySurfaceLayer[] {
    return orderedSurfaceLayers(normalizeSurfaceColoring(this.surfaceColoring)).filter(
      (l): l is HydrophobicitySurfaceLayer =>
        l.kind === 'hydrophobicity' && l.scaleId === 'mlp' && (l.fieldKey ?? '') === fieldKey,
    );
  }

  /** Keep VIEW_ADAPTER_SURFACE_OWNER pinned to ALL active layer fieldKeys (reconciled set). */
  private syncAdapterFieldOwnership(): void {
    const sc = normalizeSurfaceColoring(this.surfaceColoring);
    const nextKeys = new Set<string>();
    for (const layer of Object.values(sc.layers)) {
      const fk = layer.kind === 'electrostatics' ? layer.fieldKey : layer.kind === 'hydrophobicity' ? layer.fieldKey : undefined;
      if (fk) nextKeys.add(fk);
    }
    if (!nextKeys.size) {
      fieldRepository.releaseOwner(VIEW_ADAPTER_SURFACE_OWNER);
      this.adapterOwnedFieldKeys.clear();
      return;
    }
    for (const prev of [...this.adapterOwnedFieldKeys]) {
      if (!nextKeys.has(prev)) {
        fieldRepository.release(prev, VIEW_ADAPTER_SURFACE_OWNER);
        this.adapterOwnedFieldKeys.delete(prev);
      }
    }
    for (const key of nextKeys) {
      if (fieldRepository.acquire(key, VIEW_ADAPTER_SURFACE_OWNER)) {
        this.adapterOwnedFieldKeys.add(key);
      }
    }
  }

  private requestEsGridReload(fieldKey: string): void {
    if (!fieldKey || this.esGridReloadInFlight.has(fieldKey)) return;
    this.esGridReloadInFlight.add(fieldKey);
    const isCurrentEsDomain = () => this.esLayersWithFieldKey(fieldKey).length > 0;
    const esAtStart = this.esLayersWithFieldKey(fieldKey)[0];
    if (!esAtStart) {
      this.esGridReloadInFlight.delete(fieldKey);
      return;
    }
    const statusAtStart = getSurfaceGridCacheStatus(fieldKey)?.state;
    if (statusAtStart !== 'restoring') setSurfaceGridCacheStatus(fieldKey, 'restoring');
    fieldRepository
      .loadFromCache('es', fieldKey, {
        isCurrent: isCurrentEsDomain,
        validate: (grid) => {
          const current = this.esLayersWithFieldKey(fieldKey)[0] ?? esAtStart;
          return isEsGridValidForSurfaceColoring(grid, current);
        },
      })
      .then((loaded) => {
        if (!isCurrentEsDomain()) return;
        const current = this.esLayersWithFieldKey(fieldKey)[0];
        if (!loaded || !current || !isEsGridValidForSurfaceColoring(loaded.grid, current)) {
          emitElectrostaticsSceneRecalled();
          if (!hasElectrostaticsSceneRecallSubscribers() && !fieldRepository.peekSampler(fieldKey)) {
            setSurfaceGridCacheStatus(fieldKey, 'missing');
            this.scheduleProjectionSync();
          }
          return;
        }
        if (fieldRepository.acquire(fieldKey, VIEW_ADAPTER_SURFACE_OWNER)) {
          this.adapterOwnedFieldKeys.add(fieldKey);
        }
        if (getSurfaceGridCacheStatus(fieldKey)?.state !== 'unpersisted') {
          setSurfaceGridCacheStatus(fieldKey, 'persisted');
        }
        this.scheduleProjectionSync();
      })
      .catch(() => {
        if (isCurrentEsDomain() && !fieldRepository.peekSampler(fieldKey)) {
          emitElectrostaticsSceneRecalled();
          if (!hasElectrostaticsSceneRecallSubscribers()) {
            setSurfaceGridCacheStatus(fieldKey, 'missing');
            this.scheduleProjectionSync();
          }
        }
      })
      .finally(() => {
        this.esGridReloadInFlight.delete(fieldKey);
      });
  }

  private requestMlpGridReload(fieldKey: string): void {
    if (!fieldKey || this.mlpGridReloadInFlight.has(fieldKey)) return;
    this.mlpGridReloadInFlight.add(fieldKey);
    const isCurrentMlpDomain = () =>
      this.mlpLayersWithFieldKey(fieldKey).some((l) => this.isMlpColoringTargetCurrent(l));
    if (!isCurrentMlpDomain()) {
      this.mlpGridReloadInFlight.delete(fieldKey);
      return;
    }
    if (getSurfaceGridCacheStatus(fieldKey)?.state !== 'restoring') {
      setSurfaceGridCacheStatus(fieldKey, 'restoring');
    }
    fieldRepository
      .loadFromCache('mlp', fieldKey, {
        isCurrent: isCurrentMlpDomain,
        validate: (field) => isMlpFieldConsistentWithKey(field, fieldKey),
      })
      .then((loaded) => {
        if (!isCurrentMlpDomain()) return;
        if (!loaded) {
          if (!getMlpGrid(fieldKey)) setSurfaceGridCacheStatus(fieldKey, 'missing');
          return;
        }
        if (fieldRepository.acquire(fieldKey, VIEW_ADAPTER_SURFACE_OWNER)) {
          this.adapterOwnedFieldKeys.add(fieldKey);
        }
        setSurfaceGridCacheStatus(fieldKey, 'persisted');
        this.scheduleProjectionSync();
      })
      .catch(() => {
        if (isCurrentMlpDomain() && !getMlpGrid(fieldKey)) {
          setSurfaceGridCacheStatus(fieldKey, 'missing');
        }
      })
      .finally(() => {
        this.mlpGridReloadInFlight.delete(fieldKey);
      });
  }
}

const IDENTITY_MAT4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const;

function pushCappedSample(list: number[], value: number, cap = 500): void {
  list.push(value);
  if (list.length > cap) list.splice(0, list.length - cap);
}

function hashKeyList(keys: readonly string[]): number {
  let h = 2166136261;
  for (const key of keys) {
    for (let i = 0; i < key.length; i++) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    h ^= 124;
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function refDepth(ref: string): number {
  return ref.split('/').length;
}
