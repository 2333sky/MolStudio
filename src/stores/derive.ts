import {
  cloneSelection,
  selectionSize,
  selectionToAtomSets,
  type AtomSelection,
} from '../domain/atoms';
import {
  REP_KINDS,
  findObject,
  statusOfResult,
  type DomainObject,
  type DomainState,
} from '../domain/state';
import type {
  AnalysisResultView,
  ChainSequenceView,
  CommandSource,
  ConsoleEntry,
  ContextMenuState,
  DrawerTab,
  InteractionProfile,
  LightingPreset,
  MeasurementKind,
  MousePreset,
  NamedSelectionView,
  OutlinerRow,
  OverlayInfo,
  PickGranularity,
  RepKind,
  SelectMode,
  ResultColumn,
  SelectionSummary,
  SequenceResidueView,
  SnapInfo,
  StudioObject,
  StudioViewState,
  TargetRef,
  ToastInfo,
  ToolId,
} from '../domain/types';
import { countSelectionResidues } from '../selection/evaluate';
import { residueOneLetter } from '../domain/constants';
import { computeMeasurement } from '../tools/geometry';
import { listRecipes } from '../tools/recipes';
import type {
  ViewerOverlayMarker,
  ViewerOverlaySegment,
  ViewerProjection,
  ViewerProjectionObject,
  ViewerProjectionOverlay,
} from '../engine/types';

export interface DeriveInput {
  domain: DomainState;
  viewerReady: boolean;
  busy: { label: string; progress?: number } | null;
  consoleLog: ConsoleEntry[];
  scriptLines: string[];
  events: import('../domain/types').CommandEventLogEntry[];
  commandHistory: string[];
  ghostEcho: string | null;
  activeTool: ToolId | null;
  toolPanel: ToolId | null;
  pickGranularity: PickGranularity;
  pickMode: SelectMode;
  measureKind: MeasurementKind;
  measurePicks: string[];
  snap: SnapInfo | null;
  xrayPeek: boolean;
  profile: InteractionProfile;
  drawer: { open: boolean; tab: DrawerTab };
  rightCollapsed: boolean;
  sequenceVisible: boolean;
  contextMenu: ContextMenuState | null;
  toast: ToastInfo | null;
  canUndo: boolean;
  canRedo: boolean;
  activeResultId: string | null;
  dirty: boolean;
}

function toStudioObject(o: DomainObject): StudioObject {
  const elementCounts = new Map<string, number>();
  for (const atom of o.atoms) {
    const elem = atom.elem.toUpperCase();
    elementCounts.set(elem, (elementCounts.get(elem) ?? 0) + 1);
  }
  const elements = [...elementCounts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([elem]) => elem);
  return {
    id: o.id,
    name: o.name,
    format: o.format,
    atomCount: o.atoms.length,
    residueCount: o.residueCount,
    chains: [...o.chains],
    ligandInstances: o.ligandInstances.map((lig) => ({ ...lig })),
    sourceUrl: o.sourceUrl,
    sourceHash: o.sourceHash,
    revision: o.revision,
    hasLigand: o.hasLigand,
    hasPlddt: o.hasPlddt,
    elements,
    superposed: Boolean(o.superpose),
  };
}

function dominantColor(colors: ReadonlyMap<string, string> | undefined, keys: Iterable<string>): { color: string | null; mixed: boolean } {
  if (!colors || colors.size === 0) return { color: null, mixed: false };
  const counts = new Map<string, number>();
  for (const key of keys) {
    const hex = colors.get(key);
    if (!hex) continue;
    counts.set(hex, (counts.get(hex) ?? 0) + 1);
  }
  if (counts.size === 0) return { color: null, mixed: false };
  let best = '';
  let bestN = -1;
  const sorted = [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [hex, n] of sorted) {
    if (n > bestN) {
      best = hex;
      bestN = n;
    }
  }
  return { color: best, mixed: counts.size > 1 };
}

function activeRepsFor(masks: Record<RepKind, Set<string>> | undefined, keys?: ReadonlySet<string>): RepKind[] {
  if (!masks) return [];
  const out: RepKind[] = [];
  for (const kind of REP_KINDS) {
    const set = masks[kind];
    if (!set || set.size === 0) continue;
    if (!keys) {
      out.push(kind);
      continue;
    }
    let found = false;
    for (const key of keys) {
      if (set.has(key)) {
        found = true;
        break;
      }
    }
    if (found) out.push(kind);
  }
  return out;
}

