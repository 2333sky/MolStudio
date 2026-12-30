/**
 * Pure Stick support (issue #88, PyMOL-classified solvent/metal balls).
 *
 * Mol* `ball-and-stick` without `element-sphere` leaves stick bonds unconnected
 * at shared atom junctions (each bond is drawn as two open half-cylinders meeting
 * at the midpoint). Pure `stick` on polymer/organic ("stick") atoms instead draws
 * one junction sphere per bonded stick atom joining the incident half-cylinders,
 * sharing the sticks' color and lifecycle.
 *
 * Water/solvent and metal/inorganic ("ball") atoms are NEVER drawn as tiny
 * junction spheres: in every `stick-junction` context (domain `sticks`, focus
 * target/surroundings, X-ray peek, native interaction overlay sticks) they are
 * drawn by the `stick-ball` sub-visual as full vdW impostor spheres
 * (`PhysicalSizeTheme` at `scale: 1`, `sizeFactor: 1`), independent of bond
 * visibility and of the multi-representation's stick radius/sizeFactor. Domain
 * `sticks` additionally excludes keys already rendered by `masks.spheres` from
 * its component bundle so they are never double-drawn.
 *
 * By default `multipleBonds: 'off'` and `aromaticBonds: false` so every covalent
 * bond is drawn as one full-radius cylinder (like ChimeraX/PyMOL pure `stick`),
 * and each junction sphere has radius equal to the drawn incident cylinder
 * radius (`r` for solid sticks). If callers explicitly enable multiple bonds,
 * aromatic dashes or dashed metal coordination, each bond's contribution is
 * scaled by its actual drawn cylinder radius (`dashScale` for `Dashed`, `linkScale`
 * factors for symmetric double/triple bonds) so no junction ball is thicker than
 * the sticks attached to it.
 *
 * This module provides `stick-junction` combining Mol*'s own `intra-bond` and
 * `inter-bond` cylinder visuals with `stick-junction` (mesh junction spheres for
 * stick atoms) and `stick-ball` (vdW impostor spheres for ball atoms). Bond
 * topology, bond orders and other representations (`ball-and-stick`, `spacefill`)
 * are not modified.
 */

import { Bond, Structure, StructureElement, Unit } from 'molstar/lib/mol-model/structure.js';
import { BondType } from 'molstar/lib/mol-model/structure/model/types.js';
import { EmptyLoci, type Loci } from 'molstar/lib/mol-model/loci.js';
import { Interval, OrderedSet, SortedArray } from 'molstar/lib/mol-data/int.js';
import { Vec3 } from 'molstar/lib/mol-math/linear-algebra.js';
import { Mesh } from 'molstar/lib/mol-geo/geometry/mesh/mesh.js';
import { MeshBuilder } from 'molstar/lib/mol-geo/geometry/mesh/mesh-builder.js';
import { Spheres } from 'molstar/lib/mol-geo/geometry/spheres/spheres.js';
import { SpheresBuilder } from 'molstar/lib/mol-geo/geometry/spheres/spheres-builder.js';
import { addSphere } from 'molstar/lib/mol-geo/geometry/mesh/builder/sphere.js';
import { sphereVertexCount } from 'molstar/lib/mol-geo/primitive/sphere.js';
import { BaseGeometry } from 'molstar/lib/mol-geo/geometry/base.js';
import { PickingId } from 'molstar/lib/mol-geo/geometry/picking.js';
import {
  EmptyLocationIterator,
  LocationIterator,
} from 'molstar/lib/mol-geo/util/location-iterator.js';
import { ParamDefinition as PD } from 'molstar/lib/mol-util/param-definition.js';
import {
  Representation,
  type RepresentationContext,
} from 'molstar/lib/mol-repr/representation.js';
import {
  StructureRepresentationProvider,
  StructureRepresentationStateBuilder,
} from 'molstar/lib/mol-repr/structure/representation.js';
import { UnitsRepresentation } from 'molstar/lib/mol-repr/structure/units-representation.js';
import { ComplexRepresentation } from 'molstar/lib/mol-repr/structure/complex-representation.js';
import { UnitsMeshVisual, UnitsSpheresVisual } from 'molstar/lib/mol-repr/structure/units-visual.js';
import { getUnitKindsParam } from 'molstar/lib/mol-repr/structure/params.js';
import type { StructureRepresentationRegistry } from 'molstar/lib/mol-repr/structure/registry.js';
import type { Theme } from 'molstar/lib/mol-theme/theme.js';
import { PhysicalSizeTheme } from 'molstar/lib/mol-theme/size/physical.js';
import { BallAndStickParams } from 'molstar/lib/mol-repr/structure/representation/ball-and-stick.js';
import { IntraUnitBondCylinderVisual } from 'molstar/lib/mol-repr/structure/visual/bond-intra-unit-cylinder.js';
import { InterUnitBondCylinderVisual } from 'molstar/lib/mol-repr/structure/visual/bond-inter-unit-cylinder.js';
import {
  hasStructureVisibleBonds,
  hasUnitVisibleBonds,
  ignoreBondType,
  makeInterBondIgnoreTest,
  makeIntraBondIgnoreTest,
} from 'molstar/lib/mol-repr/structure/visual/util/bond.js';
import { arrayIntersectionSize } from 'molstar/lib/mol-util/array.js';
import {
  includesUnitKind,
  type StructureGroup,
} from 'molstar/lib/mol-repr/structure/visual/util/common.js';
import { SOLVENT_RESN } from '../domain/atoms';
import { DEFAULT_STICK_RADIUS } from '../domain/constants';

export const STICK_JUNCTION_REP_TYPE = 'stick-junction';
export const STICK_JUNCTION_SUB_VISUAL = 'stick-junction';
export const STICK_BALL_SUB_VISUAL = 'stick-ball';

type MultipleBondsMode = 'off' | 'symmetric' | 'offset';
type MetalCoordinationMode = 'dashed' | 'solid';

// Fallback before first createOrUpdate (props always present once a renderObject
// exists). includeTypes must be the full BondType.Names set — BondType.fromNames([])
// means "no bond types", not "all".
const structureGroupPropsDefault = {
  sizeFactor: 1,
  sizeAspectRatio: 1,
  unitKinds: ['atomic'],
  includeTypes: Object.keys(BondType.Names),
  excludeTypes: [] as string[],
  ignoreHydrogens: false,
  ignoreHydrogensVariant: 'all' as const,
  multipleBonds: 'off' as MultipleBondsMode,
  aromaticBonds: false,
  metalCoordination: 'dashed' as MetalCoordinationMode,
  linkScale: 0.45,
  dashScale: 0.8,
};

export interface StickJunctionPropsLike {
  sizeFactor: number;
  sizeAspectRatio: number;
  unitKinds: ReadonlyArray<string>;
  includeTypes: ReadonlyArray<string>;
  excludeTypes: ReadonlyArray<string>;
  ignoreHydrogens: boolean;
  ignoreHydrogensVariant: 'all' | 'non-polar' | 'polar';
  multipleBonds?: MultipleBondsMode;
  aromaticBonds?: boolean;
  metalCoordination?: MetalCoordinationMode;
  linkScale?: number;
  dashScale?: number;
}

