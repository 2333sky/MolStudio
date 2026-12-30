import {
  cloneSelection,
  selectionSize,
  selectionToAtomSets,
  type AtomRecord,
  type AtomSelection,
} from '../domain/atoms';
import {
  REP_KINDS,
  findObject,
  statusOfResult,
  type DomainObject,
  type DomainState,
} from '../domain/state';
import { syncGraphicsWithViewSettings } from '../domain/graphicsSettings';
import { cloneSurfaceColoring } from '../domain/surfaceColoring';
import { cloneFieldReports } from '../domain/electrostatics/report';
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
import { clearInteractionTypes, setInteractionTypes } from '../app/interactionTypes';
import { computeMeasurement } from '../tools/geometry';
import { listRecipes } from '../tools/recipes';
import type {
  ViewerMeasurement,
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
  toolPanel: ToolId | string | null;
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
  /** Atoms a linked table or chart is hovering; highlight only, never selection. */
  hover?: AtomSelection | null;
}

// `DomainObject.atoms` is copy-on-write immutable (same contract as
// `bondGraphCache` in selection/evaluate.ts), so element summaries and the
// all-atom key set can be cached per array reference.
const elementsByAtomsCache = new WeakMap<AtomRecord[], string[]>();
const objectKeysCache = new WeakMap<AtomRecord[], ReadonlySet<string>>();

interface ResidueSequenceTemplate {
  resi: string;
  resn: string;
  code: string;
  polymer: boolean;
}

interface ChainSequenceTemplateEntry {
  atomCount: number;
  templates: ResidueSequenceTemplate[];
  indexByResidueKey: Map<string, number>;
}

interface ObjectSequenceTemplate {
  chainsSnapshot: string[];
  byKey: Map<string, AtomRecord>;
  chains: Map<string, ChainSequenceTemplateEntry>;
}

const sequenceTemplateCache = new WeakMap<AtomRecord[], ObjectSequenceTemplate>();

function sameChainList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sequenceTemplateFor(obj: DomainObject): ObjectSequenceTemplate {
  const cached = sequenceTemplateCache.get(obj.atoms);
  if (cached && cached.byKey === obj.byKey && sameChainList(cached.chainsSnapshot, obj.chains)) {
    return cached;
  }
  const chains = new Map<string, ChainSequenceTemplateEntry>();
  for (const chain of obj.chains) {
    chains.set(chain, { atomCount: 0, templates: [], indexByResidueKey: new Map() });
  }
  for (const atom of obj.atoms) {
    const entry = chains.get(atom.chain);
    if (!entry) continue;
    entry.atomCount++;
    if (atom.isSolvent) continue;
    if (entry.indexByResidueKey.has(atom.residueKey)) continue;
    const oneLetter = residueOneLetter(atom.resn);
    entry.indexByResidueKey.set(atom.residueKey, entry.templates.length);
    entry.templates.push({
      resi: atom.resi,
      resn: atom.resn,
      code: oneLetter === 'X' ? atom.resn : oneLetter,
      polymer: atom.isPolymer,
    });
  }
  const built: ObjectSequenceTemplate = {
    chainsSnapshot: [...obj.chains],
    byKey: obj.byKey,
    chains,
  };
  sequenceTemplateCache.set(obj.atoms, built);
  return built;
}