function selectionTouches(selection: AtomSelection, objectId: string, keys?: ReadonlySet<string>): boolean {
  const set = selection.get(objectId);
  if (!set || set.size === 0) return false;
  if (!keys) return true;
  for (const key of keys) if (set.has(key)) return true;
  return false;
}

function objectKeys(object: DomainObject): Set<string> {
  const keys = new Set<string>();
  for (const atom of object.atoms) keys.add(atom.key);
  return keys;
}

export function deriveOutliner(domain: DomainState): OutlinerRow[] {
  const rows: OutlinerRow[] = [];
  const anyVisible = domain.objects.some((o) => domain.objectVisible.get(o.id) !== false);
  const allMasks: Record<RepKind, Set<string>> = {
    cartoon: new Set(),
    sticks: new Set(),
    spheres: new Set(),
    surface: new Set(),
    lines: new Set(),
  };
  for (const obj of domain.objects) {
    const rec = domain.masks.get(obj.id);
    if (!rec) continue;
    for (const kind of REP_KINDS) for (const key of rec[kind]) allMasks[kind].add(`${obj.id}|${key}`);
  }
  const allReps: RepKind[] = [];
  for (const kind of REP_KINDS) if (allMasks[kind].size > 0) allReps.push(kind);
  rows.push({
    id: 'all',
    kind: 'all',
    label: 'all',
    depth: 0,
    target: { kind: 'all' },
    visible: anyVisible,
    color: null,
    colorMixed: true,
    activeReps: allReps,
    // The virtual `all` row never shows a selected/partial state.
    selectionActive: false,
  });

  for (const obj of domain.objects) {
    const objMasks = domain.masks.get(obj.id);
    const objColors = domain.colors.get(obj.id);
    const visible = domain.objectVisible.get(obj.id) !== false;
    const keys = objectKeys(obj);
    const dom = dominantColor(objColors, keys);
    rows.push({
      id: `obj:${obj.id}`,
      kind: 'object',
      label: obj.name,
      depth: 0,
      target: { kind: 'object', objectId: obj.id },
      visible,
      color: dom.color,
      colorMixed: dom.mixed,
      activeReps: activeRepsFor(objMasks),
      selectionActive: selectionTouches(domain.currentSelection, obj.id),
      atomCount: obj.atoms.length,
      residueCount: obj.residueCount,
    });
  }

  const selectedCount = selectionSize(domain.currentSelection);
  if (selectedCount > 0) {
    const selColorSet = new Set<string>();
    const selRepsSet = new Set<RepKind>();
    for (const [objId, keys] of domain.currentSelection) {
      const colors = domain.colors.get(objId);
      const rec = domain.masks.get(objId);
      for (const key of keys) {
        const hex = colors?.get(key);
        if (hex) selColorSet.add(hex);
        if (rec) {
          for (const kind of REP_KINDS) if (rec[kind].has(key)) selRepsSet.add(kind);
        }
      }
    }
    rows.push({
      id: 'sele',
      kind: 'selection',
      label: '(sele)',
      depth: 0,
      target: { kind: 'current-selection' },
      visible: true,
      color: selColorSet.size > 0 ? [...selColorSet].sort()[0] : null,
      colorMixed: selColorSet.size > 1,
      activeReps: REP_KINDS.filter((kind) => selRepsSet.has(kind)),
      selectionActive: true,
      atomCount: selectedCount,
    });
  }

  for (const sel of domain.selections) {
    let count = 0;
    const memberKeys: string[] = [];
    for (const [objId, keys] of sel.members) {
      count += keys.size;
      for (const key of keys) memberKeys.push(`${objId}|${key}`);
    }
    let color: string | null = null;
    let mixed = false;
    const seen = new Set<string>();
    for (const [objId, keys] of sel.members) {
      const colors = domain.colors.get(objId);
      if (!colors) continue;
      for (const key of keys) {
        const hex = colors.get(key);
        if (hex) seen.add(hex);
      }
    }
    if (seen.size > 0) {
      color = [...seen].sort()[0];
      mixed = seen.size > 1;
    }
    let reps: RepKind[] = [];
    for (const kind of REP_KINDS) {
      let found = false;
      for (const [objId, keys] of sel.members) {
        const rec = domain.masks.get(objId);
        if (!rec) continue;
        for (const key of keys) {
          if (rec[kind].has(key)) {
            found = true;
            break;
          }
        }
        if (found) break;
      }
      if (found) reps.push(kind);
    }
    rows.push({
      id: `sel:${sel.id}`,
      kind: 'named-selection',
      label: sel.name,
      depth: 0,
      target: { kind: 'named-selection', selectionId: sel.id },
      visible: true,
      color,
      colorMixed: mixed,
      activeReps: reps,
      selectionActive: false,
      atomCount: count,
      residueCount: countSelectionResidues(sel.members, domain.objects),
      expression: sel.expression,
      highlighted: sel.highlightEnabled,
    });
  }

  return rows;
}

