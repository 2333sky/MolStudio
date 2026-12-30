import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { getState, loadStructure, openApp, runCommand } from './helpers';

const MOTIF_FIXTURE = new URL('./fixtures/stick-motifs.pdb', import.meta.url).pathname;
const SHOT_DIR = path.resolve('test-results', 'stick-junctions');

/** All 27 atom serials except serial 24 (the unbonded ISO atom) have a stick junction. */
const ALL_EXPECTED_JUNCTION_SERIALS = [
  ...Array.from({ length: 23 }, (_, i) => i + 1),
  25,
  26,
  27,
];

interface StickInspection {
  repCount: number;
  repTypes: string[];
  visuals: string[][];
  sizeFactors: number[];
  sizeAspectRatios: number[];
  sizeThemeNames: string[];
  sizeThemeValues: number[];
  junctionRoCount: number;
  bondRoCount: number;
  bondRoTypes: string[];
  nonBondNonJunctionRoTypes: string[];
  slotCount: number;
  multiOrZeroKeySlots: number;
  uniqueJunctionKeys: number;
  expectedJunctionKeys: number;
  missingCount: number;
  unexpectedCount: number;
  missingKeysSample: string[];
  unexpectedKeysSample: string[];
  sercount: number;
  serials: number[];
  perResn: Record<string, number>;
  minRadius: number;
  maxRadius: number;
  meanRadius: number;
  maxCenterError: number;
  maxHalfBondColorError: number;
  halfBondColorSamples: number;
  emptyGroupCount: number;
  meshGroupTotal: number;
  colorByAtomName: Record<string, number[]>;
  colorBySerial: Record<number, number[]>;
  markedSerials: number[];
  markedBondBytes: number;
  overpaintedSerials: number[];
  redOverpaintedSerials: number[];
  bondOverpaintBytes: number;
  transparentSerials: number[];
  transparentBondNonZero: number;
  allJunctionVisible: boolean;
  allBondVisible: boolean;
  allJunctionPickable: boolean;
  junctionAlphaFactors: number[];
  bondAlphaFactors: number[];
  ballSphereRoCount: number;
  ballSlotCount: number;
  ballMultiOrZeroKeySlots: number;
  expectedBallKeys: number;
  ballMissingCount: number;
  ballUnexpectedCount: number;
  ballDuplicateCount: number;
  ballOverlapWithJunctionCount: number;
  ballUSizeFactors: number[];
  ballDSizeTypes: string[];
  ballInstanceGran: string[];
  ballRadiiByKey: Record<string, number[]>;
}

/**
 * Inspect live Mol* WebGL representation cells for `sticks`. Classifies
 * renderObjects via `repr.getLoci` (junction sub-visual returns element-loci,
 * bond visuals return bond-loci) and reads real mesh vertex positions, group
 * buffers, marker/overpaint/transparency textures and element colors. Also
 * derives the expected junction set independently from unit intra-unit bonds
 * and structure inter-unit bonds on the representation's source structure.
 */