function deriveChainsAndSequences(
  domain: DomainState,
  hover: AtomSelection | null | undefined,
  chains: StudioViewState['chains'],
  sequences: StudioViewState['sequences'],
): void {
  for (const obj of domain.objects) {
    const sel = domain.currentSelection.get(obj.id);
    const hovered = hover?.get(obj.id);
    const selSize = sel?.size ?? 0;
    const hoverSize = hovered?.size ?? 0;
    const template = sequenceTemplateFor(obj);
    const canUseByKey = obj.byKey === template.byKey && obj.byKey.size === obj.atoms.length;

    const stateByChain = new Map<
      string,
      {
        atomCount: number;
        selectedAtomCount: number;
        residues: SequenceResidueView[];
        indexByResidueKey: Map<string, number>;
      }
    >();
    for (const [chain, ce] of template.chains) {
      stateByChain.set(chain, {
        atomCount: ce.atomCount,
        selectedAtomCount: 0,
        residues: ce.templates.map((t) => ({
          resi: t.resi,
          resn: t.resn,
          code: t.code,
          selected: false,
          polymer: t.polymer,
        })),
        indexByResidueKey: ce.indexByResidueKey,
      });
    }

    if (sel && selSize > 0) {
      if (canUseByKey && selSize * 4 < obj.atoms.length) {
        for (const key of sel) {
          const atom = obj.byKey.get(key);
          if (!atom) continue;
          const st = stateByChain.get(atom.chain);
          if (!st) continue;
          st.selectedAtomCount++;
          if (!atom.isSolvent) {
            const idx = st.indexByResidueKey.get(atom.residueKey);
            if (idx !== undefined) st.residues[idx]!.selected = true;
          }
        }
      } else {
        for (const atom of obj.atoms) {
          if (!sel.has(atom.key)) continue;
          const st = stateByChain.get(atom.chain);
          if (!st) continue;
          st.selectedAtomCount++;
          if (atom.isSolvent) continue;
          const idx = st.indexByResidueKey.get(atom.residueKey);
          if (idx !== undefined) st.residues[idx]!.selected = true;
        }
      }
    }

    if (hovered && hoverSize > 0) {
      if (canUseByKey && hoverSize * 4 < obj.atoms.length) {
        for (const key of hovered) {
          const atom = obj.byKey.get(key);
          if (!atom || atom.isSolvent) continue;
          const st = stateByChain.get(atom.chain);
          if (!st) continue;
          const idx = st.indexByResidueKey.get(atom.residueKey);
          if (idx !== undefined) st.residues[idx]!.hovered = true;
        }
      } else {
        for (const atom of obj.atoms) {
          if (atom.isSolvent || !hovered.has(atom.key)) continue;
          const st = stateByChain.get(atom.chain);
          if (!st) continue;
          const idx = st.indexByResidueKey.get(atom.residueKey);
          if (idx !== undefined) st.residues[idx]!.hovered = true;
        }
      }
    }

    for (const chain of obj.chains) {
      const st = stateByChain.get(chain);
      if (!st) continue;
      if (st.atomCount > 0) {
        chains.push({ objectId: obj.id, chain, atomCount: st.atomCount, selectedAtomCount: st.selectedAtomCount });
      }
      if (st.residues.length > 0) {
        sequences.push({ objectId: obj.id, chain, residues: st.residues });
      }
    }
  }
}

function toStudioObject(o: DomainObject): StudioObject {
  let elements = elementsByAtomsCache.get(o.atoms);
  if (!elements) {
    const elementCounts = new Map<string, number>();
    for (const atom of o.atoms) {
      const elem = atom.elem.toUpperCase();
      elementCounts.set(elem, (elementCounts.get(elem) ?? 0) + 1);
    }
    elements = [...elementCounts.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([elem]) => elem);
    elementsByAtomsCache.set(o.atoms, elements);
  }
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
    elements: [...elements],
    superposed: Boolean(o.superpose),
  };
}