export function deriveView(input: DeriveInput): StudioViewState {
  const { domain } = input;
  const objects = domain.objects.map(toStudioObject);
  const namedSelections: NamedSelectionView[] = domain.selections.map((sel) => ({
    id: sel.id,
    name: sel.name,
    expression: sel.expression,
    atomCount: selectionSize(sel.members),
    residueCount: countSelectionResidues(sel.members, domain.objects),
    source: sel.source,
    highlightEnabled: sel.highlightEnabled,
  }));
  const members = selectionToAtomSets(domain.currentSelection, (id) => findObject(domain, id)?.revision ?? 1);
  const selection: SelectionSummary = {
    atomCount: selectionSize(domain.currentSelection),
    residueCount: countSelectionResidues(domain.currentSelection, domain.objects),
    members,
  };
  const results: AnalysisResultView[] = domain.results.map((r) => ({
    id: r.id,
    tool: r.tool,
    title: r.title,
    subtitle: r.subtitle,
    status: statusOfResult(r, domain),
    columns: r.columns.map((c: ResultColumn) => ({ ...c })),
    rows: r.rows.map((row) => ({
      id: row.id,
      values: { ...row.values },
      target: { kind: 'result-row', resultId: r.id, rowId: row.id } as TargetRef,
    })),
    overlayId: r.overlayId,
    warnings: [...r.warnings],
    canExportCsv: r.canExportCsv,
    canSaveSelection: r.canSaveSelection,
    canShowSticks: r.canShowSticks,
  }));
  const overlays: OverlayInfo[] = domain.overlays.map((o) => ({
    id: o.id,
    label: o.label,
    kind: o.kind,
    visible: o.visible,
    resultId: o.resultId,
  }));
  const activeResultId =
    input.activeResultId && domain.results.some((r) => r.id === input.activeResultId)
      ? input.activeResultId
      : null;
  let atoms = 0;
  let residues = 0;
  for (const obj of domain.objects) {
    atoms += obj.atoms.length;
    residues += obj.residueCount;
  }
  const chains: StudioViewState['chains'] = [];
  const sequences: ChainSequenceView[] = [];
  for (const obj of domain.objects) {
    const sel = domain.currentSelection.get(obj.id);
    const residueMaps = new Map<string, Map<string, SequenceResidueView>>();
    for (const chain of obj.chains) residueMaps.set(chain, new Map());
    for (const atom of obj.atoms) {
      if (atom.isSolvent) continue;
      const residues = residueMaps.get(atom.chain);
      if (!residues) continue;
      let entry = residues.get(atom.residueKey);
      if (!entry) {
        const oneLetter = residueOneLetter(atom.resn);
        entry = {
          resi: atom.resi,
          resn: atom.resn,
          // Non-standard residues (ligands, waters, modified residues) show
          // their residue name instead of an opaque 'X'.
          code: oneLetter === 'X' ? atom.resn : oneLetter,
          selected: false,
          polymer: atom.isPolymer,
        };
        residues.set(atom.residueKey, entry);
      }
      if (sel?.has(atom.key)) entry.selected = true;
    }
    for (const chain of obj.chains) {
      let atomCount = 0;
      let selectedAtomCount = 0;
      for (const atom of obj.atoms) {
        if (atom.chain !== chain) continue;
        atomCount++;
        if (sel?.has(atom.key)) selectedAtomCount++;
      }
      if (atomCount > 0) chains.push({ objectId: obj.id, chain, atomCount, selectedAtomCount });
      const residues = residueMaps.get(chain);
      if (residues && residues.size > 0) {
        sequences.push({ objectId: obj.id, chain, residues: [...residues.values()] });
      }
    }
  }
  const recipes = listRecipes({ objects: domain.objects, currentSelection: domain.currentSelection });

  return {
    ready: true,
    viewerReady: input.viewerReady,
    busy: input.busy,
    objects,
    outliner: deriveOutliner(domain),
    chains,
    sequences,
    namedSelections,
    selection,
    results,
    activeResultId,
    overlays,
    consoleLog: input.consoleLog,
    scriptLines: input.scriptLines,
    events: input.events,
    commandHistory: input.commandHistory,
    ghostEcho: input.ghostEcho,
    activeTool: input.activeTool,
    toolPanel: input.toolPanel,
    pickGranularity: input.pickGranularity,
    pickMode: input.pickMode,
    measureKind: input.measureKind,
    measurePicks: input.measurePicks,
    snap: input.snap,
    xrayPeek: input.xrayPeek,
    profile: input.profile,
    lighting: { ...domain.lighting },
    clipping: { ...domain.clipping },
    cameraMode: domain.cameraMode,
    stickRadius: domain.stickRadius,
    scenes: domain.scenes.map((s) => ({
      id: s.id,
      name: s.name,
      createdAt: s.createdAt,
      hasCamera: s.camera !== null,
      clipping: { ...s.clipping },
    })),
    drawer: input.drawer,
    rightCollapsed: input.rightCollapsed,
    sequenceVisible: input.sequenceVisible,
    contextMenu: input.contextMenu,
    toast: input.toast,
    canUndo: input.canUndo,
    canRedo: input.canRedo,
    recipes,
    project: { name: domain.projectName, dirty: input.dirty },
    stats: { atoms, residues, objects: domain.objects.length },
  };
}