async function inspectSticks(
  page: Page,
  options: { colorSerials?: number[] } = {},
): Promise<StickInspection> {
  const colorSerials = options.colorSerials ?? [];
  return page.evaluate(async (colorSerialList: number[]) => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const sjMod = await import(/* @vite-ignore */ String('/src/engine/stickJunction.ts'));
    const viewer = (mod.session as any).viewer;
    const plugin = viewer.plugin;
    const cells: Map<string, any> = plugin.state.data.cells;

    // OrderedSet: Interval is a packed float64 IntTuple (two int32 bounds [start, end)).
    const indexValues = (set: any): number[] => {
      const out: number[] = [];
      if (typeof set === 'number') {
        const buf = new ArrayBuffer(8);
        new Float64Array(buf)[0] = set;
        const i32 = new Int32Array(buf);
        for (let v = i32[0]; v < i32[1]; v++) out.push(v);
      } else if (set && typeof set.length === 'number') {
        for (let i = 0; i < set.length; i++) out.push(Number(set[i]));
      }
      return out;
    };

    const records: any[] = [...viewer.records.values()];
    const atomMetaByKey = new Map<string, { serial: number; resn: string; name: string }>();
    for (const record of records) {
      for (const a of record.atoms) {
        atomMetaByKey.set(a.key, { serial: a.id, resn: a.resn, name: a.name });
      }
    }
    const resolveAtom = (
      unit: any,
      localIdx: number,
    ): { key: string; meta?: { serial: number; resn: string; name: string } } | undefined => {
      if (!unit || !unit.elements) return undefined;
      const globalElem = unit.elements[localIdx];
      for (const record of records) {
        if (record.model !== unit.model || !record.keyByElement) continue;
        const key = record.keyByElement.get(globalElem);
        if (key) return { key, meta: atomMetaByKey.get(key) };
      }
      return undefined;
    };

    const colorSerialFilter = new Set<number>(colorSerialList);
    const repTypes: string[] = [];
    const visuals: string[][] = [];
    const sizeFactors: number[] = [];
    const sizeAspectRatios: number[] = [];
    const sizeThemeNames: string[] = [];
    const sizeThemeValues: number[] = [];

    let junctionRoCount = 0;
    let bondRoCount = 0;
    const bondRoTypes = new Set<string>();
    const nonBondNonJunctionRoTypes = new Set<string>();
    let ballSphereRoCount = 0;
    let ballSlotCount = 0;
    let ballMultiOrZeroKeySlots = 0;
    const ballKeyCounts: Record<string, number> = {};
    const ballKeySet = new Set<string>();
    const expectedBallKeySet = new Set<string>();
    const ballRadiiByKey: Record<string, number[]> = {};
    const ballUSizeFactors: number[] = [];
    const ballDSizeTypes: string[] = [];
    const ballInstanceGran: string[] = [];
    let slotCount = 0;
    let multiOrZeroKeySlots = 0;
    const actualKeySet = new Set<string>();
    const expectedKeySet = new Set<string>();
    let minRadius = Infinity;
    let maxRadius = -Infinity;
    let radiusSum = 0;
    let radiusSamples = 0;
    let maxCenterError = 0;
    let maxHalfBondColorError = 0;
    let halfBondColorSamples = 0;
    let emptyGroupCount = 0;
    let meshGroupTotal = 0;
    let allJunctionVisible = true;
    let allBondVisible = true;
    let allJunctionPickable = true;
    const junctionAlphaSet = new Set<number>();
    const bondAlphaSet = new Set<number>();
    let markedBondBytes = 0;
    let bondOverpaintBytes = 0;
    let transparentBondNonZero = 0;

    const markedSerialSet = new Set<number>();
    const overpaintedSerialSet = new Set<number>();
    const redOverpaintedSerialSet = new Set<number>();
    const transparentSerialSet = new Set<number>();
    const colorByAtomName: Record<string, number[]> = {};
    const colorBySerial: Record<number, number[]> = {};

    for (const [ref, cell] of cells.entries()) {
      const key = String(ref);
      if (!key.endsWith('/sticks/rep')) continue;
      const typeName = cell?.transform?.params?.type?.name;
      repTypes.push(String(typeName));
      if (typeName !== 'stick-junction') continue;
      const tp = cell.transform.params;
      const typeParams = tp.type.params ?? {};
      const sizeTheme = tp.sizeTheme ?? {};
      visuals.push(Array.isArray(typeParams.visuals) ? [...typeParams.visuals] : []);
      sizeFactors.push(typeParams.sizeFactor);
      sizeAspectRatios.push(typeParams.sizeAspectRatio);
      sizeThemeNames.push(String(sizeTheme.name ?? ''));
      sizeThemeValues.push(Number(sizeTheme.params?.value));

      const repr = cell.obj?.data?.repr;
      const sourceData = cell.obj?.data?.sourceData;
      if (!repr) continue;

      const unitLocalSets = new Map<any, Set<number>>();
      const unitsList: any[] = sourceData && Array.isArray(sourceData.units) ? sourceData.units : [];
      const unitSet = new Set(unitsList);
      const ensureSet = (u: any): Set<number> => {
        let s = unitLocalSets.get(u);
        if (!s) {
          s = new Set<number>();
          unitLocalSets.set(u, s);
        }
        return s;
      };
      for (const u of unitsList) {
        if (!u || !u.bonds || !u.elements) continue;
        const { a, edgeCount } = u.bonds;
        const s = ensureSet(u);
        for (let t = 0; t < edgeCount * 2; t++) s.add(a[t]);
      }
      const iu = sourceData?.interUnitBonds;
      if (iu && iu.edges) {
        for (let e = 0; e < iu.edgeCount; e++) {
          const edge = iu.edges[e];
          const uA = sourceData.unitMap.get(edge.unitA);
          if (uA && unitSet.has(uA) && uA.bonds && uA.elements) {
            ensureSet(uA).add(edge.indexA);
          }
        }
      }
      const modelStickFlags = new Map<any, Uint8Array>();
      const stickFlagAt = (u: any, li: number): number => {
        const cached: Uint8Array | undefined = modelStickFlags.get(u.model);
        const flags: Uint8Array = cached ?? sjMod.getModelStickFlags(u.model);
        if (!cached) modelStickFlags.set(u.model, flags);
        return flags[u.elements[li]] ?? 0;
      };
      for (const [u, localSet] of unitLocalSets) {
        for (const li of localSet) {
          if (stickFlagAt(u, li) !== 1) continue;
          const resolved = resolveAtom(u, li);
          if (resolved) expectedKeySet.add(resolved.key);
        }
      }
      // Every water/solvent/metal/inorganic atom in the component's units is a ball
      // atom: `stick-ball` must draw each one once (regardless of bond presence),
      // while `stick-junction` meshes and bonds never draw it.
      for (const u of unitsList) {
        if (!u || !u.elements) continue;
        for (let li = 0; li < u.elements.length; li++) {
          if (stickFlagAt(u, li) !== 0) continue;
          const resolved = resolveAtom(u, li);
          if (resolved) expectedBallKeySet.add(resolved.key);
        }
      }

      // Collect half-bond colors per (unitId, localAtomIndex) from Mol* bond renderObjects.
      const halfBondColor = new Map<string, number[]>(); // key `${unitId}:${localIdx}`
      const readColorAt = (m: any, groupIndex: number, slot: number, inst: number): number[] | undefined => {
        const colorType = String(m.values.dColorType?.ref?.value ?? '');
        const colorArr: Uint8Array | undefined = m.values.tColor?.ref?.value?.array;
        const uColor: ArrayLike<number> | undefined = m.values.uColor?.ref?.value;
        if (colorType === 'uniform' && uColor && uColor.length >= 3) {
          return [Math.round(uColor[0]! * 255), Math.round(uColor[1]! * 255), Math.round(uColor[2]! * 255)];
        }
        if (!colorArr) return undefined;
        const base =
          colorType === 'group'
            ? groupIndex * 3
            : colorType === 'groupInstance'
              ? slot * 3
              : colorType === 'instance'
                ? inst * 3
                : -1;
        if (base >= 0 && base + 2 < colorArr.length) {
          return [colorArr[base]!, colorArr[base + 1]!, colorArr[base + 2]!];
        }
        return undefined;
      };

      const members: any[] = [];
      for (const ro of repr.renderObjects ?? []) {
        if (ro.members && ro.members.length) {
          for (const m of ro.members) members.push(m);
        } else {
          members.push(ro);
        }
      }

      for (const m of members) {
        const probeLoci = repr.getLoci({ objectId: m.id, instanceId: 0, groupId: 0 });
        const kind = probeLoci?.kind;
        if (kind === 'element-loci' && m.type === 'spheres') {
          // `stick-ball` impostor vdW spheres: counted separately from junction meshes.
          ballSphereRoCount++;
          const ballGroupCount = Number(m.values.uGroupCount?.ref?.value ?? 0);
          const ballInstCount = Number(m.values.instanceCount?.ref?.value ?? 1);
          const tSizeArr = m.values.tSize?.ref?.value?.array as ArrayLike<number> | undefined;
          const dSizeType = String(m.values.dSizeType?.ref?.value ?? '');
          ballUSizeFactors.push(Number(m.values.uSizeFactor?.ref?.value));
          ballDSizeTypes.push(dSizeType);
          ballInstanceGran.push(String(m.values.instanceGranularity?.ref?.value));
          for (let inst = 0; inst < ballInstCount; inst++) {
            for (let g = 0; g < ballGroupCount; g++) {
              const l = repr.getLoci({ objectId: m.id, instanceId: inst, groupId: g });
              const slotKeys: string[] = [];
              if (l && l.kind === 'element-loci' && Array.isArray(l.elements)) {
                for (const e of l.elements) {
                  for (const li of indexValues(e.indices)) {
                    const r = resolveAtom(e.unit, li);
                    if (r) slotKeys.push(r.key);
                  }
                }
              }
              ballSlotCount++;
              if (slotKeys.length !== 1) ballMultiOrZeroKeySlots++;
              if (dSizeType === 'group' && tSizeArr && g * 3 + 2 < tSizeArr.length) {
                const packed =
                  Number(tSizeArr[g * 3]!) * 65536 +
                  Number(tSizeArr[g * 3 + 1]!) * 256 +
                  Number(tSizeArr[g * 3 + 2]!) -
                  1;
                for (const k of slotKeys) {
                  (ballRadiiByKey[k] ??= []).push(packed / 100);
                }
              }
              for (const k of slotKeys) {
                ballKeyCounts[k] = (ballKeyCounts[k] ?? 0) + 1;
                ballKeySet.add(k);
              }
            }
          }
        } else if (kind === 'element-loci') {
          junctionRoCount++;
          if (m.state.visible === false) allJunctionVisible = false;
          if (m.state.pickable === false) allJunctionPickable = false;
          junctionAlphaSet.add(Number(m.state.alphaFactor));

          const J = Number(m.values.uGroupCount?.ref?.value ?? 0);
          const instCount = Number(m.values.instanceCount?.ref?.value ?? 1);
          const vertexCount = Number(m.values.uVertexCount?.ref?.value ?? 0);
          const pos: Float32Array | undefined = m.values.aPosition?.ref?.value;
          const groups: ArrayLike<number> | undefined = m.values.aGroup?.ref?.value;
          meshGroupTotal += J;

          const sumX = new Float64Array(J);
          const sumY = new Float64Array(J);
          const sumZ = new Float64Array(J);
          const counts = new Int32Array(J);
          if (pos && groups) {
            for (let v = 0; v < vertexCount; v++) {
              const g = groups[v]!;
              if (g < 0 || g >= J) continue;
              counts[g]++;
              sumX[g] += pos[v * 3]!;
              sumY[g] += pos[v * 3 + 1]!;
              sumZ[g] += pos[v * 3 + 2]!;
            }
          }
          const cx = new Float64Array(J);
          const cy = new Float64Array(J);
          const cz = new Float64Array(J);
          for (let g = 0; g < J; g++) {
            if (counts[g] > 0) {
              cx[g] = sumX[g]! / counts[g]!;
              cy[g] = sumY[g]! / counts[g]!;
              cz[g] = sumZ[g]! / counts[g]!;
            } else {
              emptyGroupCount++;
            }
          }
          for (let g = 0; g < J; g++) {
            if (!counts[g]) continue;
            let rSum = 0;
            for (let v = 0; v < vertexCount; v++) {
              if (groups![v] !== g) continue;
              const dx = pos![v * 3]! - cx[g]!;
              const dy = pos![v * 3 + 1]! - cy[g]!;
              const dz = pos![v * 3 + 2]! - cz[g]!;
              rSum += Math.sqrt(dx * dx + dy * dy + dz * dz);
            }
            const r = rSum / counts[g]!;
            if (r < minRadius) minRadius = r;
            if (r > maxRadius) maxRadius = r;
            radiusSum += r;
            radiusSamples++;
          }

          const markerArr: Uint8Array | undefined = m.values.tMarker?.ref?.value?.array;
          const overArr: Uint8Array | undefined = m.values.tOverpaint?.ref?.value?.array;
          const dOver = m.values.dOverpaint?.ref?.value === true;
          const transArr: Uint8Array | undefined = m.values.tTransparency?.ref?.value?.array;
          const dTrans = m.values.dTransparency?.ref?.value === true;
          const colorArr: Uint8Array | undefined = m.values.tColor?.ref?.value?.array;
          const colorType = String(m.values.dColorType?.ref?.value ?? '');
          const uColor: ArrayLike<number> | undefined = m.values.uColor?.ref?.value;

          for (let inst = 0; inst < instCount; inst++) {
            for (let g = 0; g < J; g++) {
              const slot = inst * J + g;
              const l = repr.getLoci({ objectId: m.id, instanceId: inst, groupId: g });
              const slotKeys: string[] = [];
              const slotMetas: Array<{ serial: number; resn: string; name: string }> = [];
              if (l && l.kind === 'element-loci' && Array.isArray(l.elements)) {
                for (const e of l.elements) {
                  for (const li of indexValues(e.indices)) {
                    const r = resolveAtom(e.unit, li);
                    if (r) {
                      slotKeys.push(r.key);
                      if (r.meta) slotMetas.push(r.meta);
                    }
                  }
                }
              }
              slotCount++;
              if (slotKeys.length !== 1) multiOrZeroKeySlots++;
              for (const k of slotKeys) actualKeySet.add(k);

              if (inst === 0 && l && l.elements?.length === 1) {
                const e0 = l.elements[0];
                const lis = indexValues(e0.indices);
                if (lis.length === 1) {
                  const p3 = new Float32Array(3);
                  e0.unit.conformation.invariantPosition(e0.unit.elements[lis[0]], p3);
                  const dx = p3[0]! - cx[g]!;
                  const dy = p3[1]! - cy[g]!;
                  const dz = p3[2]! - cz[g]!;
                  const err = Math.sqrt(dx * dx + dy * dy + dz * dz);
                  if (err > maxCenterError) maxCenterError = err;
                }
              }

              if (markerArr && markerArr[slot]) {
                for (const meta of slotMetas) markedSerialSet.add(meta.serial);
              }
              if (dOver && overArr && overArr[slot * 4 + 3]! > 0) {
                const r = overArr[slot * 4]!;
                const gg = overArr[slot * 4 + 1]!;
                const b = overArr[slot * 4 + 2]!;
                for (const meta of slotMetas) overpaintedSerialSet.add(meta.serial);
                if (r > 200 && gg < 90 && b < 90) {
                  for (const meta of slotMetas) redOverpaintedSerialSet.add(meta.serial);
                }
              }
              if (dTrans && transArr && transArr[slot]! > 0) {
                for (const meta of slotMetas) transparentSerialSet.add(meta.serial);
              }

              if (slotMetas.length === 1) {
                const meta = slotMetas[0]!;
                let rgb: number[] | undefined;
                if (colorType === 'uniform' && uColor && uColor.length >= 3) {
                  rgb = [
                    Math.round(uColor[0]! * 255),
                    Math.round(uColor[1]! * 255),
                    Math.round(uColor[2]! * 255),
                  ];
                } else if (colorArr) {
                  const base =
                    colorType === 'group'
                      ? g * 3
                      : colorType === 'groupInstance'
                        ? slot * 3
                        : colorType === 'instance'
                          ? inst * 3
                          : -1;
                  if (base >= 0 && base + 2 < colorArr.length) {
                    rgb = [colorArr[base]!, colorArr[base + 1]!, colorArr[base + 2]!];
                  }
                }
                if (rgb) {
                  if (!(meta.name in colorByAtomName)) colorByAtomName[meta.name] = rgb;
                  if (colorSerialFilter.has(meta.serial)) colorBySerial[meta.serial] = rgb;
                  if (inst === 0 && l && l.elements?.length === 1) {
                    const e0 = l.elements[0];
                    const lis = indexValues(e0.indices);
                    if (lis.length === 1) {
                      const hb = halfBondColor.get(`${e0.unit.id}:${lis[0]}`);
                      if (hb) {
                        halfBondColorSamples++;
                        for (let k = 0; k < 3; k++) {
                          const diff = Math.abs(rgb[k]! - hb[k]!);
                          if (diff > maxHalfBondColorError) maxHalfBondColorError = diff;
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        } else if (kind === 'bond-loci' || kind === 'structure-loci') {
          bondRoCount++;
          bondRoTypes.add(String(m.type));
          if (kind === 'bond-loci') {
            const bJ = Number(m.values.uGroupCount?.ref?.value ?? 0);
            const bInst = Number(m.values.instanceCount?.ref?.value ?? 1);
            for (let bi = 0; bi < bInst; bi++) {
              for (let bg = 0; bg < bJ; bg++) {
                const bl = repr.getLoci({ objectId: m.id, instanceId: bi, groupId: bg });
                if (bl?.kind !== 'bond-loci' || !bl.bonds?.length) continue;
                const b0 = bl.bonds[0];
                const rgbB = readColorAt(m, bg, bi * bJ + bg, bi);
                if (rgbB && b0?.aUnit && typeof b0.aIndex === 'number') {
                  halfBondColor.set(`${b0.aUnit.id}:${b0.aIndex}`, rgbB);
                }
              }
            }
          }
          if (m.state.visible === false) allBondVisible = false;
          bondAlphaSet.add(Number(m.state.alphaFactor));
          const markerArr: Uint8Array | undefined = m.values.tMarker?.ref?.value?.array;
          if (markerArr) {
            for (let i = 0; i < markerArr.length; i++) if (markerArr[i] !== 0) markedBondBytes++;
          }
          if (m.values.dOverpaint?.ref?.value === true) {
            const overArr: Uint8Array | undefined = m.values.tOverpaint?.ref?.value?.array;
            if (overArr) {
              for (let i = 3; i < overArr.length; i += 4) if (overArr[i]! > 0) bondOverpaintBytes++;
            }
          }
          if (m.values.dTransparency?.ref?.value === true) {
            const transArr: Uint8Array | undefined = m.values.tTransparency?.ref?.value?.array;
            if (transArr) {
              for (let i = 0; i < transArr.length; i++) if (transArr[i] !== 0) transparentBondNonZero++;
            }
          }
        } else {
          nonBondNonJunctionRoTypes.add(`${String(m.type)}:${String(kind)}`);
        }
      }
    }

    const missing: string[] = [];
    for (const k of expectedKeySet) if (!actualKeySet.has(k)) missing.push(k);
    const unexpected: string[] = [];
    for (const k of actualKeySet) if (!expectedKeySet.has(k)) unexpected.push(k);

    let ballMissingCount = 0;
    for (const k of expectedBallKeySet) if (!ballKeySet.has(k)) ballMissingCount++;
    let ballUnexpectedCount = 0;
    for (const k of ballKeySet) if (!expectedBallKeySet.has(k)) ballUnexpectedCount++;
    let ballDuplicateCount = 0;
    let ballOverlapWithJunctionCount = 0;
    for (const k of ballKeySet) {
      ballDuplicateCount += Math.max(0, (ballKeyCounts[k] ?? 0) - 1);
      if (actualKeySet.has(k)) ballOverlapWithJunctionCount++;
    }

    const serials = new Set<number>();
    const perResn: Record<string, number> = {};
    for (const k of actualKeySet) {
      const meta = atomMetaByKey.get(k);
      if (meta) {
        serials.add(meta.serial);
        perResn[meta.resn] = (perResn[meta.resn] ?? 0) + 1;
      }
    }

    const numSort = (a: number, b: number) => a - b;
    return {
      repCount: sizeThemeNames.length,
      repTypes: [...repTypes],
      visuals,
      sizeFactors,
      sizeAspectRatios,
      sizeThemeNames,
      sizeThemeValues,
      junctionRoCount,
      bondRoCount,
      bondRoTypes: [...bondRoTypes].sort(),
      nonBondNonJunctionRoTypes: [...nonBondNonJunctionRoTypes],
      slotCount,
      multiOrZeroKeySlots,
      uniqueJunctionKeys: actualKeySet.size,
      expectedJunctionKeys: expectedKeySet.size,
      missingCount: missing.length,
      unexpectedCount: unexpected.length,
      missingKeysSample: missing.slice(0, 10),
      unexpectedKeysSample: unexpected.slice(0, 10),
      sercount: serials.size,
      serials: [...serials].sort(numSort),
      perResn,
      minRadius: Number.isFinite(minRadius) ? minRadius : -1,
      maxRadius: Number.isFinite(maxRadius) ? maxRadius : -1,
      meanRadius: radiusSamples > 0 ? radiusSum / radiusSamples : -1,
      maxCenterError,
      maxHalfBondColorError,
      halfBondColorSamples,
      emptyGroupCount,
      meshGroupTotal,
      colorByAtomName,
      colorBySerial,
      markedSerials: [...markedSerialSet].sort(numSort),
      markedBondBytes,
      overpaintedSerials: [...overpaintedSerialSet].sort(numSort),
      redOverpaintedSerials: [...redOverpaintedSerialSet].sort(numSort),
      bondOverpaintBytes,
      transparentSerials: [...transparentSerialSet].sort(numSort),
      transparentBondNonZero,
      allJunctionVisible,
      allBondVisible,
      allJunctionPickable,
      junctionAlphaFactors: [...junctionAlphaSet].sort(numSort),
      bondAlphaFactors: [...bondAlphaSet].sort(numSort),
      ballSphereRoCount,
      ballSlotCount,
      ballMultiOrZeroKeySlots,
      expectedBallKeys: expectedBallKeySet.size,
      ballMissingCount,
      ballUnexpectedCount,
      ballDuplicateCount,
      ballOverlapWithJunctionCount,
      ballUSizeFactors,
      ballDSizeTypes,
      ballInstanceGran,
      ballRadiiByKey,
    };
  }, colorSerials);
}

async function loadMotif(page: Page): Promise<string> {
  await openApp(page);
  const before = (await getState(page)).objects.length;
  await page.locator('header input[type="file"]').first().setInputFiles(MOTIF_FIXTURE);
  await expect
    .poll(async () => (await getState(page)).objects.length, { timeout: 30_000 })
    .toBeGreaterThan(before);
  const objects = (await getState(page)).objects;
  const obj = [...objects].reverse().find((o) => o.atomCount === 27) ?? objects[objects.length - 1]!;
  await runCommand(page, 'hide everything');
  await runCommand(page, 'show sticks, all');
  await runCommand(page, 'bg_color white');
  await expect
    .poll(async () => (await inspectSticks(page)).slotCount, { timeout: 30_000 })
    .toBe(26);
  return obj.id;
}

async function settleCamera(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const viewer = (mod.session as any).viewer;
    const cam = viewer.plugin.canvas3d.camera;
    const snapKey = () => {
      const s = cam.getSnapshot();
      return JSON.stringify([s.position, s.target, s.radius]);
    };
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    }
    for (let i = 0; i < 150; i++) {
      const prev = snapKey();
      await new Promise((r) => setTimeout(r, 70));
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      if (snapKey() === prev) return;
    }
  });
}

async function saveViewportShot(page: Page, filename: string): Promise<void> {
  const uri: string = await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const viewer = (mod.session as any).viewer;
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    }
    return await viewer.captureImageDataUri(viewer.plugin.helpers.viewportScreenshot, {});
  });
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  fs.writeFileSync(path.join(SHOT_DIR, filename), Buffer.from(uri.slice(uri.indexOf(',') + 1), 'base64'));
}

async function currentSelectionKeys(page: Page, objectId: string): Promise<string[]> {
  return page.evaluate(async (oidArg: string) => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const s: any = mod.session;
    return [...(s.domain.currentSelection.get(oidArg) ?? [])].sort();
  }, objectId);
}

