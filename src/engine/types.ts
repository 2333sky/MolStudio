/**
 * Engine-side viewer port. The studio session owns the domain state and talks
 * to Mol* only through this interface, so command/tool logic stays testable
 * without WebGL or a browser.
 */
import type { AtomRecord } from '../domain/atoms';
import type { RepKind } from '../domain/types';

export interface ViewerAtomRef {
  objectId: string;
  key: string;
}

export interface ViewerLoadedObject {
  /** Raw atom rows extracted from the parsed Mol* structure. */
  rawAtoms: import('../domain/atoms').RawAtom[];
  title?: string;
}

export interface ViewerProjectionObject {
  objectId: string;
  visible: boolean;
  masks: Record<RepKind, ReadonlySet<string>>;
  /** Per-atom color overrides (hex), latest assignment already applied in domain state. */
  colors: ReadonlyMap<string, string>;
  /** Final label text per atom key. */
  labels: ReadonlyMap<string, string>;
}

export interface ViewerOverlaySegment {
  from: ViewerAtomRef;
  to: ViewerAtomRef;
  label?: string;
  dashed?: boolean;
}

export interface ViewerOverlayMarker {
  x: number;
  y: number;
  z: number;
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
}

export interface ViewerProjection {
  objects: ViewerProjectionObject[];
  overlays: ViewerProjectionOverlay[];
  background: string;
  lighting: string;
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
}

export interface ViewerCallbacks {
  onPointerMove(info: ViewerPointerInfo): void;
  onPointerLeave(): void;
  onClick(info: ViewerPointerInfo): void;
  onDoubleClick(info: ViewerPointerInfo): void;
  onContextMenu(info: ViewerPointerInfo): void;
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
  capturePng(options?: ViewerCaptureOptions): Promise<void>;
  setXRay(selection: Map<string, Set<string>> | null): void;

  pickAtomAt(cssX: number, cssY: number): ViewerAtomHit | undefined;
  findAtom(request: ViewerFindAtomRequest): ViewerFoundAtom | undefined;
  projectAtom(objectId: string, key: string): { x: number; y: number } | undefined;

  getCameraSnapshot(): unknown;
  setCameraSnapshot(snapshot: unknown): void;
}