export interface StickJunctionTable {
  structure: Structure;
  unit: Unit;
  /** Number of junction spheres in `group.units[0]` (also `locationIt.groupCount`). */
  groupCount: number;
  /** Ascending local unit indices (`0..unit.elements.length-1`) of junction atoms. */
  localIndices: Int32Array;
  /** Effective junction sphere radii per junction index. */
  radii: Float64Array;
  /** Maps local unit index `v` to junction group `g` (or `-1` when no junction). */
  localToGroup: Int32Array;
}

interface InterRadiusCache {
  sizeTheme: Theme['size'];
  sizeFactor: number;
  sizeAspectRatio: number;
  includeTypesKey: string;
  excludeTypesKey: string;
  ignoreHydrogens: boolean;
  ignoreHydrogensVariant: string;
  multipleBonds: MultipleBondsMode;
  aromaticBonds: boolean;
  metalCoordination: MetalCoordinationMode;
  linkScale: number;
  dashScale: number;
  byUnitId: Map<number, Float64Array>;
}

const interRadiusCaches = new WeakMap<Structure, InterRadiusCache>();

function bondFilterKeys(props: StickJunctionPropsLike): {
  includeTypesKey: string;
  excludeTypesKey: string;
} {
  return {
    includeTypesKey: [...props.includeTypes].sort().join(','),
    excludeTypesKey: [...props.excludeTypes].sort().join(','),
  };
}

/**
 * Numeric values of Mol*'s `LinkStyle` enum (declared `const enum` in `link.d.ts`,
 * which TypeScript forbids referencing under `isolatedModules`). Kept in sync with
 * `molstar/lib/mol-repr/structure/visual/util/link.js` (and asserted in unit tests).
 */
const LS = {
  Solid: 0,
  Dashed: 1,
  Double: 2,
  OffsetDouble: 3,
  Triple: 4,
  OffsetTriple: 5,
  Disk: 6,
  Aromatic: 7,
  MirroredAromatic: 8,
} as const;

/**
 * Maximum drawn cylinder radius relative to nominal `linkRadius` for Mol*'s
 * `addLinkCylinderMesh`/`createLinkCylinderImpostors` styles:
 * - `Solid` draws one cylinder of `linkRadius` (factor 1).
 * - `Dashed` draws dashes of `linkRadius * dashScale`.
 * - symmetric `Double`/`Triple` draw only offset rods of
 *   `multiRadius = linkRadius * (linkScale / (0.5 * order))` (no full-radius core rod).
 * - `OffsetDouble`/`OffsetTriple`/`Aromatic`/`MirroredAromatic` draw a primary
 *   cylinder at full `linkRadius` plus thinner secondary rods/dashes.
 */
function linkStyleRadiusFactor(style: number, props: StickJunctionPropsLike): number {
  const linkScale = props.linkScale ?? 0.45;
  switch (style) {
    case LS.Dashed:
      return props.dashScale ?? 0.8;
    case LS.Double:
      return linkScale / (0.5 * 2);
    case LS.Triple:
      return linkScale / (0.5 * 3);
    default:
      return 1;
  }
}

function multipleBondsFlags(props: StickJunctionPropsLike): { mbOff: boolean; mbSymmetric: boolean } {
  const mode = props.multipleBonds ?? 'off';
  return { mbOff: mode === 'off', mbSymmetric: mode === 'symmetric' };
}

/** Mirrors Mol* `getInterUnitBondCylinderBuilderProps.style` exactly. */
function interLinkStyle(o: number, f: number, props: StickJunctionPropsLike): number {
  const { mbOff, mbSymmetric } = multipleBondsFlags(props);
  const metalDashed = (props.metalCoordination ?? 'dashed') === 'dashed';
  if (BondType.is(f, BondType.Names['metal-coordination']!)) {
    return metalDashed ? LS.Dashed : LS.Solid;
  } else if (BondType.is(f, BondType.Names['hydrogen-bond']!)) {
    return LS.Dashed;
  } else if (o === 3) {
    return mbOff ? LS.Solid : mbSymmetric ? LS.Triple : LS.OffsetTriple;
  } else if ((props.aromaticBonds ?? false) && BondType.is(f, BondType.Names['aromatic']!)) {
    return LS.Aromatic;
  }
  return o !== 2 || mbOff ? LS.Solid : mbSymmetric ? LS.Double : LS.OffsetDouble;
}

interface IntraStyleContext {
  mbOff: boolean;
  mbSymmetric: boolean;
  metalDashed: boolean;
  aromaticBonds: boolean;
  ignoreComputedAromatic: boolean;
  elementAromaticRingIndices: ReadonlyMap<number, number[]> | undefined;
}

function makeIntraStyleContext(unit: Unit.Atomic, props: StickJunctionPropsLike): IntraStyleContext {
  const { mbOff, mbSymmetric } = multipleBondsFlags(props);
  const aromaticBonds = props.aromaticBonds ?? false;
  const include = BondType.fromNames(props.includeTypes as any);
  const exclude = BondType.fromNames(props.excludeTypes as any);
  return {
    mbOff,
    mbSymmetric,
    metalDashed: (props.metalCoordination ?? 'dashed') === 'dashed',
    aromaticBonds,
    ignoreComputedAromatic: ignoreBondType(include, exclude, BondType.Names['computed']!),
    elementAromaticRingIndices: aromaticBonds
      ? (unit.rings.elementAromaticRingIndices as ReadonlyMap<number, number[]>)
      : undefined,
  };
}

/** Mirrors Mol* `getIntraUnitBondCylinderBuilderProps.style` exactly. */
function intraLinkStyle(unit: Unit.Atomic, t: number, ctx: IntraStyleContext): number {
  const { a, b, edgeProps } = unit.bonds;
  const o = edgeProps.order[t]!;
  const f = edgeProps.flags[t]!;
  if (BondType.is(f, BondType.Names['metal-coordination']!)) {
    return ctx.metalDashed ? LS.Dashed : LS.Solid;
  } else if (BondType.is(f, BondType.Names['hydrogen-bond']!)) {
    return LS.Dashed;
  } else if (o === 3) {
    return ctx.mbOff ? LS.Solid : ctx.mbSymmetric ? LS.Triple : LS.OffsetTriple;
  } else if (ctx.aromaticBonds && ctx.elementAromaticRingIndices) {
    const aR = ctx.elementAromaticRingIndices.get(a[t]!);
    const bR = ctx.elementAromaticRingIndices.get(b[t]!);
    const arCount = aR && bR ? arrayIntersectionSize(aR as number[], bR as number[]) : 0;
    if (BondType.is(f, BondType.Names['aromatic']!) || (arCount && !ctx.ignoreComputedAromatic)) {
      return arCount === 2 ? LS.MirroredAromatic : LS.Aromatic;
    }
  }
  return o !== 2 || ctx.mbOff ? LS.Solid : ctx.mbSymmetric ? LS.Double : LS.OffsetDouble;
}