// ---------------------------------------------------------------------------
// Projection of domain state for the 3D viewer (ViewerProjection)

function atomsOfSelection(domain: DomainState, selection: AtomSelection): { object: DomainObject; key: string }[] {
  const out: { object: DomainObject; key: string }[] = [];
  for (const [objId, keys] of selection) {
    const obj = findObject(domain, objId);
    if (!obj) continue;
    for (const key of keys) out.push({ object: obj, key });
  }
  return out;
}

// Measurement labels are recomputed from current atom coordinates so that
// transforms (e.g. superpose) keep the displayed value in sync with geometry.
// Falls back to the stored value when atoms are gone or geometry is degenerate.
function measurementLabel(domain: DomainState, m: DomainState['measurements'][number]): string {
  let value = m.value;
  let unit = m.unit;
  try {
    const points = m.atoms.map((ref) => {
      const atom = findObject(domain, ref.objectId)?.byKey.get(ref.key);
      if (!atom) throw new Error('atom missing');
      return { x: atom.x, y: atom.y, z: atom.z };
    });
    const live = computeMeasurement(m.kind, points);
    value = live.value;
    unit = live.unit;
  } catch {
    // keep stored value
  }
  return `${value.toFixed(2)}${unit === '°' ? '°' : ' Å'}`;
}

function overlaySegments(domain: DomainState, overlayId: string): ViewerOverlaySegment[] {
  const segments: ViewerOverlaySegment[] = [];
  const measurements = domain.measurements.filter((m) => m.overlayId === overlayId);
  for (const m of measurements) {
    if (m.atoms.length < 2) continue;
    const label = measurementLabel(domain, m);
    if (m.kind === 'dihedral' && m.atoms.length >= 4) {
      segments.push({ from: { objectId: m.atoms[0].objectId, key: m.atoms[0].key }, to: { objectId: m.atoms[1].objectId, key: m.atoms[1].key }, dashed: true });
      segments.push({ from: { objectId: m.atoms[1].objectId, key: m.atoms[1].key }, to: { objectId: m.atoms[2].objectId, key: m.atoms[2].key }, label, dashed: false });
      segments.push({ from: { objectId: m.atoms[2].objectId, key: m.atoms[2].key }, to: { objectId: m.atoms[3].objectId, key: m.atoms[3].key }, dashed: true });
    } else if (m.kind === 'angle' && m.atoms.length >= 3) {
      segments.push({ from: { objectId: m.atoms[0].objectId, key: m.atoms[0].key }, to: { objectId: m.atoms[1].objectId, key: m.atoms[1].key }, dashed: true });
      segments.push({ from: { objectId: m.atoms[1].objectId, key: m.atoms[1].key }, to: { objectId: m.atoms[2].objectId, key: m.atoms[2].key }, label, dashed: false });
    } else {
      segments.push({
        from: { objectId: m.atoms[0].objectId, key: m.atoms[0].key },
        to: { objectId: m.atoms[1].objectId, key: m.atoms[1].key },
        label,
      });
    }
  }
  // Interaction result rows: draw one segment between ligand and protein atom.
  for (const result of domain.results) {
    if (result.overlayId !== overlayId || result.tool !== 'interactions') continue;
    for (const row of result.rows) {
      let ligand: { objectId: string; key: string } | undefined;
      let protein: { objectId: string; key: string } | undefined;
      for (const [objId, keys] of row.members) {
        const obj = findObject(domain, objId);
        if (!obj) continue;
        for (const key of keys) {
          const atom = obj.byKey.get(key);
          if (!atom) continue;
          if (atom.isOrganic && !ligand) ligand = { objectId: objId, key };
          else if (atom.isPolymer && !protein) protein = { objectId: objId, key };
        }
      }
      if (ligand && protein) {
        segments.push({
          from: ligand,
          to: protein,
          label: String(row.values.interaction ?? ''),
          dashed: true,
        });
      }
    }
  }
  return segments;
}