test.describe('ChimeraX-style pure Stick junctions (issue #88)', () => {
  test('motif topology, junction counts, uniform bond radius (no VDW balls), centers and element colors', async ({
    page,
  }) => {
    await loadMotif(page);
    await runCommand(page, 'set stick_radius, 0.25');
    await expect
      .poll(async () => (await inspectSticks(page)).meanRadius, { timeout: 20_000 })
      .toBeCloseTo(0.25, 2);

    const info = await inspectSticks(page, { colorSerials: [1, 9, 10] });
    expect(info.repCount).toBe(1);
    expect(info.repTypes).toEqual(['stick-junction']);
    expect(info.visuals).toEqual([['intra-bond', 'inter-bond', 'stick-junction', 'stick-ball']]);
    expect(info.visuals[0]).not.toContain('element-sphere');
    expect(info.nonBondNonJunctionRoTypes).toEqual([]);
    // All 27 motif atoms are carbon-containing organic ligand atoms (stick atoms):
    // `stick-ball` must not draw a single vdW ball on them.
    expect(info.ballSphereRoCount).toBe(0);
    expect(info.ballSlotCount).toBe(0);
    expect(info.expectedBallKeys).toBe(0);
    expect(info.junctionRoCount).toBeGreaterThan(0);
    expect(info.bondRoCount).toBeGreaterThan(0);

    expect(info.multiOrZeroKeySlots).toBe(0);
    expect(info.slotCount).toBe(26);
    expect(info.uniqueJunctionKeys).toBe(26);
    expect(info.expectedJunctionKeys).toBe(26);
    expect(info.missingCount).toBe(0);
    expect(info.unexpectedCount).toBe(0);
    expect(info.serials).toEqual(ALL_EXPECTED_JUNCTION_SERIALS);
    expect(info.serials).not.toContain(24);
    expect(info.perResn).toMatchObject({
      BEN: 6,
      BRN: 4,
      CAR: 2,
      HET: 5,
      SNG: 2,
      DBL: 2,
      TRL: 2,
      XIN: 3,
    });
    expect(info.perResn.ISO ?? 0).toBe(0);

    expect(info.emptyGroupCount).toBe(0);
    expect(info.minRadius).toBeCloseTo(0.25, 3);
    expect(info.maxRadius).toBeCloseTo(0.25, 3);
    expect(info.maxCenterError).toBeLessThan(0.02);

    expect(info.sizeFactors).toEqual([1]);
    expect(info.sizeAspectRatios).toEqual([1]);
    expect(info.sizeThemeNames).toEqual(['uniform']);
    expect(info.sizeThemeValues).toEqual([0.25]);

    // Resolved display color on every junction matches the atom's half-bond color (and N/O CPK colors).
    expect(info.halfBondColorSamples).toBe(26);
    expect(info.maxHalfBondColorError).toBeLessThanOrEqual(2);
    const c1 = info.colorBySerial[1]!;
    expect(c1).toBeDefined();
    const n9 = info.colorBySerial[9]!;
    expect(n9[2]).toBeGreaterThan(n9[0]! + 40);
    const o10 = info.colorBySerial[10]!;
    expect(o10[0]).toBeGreaterThan(o10[2]! + 60);
    expect(o10[0]).toBeGreaterThan(o10[1]! + 60);
  });

  test('stick_radius updates, selection persistence, overpaint, lifecycle state and masking', async ({
    page,
  }) => {
    await loadMotif(page);

    await runCommand(page, 'set stick_radius, 0.4');
    await expect
      .poll(
        async () => {
          const i = await inspectSticks(page);
          return i.sizeThemeValues[0] !== undefined && Math.abs(i.meanRadius - 0.4) < 0.005;
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    let info = await inspectSticks(page);
    expect(info.minRadius).toBeCloseTo(0.4, 2);
    expect(info.maxRadius).toBeCloseTo(0.4, 2);

    await runCommand(page, 'select resn SNG or resn DBL');
    await expect
      .poll(async () => (await inspectSticks(page)).markedSerials, { timeout: 15_000 })
      .toEqual([18, 19, 20, 21]);

    // Selection markers survive a subsequent stick_radius rebuild. A stick_radius
    // change deletes and recreates the sticks representation, so poll radius and
    // asynchronously re-applied selection markers together (no mid-commit window).
    await runCommand(page, 'set stick_radius, 0.5');
    await expect
      .poll(
        async () => {
          const i = await inspectSticks(page);
          return {
            radiusOk: Math.abs(i.meanRadius - 0.5) < 0.005 && i.minRadius > 0.49,
            markedSerials: i.markedSerials,
            hasBondMarks: i.markedBondBytes > 0,
          };
        },
        { timeout: 20_000 },
      )
      .toEqual({ radiusOk: true, markedSerials: [18, 19, 20, 21], hasBondMarks: true });

    await runCommand(page, 'deselect');
    await expect
      .poll(async () => (await inspectSticks(page)).markedSerials, { timeout: 15_000 })
      .toEqual([]);

    await runCommand(page, 'color red, resn BEN');
    await expect
      .poll(
        async () => {
          const i = await inspectSticks(page);
          return {
            redSerials: i.redOverpaintedSerials,
            overpaintedSerials: i.overpaintedSerials,
            hasBondOverpaint: i.bondOverpaintBytes > 0,
          };
        },
        { timeout: 15_000 },
      )
      .toEqual({
        redSerials: [1, 2, 3, 4, 5, 6],
        overpaintedSerials: [1, 2, 3, 4, 5, 6],
        hasBondOverpaint: true,
      });

    // Synchronous repr.setState lifecycle broadcast shared by junctions and bond visuals.
    const stateCheck = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const viewer = (mod.session as any).viewer;
      const cells: Map<string, any> = viewer.plugin.state.data.cells;
      let cell: any;
      for (const [ref, c] of cells.entries()) {
        if (String(ref).endsWith('/sticks/rep') && c?.transform?.params?.type?.name === 'stick-junction') {
          cell = c;
          break;
        }
      }
      const repr = cell.obj.data.repr;
      const allMembers = () => {
        const out: any[] = [];
        for (const ro of repr.renderObjects) {
          for (const m of (ro.members ?? [ro])) out.push(m);
        }
        return out;
      };

      let targetLoci: any;
      for (const m of allMembers()) {
        const probe = repr.getLoci({ objectId: m.id, instanceId: 0, groupId: 0 });
        if (probe?.kind === 'element-loci') {
          targetLoci = repr.getLoci({ objectId: m.id, instanceId: 0, groupId: 0 });
          break;
        }
      }
      repr.setState({ transparency: { kind: 'element-loci', layers: [{ loci: targetLoci, value: 0.6 }] } });
      let transJunctionSlots = 0;
      let transJunctionTargetHits = 0;
      let transBondNonZero = 0;
      for (const m of allMembers()) {
        const probe = repr.getLoci({ objectId: m.id, instanceId: 0, groupId: 0 });
        if (probe?.kind === 'element-loci') {
          const J = m.values.uGroupCount.ref.value;
          const instCount = m.values.instanceCount.ref.value;
          const arr = m.values.tTransparency.ref.value.array;
          for (let inst = 0; inst < instCount; inst++) {
            for (let g = 0; g < J; g++) {
              const v = arr[inst * J + g];
              if (v > 0) {
                transJunctionSlots++;
                if (Math.abs(v - 0.6 * 255) <= 2) transJunctionTargetHits++;
              }
            }
          }
        } else {
          const arr = m.values.tTransparency.ref.value.array as Uint8Array;
          for (let i = 0; i < arr.length; i++) if (arr[i] !== 0) transBondNonZero++;
        }
      }

      repr.setState({ visible: false, pickable: false, alphaFactor: 0.35 });
      let hiddenRos = 0;
      let unPickableRos = 0;
      let alphaRos = 0;
      let totalRos = 0;
      for (const m of allMembers()) {
        totalRos++;
        if (m.state.visible === false) hiddenRos++;
        if (m.state.pickable === false) unPickableRos++;
        if (Math.abs(Number(m.state.alphaFactor) - 0.35) < 1e-4) alphaRos++;
      }
      repr.setState({ visible: true, pickable: true, alphaFactor: 1 });
      repr.setState({ transparency: { kind: 'empty-loci', layers: [] } });

      let visibleAfter = 0;
      let pickableAfter = 0;
      for (const m of allMembers()) {
        if (m.state.visible === true) visibleAfter++;
        if (m.state.pickable === true) pickableAfter++;
      }
      return {
        transJunctionSlots,
        transJunctionTargetHits,
        transBondNonZero,
        hiddenRos,
        unPickableRos,
        alphaRos,
        totalRos,
        visibleAfter,
        pickableAfter,
      };
    });
    expect(stateCheck.transJunctionSlots).toBe(1);
    expect(stateCheck.transJunctionTargetHits).toBe(1);
    expect(stateCheck.transBondNonZero).toBeGreaterThan(0);
    expect(stateCheck.totalRos).toBeGreaterThan(2);
    expect(stateCheck.hiddenRos).toBe(stateCheck.totalRos);
    expect(stateCheck.unPickableRos).toBe(stateCheck.totalRos);
    expect(stateCheck.alphaRos).toBe(stateCheck.totalRos);
    expect(stateCheck.visibleAfter).toBe(stateCheck.totalRos);
    expect(stateCheck.pickableAfter).toBe(stateCheck.totalRos);

    info = await inspectSticks(page);
    expect(info.transparentSerials).toEqual([]);

    // Masking: hiding a whole residue unit removes its junctions together with sticks.
    await runCommand(page, 'hide sticks, resn BEN');
    await expect
      .poll(async () => (await inspectSticks(page)).sercount, { timeout: 20_000 })
      .toBe(20);
    info = await inspectSticks(page);
    expect(info.serials).toEqual(ALL_EXPECTED_JUNCTION_SERIALS.filter((s) => s > 6));
    expect(info.missingCount).toBe(0);
    expect(info.unexpectedCount).toBe(0);
    expect(info.nonBondNonJunctionRoTypes).toEqual([]);

    // Partial-unit mask: hiding O27 (one atom of a 2-atom unit) removes O27's sphere;
    // rendered junction slots must still match displayed bond half-cylinders exactly.
    await runCommand(page, 'hide sticks, name O27');
    await expect
      .poll(
        async () => {
          const i = await inspectSticks(page);
          return !i.serials.includes(27);
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    info = await inspectSticks(page);
    expect(info.serials).not.toContain(27);
    expect(info.missingCount).toBe(0);
    expect(info.unexpectedCount).toBe(0);
    expect(info.multiOrZeroKeySlots).toBe(0);

    await runCommand(page, 'hide everything');
    await expect
      .poll(async () => (await inspectSticks(page)).repCount, { timeout: 20_000 })
      .toBe(0);

    await runCommand(page, 'show sticks, all');
    await expect
      .poll(async () => (await inspectSticks(page)).slotCount, { timeout: 20_000 })
      .toBe(26);
  });

  test('pixel continuity & diameter, GPU picking and real mouse selection on sticks vs spheres', async ({
    page,
  }) => {
    const oid = await loadMotif(page);
    await runCommand(page, 'set orthoscopic, on');
    await runCommand(page, 'set stick_radius, 0.25');
    await runCommand(page, 'bg_color white');

    await runCommand(page, 'zoom resn BEN or resn BRN or resn CAR or resn HET, 6');
    await settleCamera(page);
    await saveViewportShot(page, 'motif-overview.png');

    // SNG: C18-C19 along X, each carbon has one bond. Junction diameter must equal
    // bond cylinder diameter = 2*stickRadius (0.5 A), with no bulge or pinch.
    await runCommand(page, 'zoom resn SNG, 4');
    await settleCamera(page);
    await saveViewportShot(page, 'single-bond-closeup.png');

    const sngMetrics = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const viewer: any = (mod.session as any).viewer;
      const plugin = viewer.plugin;
      const canvas = plugin.canvas3dContext.canvas as HTMLCanvasElement;
      const cRect = viewer.container.getBoundingClientRect();
      const canvasRect = canvas.getBoundingClientRect();
      const offsetX = canvasRect.left - cRect.left;
      const offsetY = canvasRect.top - cRect.top;

      for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
      const uri = await viewer.captureImageDataUri(plugin.helpers.viewportScreenshot, {});
      const img = new Image();
      await new Promise<void>((res, rej) => {
        img.onload = () => res();
        img.onerror = () => rej(new Error('decode failed'));
        img.src = uri;
      });
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, c.width, c.height).data;

      const toImg = (cssX: number, cssY: number) => ({
        x: ((cssX - offsetX) * c.width) / canvasRect.width,
        y: ((cssY - offsetY) * c.height) / canvasRect.height,
      });
      const nonBg = (fx: number, fy: number) => {
        const x = Math.min(c.width - 1, Math.max(0, Math.round(fx)));
        const y = Math.min(c.height - 1, Math.max(0, Math.round(fy)));
        const o = (y * c.width + x) * 4;
        return Math.min(data[o]!, data[o + 1]!, data[o + 2]!) < 240;
      };

      const pA = viewer.projectPoint(80, 0, 0);
      const pB = viewer.projectPoint(81.5, 0, 0);
      const pM = viewer.projectPoint(80.75, 0, 0);
      const qPlus = viewer.projectPoint(80.75, 1, 0);
      const qMinus = viewer.projectPoint(80.75, -1, 0);
      const scaleImg = (Math.hypot(qPlus.x - qMinus.x, qPlus.y - qMinus.y) * (c.width / canvasRect.width)) / 2;

      // CSS y and image y both increase downward; uniform scale -> normal in CSS == normal in image.
      const dx = pB.x - pA.x;
      const dy = pB.y - pA.y;
      const len = Math.hypot(dx, dy);
      const nx = -dy / len;
      const ny = dx / len;

      const measureWidthImgPx = (centerCss: { x: number; y: number }, maxSpanImg: number) => {
        const ci = toImg(centerCss.x, centerCss.y);
        let centerOff = 0;
        for (let d = 0; d <= 6; d++) {
          const off = d === 0 ? 0 : d % 2 === 1 ? (d + 1) / 2 : -(d / 2);
          if (nonBg(ci.x + off * nx, ci.y + off * ny)) {
            centerOff = off;
            break;
          }
        }
        let lo = centerOff;
        while (lo - 1 >= -maxSpanImg && nonBg(ci.x + (lo - 1) * nx, ci.y + (lo - 1) * ny)) lo--;
        let hi = centerOff;
        while (hi + 1 <= maxSpanImg && nonBg(ci.x + (hi + 1) * nx, ci.y + (hi + 1) * ny)) hi++;
        return hi - lo + 1;
      };

      const maxSpan = Math.ceil(0.35 * scaleImg);
      const wAtom18 = measureWidthImgPx(pA, maxSpan);
      const wMid = measureWidthImgPx(pM, maxSpan);
      const wAtom19 = measureWidthImgPx(pB, maxSpan);
      return {
        scaleImg,
        expectedWidthImgPx: 0.5 * scaleImg,
        wAtom18,
        wMid,
        wAtom19,
        wAtom18Angstrom: wAtom18 / scaleImg,
        wMidAngstrom: wMid / scaleImg,
        wAtom19Angstrom: wAtom19 / scaleImg,
      };
    });

    expect(sngMetrics.wMidAngstrom).toBeGreaterThan(0.38);
    expect(sngMetrics.wMidAngstrom).toBeLessThan(0.65);
    expect(sngMetrics.wAtom18 / sngMetrics.wMid).toBeGreaterThan(0.8);
    expect(sngMetrics.wAtom18 / sngMetrics.wMid).toBeLessThan(1.25);
    expect(sngMetrics.wAtom19 / sngMetrics.wMid).toBeGreaterThan(0.8);
    expect(sngMetrics.wAtom19 / sngMetrics.wMid).toBeLessThan(1.25);

    // Benzene ring: continuous along every bond center line and uniform stick width at midpoints.
    await runCommand(page, 'zoom resn BEN, 3');
    await settleCamera(page);
    await saveViewportShot(page, 'benzene-closeup.png');

    const benMetrics = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const viewer: any = (mod.session as any).viewer;
      const plugin = viewer.plugin;
      const canvas = plugin.canvas3dContext.canvas as HTMLCanvasElement;
      const cRect = viewer.container.getBoundingClientRect();
      const canvasRect = canvas.getBoundingClientRect();
      const offsetX = canvasRect.left - cRect.left;
      const offsetY = canvasRect.top - cRect.top;

      for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
      const uri = await viewer.captureImageDataUri(plugin.helpers.viewportScreenshot, {});
      const img = new Image();
      await new Promise<void>((res, rej) => {
        img.onload = () => res();
        img.onerror = () => rej(new Error('decode failed'));
        img.src = uri;
      });
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, c.width, c.height).data;

      const toImg = (cssX: number, cssY: number) => ({
        x: ((cssX - offsetX) * c.width) / canvasRect.width,
        y: ((cssY - offsetY) * c.height) / canvasRect.height,
      });
      const onAt = (x: number, y: number) => {
        const xi = Math.min(c.width - 1, Math.max(0, Math.round(x)));
        const yi = Math.min(c.height - 1, Math.max(0, Math.round(y)));
        const o = (yi * c.width + xi) * 4;
        return Math.min(data[o]!, data[o + 1]!, data[o + 2]!) < 240;
      };
      const nonBgNear = (fx: number, fy: number, radiusPx: number) => {
        const r = Math.ceil(radiusPx);
        for (let dy = -r; dy <= r; dy++) {
          for (let dx = -r; dx <= r; dx++) {
            if (dx * dx + dy * dy > radiusPx * radiusPx) continue;
            if (onAt(fx + dx, fy + dy)) return true;
          }
        }
        return false;
      };

      let record: any;
      for (const r of viewer.records.values()) {
        if (r.atoms.some((a: any) => a.id === 1 && a.resn === 'BEN')) record = r;
      }
      const ring: Array<{ x: number; y: number; z: number }> = [];
      for (let s = 1; s <= 6; s++) {
        const a = record.atoms.find((at: any) => at.id === s);
        ring.push({ x: a.x, y: a.y, z: a.z });
      }

      let samplesTotal = 0;
      let samplesHit = 0;
      const widthsAngstrom: number[] = [];
      for (let i = 0; i < 6; i++) {
        const a = ring[i]!;
        const b = ring[(i + 1) % 6]!;
        const wa = viewer.projectPoint(a.x, a.y, a.z);
        const wb = viewer.projectPoint(b.x, b.y, b.z);
        const pa = toImg(wa.x, wa.y);
        const pb = toImg(wb.x, wb.y);
        for (let t = 0.05; t <= 0.951; t += 0.05) {
          samplesTotal++;
          if (nonBgNear(pa.x + (pb.x - pa.x) * t, pa.y + (pb.y - pa.y) * t, 3)) samplesHit++;
        }
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        const mz = (a.z + b.z) / 2;
        const pmWorld = viewer.projectPoint(mx, my, mz);
        const q1 = viewer.projectPoint(mx, my + 1, mz);
        const q2 = viewer.projectPoint(mx, my - 1, mz);
        const scaleImg = (Math.hypot(q1.x - q2.x, q1.y - q2.y) * (c.width / canvasRect.width)) / 2;
        const pmImg = toImg(pmWorld.x, pmWorld.y);
        const ddx = pb.x - pa.x;
        const ddy = pb.y - pa.y;
        const dlen = Math.hypot(ddx, ddy);
        const inx = -ddy / dlen;
        const iny = ddx / dlen;
        // Pure Stick draws single full-radius cylinders (no inner aromatic dash); 0.30 A window stays clear of neighbors.
        const halfWin = 0.3 * scaleImg;
        let center = 0;
        for (let d = 0; d <= 6; d++) {
          const off = d === 0 ? 0 : d % 2 === 1 ? (d + 1) / 2 : -(d / 2);
          if (onAt(pmImg.x + off * inx, pmImg.y + off * iny)) {
            center = off;
            break;
          }
        }
        let lo = center;
        while (lo - 1 >= -halfWin && onAt(pmImg.x + (lo - 1) * inx, pmImg.y + (lo - 1) * iny)) lo--;
        let hi = center;
        while (hi + 1 <= halfWin && onAt(pmImg.x + (hi + 1) * inx, pmImg.y + (hi + 1) * iny)) hi++;
        widthsAngstrom.push((hi - lo + 1) / scaleImg);
      }
      return { samplesTotal, samplesHit, widthsAngstrom };
    });
    expect(benMetrics.samplesTotal).toBeGreaterThan(100);
    expect(benMetrics.samplesHit).toBe(benMetrics.samplesTotal);
    for (const w of benMetrics.widthsAngstrom) {
      expect(w).toBeGreaterThan(0.36);
      expect(w).toBeLessThan(0.66);
    }

    // GPU picking on junction spheres and half-bond endpoints.
    await runCommand(page, 'zoom resn SNG, 4');
    await settleCamera(page);
    const pickResults = await page.evaluate(async (oidArg: string) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const viewer: any = (mod.session as any).viewer;
      const record = viewer.records.get(oidArg);
      const atom18 = record.atoms.find((a: any) => a.id === 18);
      const atom19 = record.atoms.find((a: any) => a.id === 19);
      const key18 = atom18.key;
      const key19 = atom19.key;
      const canvas = viewer.plugin.canvas3dContext.canvas;
      const cRect = viewer.container.getBoundingClientRect();
      const canvasRect = canvas.getBoundingClientRect();

      const identifyAtWorld = (x: number, y: number, z: number) => {
        const p = viewer.projectPoint(x, y, z);
        const xCanvas = p.x - (canvasRect.left - cRect.left);
        const yCanvas = p.y - (canvasRect.top - cRect.top);
        const hit = viewer.identifyHit(canvasRect.left + xCanvas, canvasRect.top + yCanvas, p.x, p.y);
        const pick = viewer.plugin.canvas3d.identify([xCanvas, yCanvas]);
        const loci = pick && pick.id ? viewer.plugin.canvas3d.getLoci(pick.id)?.loci : undefined;
        return { key: hit?.key ?? null, lociKind: loci?.kind ?? null };
      };

      // Grid scan around atom 18 for direct GPU hits on the junction sphere (element-loci).
      const p18Proj = viewer.projectPoint(atom18.x, atom18.y, atom18.z);
      let junctionElementPickCount = 0;
      let junctionElementPickKeysOk = true;
      for (let ox = -14; ox <= 14; ox += 2) {
        for (let oy = -14; oy <= 14; oy += 2) {
          const xc = p18Proj.x - (canvasRect.left - cRect.left) + ox;
          const yc = p18Proj.y - (canvasRect.top - cRect.top) + oy;
          const raw = viewer.plugin.canvas3d.identify([xc, yc]);
          const l = raw && raw.id ? viewer.plugin.canvas3d.getLoci(raw.id)?.loci : undefined;
          if (l?.kind === 'element-loci') {
            junctionElementPickCount++;
            const hit = viewer.identifyHit(canvasRect.left + xc, canvasRect.top + yc, p18Proj.x + ox, p18Proj.y + oy);
            if (hit?.key !== key18) junctionElementPickKeysOk = false;
          }
        }
      }

      return {
        at18: identifyAtWorld(atom18.x, atom18.y, atom18.z),
        at19: identifyAtWorld(atom19.x, atom19.y, atom19.z),
        behind18: identifyAtWorld(atom18.x - 0.15, atom18.y, atom18.z),
        behind19: identifyAtWorld(atom19.x + 0.15, atom19.y, atom19.z),
        near18: identifyAtWorld(80.3, 0, 0),
        near19: identifyAtWorld(81.2, 0, 0),
        junctionElementPickCount,
        junctionElementPickKeysOk,
        key18,
        key19,
      };
    }, oid);

    // Atom centers resolve to the right atom; half-bond cylinders keep their Mol* bond-loci picking semantics.
    expect(pickResults.at18.key).toBe(pickResults.key18);
    expect(pickResults.at19.key).toBe(pickResults.key19);
    expect(pickResults.near18.key).toBe(pickResults.key18);
    expect(pickResults.near19.key).toBe(pickResults.key19);
    // Junction spheres themselves are GPU-pickable as element-loci on their exposed caps and surface.
    expect(pickResults.behind18.lociKind).toBe('element-loci');
    expect(pickResults.behind18.key).toBe(pickResults.key18);
    expect(pickResults.behind19.lociKind).toBe('element-loci');
    expect(pickResults.behind19.key).toBe(pickResults.key19);
    expect(pickResults.junctionElementPickCount).toBeGreaterThan(20);
    expect(pickResults.junctionElementPickKeysOk).toBe(true);

    // Real mouse clicks in pick mode (atom granularity, replace) update domain selection and tMarker.
    await runCommand(page, 'deselect');
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const session: any = mod.session;
      session.setPickGranularity('atom');
      session.setPickMode('replace');
      session.setActiveTool('pick');
    });

    const atomClientPoint = (serial: number) =>
      page.evaluate(
        async ({ oidArg, ser }: { oidArg: string; ser: number }) => {
          const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
          const viewer: any = (mod.session as any).viewer;
          const a = viewer.records.get(oidArg).atoms.find((x: any) => x.id === ser);
          const canvas = viewer.plugin.canvas3dContext.canvas;
          const rect = canvas.getBoundingClientRect();
          const cr = viewer.container.getBoundingClientRect();
          const p = viewer.projectPoint(a.x, a.y, a.z);
          const clientX = rect.left + (p.x - (rect.left - cr.left));
          const clientY = rect.top + (p.y - (rect.top - cr.top));
          return {
            clientX,
            clientY,
            onCanvas: document.elementFromPoint(clientX, clientY)?.tagName === 'CANVAS',
          };
        },
        { oidArg: oid, ser: serial },
      );

    const c18Point = await atomClientPoint(18);
    expect(c18Point.onCanvas).toBe(true);
    await page.mouse.click(c18Point.clientX, c18Point.clientY);
    await expect
      .poll(async () => (await currentSelectionKeys(page, oid)).length, { timeout: 10_000 })
      .toBe(1);
    await expect
      .poll(async () => (await inspectSticks(page)).markedSerials, { timeout: 10_000 })
      .toEqual([18]);

    // Isolated ISO atom has no stick sphere: clicking its projected position hits nothing.
    await runCommand(page, 'deselect');
    await runCommand(page, 'zoom resn ISO, 5');
    await settleCamera(page);
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      (mod.session as any).setActiveTool('pick');
    });
    const isoPick = await page.evaluate(async (oidArg: string) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const viewer: any = (mod.session as any).viewer;
      const a = viewer.records.get(oidArg).atoms.find((x: any) => x.id === 24);
      const key24 = a.key;
      const canvas = viewer.plugin.canvas3dContext.canvas;
      const rect = canvas.getBoundingClientRect();
      const cr = viewer.container.getBoundingClientRect();
      const p = viewer.projectPoint(a.x, a.y, a.z);
      const xCanvas = p.x - (rect.left - cr.left);
      const yCanvas = p.y - (rect.top - cr.top);
      const clientX = rect.left + xCanvas;
      const clientY = rect.top + yCanvas;
      const hit = viewer.identifyHit(clientX, clientY, p.x, p.y);
      const rawPick = viewer.plugin.canvas3d.identify([xCanvas, yCanvas]);
      const rawLoci = rawPick && rawPick.id ? viewer.plugin.canvas3d.getLoci(rawPick.id)?.loci : undefined;
      const rawEmpty =
        !rawLoci ||
        rawLoci.kind === 'empty-loci' ||
        Boolean(rawLoci.elements && rawLoci.elements.length === 0);
      return {
        key24,
        clientX,
        clientY,
        hitKey: hit?.key ?? null,
        rawKind: rawLoci?.kind ?? 'none',
        rawEmpty,
        onCanvas: document.elementFromPoint(clientX, clientY)?.tagName === 'CANVAS',
      };
    }, oid);
    expect(isoPick.onCanvas).toBe(true);
    expect(isoPick.hitKey).toBe(null);
    expect(isoPick.rawEmpty).toBe(true);

    await page.mouse.click(isoPick.clientX, isoPick.clientY);
    await page.waitForTimeout(300);
    expect(await currentSelectionKeys(page, oid)).toEqual([]);

    // Spacefill/Spheres (`spheres` kind -> `spacefill`) untouched: showing spheres on ISO
    // adds spacefill with element-sphere and makes the isolated atom visible & clickable.
    await runCommand(page, 'show spheres, resn ISO');
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      (mod.session as any).setActiveTool('pick');
    });
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
          const viewer: any = (mod.session as any).viewer;
          for (const [ref, cell] of viewer.plugin.state.data.cells.entries()) {
            if (String(ref).endsWith('/spheres/rep')) {
              const t = cell.transform.params;
              return { typeName: t.type.name, visuals: [...(t.type.params.visuals ?? [])] };
            }
          }
          return null;
        }),
      )
      .not.toBeNull();
    const sphereRep = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const viewer: any = (mod.session as any).viewer;
      for (const [ref, cell] of viewer.plugin.state.data.cells.entries()) {
        if (String(ref).endsWith('/spheres/rep')) {
          const t = cell.transform.params;
          return { typeName: t.type.name, visuals: [...(t.type.params.visuals ?? [])] };
        }
      }
      return null;
    });
    expect(sphereRep?.typeName).toBe('spacefill');
    expect(sphereRep?.visuals).toContain('element-sphere');

    await settleCamera(page);
    const isoSphere = await page.evaluate(async (oidArg: string) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const viewer: any = (mod.session as any).viewer;
      const a = viewer.records.get(oidArg).atoms.find((x: any) => x.id === 24);
      const key24 = a.key;
      const canvas = viewer.plugin.canvas3dContext.canvas;
      const rect = canvas.getBoundingClientRect();
      const cr = viewer.container.getBoundingClientRect();
      const p = viewer.projectPoint(a.x, a.y, a.z);
      const xCanvas = p.x - (rect.left - cr.left);
      const yCanvas = p.y - (rect.top - cr.top);
      const clientX = rect.left + xCanvas;
      const clientY = rect.top + yCanvas;
      const hit = viewer.identifyHit(clientX, clientY, p.x, p.y);
      return {
        key24,
        clientX,
        clientY,
        hitKey: hit?.key ?? null,
        onCanvas: document.elementFromPoint(clientX, clientY)?.tagName === 'CANVAS',
      };
    }, oid);
    expect(isoSphere.hitKey).toBe(isoSphere.key24);
    expect(isoSphere.onCanvas).toBe(true);
    await page.mouse.click(isoSphere.clientX, isoSphere.clientY);
    await expect
      .poll(async () => currentSelectionKeys(page, oid), { timeout: 10_000 })
      .toEqual([isoSphere.key24]);
  });

  test('1hsg ligand/polymer junction correctness, dedup, throughput and untouched ball-and-stick/spacefill', async ({
    page,
  }) => {
    await openApp(page);
    await loadStructure(page, '1hsg.pdb');

    await runCommand(page, 'hide everything');
    const t0 = Date.now();
    await runCommand(page, 'show sticks, all', { timeoutMs: 60_000 });
    await runCommand(page, 'bg_color white');
    await expect
      .poll(
        async () => {
          const i = await inspectSticks(page);
          return i.repCount > 0 && i.junctionRoCount > 0 && i.bondRoCount > 0;
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    const buildElapsedMs = Date.now() - t0;
    expect(buildElapsedMs).toBeLessThan(30_000);

    const full = await inspectSticks(page);
    expect(full.repTypes).toContain('stick-junction');
    expect(full.visuals.every((v) => !v.includes('element-sphere') && v.includes('stick-ball'))).toBe(true);
    expect(full.nonBondNonJunctionRoTypes).toEqual([]);
    expect(full.missingCount).toBe(0);
    expect(full.unexpectedCount).toBe(0);
    expect(full.multiOrZeroKeySlots).toBe(0);
    expect(full.uniqueJunctionKeys).toBe(full.slotCount);
    expect(full.expectedJunctionKeys).toBeGreaterThan(1500);
    expect(full.minRadius).toBeCloseTo(0.25, 2);
    expect(full.maxRadius).toBeCloseTo(0.25, 2);
    expect(full.maxCenterError).toBeLessThan(0.02);

    // Water/solvent/metal/inorganic atoms in `show sticks, all` render once each via
    // `stick-ball` impostor spheres at full vdW radii (never 0.25 stick radius, never
    // junction spheres), disjoint from junction mesh slots.
    expect(full.expectedBallKeys).toBeGreaterThan(0);
    expect(full.ballSphereRoCount).toBeGreaterThan(0);
    expect(full.ballSlotCount).toBe(full.expectedBallKeys);
    expect(full.ballMultiOrZeroKeySlots).toBe(0);
    expect(full.ballMissingCount).toBe(0);
    expect(full.ballUnexpectedCount).toBe(0);
    expect(full.ballDuplicateCount).toBe(0);
    expect(full.ballOverlapWithJunctionCount).toBe(0);
    for (const f of full.ballUSizeFactors) expect(f).toBe(1);
    for (const t of full.ballDSizeTypes) expect(t).toBe('group');
    for (const g of full.ballInstanceGran) expect(g).toBe('false');
    for (const radii of Object.values(full.ballRadiiByKey)) {
      expect(radii.length).toBeGreaterThan(0);
      for (const r of radii) {
        expect(r).toBeGreaterThan(1.0);
        expect(r).toBeLessThan(3.0);
        expect(Math.abs(r - 0.25)).toBeGreaterThan(0.5);
      }
    }

    const registryCheck = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const viewer: any = (mod.session as any).viewer;
      const registry = viewer.plugin.representation.structure.registry;
      return {
        ballAndStick: registry.get('ball-and-stick')?.defaultValues?.visuals ?? null,
        spacefill: registry.get('spacefill')?.defaultValues?.visuals ?? null,
        stickJunction: registry.get('stick-junction')?.defaultValues?.visuals ?? null,
        stickJunctionSize: registry.get('stick-junction')?.defaultSizeTheme ?? null,
      };
    });
    expect(registryCheck.ballAndStick).toEqual(['element-sphere', 'intra-bond', 'inter-bond']);
    expect(registryCheck.spacefill).toContain('element-sphere');
    expect(registryCheck.stickJunction).toEqual([
      'intra-bond',
      'inter-bond',
      'stick-junction',
      'stick-ball',
    ]);
    expect(registryCheck.stickJunctionSize?.name).toBe('uniform');

    const bench = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const sjMod = await import(/* @vite-ignore */ String('/src/engine/stickJunction.ts'));
      const viewer: any = (mod.session as any).viewer;
      let sourceData: any;
      let repr: any;
      for (const [ref, cell] of viewer.plugin.state.data.cells.entries()) {
        if (String(ref).endsWith('/sticks/rep') && cell?.transform?.params?.type?.name === 'stick-junction') {
          sourceData = cell.obj.data.sourceData;
          repr = cell.obj.data.repr;
          break;
        }
      }
      let bigUnit = sourceData.units[0];
      for (const u of sourceData.units) {
        if (u.bonds && u.elements && u.elements.length > bigUnit.elements.length) bigUnit = u;
      }
      const tWarm = performance.now();
      const warm = sjMod.computeUnitStickJunctions(bigUnit, sourceData, repr.theme, repr.props);
      const warmMs = performance.now() - tWarm;

      const expected = new Set<number>();
      const modelStickFlags = sjMod.getModelStickFlags(bigUnit.model);
      const isStickLocal = (li: number) => modelStickFlags[bigUnit.elements[li]] === 1;
      for (let t = 0; t < bigUnit.bonds.edgeCount * 2; t++) {
        if (isStickLocal(bigUnit.bonds.a[t])) expected.add(bigUnit.bonds.a[t]);
      }
      const iu = sourceData.interUnitBonds;
      for (let e = 0; e < iu.edgeCount; e++) {
        const edge = iu.edges[e];
        if (edge.unitA === bigUnit.id && isStickLocal(edge.indexA)) expected.add(edge.indexA);
      }
      let tableMismatch = warm.groupCount !== expected.size ? 1 : 0;
      const mapped = new Set<number>();
      for (let g = 0; g < warm.groupCount; g++) mapped.add(warm.localIndices[g]);
      if (mapped.size !== expected.size) tableMismatch++;
      for (const v of expected) if (!mapped.has(v)) tableMismatch++;

      const N = 200;
      const t1 = performance.now();
      let last = warm;
      for (let i = 0; i < N; i++) {
        last = sjMod.computeUnitStickJunctions(bigUnit, sourceData, repr.theme, repr.props);
      }
      const totalMs = performance.now() - t1;
      let minR = Infinity;
      let maxR = -Infinity;
      for (const r of last.radii) {
        if (r < minR) minR = r;
        if (r > maxR) maxR = r;
      }
      return {
        atomCount: bigUnit.elements.length,
        junctionCount: last.groupCount,
        warmMs,
        totalMs,
        perCallMs: totalMs / N,
        tableMismatch,
        minR,
        maxR,
      };
    });
    expect(bench.atomCount).toBeGreaterThan(500);
    expect(bench.junctionCount).toBeGreaterThan(400);
    expect(bench.tableMismatch).toBe(0);
    expect(bench.minR).toBeCloseTo(0.25, 5);
    expect(bench.maxR).toBeCloseTo(0.25, 5);
    expect(bench.perCallMs).toBeLessThan(20);
    expect(bench.totalMs).toBeLessThan(8000);

    await runCommand(page, 'hide everything');
    await runCommand(page, 'show sticks, resn MK1');
    await expect
      .poll(async () => (await inspectSticks(page)).repCount, { timeout: 20_000 })
      .toBe(1);
    await runCommand(page, 'set stick_radius, 0.25');
    await runCommand(page, 'zoom resn MK1, 2.5');
    await settleCamera(page);
    await saveViewportShot(page, 'hsg-ligand-mk1-stick.png');

    const ligInfo = await inspectSticks(page);
    expect(ligInfo.repTypes).toEqual(['stick-junction']);
    expect(ligInfo.visuals[0]).not.toContain('element-sphere');
    expect(ligInfo.missingCount).toBe(0);
    expect(ligInfo.unexpectedCount).toBe(0);
    expect(ligInfo.uniqueJunctionKeys).toBe(ligInfo.slotCount);
    expect(ligInfo.slotCount).toBeGreaterThan(20);
    expect(ligInfo.meanRadius).toBeCloseTo(0.25, 2);
  });
});