/**
 * One O(interEdges) pass per structure/size/filter combination computing the
 * maximum drawn bond radius of each atom's displayed outgoing inter-unit
 * half-bond, indexed by local unit index. `interUnitBonds.edges` stores both
 * directed half-bond entries (`uA->uB` and `uB->uA`), matching how Mol* draws
 * inter-unit half-cylinders from `edge.indexA` to the bond midpoint.
 */
function getInterMaxRadii(
  structure: Structure,
  theme: Theme,
  props: StickJunctionPropsLike,
): Map<number, Float64Array> {
  const bonds = structure.interUnitBonds;
  if (!bonds || bonds.edgeCount === 0 || !hasStructureVisibleBonds(structure, props as any)) {
    return new Map();
  }
  const { includeTypesKey, excludeTypesKey } = bondFilterKeys(props);
  const multipleBonds = props.multipleBonds ?? 'off';
  const aromaticBonds = props.aromaticBonds ?? false;
  const metalCoordination = props.metalCoordination ?? 'dashed';
  const linkScale = props.linkScale ?? 0.45;
  const dashScale = props.dashScale ?? 0.8;
  const cached = interRadiusCaches.get(structure);
  if (
    cached &&
    cached.sizeTheme === theme.size &&
    cached.sizeFactor === props.sizeFactor &&
    cached.sizeAspectRatio === props.sizeAspectRatio &&
    cached.includeTypesKey === includeTypesKey &&
    cached.excludeTypesKey === excludeTypesKey &&
    cached.ignoreHydrogens === props.ignoreHydrogens &&
    cached.ignoreHydrogensVariant === props.ignoreHydrogensVariant &&
    cached.multipleBonds === multipleBonds &&
    cached.aromaticBonds === aromaticBonds &&
    cached.metalCoordination === metalCoordination &&
    cached.linkScale === linkScale &&
    cached.dashScale === dashScale
  ) {
    return cached.byUnitId;
  }

  const byUnitId = new Map<number, Float64Array>();
  const ignore = makeInterBondIgnoreTest(structure, props as any);
  const { edgeCount, edges } = bonds;
  const locB = Bond.Location(structure, undefined, undefined, structure, undefined, undefined);
  const { sizeFactor, sizeAspectRatio } = props;
  const themeSize = theme.size;

  for (let e = 0; e < edgeCount; e++) {
    if (ignore && ignore(e)) continue;
    const edge = edges[e]!;
    const uA = structure.unitMap.get(edge.unitA);
    if (!uA || !Unit.isAtomic(uA)) continue;
    const ai = edge.indexA;
    if (ai < 0 || ai >= uA.elements.length) continue;
    locB.aUnit = uA;
    locB.aIndex = ai;
    locB.bUnit = structure.unitMap.get(edge.unitB);
    locB.bIndex = edge.indexB;
    const style = interLinkStyle(edge.props.order, edge.props.flag, props);
    const r = themeSize.size(locB) * sizeFactor * sizeAspectRatio * linkStyleRadiusFactor(style, props);
    if (!(r >= 0)) continue;
    let arr = byUnitId.get(edge.unitA);
    if (!arr) {
      arr = new Float64Array(uA.elements.length).fill(-1);
      byUnitId.set(edge.unitA, arr);
    }
    if (r > arr[ai]!) arr[ai] = r;
  }

  interRadiusCaches.set(structure, {
    sizeTheme: theme.size,
    sizeFactor,
    sizeAspectRatio,
    includeTypesKey,
    excludeTypesKey,
    ignoreHydrogens: props.ignoreHydrogens,
    ignoreHydrogensVariant: props.ignoreHydrogensVariant,
    multipleBonds,
    aromaticBonds,
    metalCoordination,
    linkScale,
    dashScale,
    byUnitId,
  });
  return byUnitId;
}

export interface StickBallTable {
  structure: Structure;
  unit: Unit;
  /** Number of vdW ball atoms in `group.units[0]` (also `locationIt.groupCount`). */
  groupCount: number;
  /** Ascending local unit indices of ball atoms (water/solvent/metal/inorganic). */
  localIndices: Int32Array;
  /** Maps local unit index `v` to ball group `g` (or `-1` when not a ball here). */
  localToGroup: Int32Array;
}

const modelStickFlagsCache = new WeakMap<object, Uint8Array>();
const unitStickFlagsCache = new WeakMap<Unit, Uint8Array>();

/**
 * Per-model atom flags matching `molstarCore.extractStructureData` +
 * `domain/atoms.finalizeAtoms` exactly:
 * `1` = stick atom (`isPolymer || isOrganic`), `0` = ball atom (solvent/water or
 * inorganic/metal — i.e. everything without `isPolymer` and without `isOrganic`).
 * Cached per `Model` instance (`model.atomicHierarchy` columns never mutate).
 */
export function getModelStickFlags(model: any): Uint8Array {
  const cached = modelStickFlagsCache.get(model);
  if (cached) return cached;
  const hierarchy = model?.atomicHierarchy;
  const atomCols = hierarchy?.atoms;
  const resCols = hierarchy?.residues;
  const chainCols = hierarchy?.chains;
  if (!atomCols?.type_symbol || !resCols || !chainCols) return new Uint8Array(0);

  const chainIndex = hierarchy.chainAtomSegments.index;
  const residueIndex = hierarchy.residueAtomSegments.index;
  const typeSymbol = atomCols.type_symbol;
  const n = typeSymbol.rowCount as number;
  const flags = new Uint8Array(n);
  const residueHasCarbon = new Map<string, boolean>();
  const atomRk = new Array<string>(n);
  const atomResn = new Array<string>(n);
  const atomPolymer = new Uint8Array(n);
  const atomWaterEntity = new Uint8Array(n);

  const entityTypeCol = model.entities.data.type;
  const entityIndex = hierarchy.index;

  let lastCI = -1;
  let lastChain = '';
  let lastIsPolymer = false;
  let lastIsWaterEntity = false;
  let lastRI = -1;
  let lastRk = '';
  let lastResnRaw: unknown;
  let lastResn = '';
  let hasLastResn = false;

  for (let e = 0; e < n; e++) {
    const cI = chainIndex[e]!;
    const chainChanged = cI !== lastCI;
    if (chainChanged) {
      lastCI = cI;
      lastChain = String(chainCols.auth_asym_id.value(cI) ?? '').trim();
      const entityIdx = entityIndex.getEntityFromChain(cI);
      const entityType = String(entityTypeCol.value(entityIdx) ?? '');
      lastIsPolymer = entityType === 'polymer';
      lastIsWaterEntity = entityType === 'water';
    }
    const rI = residueIndex[e]!;
    const rawResn = atomCols.label_comp_id.value(e);
    if (rI !== lastRI || chainChanged) {
      lastRI = rI;
      const resSeqRaw = Number(resCols.auth_seq_id.value(rI));
      const resSeq = Number.isFinite(resSeqRaw) ? resSeqRaw : 0;
      const rawIns = resCols.pdbx_PDB_ins_code.value(rI);
      const ic = rawIns && rawIns !== '.' && rawIns !== '?' ? String(rawIns).trim() : '';
      lastRk = `${lastChain}|${resSeq}${ic}`;
    }
    if (!hasLastResn || rawResn !== lastResnRaw) {
      lastResnRaw = rawResn;
      lastResn = String(rawResn ?? '').trim().toUpperCase();
      hasLastResn = true;
    }
    const rk = lastRk;
    const resn = lastResn;
    const elem = String(typeSymbol.value(e) ?? '').trim().toUpperCase();
    if (elem === 'C') residueHasCarbon.set(rk, true);
    else if (!residueHasCarbon.has(rk)) residueHasCarbon.set(rk, false);

    atomRk[e] = rk;
    atomResn[e] = resn;
    atomPolymer[e] = lastIsPolymer ? 1 : 0;
    atomWaterEntity[e] = lastIsWaterEntity ? 1 : 0;
  }

  for (let e = 0; e < n; e++) {
    const isPolymer = atomPolymer[e] === 1;
    const isSolvent = atomWaterEntity[e] === 1 || SOLVENT_RESN.has(atomResn[e]!);
    const isOrganic = !isPolymer && !isSolvent && !!residueHasCarbon.get(atomRk[e]!);
    flags[e] = isPolymer || isOrganic ? 1 : 0;
  }
  modelStickFlagsCache.set(model, flags);
  return flags;
}

