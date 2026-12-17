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
import { StructureElement, StructureProperties, Unit, type Structure } from 'molstar/lib/mol-model/structure.js';
import { OrderedSet } from 'molstar/lib/mol-data/int.js';
import { StateTransforms } from 'molstar/lib/mol-plugin-state/transforms.js';
import { createStructureRepresentationParams } from 'molstar/lib/mol-plugin-state/helpers/structure-representation-params.js';
import { Color } from 'molstar/lib/mol-util/color/index.js';
import 'molstar/build/viewer/molstar.css';

import { finalizeAtoms, makeAtomKey, normalizeResi, type AtomRecord, type RawAtom } from '../domain/atoms';
import { normalizeBackgroundSetting } from '../domain/lighting';
import type { RepKind } from '../domain/types';
import type {
  ViewerAtomHit,
  ViewerCallbacks,
  ViewerCaptureOptions,
  ViewerFocusOptions,
  ViewerFoundAtom,
  ViewerLoadParams,
  ViewerFindAtomRequest,
  ViewerLoadedObject,
  ViewerPointerInfo,
  ViewerPort,
  ViewerProjection,
  ViewerProjectionObject,
} from './types';
import { layoutOverlayLabels, OVERLAY_LABEL_PRIORITY, type OverlayLabelCandidate } from './overlayLayout';

const REP_KINDS: RepKind[] = ['cartoon', 'sticks', 'spheres', 'surface', 'lines'];
const REP_TRANSFORM: Record<RepKind, string> = {
  cartoon: 'cartoon',
  sticks: 'ball-and-stick',
  spheres: 'spacefill',
  surface: 'molecular-surface',
  lines: 'line',
};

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
  posByKey: Map<string, { x: number; y: number; z: number }>;
}

interface ObjectNodes {
  /** Refs in deletion order (children first, parent last). */
  refs: string[];
  signature: string;
}