function dominantColor(
  colors: ReadonlyMap<string, string> | undefined,
  keys: ReadonlySet<string>,
): { color: string | null; mixed: boolean } {
  if (!colors || colors.size === 0 || keys.size === 0) return { color: null, mixed: false };
  const counts = new Map<string, number>();
  if (colors.size < keys.size) {
    for (const [key, hex] of colors) {
      if (!hex || !keys.has(key)) continue;
      counts.set(hex, (counts.get(hex) ?? 0) + 1);
    }
  } else {
    for (const key of keys) {
      const hex = colors.get(key);
      if (!hex) continue;
      counts.set(hex, (counts.get(hex) ?? 0) + 1);
    }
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

/** Distinct atom-level `<rep>_color` overrides covering the given atoms. */
function repOverridesFor(
  domain: DomainState,
  members: Iterable<readonly [string, ReadonlySet<string>]>,
): Partial<Record<RepKind, string[]>> {
  const out: Partial<Record<RepKind, string[]>> = {};
  for (const [objId, keys] of members) {
    const byKind = domain.repColors.get(objId);
    if (!byKind) continue;
    for (const kind of REP_KINDS) {
      const overrides = byKind.get(kind);
      if (!overrides || overrides.size === 0) continue;
      const seen = new Set(out[kind] ?? []);
      if (overrides.size < keys.size) {
        for (const [key, hex] of overrides) {
          if (hex && keys.has(key)) seen.add(hex);
        }
      } else {
        for (const key of keys) {
          const hex = overrides.get(key);
          if (hex) seen.add(hex);
        }
      }
      if (seen.size > 0) out[kind] = [...seen].sort().slice(0, 4);
    }
  }
  return out;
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

function objectKeys(object: DomainObject): ReadonlySet<string> {
  let keys = objectKeysCache.get(object.atoms);
  if (!keys) {
    const built = new Set<string>();
    for (const atom of object.atoms) built.add(atom.key);
    keys = built;
    objectKeysCache.set(object.atoms, built);
  }
  return keys;
}

export function deriveOutliner(domain: DomainState): OutlinerRow[] {
  const rows: OutlinerRow[] = [];
  const anyVisible = domain.objects.some((o) => domain.objectVisible.get(o.id) !== false);
  const allReps = REP_KINDS.filter((kind) =>
    domain.objects.some((obj) => (domain.masks.get(obj.id)?.[kind]?.size ?? 0) > 0),
  );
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
    repColors: repOverridesFor(
      domain,
      domain.objects.map((obj) => [obj.id, objectKeys(obj)] as const),
    ),
    // The virtual `all` row never shows a selected/partial state.
    selectionActive: false,
  });

  for (const obj of domain.objects) {
    const objMasks = domain.masks.get(obj.id);
    const objColors = domain.colors.get(obj.id);
    const visible = domain.objectVisible.get(obj.id) !== false;
    const keys = objectKeys(obj);
    const dom = dominantColor(objColors, keys);
    // PyMOL's object-level color only reaches atoms that carry no atom color,
    // so an object row with uncolored atoms shows a mixed chip when the two
    // layers disagree, and the object color itself when nothing is atom-colored.
    const objectColor = domain.objectColors.get(obj.id) ?? null;
    const inherits = objectColor !== null && obj.atoms.some((atom) => !objColors?.has(atom.key));
    rows.push({
      id: `obj:${obj.id}`,
      kind: 'object',
      label: obj.name,
      depth: 0,
      target: { kind: 'object', objectId: obj.id },
      visible,
      color: dom.color ?? objectColor,
      colorMixed: dom.mixed || (inherits && dom.color !== null && dom.color !== objectColor),
      objectColor,
      activeReps: activeRepsFor(objMasks),
      repColors: repOverridesFor(domain, [[obj.id, keys]]),
      selectionActive: selectionTouches(domain.currentSelection, obj.id),
      atomCount: obj.atoms.length,
      residueCount: obj.residueCount,
    });
  }

  const selectedCount = selectionSize(domain.currentSelection);
  if (selectedCount > 0) {
    const selColorSet = new Set<string>();
    for (const [objId, keys] of domain.currentSelection) {
      const colors = domain.colors.get(objId);
      for (const key of keys) {
        const hex = colors?.get(key);
        if (hex) selColorSet.add(hex);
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
      // (sele) is a selection, not a representation: showing the underlying
      // objects' reps here (e.g. "Cartoon" after a residue pick) misreads as
      // the selection's own style, so the row carries counts instead.
      activeReps: [],
      repColors: repOverridesFor(domain, domain.currentSelection),
      selectionActive: true,
      atomCount: selectedCount,
      residueCount: countSelectionResidues(domain.currentSelection, domain.objects),
    });
  }

  for (const sel of domain.selections) {
    let count = 0;
    for (const [, keys] of sel.members) {
      count += keys.size;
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
      repColors: repOverridesFor(domain, sel.members),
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
    ...(o.showLabels !== undefined ? { showLabels: o.showLabels } : {}),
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
  deriveChainsAndSequences(domain, input.hover, chains, sequences);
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
    graphics: syncGraphicsWithViewSettings(domain.graphics, domain.lighting.background, domain.cameraMode),
    clipping: { ...domain.clipping },
    surfaceColoring: cloneSurfaceColoring(domain.surfaceColoring),
    fieldReports: cloneFieldReports(domain.fieldReports),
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
  // Interaction result rows: draw one segment between ligand and protein atom.
  // Measurements are rendered by Mol*'s native measurement visuals instead
  // (see deriveMeasurements) so they get depth-aware dashes and value labels.
  for (const result of domain.results) {
    if (result.overlayId !== overlayId || result.tool !== 'interactions') continue;
    for (const row of result.rows) {
      let ligand: { objectId: string; key: string } | undefined;
      let protein: { objectId: string; key: string } | undefined;
      const ligandEnd = row.identity?.ends.find((end) => end.role === 'ligand');
      const partnerEnd = row.identity?.ends.find((end) => end.role === 'partner');
      if (ligandEnd && partnerEnd) {
        const ligandObj = findObject(domain, ligandEnd.objectId);
        const partnerObj = findObject(domain, partnerEnd.objectId);
        if (ligandObj?.byKey.has(ligandEnd.key) && partnerObj?.byKey.has(partnerEnd.key)) {
          ligand = { objectId: ligandEnd.objectId, key: ligandEnd.key };
          protein = { objectId: partnerEnd.objectId, key: partnerEnd.key };
        }
      }
      if (!ligand || !protein) {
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
      }
      if (ligand && protein) {
        const distance = row.values.distance;
        segments.push({
          from: ligand,
          to: protein,
          label: String(row.values.interaction ?? ''),
          text: typeof distance === 'number' ? distance.toFixed(2) : undefined,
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
    const masks = {} as Record<RepKind, ReadonlySet<string>>;
    for (const kind of REP_KINDS) masks[kind] = rec ? (rec[kind] ?? new Set<string>()) : new Set<string>();
    return {
      objectId: obj.id,
      visible: domain.objectVisible.get(obj.id) !== false,
      masks,
      colors: domain.colors.get(obj.id) ?? new Map<string, string>(),
      repColors: domain.repColors.get(obj.id) ?? new Map<RepKind, ReadonlyMap<string, string>>(),
      labels: domain.labels.get(obj.id) ?? new Map<string, string>(),
      // PyMOL object-level color: the lowest-priority color layer.
      ...(domain.objectColors.has(obj.id)
        ? { objectColor: domain.objectColors.get(obj.id) as string }
        : {}),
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
    ...(o.ligand ? { ligand: o.ligand } : {}),
    ...(o.cutoff !== undefined ? { cutoff: o.cutoff } : {}),
    ...(o.showLabels !== undefined ? { showLabels: o.showLabels } : {}),
    ...(o.engine ? { engine: o.engine } : {}),
  }));

  // Mol* draws the interaction contacts itself, so the legend cannot read the
  // drawn types from the domain state: publish what this projection shows.
  // Segment labels are exactly `interactionTypeLabel()` strings. The store
  // ignores no-op writes, so re-projecting an unchanged state costs nothing.
  const drawnTypes = new Set<string>();
  for (const overlay of overlays) {
    if (overlay.kind !== 'interactions' || !overlay.visible) continue;
    for (const segment of overlay.segments) {
      if (segment.label) drawnTypes.add(segment.label);
    }
  }
  if (drawnTypes.size > 0) setInteractionTypes('overlay', drawnTypes);
  else clearInteractionTypes('overlay');

  const measurements: ViewerMeasurement[] = [];
  for (const m of domain.measurements) {
    const overlay = domain.overlays.find((o) => o.id === m.overlayId);
    if (!overlay || !overlay.visible) continue;
    if (m.atoms.length < 2) continue;
    measurements.push({
      id: m.id,
      kind: m.kind,
      atoms: m.atoms.map((a) => ({ objectId: a.objectId, key: a.key })),
      label: measurementLabel(domain, m),
      color: overlay.color,
    });
  }
  return {
    objects,
    selection: cloneSelection(domain.currentSelection),
    overlays,
    measurements,
    background: domain.lighting.background,
    lighting: domain.lighting.preset as LightingPreset,
    graphics: syncGraphicsWithViewSettings(domain.graphics, domain.lighting.background, domain.cameraMode),
    clipping: { ...domain.clipping },
    surfaceColoring: cloneSurfaceColoring(domain.surfaceColoring),
    cameraMode: domain.cameraMode,
    stickRadius: domain.stickRadius,
  };
}

export type { CommandSource, MousePreset };
export { cloneSelection };