/** Unit-local stick flags (`1` = stick atom, `0` = ball atom), indexed by local index `v`. */
export function getUnitStickFlags(unit: Unit.Atomic): Uint8Array {
  const cached = unitStickFlagsCache.get(unit);
  if (cached) return cached;
  const modelFlags = getModelStickFlags(unit.model);
  const { elements } = unit;
  const flags = new Uint8Array(elements.length);
  for (let v = 0; v < elements.length; v++) {
    flags[v] = modelFlags[elements[v]!] ?? 0;
  }
  unitStickFlagsCache.set(unit, flags);
  return flags;
}

/**
 * Pure junction table for one representative unit (`group.units[0]`).
 *
 * Only stick atoms (`isPolymer || isOrganic`) are eligible: a local stick atom
 * gets exactly one junction iff at least one incident bond half-cylinder (intra-
 * or inter-unit) is drawn under the same ignore/visibility rules as Mol*'s bond
 * cylinder visuals. Ball atoms (solvent/water/metal/inorganic) never get a
 * junction sphere; `stick-ball` draws them as vdW balls instead. Its radius is
 * the maximum drawn incident cylinder radius (`theme.size.size(bondLoc) *
 * sizeFactor * sizeAspectRatio` times the style's cylinder radius factor).
 * Isolated atoms, atoms whose bonds are all ignored/hidden, and atoms masked
 * outside `child` get no sphere.
 */
export function computeUnitStickJunctions(
  unit: Unit,
  structure: Structure,
  theme: Theme,
  props: StickJunctionPropsLike,
): StickJunctionTable {
  const n = unit.elements.length;
  const localToGroup = new Int32Array(n).fill(-1);
  const empty = (count: number): StickJunctionTable => ({
    structure,
    unit,
    groupCount: count,
    localIndices: new Int32Array(count),
    radii: new Float64Array(count),
    localToGroup,
  });

  if (!Unit.isAtomic(unit) || !includesUnitKind(props.unitKinds as any, unit)) {
    return empty(0);
  }
  const { child } = structure;
  if (child && !child.unitMap.get(unit.id)) {
    return empty(0);
  }

  const unitFlags = getUnitStickFlags(unit);
  const maxR = new Float64Array(n).fill(-1);
  const { sizeFactor, sizeAspectRatio } = props;
  const themeSize = theme.size;

  const bonds = unit.bonds;
  if (bonds && bonds.edgeCount > 0 && hasUnitVisibleBonds(unit, props as any)) {
    const ignore = makeIntraBondIgnoreTest(structure, unit, props as any);
    const styleCtx = makeIntraStyleContext(unit, props);
    const { a, b, edgeCount } = bonds;
    const linkCount = edgeCount * 2;
    const locB = Bond.Location(structure, unit, undefined, structure, unit, undefined);
    for (let t = 0; t < linkCount; t++) {
      if (ignore && ignore(t)) continue;
      const ai = a[t]!;
      if (ai < 0 || ai >= n || unitFlags[ai] !== 1) continue;
      locB.aIndex = ai;
      locB.bIndex = b[t]!;
      const style = intraLinkStyle(unit, t, styleCtx);
      const r = themeSize.size(locB) * sizeFactor * sizeAspectRatio * linkStyleRadiusFactor(style, props);
      if (r >= 0 && r > maxR[ai]!) maxR[ai] = r;
    }
  }

  const inter = getInterMaxRadii(structure, theme, props);
  const interArr = inter.get(unit.id);
  if (interArr) {
    for (let v = 0; v < n; v++) {
      if (unitFlags[v] !== 1) continue;
      const r = interArr[v]!;
      if (r > maxR[v]!) maxR[v] = r;
    }
  }

  let count = 0;
  for (let v = 0; v < n; v++) {
    if (unitFlags[v] === 1 && maxR[v]! >= 0) count++;
  }
  if (count === 0) return empty(0);

  const localIndices = new Int32Array(count);
  const radii = new Float64Array(count);
  let g = 0;
  for (let v = 0; v < n; v++) {
    const r = maxR[v]!;
    if (unitFlags[v] === 1 && r >= 0) {
      localIndices[g] = v;
      radii[g] = Math.max(0, r);
      localToGroup[v] = g;
      g++;
    }
  }
  return { structure, unit, groupCount: count, localIndices, radii, localToGroup };
}

/**
 * Pure vdW ball table for one representative unit (`group.units[0]`).
 *
 * Selects every local atom whose model flag is ball (`isPolymer` false and
 * `isOrganic` false — water/solvent, metal ions, inorganic ions, etc.) that is
 * part of this unit/subset (`structure.child` respected when present). Never
 * filters by bond presence, `excludeTypes`, or `ignoreHydrogens`, so isolated
 * ions and bondless waters still render as balls.
 */
export function computeUnitStickBalls(
  unit: Unit,
  structure: Structure,
  props?: { unitKinds?: ReadonlyArray<string> },
): StickBallTable {
  const n = unit.elements.length;
  const localToGroup = new Int32Array(n).fill(-1);
  const empty = (count: number): StickBallTable => ({
    structure,
    unit,
    groupCount: count,
    localIndices: new Int32Array(count),
    localToGroup,
  });

  if (
    !Unit.isAtomic(unit) ||
    !includesUnitKind((props?.unitKinds ?? ['atomic']) as any, unit)
  ) {
    return empty(0);
  }
  const { child } = structure;
  const childUnit = child ? child.unitMap.get(unit.id) : undefined;
  if (child && !childUnit) {
    return empty(0);
  }

  const unitFlags = getUnitStickFlags(unit);
  const { elements } = unit;
  let count = 0;
  for (let v = 0; v < n; v++) {
    if (unitFlags[v] !== 0) continue;
    if (childUnit && !SortedArray.has(childUnit.elements, elements[v]!)) continue;
    count++;
  }
  if (count === 0) return empty(0);

  const localIndices = new Int32Array(count);
  let g = 0;
  for (let v = 0; v < n; v++) {
    if (unitFlags[v] !== 0) continue;
    if (childUnit && !SortedArray.has(childUnit.elements, elements[v]!)) continue;
    localIndices[g] = v;
    localToGroup[v] = g;
    g++;
  }
  return { structure, unit, groupCount: count, localIndices, localToGroup };
}