function overlayMarkers(domain: DomainState, overlayId: string): ViewerOverlayMarker[] {
  const markers: ViewerOverlayMarker[] = [];
  const overlay = domain.overlays.find((o) => o.id === overlayId);
  if (!overlay || overlay.kind !== 'pocket') return markers;
  // One marker at the centroid of each pocket residue.
  interface Group {
    objId: string;
    residueKey: string;
    label: string;
    xs: number[];
    ys: number[];
    zs: number[];
  }
  const groups = new Map<string, Group>();
  for (const [objId, keys] of overlay.members) {
    const obj = findObject(domain, objId);
    if (!obj) continue;
    for (const key of keys) {
      const atom = obj.byKey.get(key);
      if (!atom) continue;
      const gk = `${objId}|${atom.residueKey}`;
      let g = groups.get(gk);
      if (!g) {
        g = {
          objId,
          residueKey: atom.residueKey,
          label: `${atom.resn} ${atom.chain}:${atom.resi}`,
          xs: [],
          ys: [],
          zs: [],
        };
        groups.set(gk, g);
      }
      g.xs.push(atom.x);
      g.ys.push(atom.y);
      g.zs.push(atom.z);
    }
  }
  for (const g of groups.values()) {
    const n = g.xs.length || 1;
    const x = g.xs.reduce((a, b) => a + b, 0) / n;
    const y = g.ys.reduce((a, b) => a + b, 0) / n;
    const z = g.zs.reduce((a, b) => a + b, 0) / n;
    markers.push({ x, y, z, label: g.label, color: overlay.color });
  }
  return markers;
}

export function deriveProjection(domain: DomainState): ViewerProjection {
  const objects: ViewerProjectionObject[] = domain.objects.map((obj) => {
    const rec = domain.masks.get(obj.id);
    const masks: Record<RepKind, ReadonlySet<string>> = {
      cartoon: rec ? rec.cartoon : new Set<string>(),
      sticks: rec ? rec.sticks : new Set<string>(),
      spheres: rec ? rec.spheres : new Set<string>(),
      surface: rec ? rec.surface : new Set<string>(),
      lines: rec ? rec.lines : new Set<string>(),
    };
    return {
      objectId: obj.id,
      visible: domain.objectVisible.get(obj.id) !== false,
      masks,
      colors: domain.colors.get(obj.id) ?? new Map<string, string>(),
      labels: domain.labels.get(obj.id) ?? new Map<string, string>(),
    };
  });
  const overlays: ViewerProjectionOverlay[] = domain.overlays.map((o) => ({
    id: o.id,
    kind: o.kind,
    visible: o.visible,
    color: o.color,
    label: o.label,
    segments: overlaySegments(domain, o.id),
    markers: overlayMarkers(domain, o.id),
  }));
  return {
    objects,
    overlays,
    background: domain.lighting.background,
    lighting: domain.lighting.preset as LightingPreset,
    clipping: { ...domain.clipping },
    cameraMode: domain.cameraMode,
    stickRadius: domain.stickRadius,
  };
}

export type { CommandSource, MousePreset };
export { cloneSelection };