function stripDuplicateSuffix(key: string): string {
  return key.replace(/#\d+$/, '');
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

export class MolstarAdapter implements ViewerPort {
  private plugin: PluginUIContext | undefined;
  private reactRoot: Root | undefined;
  private container: HTMLElement | undefined;
  private mountEl: HTMLDivElement | undefined;
  private overlayEl: HTMLDivElement | undefined;
  private svgEl: SVGSVGElement | undefined;
  private styleEl: HTMLStyleElement | undefined;
  private callbacks: ViewerCallbacks | undefined;
  private listeners: { target: EventTarget; type: string; handler: EventListener; options?: AddEventListenerOptions }[] = [];

  private records = new Map<string, AdapterRecord>();
  private objectNodes = new Map<string, ObjectNodes>();
  private latestProjection: ViewerProjection | null = null;
  private objectVisible = new Map<string, boolean>();
  private pendingProjection: ViewerProjection | null = null;
  private syncing = false;

  private background = '#ffffff';
  private lighting = 'classic';
  private appliedBackground: string | null = null;
  private appliedLighting: string | null = null;

  private xrayRefs: string[] = [];
  private xraySignature = '';
  private xrayGeneration = 0;
  /**
   * Mol* state-tree commits must not overlap: deleting the previous preview
   * while the next one is being built leaves the new representation stuck in
   * `processing`. All X-ray mutations run through this serial queue; each
   * request carries a generation so superseded builds clean up after themselves.
   */
  private xrayQueue: Promise<void> = Promise.resolve();

  private overlayTimer: number | undefined;
  private lastOverlayContent = '';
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

  private pointerDown: { x: number; y: number; moved: number; button: number } | null = null;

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
      '.ms-overlay-atom-label,.ms-overlay-marker-label,.ms-overlay-line-label{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;fill:#111827;stroke:#ffffff;stroke-width:3px;paint-order:stroke;pointer-events:none}',
    ].join('\n');
    container.appendChild(style);
    this.styleEl = style;

    const mount = document.createElement('div');
    mount.className = 'molstudio-molstar-root';
    mount.style.cssText = 'position:absolute;inset:0;';
    container.appendChild(mount);
    this.mountEl = mount;

    const overlay = document.createElement('div');
    overlay.className = 'molstudio-overlay';
    overlay.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden;z-index:5;';
    overlay.innerHTML =
      '<svg class="ms-overlay-svg" width="100%" height="100%" style="position:absolute;inset:0;overflow:visible"></svg>';
    container.appendChild(overlay);
    this.overlayEl = overlay;
    this.svgEl = overlay.querySelector('svg') as SVGSVGElement;

    const baseSpec = DefaultPluginUISpec();
    const MinimalViewport: FC = () => createElement(Viewport);
    // Mol*'s built-in click behaviors (focus camera on click, reset camera on
    // empty click, highlight/select loci) run alongside our own DOM pointer
    // handling and would move the camera or alter visuals under the user's
    // cursor. Keep trackball drag/wheel and keyboard camera controls instead.
    const disabledBehaviors = new Set([
      'camera-focus-loci',
      'representation-focus-loci',
      'representation-highlight-loci',
      'representation-select-loci',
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
      // Explicit focus/zoom commands can arrive before Mol* has committed any
      // geometry (e.g. a script that zooms right after loading). Mol* drops
      // camera reset requests while the scene is empty, so keep the request
      // pending until the scene is ready and re-apply it then.
      this.sceneFramed = false;
      this.autoFramePending = false;
      this.cameraCommitSub = plugin.canvas3d?.commited.subscribe(() => this.handleSceneCommit());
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

    this.appliedBackground = null;
    this.appliedLighting = null;
    this.attachListeners();
    this.applyViewSettings();
    this.overlayTimer = window.setInterval(() => this.renderOverlay(), 120);
  }

  async unmount(): Promise<void> {
    if (this.overlayTimer !== undefined) {
      window.clearInterval(this.overlayTimer);
      this.overlayTimer = undefined;
    }
    this.detachListeners();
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
    this.xrayRefs = [];
    this.xraySignature = '';
    this.latestProjection = null;
    this.objectVisible.clear();
    this.pendingProjection = null;
    this.syncing = false;
    this.lastOverlayContent = '';
    if (this.container) {
      this.container.classList.remove('molstudio-viewport-host');
      this.container.style.background = '';
    }
    this.container = undefined;
    this.callbacks = undefined;
  }

  private cleanupDom(): void {
    this.mountEl?.remove();
    this.overlayEl?.remove();
    this.styleEl?.remove();
    this.mountEl = undefined;
    this.overlayEl = undefined;
    this.svgEl = undefined;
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
  }

  private pointerInfo(ev: MouseEvent): ViewerPointerInfo | undefined {
    const container = this.container;
    if (!container) return undefined;
    const rect = container.getBoundingClientRect();
    const cssX = ev.clientX - rect.left;
    const cssY = ev.clientY - rect.top;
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
      hit: this.pickAtomAt(cssX, cssY),
    };
  }

  private attachListeners(): void {
    const container = this.container;
    if (!container) return;

    const onPointerDown: EventListener = (raw) => {
      const ev = raw as PointerEvent;
      const rect = container.getBoundingClientRect();
      this.pointerDown = {
        x: ev.clientX - rect.left,
        y: ev.clientY - rect.top,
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
    const onPointerUp: EventListener = () => {
      // keep moved distance for the click/contextmenu that follow
      window.setTimeout(() => {
        this.pointerDown = null;
      }, 0);
    };
    const onPointerLeave: EventListener = () => {
      this.callbacks?.onPointerLeave();
    };
    const wasDrag = (): boolean => !!this.pointerDown && this.pointerDown.moved >= 4;
    const onClick: EventListener = (raw) => {
      if (wasDrag()) return;
      const info = this.pointerInfo(raw as MouseEvent);
      if (info) this.callbacks?.onClick(info);
    };
    const onDoubleClick: EventListener = (raw) => {
      const info = this.pointerInfo(raw as MouseEvent);
      if (info) this.callbacks?.onDoubleClick(info);
    };
    const onContextMenu: EventListener = (raw) => {
      raw.preventDefault();
      if (wasDrag()) return;
      const info = this.pointerInfo(raw as MouseEvent);
      if (info) this.callbacks?.onContextMenu(info);
    };

    this.addListener(container, 'pointerdown', onPointerDown, true);
    this.addListener(container, 'pointermove', onPointerMove);
    this.addListener(container, 'pointerup', onPointerUp, true);
    this.addListener(container, 'pointerleave', onPointerLeave);
    this.addListener(container, 'click', onClick);
    this.addListener(container, 'dblclick', onDoubleClick);
    this.addListener(container, 'contextmenu', onContextMenu);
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
      const rawAtoms = this.extractRawAtoms(structure);
      if (!rawAtoms.length) throw new Error('No atoms were found in the structure.');
      const table = finalizeAtoms(objectId, rawAtoms);
      const posByKey = new Map<string, { x: number; y: number; z: number }>();
      for (const atom of table.atoms) {
        posByKey.set(atom.key, { x: atom.x, y: atom.y, z: atom.z });
      }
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
      });
      return { rawAtoms };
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

  private extractRawAtoms(structure: Structure): RawAtom[] {
    const raw: RawAtom[] = [];
    for (const unit of structure.units) {
      if (!Unit.isAtomic(unit)) continue;
      const elements = unit.elements;
      for (let i = 0; i < elements.length; i++) {
        const element = elements[i];
        const loc = StructureElement.Location.create(structure, unit, element);
        const chain = String(StructureProperties.chain.auth_asym_id(loc) ?? '');
        const resSeqRaw = Number(StructureProperties.residue.auth_seq_id(loc));
        const resSeq = Number.isFinite(resSeqRaw) ? resSeqRaw : 0;
        const insRaw = String(StructureProperties.residue.pdbx_PDB_ins_code(loc) ?? '');
        const insCode = insRaw && insRaw !== '.' && insRaw !== '?' ? insRaw : '';
        const resn = String(StructureProperties.atom.label_comp_id(loc) ?? '');
        const name = String(StructureProperties.atom.label_atom_id(loc) ?? '');
        const altRaw = String(StructureProperties.atom.label_alt_id(loc) ?? '');
        const altloc = altRaw && altRaw !== '.' && altRaw !== '?' ? altRaw : '';
        const elem = String(StructureProperties.atom.type_symbol(loc) ?? '');
        const x = Number(StructureProperties.atom.x(loc));
        const y = Number(StructureProperties.atom.y(loc));
        const z = Number(StructureProperties.atom.z(loc));
        const bRaw = Number(StructureProperties.atom.B_iso_or_equiv(loc));
        const bfactor = Number.isFinite(bRaw) ? bRaw : 0;
        const entityType = StructureProperties.entity.type(loc);
        raw.push({
          chain,
          resSeq,
          insCode,
          resn,
          name,
          altloc,
          elem,
          x: Number.isFinite(x) ? x : 0,
          y: Number.isFinite(y) ? y : 0,
          z: Number.isFinite(z) ? z : 0,
          isPolymer: entityType === 'polymer',
          isSolvent: entityType === 'water',
          bfactor,
        });
      }
    }
    return raw;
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
    if (this.latestProjection) {
      this.latestProjection = {
        ...this.latestProjection,
        objects: this.latestProjection.objects.filter((o) => o.objectId !== objectId),
      };
    }
    const nodes = this.objectNodes.get(objectId);
    this.objectNodes.delete(objectId);
    const refs = nodes ? [...nodes.refs] : [];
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
    this.background = projection.background || '#ffffff';
    this.lighting = projection.lighting || 'classic';
    this.objectVisible.clear();
    for (const obj of projection.objects) {
      this.objectVisible.set(obj.objectId, obj.visible);
    }
    this.applyViewSettings();
    if (!this.plugin) return;
    this.pendingProjection = projection;
    if (!this.syncing) {
      this.syncing = true;
      void this.runProjectionLoop();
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
    this.renderOverlay();
  }

  private objectSignature(obj: ViewerProjectionObject): string {
    const masks: Record<string, string[]> = {};
    for (const kind of REP_KINDS) {
      masks[kind] = [...(obj.masks[kind] ?? [])].sort();
    }
    const colors = [...obj.colors.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return JSON.stringify({ visible: obj.visible, masks, colors });
  }

  private async syncProjection(projection: ViewerProjection): Promise<void> {
    const plugin = this.plugin;
    if (!plugin) return;
    const byId = new Map(projection.objects.map((o) => [o.objectId, o]));
    const stale: string[] = [];
    for (const objId of this.objectNodes.keys()) {
      const record = this.records.get(objId);
      const obj = byId.get(objId);
      if (!record || !obj || this.objectSignature(obj) !== this.objectNodes.get(objId)?.signature) {
        stale.push(objId);
      }
    }
    // Delete stale projections (leaf-first order, then root-level rep refs).
    const staleRefs: string[] = [];
    for (const objId of stale) {
      const nodes = this.objectNodes.get(objId);
      if (nodes) staleRefs.push(...nodes.refs);
      this.objectNodes.delete(objId);
    }
    if (staleRefs.length > 0) await this.deleteRefs(staleRefs);

    for (const obj of projection.objects) {
      const record = this.records.get(obj.objectId);
      if (!record) continue;
      const signature = this.objectSignature(obj);
      if (this.objectNodes.get(obj.objectId)?.signature === signature) continue;
      if (!obj.visible) {
        this.objectNodes.set(obj.objectId, { refs: [], signature });
        continue;
      }
      try {
        const refs = await this.rebuildObject(obj, record);
        this.objectNodes.set(obj.objectId, { refs, signature });
      } catch (err) {
        this.reportError(`Failed to render ${record.name}: ${errMessage(err)}`);
      }
    }
  }

  private async rebuildObject(obj: ViewerProjectionObject, record: AdapterRecord): Promise<string[]> {
    const plugin = this.requirePlugin();
    const refs: string[] = [];
    for (const kind of REP_KINDS) {
      const maskKeys = obj.masks[kind];
      if (!maskKeys || maskKeys.size === 0) continue;
      const repType = REP_TRANSFORM[kind];
      const repParams = createStructureRepresentationParams(plugin, undefined, { type: repType as any });
      if (kind === 'surface') {
        const bundle = this.bundleForStructure(record.structure, maskKeys);
        if (!bundle) continue;
        const repRef = `ms/proj/${record.objectId}/surface/rep`;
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
            const transRef = `ms/proj/${record.objectId}/surface/transparency`;
            b.to(repRef).apply(
              StateTransforms.Representation.TransparencyStructureRepresentation3DFromBundle as any,
              { layers: [{ bundle: compBundle, value: 1 }] } as any,
              { ref: transRef },
            );
            refs.unshift(transRef);
          }
        }
        const layers = this.colorLayers(record.structure, obj.colors, null);
        if (layers.length > 0) {
          const overRef = `ms/proj/${record.objectId}/surface/overpaint`;
          b.to(repRef).apply(
            StateTransforms.Representation.OverpaintStructureRepresentation3DFromBundle as any,
            { layers } as any,
            { ref: overRef },
          );
          refs.unshift(overRef);
        }
        await b.commit();
        refs.push(repRef);
      } else {
        const bundle = this.bundleForStructure(record.structure, maskKeys);
        if (!bundle) continue;
        const compRef = `ms/proj/${record.objectId}/${kind}/comp`;
        const repRef = `ms/proj/${record.objectId}/${kind}/rep`;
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
        refs.push(repRef, compRef);
        // Overpaint bundles are resolved against the root structure by the
        // overpaint transform, so build them from the root structure as well
        // (matching the surface branch). Building from the component
        // sub-structure would mix hash/unit ids and only paint some atoms.
        const layers = this.colorLayers(record.structure, obj.colors, maskKeys);
        if (layers.length > 0) {
          const overRef = `ms/proj/${record.objectId}/${kind}/overpaint`;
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
    }
    // Deletion order: refs were built with children unshifted and parents pushed,
    // so reverse order would delete parents first. Reorder to children-first:
    refs.sort((a, b) => refDepth(b) - refDepth(a));
    return refs;
  }

  private keyAtLocation(structure: Structure, unit: Unit, elementIndex: any): string {
    const loc = StructureElement.Location.create(structure, unit, elementIndex);
    const chain = String(StructureProperties.chain.auth_asym_id(loc) ?? '');
    const resSeq = Number(StructureProperties.residue.auth_seq_id(loc));
    const insRaw = String(StructureProperties.residue.pdbx_PDB_ins_code(loc) ?? '');
    const insCode = insRaw && insRaw !== '.' && insRaw !== '?' ? insRaw : '';
    const resi = normalizeResi(Number.isFinite(resSeq) ? resSeq : 0, insCode);
    const resn = String(StructureProperties.atom.label_comp_id(loc) ?? '');
    const name = String(StructureProperties.atom.label_atom_id(loc) ?? '');
    const altRaw = String(StructureProperties.atom.label_alt_id(loc) ?? '');
    const altloc = altRaw && altRaw !== '.' && altRaw !== '?' ? altRaw : '';
    return makeAtomKey({ chain, resi, resn, name, altloc });
  }

  private bundleForStructure(structure: Structure, keys: ReadonlySet<string>): StructureElement.Bundle | undefined {
    const desired = new Set<string>();
    for (const key of keys) desired.add(stripDuplicateSuffix(key));
    if (desired.size === 0) return undefined;
    const groups: { unit: Unit; indices: number[] }[] = [];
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
    if (groups.length === 0) return undefined;
    try {
      const loci = StructureElement.Loci(
        structure,
        // Mol* brands UnitIndex as a number; the values built above are valid indices.
        groups.map((g) => ({ unit: g.unit, indices: OrderedSet.ofSortedArray(g.indices) as any })),
      );
      return StructureElement.Bundle.fromLoci(loci);
    } catch {
      return undefined;
    }
  }

  private colorLayers(
    structure: Structure,
    colors: ReadonlyMap<string, string>,
    restrictKeys: ReadonlySet<string> | null,
  ): { bundle: StructureElement.Bundle; color: Color; clear: boolean }[] {
    if (colors.size === 0) return [];
    const restrict = restrictKeys
      ? new Set([...restrictKeys].map(stripDuplicateSuffix))
      : null;
    const byColor = new Map<string, Set<string>>();
    for (const [key, hex] of colors) {
      const base = stripDuplicateSuffix(key);
      if (restrict && !restrict.has(base)) continue;
      let set = byColor.get(hex);
      if (!set) {
        set = new Set<string>();
        byColor.set(hex, set);
      }
      set.add(base);
    }
    const layers: { bundle: StructureElement.Bundle; color: Color; clear: boolean }[] = [];
    for (const [hex, keys] of byColor) {
      const bundle = this.bundleForStructure(structure, keys);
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
    if (this.appliedBackground === hex && this.appliedLighting === this.lighting) return;
    this.appliedBackground = hex;
    this.appliedLighting = this.lighting;
    const preset = this.lighting;
    try {
      // Canvas3D.setProps accepts a recipe function and runs it through immer;
      // mutate the draft in place (returning a fresh object triggers immer's
      // "no draft" warning and drops untouched props).
      plugin.canvas3d.setProps((draft: any) => {
        const color = parseHexColor(hex);
        draft.postprocessing.background = {
          variant: {
            name: 'horizontalGradient',
            params: { topColor: color, bottomColor: color, ratio: 0.5, coverage: 'viewport' },
          },
        };
        if (preset === 'outline' || preset === 'publication') {
          draft.postprocessing.outline = {
            name: 'on',
            params: { scale: 1, threshold: 0.33, color: Color(0x000000), includeTransparent: false },
          };
        } else {
          draft.postprocessing.outline = { name: 'off', params: {} };
        }
        if (preset === 'soft-shadows' || preset === 'publication') {
          draft.postprocessing.shadow = {
            name: 'on',
            params: { steps: 16, maxDistance: 10, tolerance: 0.8 },
          };
        } else {
          draft.postprocessing.shadow = { name: 'off', params: {} };
        }
        if (preset === 'flat') {
          draft.renderer.interiorDarkening = 0;
          draft.renderer.ambientIntensity = 0.9;
        } else {
          draft.renderer.interiorDarkening = 0.5;
          draft.renderer.ambientIntensity = 0.4;
        }
      });
    } catch (err) {
      this.reportError(`Failed to apply background or lighting preset: ${errMessage(err)}`);
    }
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
    if (!plugin || !canvas3d || !this.isSceneReady()) return;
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
    if (!this.flushPendingCamera() && this.autoFramePending) {
      // A cleared project got its first visible scene: frame it. Mol*'s own
      // reset-on-scene-change is disabled after the first scene
      // (`manualReset`), so the app has to issue the reset explicitly.
      if (this.applyCameraNow(undefined)) this.autoFramePending = false;
    }
  }

  /**
   * Applies a camera snapshot immediately, bypassing Mol*'s deferred
   * `requestCameraReset` queue. That queue is resolved on the next canvas
   * commit, where the request is silently dropped whenever the visible scene
   * radius is 0 — which happens while representations are being rebuilt (e.g.
   * a `show` command followed immediately by `zoom`). Applying the target
   * camera state directly keeps the request deterministic.
   *
   * `snapshot === undefined` resets the camera to frame the visible scene.
   * Returns false when the scene is not ready to be framed.
   */
  private applyCameraNow(snapshot?: unknown): boolean {
    const plugin = this.plugin;
    const canvas3d: any = plugin?.canvas3d;
    const camera: any = canvas3d?.camera;
    if (!plugin || !canvas3d || !camera) return false;
    try {
      if (snapshot === undefined) {
        const sphere = this.visibleSceneSphere();
        if (sphere.count === 0 || !(sphere.radius > 0)) return false;
        const focus = camera.getFocus(sphere.center, sphere.radius);
        const factor = Number(canvas3d.props?.sceneRadiusFactor ?? 1);
        const radiusMax = Math.max(sphere.radius * factor, 0.01);
        camera.setState({ ...focus, radiusMax }, 0);
      } else {
        camera.setState(snapshot as any, 0);
      }
    } catch (err) {
      this.reportError(`Failed to apply camera: ${errMessage(err)}`);
      return false;
    }
    return true;
  }

  private flushPendingCamera(): boolean {
    const pending = this.pendingCamera;
    if (!pending || !this.plugin?.canvas3d) return false;
    if (!this.isSceneReady()) return false;
    if (!this.applyCameraNow(pending.snapshot)) return false;
    this.pendingCamera = undefined;
    this.autoFramePending = false;
    return true;
  }

  private queueCamera(snapshot?: unknown): void {
    this.pendingCamera = { snapshot };
    this.flushPendingCamera();
  }

  private projectPoint(x: number, y: number, z: number): { x: number; y: number; depth: number } | undefined {
    const plugin = this.plugin;
    const container = this.container;
    const camera = plugin?.canvas3d?.camera;
    if (!plugin || !container || !camera) return undefined;
    const canvas = container.querySelector('canvas') as HTMLCanvasElement | null;
    if (!canvas) return undefined;
    const cam: any = camera;
    const out: any = [0, 0, 0, 0];
    try {
      cam.project(out, [x, y, z]);
    } catch {
      return undefined;
    }
    if (!out || out[3] <= 0) return undefined;
    const vp = cam.viewport as { x: number; y: number; width: number; height: number };
    if (!vp || vp.width <= 0 || vp.height <= 0) return undefined;
    const canvasRect = canvas.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const sx = canvasRect.width / vp.width;
    const sy = canvasRect.height / vp.height;
    const cssX = canvasRect.left - containerRect.left + (out[0] - vp.x) * sx;
    const cssY = canvasRect.top - containerRect.top + canvasRect.height - (out[1] - vp.y) * sy;
    return { x: cssX, y: cssY, depth: out[2] };
  }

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

  private pickInternal(
    cssX: number,
    cssY: number,
    maxDistance: number,
    predicate?: (atom: AtomRecord) => boolean,
  ): ViewerFoundAtom | undefined {
    let best: { hit: ViewerAtomHit; atom: AtomRecord; distance: number; depth: number } | undefined;
    for (const record of this.records.values()) {
      if (this.objectVisible.get(record.objectId) === false) continue;
      const visible = this.visibleKeySet(record.objectId);
      // A visible object whose every representation mask is empty has no
      // atoms left to pick or snap to (e.g. after "hide everything").
      if (visible && visible.size === 0) continue;
      for (const atom of record.atoms) {
        if (predicate && !predicate(atom)) continue;
        if (visible && !visible.has(stripDuplicateSuffix(atom.key))) continue;
        const proj = this.projectPoint(atom.x, atom.y, atom.z);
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
    let pos = record.posByKey.get(key);
    if (!pos) {
      // Allow duplicate-suffixed keys to resolve to their base atom.
      const base = stripDuplicateSuffix(key);
      for (const [k, p] of record.posByKey) {
        if (stripDuplicateSuffix(k) === base) {
          pos = p;
          break;
        }
      }
    }
    if (!pos) return undefined;
    const proj = this.projectPoint(pos.x, pos.y, pos.z);
    return proj ? { x: proj.x, y: proj.y } : undefined;
  }

  focusSelection(selection: Map<string, Set<string>>, options?: ViewerFocusOptions): void {
    const plugin = this.plugin;
    const camera: any = plugin?.canvas3d?.camera;
    if (!plugin || !camera) return;
    const points: { x: number; y: number; z: number }[] = [];
    for (const [objId, keys] of selection) {
      const record = this.records.get(objId);
      if (!record) continue;
      const base = new Set([...keys].map(stripDuplicateSuffix));
      for (const atom of record.atoms) {
        if (base.has(stripDuplicateSuffix(atom.key))) points.push({ x: atom.x, y: atom.y, z: atom.z });
      }
    }
    if (points.length === 0) return;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (const p of points) {
      cx += p.x;
      cy += p.y;
      cz += p.z;
    }
    cx /= points.length;
    cy /= points.length;
    cz /= points.length;
    let radius = 0;
    for (const p of points) {
      const d = Math.hypot(p.x - cx, p.y - cy, p.z - cz);
      if (d > radius) radius = d;
    }
    const snap = camera.getSnapshot() as any;
    if (!snap) return;
    const oldTarget = snap.target as number[];
    const oldPosition = snap.position as number[];
    let dx = oldPosition[0] - oldTarget[0];
    let dy = oldPosition[1] - oldTarget[1];
    let dz = oldPosition[2] - oldTarget[2];
    let len = Math.hypot(dx, dy, dz);
    if (len < 1e-6) {
      dx = 0;
      dy = 0;
      dz = 1;
      len = 1;
    }
    dx /= len;
    dy /= len;
    dz /= len;
    const buffer = Math.max(0, options?.buffer ?? 0);
    if (options?.centerOnly) {
      const shiftX = cx - oldTarget[0];
      const shiftY = cy - oldTarget[1];
      const shiftZ = cz - oldTarget[2];
      this.queueCamera({
        target: [cx, cy, cz],
        position: [oldPosition[0] + shiftX, oldPosition[1] + shiftY, oldPosition[2] + shiftZ],
      });
      return;
    }
    const fov = Number(snap.fov) > 0 ? Number(snap.fov) : 0.7;
    const distance = ((radius + buffer + 0.5) / Math.max(Math.sin(fov / 2), 0.05)) * 1.05;
    this.queueCamera({
      target: [cx, cy, cz],
      position: [cx + dx * distance, cy + dy * distance, cz + dz * distance],
      radius: Math.max(radius + buffer, 0.5),
    });
  }

  resetCamera(): void {
    this.queueCamera(undefined);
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
    const background =
      options?.background === undefined ? undefined : normalizeBackgroundSetting(options.background);
    if (!useScale && background === undefined) return helper.getImageDataUri();

    const previousValues = helper.behaviors.values.value;
    if (useScale) {
      const base = helper.getSizeAndViewport();
      helper.behaviors.values.next({
        ...previousValues,
        resolution: {
          name: 'custom',
          params: {
            width: Math.max(1, Math.round(base.width * scale)),
            height: Math.max(1, Math.round(base.height * scale)),
          },
        },
      });
    }
    const previousBackground = this.background;
    if (background !== undefined) {
      this.background = background;
      this.appliedBackground = null;
      this.applyViewSettings();
    }
    try {
      return await helper.getImageDataUri();
    } finally {
      if (background !== undefined) {
        this.background = previousBackground;
        this.appliedBackground = null;
        this.applyViewSettings();
      }
      if (useScale) helper.behaviors.values.next(previousValues);
    }
  }

  // ---------------------------------------------------------------------------
  // Local X-ray (sidechain sticks around hovered measurement atom)

  setXRay(selection: Map<string, Set<string>> | null): void {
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
          const repParams = createStructureRepresentationParams(plugin, undefined, { type: 'ball-and-stick' as any });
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
  // Overlay DOM (labels, measurement lines, pocket markers)

  private renderOverlay(): void {
    const svg = this.svgEl;
    const proj = this.latestProjection;
    if (!svg) return;
    if (!proj) {
      if (this.lastOverlayContent) {
        svg.innerHTML = '';
        this.lastOverlayContent = '';
      }
      return;
    }
    // Lines and markers are always drawn; only text labels go through the
    // collision layout so the overlay keeps its geometry but stops stacking
    // unreadable glyphs on top of each other.
    const parts: { markup: string; label?: OverlayLabelCandidate }[] = [];
    const labels: OverlayLabelCandidate[] = [];
    const addLabel = (candidate: OverlayLabelCandidate, markup: string): void => {
      labels.push(candidate);
      parts.push({ markup, label: candidate });
    };

    for (const obj of proj.objects) {
      if (!obj.visible || obj.labels.size === 0) continue;
      for (const [key, text] of obj.labels) {
        const pt = this.projectAtom(obj.objectId, key);
        if (!pt) continue;
        const x = pt.x + 6;
        const baseline = pt.y - 5;
        addLabel(
          { text, x, baseline, priority: OVERLAY_LABEL_PRIORITY.atom },
          `<text class="ms-overlay-atom-label" x="${fmt(x)}" y="${fmt(baseline)}">${escapeXml(text)}</text>`,
        );
      }
    }
    for (const overlay of proj.overlays) {
      if (!overlay.visible) continue;
      const lineLabelPriority =
        overlay.kind === 'measurement'
          ? OVERLAY_LABEL_PRIORITY.measurement
          : OVERLAY_LABEL_PRIORITY.interaction;
      for (const seg of overlay.segments) {
        const from = this.projectAtom(seg.from.objectId, seg.from.key);
        const to = this.projectAtom(seg.to.objectId, seg.to.key);
        if (!from || !to) continue;
        parts.push({
          markup: `<line class="ms-overlay-line" data-overlay-id="${escapeXml(overlay.id)}" x1="${fmt(from.x)}" y1="${fmt(from.y)}" x2="${fmt(to.x)}" y2="${fmt(to.y)}" stroke="${escapeXml(overlay.color)}" stroke-width="2"${seg.dashed ? ' stroke-dasharray="5 4"' : ''} />`,
        });
        const label = seg.label;
        if (label) {
          const mx = (from.x + to.x) / 2;
          const my = (from.y + to.y) / 2;
          const x = mx + 4;
          const baseline = my - 4;
          addLabel(
            { text: label, x, baseline, priority: lineLabelPriority },
            `<text class="ms-overlay-line-label" x="${fmt(x)}" y="${fmt(baseline)}">${escapeXml(label)}</text>`,
          );
        }
      }
      for (const m of overlay.markers) {
        const pt = this.projectPoint(m.x, m.y, m.z);
        if (!pt) continue;
        parts.push({
          markup: `<circle class="ms-overlay-marker" data-overlay-id="${escapeXml(overlay.id)}" cx="${fmt(pt.x)}" cy="${fmt(pt.y)}" r="5" fill="${escapeXml(m.color)}" stroke="#ffffff" stroke-width="1.5" />`,
        });
        const x = pt.x + 8;
        const baseline = pt.y + 4;
        addLabel(
          { text: m.label, x, baseline, priority: OVERLAY_LABEL_PRIORITY.pocketMarker },
          `<text class="ms-overlay-marker-label" x="${fmt(x)}" y="${fmt(baseline)}">${escapeXml(m.label)}</text>`,
        );
      }
    }
    const { accepted } = layoutOverlayLabels(labels, this.overlayViewport());
    const acceptedLabels = new Set<OverlayLabelCandidate>(accepted);
    let content = '';
    for (const part of parts) {
      if (!part.label || acceptedLabels.has(part.label)) content += part.markup;
    }
    if (content !== this.lastOverlayContent) {
      svg.innerHTML = content;
      this.lastOverlayContent = content;
    }
  }

  private overlayViewport(): { width: number; height: number } {
    const rect = this.container?.getBoundingClientRect();
    if (!rect) return { width: 0, height: 0 };
    return { width: rect.width, height: rect.height };
  }
}

function refDepth(ref: string): number {
  return ref.split('/').length;
}