function createStickJunctionMesh(
  unit: Unit,
  structure: Structure,
  table: StickJunctionTable,
  detail: number,
  mesh?: Mesh,
): Mesh {
  const count = table.groupCount;
  if (count === 0 || !Unit.isAtomic(unit)) return Mesh.createEmpty(mesh);

  const vertsPerSphere = sphereVertexCount(detail);
  const initialVerts = count * vertsPerSphere;
  const builderState = MeshBuilder.createState(
    initialVerts,
    Math.max(1, Math.floor(initialVerts / 2)),
    mesh,
  );
  const v = Vec3();
  const { elements, conformation: c } = unit;
  for (let g = 0; g < count; g++) {
    const localIndex = table.localIndices[g]!;
    c.invariantPosition(elements[localIndex], v);
    const r = table.radii[g]!;
    builderState.currentGroup = g;
    addSphere(builderState, v, r, detail);
  }
  return MeshBuilder.getMesh(builderState);
}

function eachStickJunctionLocation(
  loci: Loci,
  structureGroup: StructureGroup,
  table: { groupCount: number; localIndices: Int32Array; localToGroup: Int32Array },
  scratchRef: { bits: Uint8Array },
  apply: (interval: Interval) => boolean,
): boolean {
  const isElementLoci = StructureElement.Loci.is(loci);
  const isBondLoci = !isElementLoci && Bond.isLoci(loci);
  if (!isElementLoci && !isBondLoci) return false;
  if (!Structure.areEquivalent(loci.structure, structureGroup.structure)) return false;

  const { group } = structureGroup;
  const groupCount = table.groupCount;
  const instanceCount = group.units.length;
  if (groupCount === 0 || instanceCount === 0) return false;

  const total = groupCount * instanceCount;
  if (scratchRef.bits.length < total) scratchRef.bits = new Uint8Array(total);
  const bits = scratchRef.bits;
  bits.fill(0, 0, total);

  const { localToGroup } = table;
  let any = false;
  const markLocal = (unit: Unit, localIndex: number) => {
    if (localIndex < 0 || localIndex >= localToGroup.length) return;
    const g = localToGroup[localIndex]!;
    if (g < 0) return;
    const unitIdx = group.unitIndexMap.get(unit.id);
    if (unitIdx === undefined) return;
    bits[unitIdx * groupCount + g] = 1;
    any = true;
  };

  if (isElementLoci && StructureElement.Loci.is(loci)) {
    for (const e of loci.elements) {
      if (!group.unitIndexMap.has(e.unit.id)) continue;
      if (Interval.is(e.indices)) {
        for (let v = Interval.start(e.indices), end = Interval.end(e.indices); v < end; v++) {
          markLocal(e.unit, v);
        }
      } else {
        for (let i = 0, il = e.indices.length; i < il; i++) {
          markLocal(e.unit, e.indices[i]!);
        }
      }
    }
  } else if (isBondLoci && Bond.isLoci(loci)) {
    for (const b of loci.bonds) {
      markLocal(b.aUnit, b.aIndex);
      markLocal(b.bUnit, b.bIndex);
    }
  }

  if (!any) return false;
  let changed = false;
  let i = 0;
  while (i < total) {
    while (i < total && bits[i] === 0) i++;
    if (i >= total) break;
    const start = i;
    while (i < total && bits[i] === 1) i++;
    // Interval.ofBounds is [start, end).
    if (apply(Interval.ofBounds(start, i))) changed = true;
  }
  return changed;
}

/**
 * Per-unit-group mesh visual for stick junctions.
 *
 * Geometry is built once per symmetry group in `unit.conformation.invariantPosition`
 * coordinates (matching `intra-bond` cylinder meshes) and instanced by Mol*'s
 * `UnitsRepresentation` unit transforms. `instanceGranularity` is forced to
 * `false` internally so per-atom selection, overpaint and transparency address
 * each junction independently (index = `instanceId * groupCount + groupId`),
 * while `uGroupCount` and `aGroup` remain local junction indices for color and
 * picking. The top-level multi-representation `instanceGranularity` prop is left
 * untouched for the bond cylinder sub-visuals.
 */
export function StickJunctionVisual(materialId: number, _structure: Structure, _props: any, _webgl?: any): any {
  let lastTheme: Theme | undefined;
  let lastProps: StickJunctionPropsLike | undefined;
  let lastGroup: StructureGroup | undefined;
  let cachedKey: unknown[] | undefined;
  let cachedTable: StickJunctionTable | undefined;
  const scratchRef = { bits: new Uint8Array(0) };

  // Memoize per (u0, structure, theme, props) references: UnitsVisual passes the
  // exact same `props` object to setUpdateState/createGeometry/createLocationIterator
  // within one update, and theme.size identity changes whenever size props change.
  const getTable = (
    structureGroup: StructureGroup,
    theme: Theme,
    props: StickJunctionPropsLike,
  ): StickJunctionTable => {
    const u0 = structureGroup.group.units[0]!;
    const key = [u0, structureGroup.structure, theme, props];
    if (cachedTable && cachedKey && cachedKey.every((k, i) => k === key[i])) {
      return cachedTable;
    }
    cachedTable = computeUnitStickJunctions(u0, structureGroup.structure, theme, props);
    cachedKey = key;
    return cachedTable;
  };

  const inner: any = (UnitsMeshVisual as any)(
    {
      defaultProps: PD.getDefaultValues(StickJunctionParams),
      createGeometry: (
        _ctx: unknown,
        unit: Unit,
        structure: Structure,
        theme: Theme,
        props: any,
        geometry?: Mesh,
      ) => {
        const table = computeUnitStickJunctions(unit, structure, theme, props);
        cachedTable = table;
        cachedKey = [unit, structure, theme, props];
        return createStickJunctionMesh(unit, structure, table, props.detail, geometry);
      },
      createLocationIterator: (structureGroup: StructureGroup, props: any) => {
        lastGroup = structureGroup;
        const { group, structure } = structureGroup;
        const unit0 = group.units[0];
        const theme = lastTheme ?? ({ size: { size: () => DEFAULT_STICK_RADIUS } } as unknown as Theme);
        if (
          !unit0 ||
          !Unit.isAtomic(unit0) ||
          !includesUnitKind(props.unitKinds as any, unit0) ||
          (structure.child && !structure.child.unitMap.get(unit0.id)) ||
          !hasStructureVisibleBonds(structure, props)
        ) {
          return EmptyLocationIterator;
        }
        const table = getTable(structureGroup, theme, props);
        const groupCount = table.groupCount;
        if (groupCount === 0) return EmptyLocationIterator;
        const instanceCount = group.units.length;
        const location = StructureElement.Location.create(structure);
        const getLocation = (groupIndex: number, instanceIndex: number) => {
          const u = group.units[instanceIndex]!;
          location.unit = u;
          location.element = u.elements[table.localIndices[groupIndex]!];
          return location;
        };
        return LocationIterator(groupCount, instanceCount, 1, getLocation);
      },
      getLoci: (pickingId: PickingId, structureGroup: StructureGroup, id: number) => {
        const { objectId, instanceId, groupId } = pickingId;
        if (id !== objectId) return EmptyLoci;
        const { group, structure } = structureGroup;
        const unit = group.units[instanceId];
        if (!unit) return EmptyLoci;
        const theme = lastTheme ?? ({ size: { size: () => DEFAULT_STICK_RADIUS } } as unknown as Theme);
        const table = lastProps
          ? getTable(structureGroup, theme, lastProps)
          : computeUnitStickJunctions(unit, structure, theme, structureGroupPropsDefault);
        if (groupId === PickingId.Null) {
          if (table.groupCount === 0) return EmptyLoci;
          return StructureElement.Loci(structure.target, [
            { unit, indices: OrderedSet.ofSortedArray(Array.from(table.localIndices)) } as any,
          ]);
        }
        if (groupId < 0 || groupId >= table.groupCount) return EmptyLoci;
        const localIndex = table.localIndices[groupId]!;
        return StructureElement.Loci(structure.target, [
          { unit, indices: OrderedSet.ofSingleton(localIndex) } as any,
        ]);
      },
      eachLocation: (
        loci: Loci,
        structureGroup: StructureGroup,
        apply: (interval: Interval) => boolean,
        _isMarking: boolean,
      ) => {
        const theme = lastTheme ?? ({ size: { size: () => DEFAULT_STICK_RADIUS } } as unknown as Theme);
        const table = lastProps
          ? getTable(structureGroup, theme, lastProps)
          : computeUnitStickJunctions(
              structureGroup.group.units[0]!,
              structureGroup.structure,
              theme,
              structureGroupPropsDefault,
            );
        return eachStickJunctionLocation(loci, structureGroup, table, scratchRef, apply);
      },
      setUpdateState: (
        state: any,
        newProps: any,
        currentProps: any,
        newTheme: Theme,
        currentTheme: Theme,
        newStructureGroup: StructureGroup,
        currentStructureGroup: StructureGroup,
      ) => {
        state.createGeometry =
          newProps.sizeFactor !== currentProps.sizeFactor ||
          newProps.sizeAspectRatio !== currentProps.sizeAspectRatio ||
          newProps.detail !== currentProps.detail ||
          newProps.multipleBonds !== currentProps.multipleBonds ||
          newProps.aromaticBonds !== currentProps.aromaticBonds ||
          newProps.metalCoordination !== currentProps.metalCoordination ||
          newProps.linkScale !== currentProps.linkScale ||
          newProps.dashScale !== currentProps.dashScale ||
          newProps.ignoreHydrogens !== currentProps.ignoreHydrogens ||
          newProps.ignoreHydrogensVariant !== currentProps.ignoreHydrogensVariant ||
          newProps.includeParent !== currentProps.includeParent ||
          !arrayEq(newProps.includeTypes, currentProps.includeTypes) ||
          !arrayEq(newProps.excludeTypes, currentProps.excludeTypes) ||
          !arrayEq(newProps.unitKinds, currentProps.unitKinds) ||
          newStructureGroup.structure.interUnitBonds !== currentStructureGroup.structure.interUnitBonds ||
          newStructureGroup.structure.intraUnitBondMapping !==
            currentStructureGroup.structure.intraUnitBondMapping ||
          (newStructureGroup.group.units[0] as any)?.bonds !==
            (currentStructureGroup.group.units[0] as any)?.bonds;

        // UnitsVisual only reallocates tMarker on updateTransform, and createMarkers
        // zeroes existing selection/highlight markers. Reallocate markers ONLY when
        // junction stride (groupCount) or instance count changes so pure radius
        // updates (stickRadius / sizeFactor / sizeTheme) keep selection markers.
        const prevTable = getTable(currentStructureGroup, currentTheme, currentProps);
        const nextTable = getTable(newStructureGroup, newTheme, newProps);
        if (
          prevTable.groupCount !== nextTable.groupCount ||
          currentStructureGroup.group.units.length !== newStructureGroup.group.units.length
        ) {
          state.updateTransform = true;
        }
      },
    },
    materialId,
  );

  return {
    get groupCount() {
      return inner.groupCount;
    },
    get renderObject() {
      return inner.renderObject;
    },
    get geometryVersion() {
      return inner.geometryVersion;
    },
    createOrUpdate(ctx: unknown, theme: Theme, props: any, structureGroup?: StructureGroup) {
      const innerProps = { ...props, instanceGranularity: false };
      lastTheme = theme;
      lastProps = innerProps;
      if (structureGroup) lastGroup = structureGroup;
      const sg = structureGroup ?? lastGroup;
      if (!sg) throw new Error('missing structureGroup');
      return inner.createOrUpdate(ctx, theme, innerProps, sg);
    },
    getLoci: (pickingId: PickingId) => inner.getLoci(pickingId),
    eachLocation: (cb: (location: unknown, isSecondary: boolean) => void) =>
      inner.eachLocation(cb),
    mark: (loci: Loci, action: unknown) => inner.mark(loci, action),
    setVisibility: (visible: boolean) => inner.setVisibility(visible),
    setAlphaFactor: (alphaFactor: number) => inner.setAlphaFactor(alphaFactor),
    setPickable: (pickable: boolean) => inner.setPickable(pickable),
    setColorOnly: (colorOnly: boolean) => inner.setColorOnly(colorOnly),
    setTransform: (matrix?: unknown, instanceMatrices?: unknown) =>
      inner.setTransform(matrix, instanceMatrices),
    setOverpaint: (overpaint: unknown, webgl?: unknown) => inner.setOverpaint(overpaint, webgl),
    setTransparency: (transparency: unknown, webgl?: unknown) =>
      inner.setTransparency(transparency, webgl),
    setEmissive: (emissive: unknown, webgl?: unknown) => inner.setEmissive(emissive, webgl),
    setSubstance: (substance: unknown, webgl?: unknown) => inner.setSubstance(substance, webgl),
    setClipping: (clipping: unknown) => inner.setClipping(clipping),
    setWiggle: (wiggle: unknown, webgl?: unknown) => inner.setWiggle(wiggle, webgl),
    setThemeStrength: (strength: number) => inner.setThemeStrength(strength),
    destroy: () => inner.destroy(),
  };
}

function arrayEq(a: ArrayLike<unknown>, b: ArrayLike<unknown>): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Singleton physical (vdW) size theme for `stick-ball`. `SizeTheme.areEqual`
 * compares `factory`/`props`/`contextHash`, and `contextHash` is undefined for
 * `PhysicalSizeTheme`, so `UnitsVisual` never sees a spurious sizeTheme change
 * across updates and `size` stays exact vdW radius at `scale: 1`.
 */
const stickBallSizeTheme: Theme['size'] = PhysicalSizeTheme({} as any, { scale: 1 });

function createStickBallSpheres(
  unit: Unit,
  table: StickBallTable,
  spheres?: Spheres,
): Spheres {
  if (table.groupCount === 0 || !Unit.isAtomic(unit)) {
    return Spheres.createEmpty(spheres);
  }
  const builder = SpheresBuilder.create(
    table.groupCount,
    Math.max(1, Math.floor(table.groupCount / 2)),
    spheres,
  );
  const v = Vec3();
  const { elements, conformation: c } = unit;
  for (let g = 0; g < table.groupCount; g++) {
    const localIndex = table.localIndices[g]!;
    c.invariantPosition(elements[localIndex]!, v);
    builder.add(v[0], v[1], v[2], g);
  }
  return builder.getSpheres();
}

/**
 * Per-unit-group impostor visual for solvent/metal/inorganic vdW balls inside
 * `stick-junction`.
 *
 * Uses Mol*'s `Spheres` impostor geometry (`kind: 'spheres'`, same geometry type
 * as `spacefill`'s `element-sphere` impostor) with `PhysicalSizeTheme` at scale 1
 * and forced `sizeFactor: 1`, `includeParent: false`, `instanceGranularity: false`
 * so a water O is always drawn at vdW radius 1.52 Å and a Zn2+ at its vdW radius
 * regardless of stick radius or the overlay's `sizeFactor` (e.g. 0.2). Unlike
 * junction spheres, ball rendering never checks bond visibility — isolated metal
 * ions and waters without explicit bonds still draw full vdW spheres.
 *
 * `uSizeFactor` is fixed to 1 and `group` indices in `SpheresBuilder.add` are the
 * compact ball-table indices `0..groupCount-1`, matching `locationIt`
 * (`LocationIterator(groupCount, instanceCount, 1, getLocation)`), so `tSize`
 * (`dSizeType: 'group'`, physical theme granularity), `tColor`, `tOverpaint`,
 * `tTransparency`, `tMarker` and picking all align per ball and per instance.
 */
export function StickBallVisual(materialId: number, _structure?: Structure, _props?: any, _webgl?: any): any {
  let lastProps: any | undefined;
  let lastGroup: StructureGroup | undefined;
  let cachedKey: unknown[] | undefined;
  let cachedTable: StickBallTable | undefined;
  const scratchRef = { bits: new Uint8Array(0) };

  const unitKindsKey = (props: any): string =>
    Array.isArray(props?.unitKinds) ? props.unitKinds.join(',') : 'atomic';

  // Ball membership depends only on (u0, structure, unitKinds) — never on theme,
  // stick radius, sizeFactor or bond filters — so memoize on those stable refs
  // rather than `props` object identity.
  const getTable = (structureGroup: StructureGroup, props: any): StickBallTable => {
    const u0 = structureGroup.group.units[0]!;
    const key = [u0, structureGroup.structure, unitKindsKey(props)];
    if (cachedTable && cachedKey && cachedKey.every((k, i) => k === key[i])) {
      return cachedTable;
    }
    cachedTable = computeUnitStickBalls(u0, structureGroup.structure, props);
    cachedKey = key;
    return cachedTable;
  };

  const inner: any = (UnitsSpheresVisual as any)(
    {
      defaultProps: PD.getDefaultValues(StickJunctionParams),
      createGeometry: (
        _ctx: unknown,
        unit: Unit,
        structure: Structure,
        _theme: Theme,
        props: any,
        spheres?: Spheres,
      ) => {
        const table = computeUnitStickBalls(unit, structure, props);
        cachedTable = table;
        cachedKey = [unit, structure, unitKindsKey(props)];
        return createStickBallSpheres(unit, table, spheres);
      },
      createLocationIterator: (structureGroup: StructureGroup, props: any) => {
        lastGroup = structureGroup;
        lastProps = props;
        const { group, structure } = structureGroup;
        const unit0 = group.units[0];
        if (
          !unit0 ||
          !Unit.isAtomic(unit0) ||
          !includesUnitKind(props.unitKinds as any, unit0) ||
          (structure.child && !structure.child.unitMap.get(unit0.id))
        ) {
          return EmptyLocationIterator;
        }
        const table = getTable(structureGroup, props);
        const groupCount = table.groupCount;
        if (groupCount === 0) return EmptyLocationIterator;
        const instanceCount = group.units.length;
        const location = StructureElement.Location.create(structure);
        const getLocation = (groupIndex: number, instanceIndex: number) => {
          const u = group.units[instanceIndex]!;
          location.unit = u;
          location.element = u.elements[table.localIndices[groupIndex]!];
          return location;
        };
        return LocationIterator(groupCount, instanceCount, 1, getLocation);
      },
      getLoci: (pickingId: PickingId, structureGroup: StructureGroup, id: number) => {
        const { objectId, instanceId, groupId } = pickingId;
        if (id !== objectId) return EmptyLoci;
        const { group, structure } = structureGroup;
        const unit = group.units[instanceId];
        if (!unit) return EmptyLoci;
        const table = getTable(structureGroup, lastProps ?? {});
        if (table.groupCount === 0) return EmptyLoci;
        if (groupId === PickingId.Null) {
          return StructureElement.Loci(structure.target, [
            { unit, indices: OrderedSet.ofSortedArray(Array.from(table.localIndices)) } as any,
          ]);
        }
        if (groupId < 0 || groupId >= table.groupCount) return EmptyLoci;
        const localIndex = table.localIndices[groupId]!;
        return StructureElement.Loci(structure.target, [
          { unit, indices: OrderedSet.ofSingleton(localIndex) } as any,
        ]);
      },
      eachLocation: (
        loci: Loci,
        structureGroup: StructureGroup,
        apply: (interval: Interval) => boolean,
        _isMarking: boolean,
      ) => {
        const table = getTable(structureGroup, lastProps ?? {});
        return eachStickJunctionLocation(loci, structureGroup, table, scratchRef, apply);
      },
      setUpdateState: (
        state: any,
        newProps: any,
        currentProps: any,
        _newTheme: Theme,
        _currentTheme: Theme,
        newStructureGroup: StructureGroup,
        currentStructureGroup: StructureGroup,
      ) => {
        const prevTable = getTable(currentStructureGroup, currentProps);
        const nextTable = getTable(newStructureGroup, newProps);
        // UnitsVisual only recreates `locationIt`/`tMarker` on updateTransform and
        // only recomputes `tSize` on updateSize; whenever membership or instance
        // set changes, refresh all four together so textures never mismatch.
        if (
          prevTable.groupCount !== nextTable.groupCount ||
          !arrayEq(prevTable.localIndices, nextTable.localIndices) ||
          currentStructureGroup.group.units.length !== newStructureGroup.group.units.length ||
          currentStructureGroup.group.transformHash !== newStructureGroup.group.transformHash ||
          newStructureGroup.structure.child !== currentStructureGroup.structure.child ||
          newStructureGroup.structure.hashCode !== currentStructureGroup.structure.hashCode ||
          newProps.detail !== currentProps.detail ||
          !arrayEq(newProps.unitKinds, currentProps.unitKinds)
        ) {
          state.createGeometry = true;
          state.updateColor = true;
          state.updateSize = true;
          state.updateTransform = true;
        }
      },
    },
    materialId,
  );

  return {
    get groupCount() {
      return inner.groupCount;
    },
    get renderObject() {
      return inner.renderObject;
    },
    get geometryVersion() {
      return inner.geometryVersion;
    },
    createOrUpdate(ctx: unknown, theme: Theme, props: any, structureGroup?: StructureGroup) {
      const innerProps = {
        ...props,
        instanceGranularity: false,
        includeParent: false,
        sizeFactor: 1,
      };
      lastProps = innerProps;
      if (structureGroup) lastGroup = structureGroup;
      const sg = structureGroup ?? lastGroup;
      if (!sg) throw new Error('missing structureGroup');
      return inner.createOrUpdate(ctx, { ...theme, size: stickBallSizeTheme }, innerProps, sg);
    },
    getLoci: (pickingId: PickingId) => inner.getLoci(pickingId),
    eachLocation: (cb: (location: unknown, isSecondary: boolean) => void) =>
      inner.eachLocation(cb),
    mark: (loci: Loci, action: unknown) => inner.mark(loci, action),
    setVisibility: (visible: boolean) => inner.setVisibility(visible),
    setAlphaFactor: (alphaFactor: number) => inner.setAlphaFactor(alphaFactor),
    setPickable: (pickable: boolean) => inner.setPickable(pickable),
    setColorOnly: (colorOnly: boolean) => inner.setColorOnly(colorOnly),
    setTransform: (matrix?: unknown, instanceMatrices?: unknown) =>
      inner.setTransform(matrix, instanceMatrices),
    setOverpaint: (overpaint: unknown, webgl?: unknown) => inner.setOverpaint(overpaint, webgl),
    setTransparency: (transparency: unknown, webgl?: unknown) =>
      inner.setTransparency(transparency, webgl),
    setEmissive: (emissive: unknown, webgl?: unknown) => inner.setEmissive(emissive, webgl),
    setSubstance: (substance: unknown, webgl?: unknown) => inner.setSubstance(substance, webgl),
    setClipping: (clipping: unknown) => inner.setClipping(clipping),
    setWiggle: (wiggle: unknown, webgl?: unknown) => inner.setWiggle(wiggle, webgl),
    setThemeStrength: (strength: number) => inner.setThemeStrength(strength),
    destroy: () => inner.destroy(),
  };
}

export const StickJunctionVisuals = {
  'intra-bond': (ctx: RepresentationContext, getParams: any) =>
    UnitsRepresentation('Intra-unit bond cylinder', ctx, getParams, IntraUnitBondCylinderVisual),
  'inter-bond': (ctx: RepresentationContext, getParams: any) =>
    ComplexRepresentation('Inter-unit bond cylinder', ctx, getParams, InterUnitBondCylinderVisual),
  [STICK_JUNCTION_SUB_VISUAL]: (ctx: RepresentationContext, getParams: any) =>
    UnitsRepresentation('Stick junction sphere', ctx, getParams, StickJunctionVisual),
  [STICK_BALL_SUB_VISUAL]: (ctx: RepresentationContext, getParams: any) =>
    UnitsRepresentation('Solvent and ion vdW ball', ctx, getParams, StickBallVisual),
};

export const StickJunctionParams = {
  ...BallAndStickParams,
  // Pure Stick draws single uniform cylinders for 1/2/3/aromatic covalent bonds by
  // default (ChimeraX/PyMOL `stick`), never split thin double/triple rods whose
  // endpoints would poke out of a nominal-radius junction ball.
  multipleBonds: PD.Select('off', PD.arrayToOptions(['off', 'symmetric', 'offset'])),
  aromaticBonds: PD.Boolean(false, { description: 'Display aromatic bonds with dashes' }),
  traceOnly: PD.Boolean(false, { isHidden: true }),
  unitKinds: getUnitKindsParam(['atomic']),
  sizeFactor: PD.Numeric(1, { min: 0, max: 10, step: 0.01 }),
  sizeAspectRatio: PD.Numeric(1, { min: 0.01, max: 3, step: 0.01 }),
  detail: PD.Numeric(1, { min: 0, max: 3, step: 1 }, BaseGeometry.CustomQualityParamInfo),
  visuals: PD.MultiSelect(
    ['intra-bond', 'inter-bond', STICK_JUNCTION_SUB_VISUAL, STICK_BALL_SUB_VISUAL],
    PD.objectToOptions(StickJunctionVisuals),
  ),
};

export type StickJunctionParamsType = typeof StickJunctionParams;

export function getStickJunctionParams(): StickJunctionParamsType {
  return StickJunctionParams;
}

export function StickJunctionRepresentation(ctx: RepresentationContext, getParams: any) {
  return Representation.createMulti(
    'Stick',
    ctx,
    getParams,
    StructureRepresentationStateBuilder,
    StickJunctionVisuals as any,
  );
}

export const StickJunctionRepresentationProvider = StructureRepresentationProvider({
  name: STICK_JUNCTION_REP_TYPE,
  label: 'Stick (junctions)',
  description:
    'Pure sticks for polymer/organic atoms (cylinders joined by equal-radius junction spheres) and vdW balls for solvent/metal/inorganic atoms.',
  factory: StickJunctionRepresentation as any,
  getParams: getStickJunctionParams as any,
  defaultValues: PD.getDefaultValues(StickJunctionParams),
  defaultColorTheme: { name: 'element-symbol' },
  defaultSizeTheme: { name: 'uniform', props: { value: DEFAULT_STICK_RADIUS } },
  isApplicable: (structure: Structure) => structure.elementCount > 0,
  getData: (structure: Structure, props: { includeParent?: boolean }) =>
    props.includeParent ? structure.asParent() : structure,
  mustRecreate: (oldProps: { includeParent?: boolean }, newProps: { includeParent?: boolean }) =>
    oldProps.includeParent !== newProps.includeParent,
});

/**
 * Idempotently register `stick-junction` on a Mol* StructureRepresentationRegistry.
 * (`RepresentationRegistry.get` returns `EmptyRepresentationProvider` with `name === ''`
 * for unknown names; `add` throws on duplicate names.)
 */
export function ensureStickJunctionRepresentation(
  registryOrPlugin:
    | Pick<StructureRepresentationRegistry, 'get' | 'add'>
    | { representation: { structure: { registry: StructureRepresentationRegistry } } },
): void {
  const registry =
    'representation' in registryOrPlugin
      ? registryOrPlugin.representation.structure.registry
      : registryOrPlugin;
  if (registry.get(STICK_JUNCTION_REP_TYPE).name !== STICK_JUNCTION_REP_TYPE) {
    registry.add(StickJunctionRepresentationProvider as any);
  }
}
