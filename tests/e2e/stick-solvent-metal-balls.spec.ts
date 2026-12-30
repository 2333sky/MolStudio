import { expect, test, type Page } from '@playwright/test';
import { getState, loadStructure, openApp, runCommand } from './helpers';

/**
 * Real-browser regression coverage for Mol*-native water/solvent/metal/inorganic
 * rendering and PyMOL-classified ingest defaults:
 * - polymer -> cartoon (`sticks` too when the object has `< 50` atoms)
 * - organic -> pure `stick-junction` sticks; water/solvent/metal/inorganic also live
 *   in default `sticks` (so they are visible by default) but render with Mol*'s
 *   native `ball-and-stick` representation (`element-sphere` at `sizeFactor: 0.15`
 *   over `size: 'physical'` vdW, plus native `intra-bond`/`inter-bond`):
 *     - water/solvent at Mol* `polymer-and-ligand` preset opacity `alpha: 0.6`
 *     - metal/inorganic ions at default opaque `alpha: 1`
 *   Polymer/organic `sticks` use pure `stick-junction` (3 visuals, never vdW
 *   spheres and never `element-sphere`).
 * - explicit `show spheres` uses `spacefill` at full vdW radius and temporarily
 *   takes non-stick water/ion keys out of the `ball-and-stick` sub-bundles so
 *   nothing double-draws; `hide spheres` hands them back so nothing vanishes.
 * - X-ray peek stays pure `stick-junction` (no `stick-ball`/`element-sphere`).
 */

const VDW_O = 1.52;
const VDW_ZN = 2.1;
const VDW_CL = 1.75;
const BS_SIZE_FACTOR = 0.15;

function atomLine(
  record: 'ATOM  ' | 'HETATM',
  serial: number,
  name: string,
  resn: string,
  chain: string,
  resSeq: number,
  x: number,
  y: number,
  z: number,
  elem: string,
): string {
  const line = Array.from({ length: 80 }, () => ' ');
  const put = (start: number, value: string) => {
    for (let i = 0; i < value.length; i++) line[start + i] = value[i];
  };
  put(0, record);
  put(6, String(serial).padStart(5));
  put(12, name.padEnd(4));
  put(17, resn.padStart(3));
  put(21, chain);
  put(22, String(resSeq).padStart(4));
  put(30, x.toFixed(3).padStart(8));
  put(38, y.toFixed(3).padStart(8));
  put(46, z.toFixed(3).padStart(8));
  put(54, '  1.00');
  put(60, ' 20.00');
  put(76, elem.padStart(2));
  return line.join('');
}

function conect(a: number, b: number): string {
  return `CONECT${String(a).padStart(5)}${String(b).padStart(5)}`;
}

/**
 * 70 atoms total (`>= 50`, so polymer defaults to cartoon only, no polymer sticks):
 * - chain A: 12 ALA x 5 atoms = 60 polymer atoms (serials 1..60)
 * - chain B: LIG C1(61), O1(62), C2(63) bonded organic ligand -> pure sticks
 * - chain C: 3 HOH waters (64..66, bondless) -> native ball-and-stick (alpha 0.6)
 * - chain D: 2 ZN ions (67..68, bondless) -> native ball-and-stick (alpha 1)
 * - chain E: 2 CL ions (69..70, bondless) -> native ball-and-stick (alpha 1)
 */
function makeMixedPdb(): string {
  const lines = ['HEADER    STICK SOLVENT METAL NATIVE E2E'];
  let serial = 1;
  for (let r = 1; r <= 12; r++) {
    const x0 = (r - 1) * 3.6;
    lines.push(atomLine('ATOM  ', serial++, 'N', 'ALA', 'A', r, x0, 0, 0, 'N'));
    lines.push(atomLine('ATOM  ', serial++, 'CA', 'ALA', 'A', r, x0 + 1.45, 0.2, 0, 'C'));
    lines.push(atomLine('ATOM  ', serial++, 'C', 'ALA', 'A', r, x0 + 2.5, 0.9, 0, 'C'));
    lines.push(atomLine('ATOM  ', serial++, 'O', 'ALA', 'A', r, x0 + 2.4, 2.1, 0, 'O'));
    lines.push(atomLine('ATOM  ', serial++, 'CB', 'ALA', 'A', r, x0 + 1.6, -1.1, 1.2, 'C'));
  }
  lines.push('TER');
  lines.push(atomLine('HETATM', 61, 'C1', 'LIG', 'B', 1, 0, 15, 0, 'C'));
  lines.push(atomLine('HETATM', 62, 'O1', 'LIG', 'B', 1, 1.23, 15, 0, 'O'));
  lines.push(atomLine('HETATM', 63, 'C2', 'LIG', 'B', 1, -1.21, 15.4, 0, 'C'));
  lines.push(atomLine('HETATM', 64, 'O', 'HOH', 'C', 1, 0, 25, 0, 'O'));
  lines.push(atomLine('HETATM', 65, 'O', 'HOH', 'C', 2, 5, 25, 0, 'O'));
  lines.push(atomLine('HETATM', 66, 'O', 'HOH', 'C', 3, 10, 25, 0, 'O'));
  lines.push(atomLine('HETATM', 67, 'ZN', 'ZN', 'D', 1, 18, 25, 0, 'ZN'));
  lines.push(atomLine('HETATM', 68, 'ZN', 'ZN', 'D', 2, 24, 25, 0, 'ZN'));
  lines.push(atomLine('HETATM', 69, 'CL', 'CL', 'E', 1, 30, 25, 0, 'CL'));
  lines.push(atomLine('HETATM', 70, 'CL', 'CL', 'E', 2, 36, 25, 0, 'CL'));
  lines.push(conect(61, 62), conect(61, 63), conect(62, 61), conect(63, 61));
  lines.push('END');
  return lines.join('\n');
}

async function uploadMixedPdb(page: Page): Promise<string> {
  await openApp(page);
  await page.locator('header input[type="file"]').first().setInputFiles({
    name: 'solvent-metal-mix.pdb',
    mimeType: 'chemical/x-pdb',
    buffer: Buffer.from(makeMixedPdb(), 'utf8'),
  });
  await expect
    .poll(async () => (await getState(page)).objects.length, { timeout: 30_000 })
    .toBe(1);
  const snap = await readDomainSnapshot(page);
  if (!snap.objectId) throw new Error('Mixed PDB object missing after load');
  return snap.objectId;
}

interface DomainSnapshot {
  objectIds: string[];
  objectId: string | null;
  masks: { cartoon: string[]; sticks: string[]; spheres: string[] } | null;
  keys: {
    ala: string[];
    lig: string[];
    water: string[];
    zn: string[];
    cl: string[];
    ion: string[];
    ball: string[];
  } | null;
}

async function readDomainSnapshot(page: Page): Promise<DomainSnapshot> {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const session: any = (mod as any).session;
    const objs: any[] = session.domain.objects;
    const obj = objs[0];
    if (!obj) return { objectIds: objs.map((o) => o.id), objectId: null, masks: null, keys: null };
    const m = session.domain.masks.get(obj.id);
    const sortedSet = (s: Set<string> | undefined) => (s ? [...s].sort() : []);
    const atoms = obj.atoms as any[];
    const byRes = (resn: string) =>
      atoms
        .filter((a) => a.resn === resn)
        .map((a) => a.key)
        .sort();
    const water = byRes('HOH');
    const zn = byRes('ZN');
    const cl = byRes('CL');
    const ion = [...zn, ...cl].sort();
    return {
      objectIds: objs.map((o) => o.id),
      objectId: obj.id,
      masks: m
        ? { cartoon: sortedSet(m.cartoon), sticks: sortedSet(m.sticks), spheres: sortedSet(m.spheres) }
        : null,
      keys: {
        ala: byRes('ALA'),
        lig: atoms
          .filter((a) => a.resn === 'LIG' || a.resn === 'MK1')
          .map((a) => a.key)
          .sort(),
        water,
        zn,
        cl,
        ion,
        ball: [...water, ...ion].sort(),
      },
    };
  });
}

type Target =
  | { kind: 'suffix'; suffix: string }
  | { kind: 'xray' };

interface CellInspection {
  exists: boolean;
  ready: boolean;
  ref: string | null;
  typeName: string | undefined;
  sizeThemeName: string | undefined;
  sizeThemeValue: number | undefined;
  sizeFactor: number | undefined;
  alphaParam: number | undefined;
  visuals: string[];
  sphereCounts: Record<string, number>;
  sphereRawRadii: Record<string, number[]>;
  sphereEffectiveRadii: Record<string, number[]>;
  sphereUSizeFactors: number[];
  sphereAlphas: number[];
  junctionMeshKeys: Record<string, number>;
  roTypes: string[];
}

async function inspectCell(page: Page, target: Target): Promise<CellInspection> {
  return page.evaluate(async (t: Target): Promise<CellInspection> => {
    const empty: CellInspection = {
      exists: false,
      ready: false,
      ref: null,
      typeName: undefined,
      sizeThemeName: undefined,
      sizeThemeValue: undefined,
      sizeFactor: undefined,
      alphaParam: undefined,
      visuals: [],
      sphereCounts: {},
      sphereRawRadii: {},
      sphereEffectiveRadii: {},
      sphereUSizeFactors: [],
      sphereAlphas: [],
      junctionMeshKeys: {},
      roTypes: [],
    };
    try {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const session: any = (mod as any).session;
      const viewer: any = session.viewer;
      const plugin = viewer?.plugin;
      if (!plugin) return empty;

      const cells: Map<string, any> = plugin.state.data.cells;
      let cell: any = null;
      let foundRef: string | null = null;
      if (t.kind === 'suffix') {
        for (const [ref, c] of cells.entries()) {
          if (String(ref).endsWith(t.suffix)) {
            cell = c;
            foundRef = String(ref);
            break;
          }
        }
      } else {
        const refs: string[] = viewer.xrayRefs ?? [];
        for (const ref of refs) {
          const c = cells.get(ref);
          if (c && String(ref).endsWith('/rep')) {
            cell = c;
            foundRef = String(ref);
            break;
          }
        }
      }
      if (!cell || !foundRef) return empty;

      const base: CellInspection = {
        ...empty,
        exists: true,
        ref: foundRef,
        typeName: cell.transform?.params?.type?.name,
        sizeThemeName: cell.transform?.params?.sizeTheme?.name,
        sizeThemeValue: cell.transform?.params?.sizeTheme?.params?.value,
        sizeFactor: cell.transform?.params?.type?.params?.sizeFactor,
        alphaParam: cell.transform?.params?.type?.params?.alpha,
        visuals: cell.transform?.params?.type?.params?.visuals ?? [],
      };
      const repr: any = cell.obj?.data?.repr;
      if (!repr) return base;

      const keyByElement = new Map<number, string>();
      for (const record of (viewer.records as Map<string, any>).values()) {
        for (const [elem, key] of record.keyByElement as Map<number, string>) {
          keyByElement.set(Number(elem), String(key));
        }
      }

      const indexValues = (set: any): number[] => {
        const out: number[] = [];
        if (typeof set === 'number') {
          const buf = new ArrayBuffer(8);
          new Float64Array(buf)[0] = set;
          const i32 = new Int32Array(buf);
          for (let v = i32[0]!; v < i32[1]!; v++) out.push(v);
        } else if (set && typeof set.length === 'number') {
          for (let i = 0; i < set.length; i++) out.push(Number(set[i]));
        }
        return out;
      };

      const roTypes = new Set<string>();
      const members: any[] = [];
      for (const ro of repr.renderObjects ?? []) {
        if (ro?.members?.length) {
          for (const m of ro.members) members.push(m);
        } else if (ro) {
          members.push(ro);
        }
      }

      for (const m of members) {
        if (!m || m.state?.visible === false) continue;
        roTypes.add(String(m.type));
        const isSpheres = m.type === 'spheres';
        const groupCount = Number(m.values?.uGroupCount?.ref?.value ?? 0);
        const instanceCount = Number(m.values?.instanceCount?.ref?.value ?? 1);
        if (groupCount <= 0 || instanceCount <= 0) continue;
        const dSizeType = String(m.values?.dSizeType?.ref?.value ?? '');
        const uSize = Number(m.values?.uSize?.ref?.value ?? NaN);
        const uSizeFactor = Number(m.values?.uSizeFactor?.ref?.value ?? 1);
        const uAlpha = Number(m.values?.uAlpha?.ref?.value ?? m.values?.alpha?.ref?.value ?? NaN);
        const tSizeArr = m.values?.tSize?.ref?.value?.array as ArrayLike<number> | undefined;
        if (isSpheres) {
          base.sphereUSizeFactors.push(uSizeFactor);
          base.sphereAlphas.push(uAlpha);
        }
        const rawAt = (inst: number, g: number): number => {
          if (dSizeType === 'uniform') return uSize;
          if (!tSizeArr) return NaN;
          const idx =
            dSizeType === 'groupInstance' ? (inst * groupCount + g) * 3 : g * 3;
          if (idx + 2 >= tSizeArr.length) return NaN;
          const packed =
            Number(tSizeArr[idx]) * 65536 +
            Number(tSizeArr[idx + 1]) * 256 +
            Number(tSizeArr[idx + 2]) -
            1;
          return packed / 100;
        };

        for (let inst = 0; inst < instanceCount; inst++) {
          for (let g = 0; g < groupCount; g++) {
            const l = repr.getLoci({ objectId: m.id, instanceId: inst, groupId: g });
            if (l?.kind !== 'element-loci') continue;
            const raw = rawAt(inst, g);
            for (const e of l.elements ?? []) {
              if (!e?.unit || e.indices === undefined) continue;
              const elems: ArrayLike<number> = e.unit.elements;
              for (const localIdx of indexValues(e.indices)) {
                const globalElem = elems[localIdx];
                if (typeof globalElem !== 'number') continue;
                const key = keyByElement.get(globalElem) ?? `elem:${globalElem}`;
                if (isSpheres) {
                  base.sphereCounts[key] = (base.sphereCounts[key] ?? 0) + 1;
                  if (Number.isFinite(raw)) {
                    (base.sphereRawRadii[key] ??= []).push(raw);
                    (base.sphereEffectiveRadii[key] ??= []).push(raw * uSizeFactor);
                  }
                } else if (m.type === 'mesh') {
                  base.junctionMeshKeys[key] = (base.junctionMeshKeys[key] ?? 0) + 1;
                }
              }
            }
          }
        }
      }
      base.roTypes = [...roTypes].sort();
      base.ready = true;
      return base;
    } catch {
      // State-tree rebuild in flight (cell deleted/replaced): caller retries.
      return empty;
    }
  }, target);
}

async function waitForCell(
  page: Page,
  target: Target,
  predicate: (info: CellInspection) => boolean,
  timeoutMs = 60_000,
): Promise<CellInspection> {
  const deadline = Date.now() + timeoutMs;
  let last: CellInspection | null = null;
  while (Date.now() < deadline) {
    const info = await inspectCell(page, target);
    if (info.ready) {
      last = info;
      if (predicate(info)) return info;
    } else if (!info.exists && predicate(info)) {
      return info;
    }
    await page.waitForTimeout(350);
  }
  throw new Error(
    `waitForCell(${JSON.stringify(target)}) timed out. last=${JSON.stringify(
      last
        ? {
            exists: last.exists,
            typeName: last.typeName,
            sizeThemeName: last.sizeThemeName,
            sizeThemeValue: last.sizeThemeValue,
            alphaParam: last.alphaParam,
            sizeFactor: last.sizeFactor,
            visuals: last.visuals,
            sphereKeys: sortedKeys(last.sphereCounts),
            sphereUSizeFactors: last.sphereUSizeFactors,
            sphereAlphas: last.sphereAlphas,
            junctionKeys: sortedKeys(last.junctionMeshKeys),
          }
        : null,
    )}`,
  );
}

async function listProjectionRepRefs(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const viewer: any = (mod as any).session.viewer;
    const out: string[] = [];
    for (const ref of viewer.plugin.state.data.cells.keys()) {
      const s = String(ref);
      if (s.startsWith('ms/proj/') && s.endsWith('/rep')) out.push(s);
    }
    return out.sort();
  });
}

function sortedKeys(rec: Record<string, unknown>): string[] {
  return Object.keys(rec).sort();
}

function expectOncePerKey(counts: Record<string, number>, expectedKeys: string[]): void {
  expect(sortedKeys(counts)).toEqual([...expectedKeys].sort());
  for (const key of expectedKeys) expect(counts[key], `draw count for ${key}`).toBe(1);
}

function assertSmallBallRadii(
  info: CellInspection,
  expectedVdwByKey: Record<string, number>,
): void {
  for (const [key, vdw] of Object.entries(expectedVdwByKey)) {
    const eff = info.sphereEffectiveRadii[key] ?? [];
    const raw = info.sphereRawRadii[key] ?? [];
    expect(eff.length, `effective radius samples for ${key}`).toBeGreaterThan(0);
    for (const r of eff) {
      expect(Math.abs(r - vdw * BS_SIZE_FACTOR), `effective radius of ${key}`).toBeLessThan(0.02);
    }
    for (const r of raw) {
      expect(Math.abs(r - vdw), `physical vdW tSize of ${key}`).toBeLessThan(0.02);
    }
  }
}

function vdwMapFor(keys: DomainSnapshot['keys']): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of keys!.water) out[k] = VDW_O;
  for (const k of keys!.zn) out[k] = VDW_ZN;
  for (const k of keys!.cl) out[k] = VDW_CL;
  return out;
}

function assertNativeBallAndStickParams(
  info: CellInspection,
  expectedAlpha: number,
): void {
  expect(info.typeName).toBe('ball-and-stick');
  expect(info.alphaParam).toBeCloseTo(expectedAlpha, 5);
  expect(info.sizeThemeName).toBe('physical');
  expect(info.sizeFactor).toBeCloseTo(BS_SIZE_FACTOR, 5);
  expect([...info.visuals].sort()).toEqual(
    ['element-sphere', 'intra-bond', 'inter-bond'].sort(),
  );
  for (const a of info.sphereAlphas) expect(Math.abs(a - expectedAlpha)).toBeLessThan(0.01);
  for (const f of info.sphereUSizeFactors) expect(Math.abs(f - BS_SIZE_FACTOR)).toBeLessThan(1e-5);
}

function assertPureStickParams(info: CellInspection, stickRadius: number): void {
  expect(info.typeName).toBe('stick-junction');
  expect(info.sizeThemeName).toBe('uniform');
  expect(info.sizeThemeValue).toBeCloseTo(stickRadius, 4);
  expect(info.visuals).toEqual(['intra-bond', 'inter-bond', 'stick-junction']);
  expect(info.visuals).not.toContain('element-sphere');
  expect(info.visuals).not.toContain('stick-ball');
  // Pure stick junctions are mesh spheres, never `spheres` impostors / vdW balls.
  expect(info.sphereCounts).toEqual({});
}

test.describe('Mol*-native water/metal ball-and-stick and pure stick defaults', () => {
  test('real 1hsg.pdb default renders its 127 waters as native semi-transparent Mol* ball-and-stick small spheres, never vdW balls', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await openApp(page);
    await loadStructure(page, '1hsg.pdb');

    const snap = await readDomainSnapshot(page);
    const k = snap.keys!;
    expect(k.water).toHaveLength(127);
    expect(k.lig.length).toBeGreaterThan(0);
    expect(k.ala.length).toBeGreaterThan(0);

    // Default masks: water and ligand live in `sticks` (water rendered via native
    // ball-and-stick by the viewer), `spheres` is NOT defaulted to full vdW balls.
    expect(snap.masks?.spheres).toEqual([]);
    expect(snap.masks?.cartoon.length).toBeGreaterThan(0);
    for (const w of k.water) expect(snap.masks?.sticks).toContain(w);
    for (const l of k.lig) expect(snap.masks?.sticks).toContain(l);

    const objRow = (await getState(page)).outliner.find((r) => r.id === `obj:${snap.objectId}`);
    expect(objRow?.activeReps).toEqual(expect.arrayContaining(['cartoon', 'sticks']));
    expect(objRow?.activeReps).not.toContain('spheres');

    const waterInfo = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks-water/rep' },
      (info) => sortedKeys(info.sphereCounts).length === 127,
    );
    assertNativeBallAndStickParams(waterInfo, 0.6);
    expectOncePerKey(waterInfo.sphereCounts, k.water);
    const expectedWaterVdw: Record<string, number> = {};
    for (const w of k.water) expectedWaterVdw[w] = VDW_O;
    assertSmallBallRadii(waterInfo, expectedWaterVdw);
    // Guard against the regression explicitly: effective radius must be ~0.228 A,
    // far below the 1.52 A full vdW ball.
    for (const samples of Object.values(waterInfo.sphereEffectiveRadii)) {
      for (const r of samples) expect(r).toBeLessThan(0.3);
    }

    const pureStickInfo = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks/rep' },
      (i) => i.typeName === 'stick-junction' && sortedKeys(i.junctionMeshKeys).length > 0,
    );
    for (const lk of k.lig) expect(pureStickInfo.junctionMeshKeys[lk] ?? 0).toBeGreaterThan(0);
    for (const wk of k.water) expect(pureStickInfo.junctionMeshKeys[wk] ?? 0).toBe(0);

    // `spheres` (`spacefill`) cell is not built by default.
    const spheresCell = await inspectCell(page, { kind: 'suffix', suffix: '/spheres/rep' });
    expect(spheresCell.exists).toBe(false);

    // Explicit `show spheres, solvent` switches to full vdW spacefill without
    // double-drawing the native small water balls; `hide spheres` switches back.
    await runCommand(page, 'show spheres, solvent');
    await expect.poll(async () => (await readDomainSnapshot(page)).masks?.spheres.length).toBe(127);
    const vdWSpheres = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/spheres/rep' },
      (info) => sortedKeys(info.sphereCounts).length === 127,
    );
    expect(vdWSpheres.typeName).toBe('spacefill');
    expectOncePerKey(vdWSpheres.sphereCounts, k.water);
    for (const samples of Object.values(vdWSpheres.sphereEffectiveRadii)) {
      for (const r of samples) expect(Math.abs(r - VDW_O)).toBeLessThan(0.02);
    }
    await waitForCell(page, { kind: 'suffix', suffix: '/sticks-water/rep' }, (i) => !i.exists);

    await runCommand(page, 'hide spheres');
    await expect.poll(async () => (await readDomainSnapshot(page)).masks?.spheres.length).toBe(0);
    const restoredWater = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks-water/rep' },
      (info) => sortedKeys(info.sphereCounts).length === 127,
    );
    assertNativeBallAndStickParams(restoredWater, 0.6);
    expectOncePerKey(restoredWater.sphereCounts, k.water);
    await waitForCell(page, { kind: 'suffix', suffix: '/spheres/rep' }, (i) => !i.exists);
  });

  test('mixed defaults split pure sticks, native water ball-and-stick (alpha 0.6) and native ion ball-and-stick (alpha 1) disjointly', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await uploadMixedPdb(page);

    const initial = await readDomainSnapshot(page);
    const k = initial.keys!;
    expect(k.ala).toHaveLength(60);
    expect(k.lig).toHaveLength(3);
    expect(k.water).toHaveLength(3);
    expect(k.ion).toHaveLength(4); // 2 ZN + 2 CL
    expect(k.ball).toHaveLength(7);

    expect(initial.masks?.cartoon).toEqual(k.ala);
    expect(initial.masks?.sticks).toEqual([...k.lig, ...k.ball].sort());
    expect(initial.masks?.spheres).toEqual([]);

    const stickMain = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks/rep' },
      (i) => i.typeName === 'stick-junction' && sortedKeys(i.junctionMeshKeys).length > 0,
    );
    assertPureStickParams(stickMain, 0.25);
    for (const mk of sortedKeys(stickMain.junctionMeshKeys)) expect(k.lig).toContain(mk);

    const waterInfo = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks-water/rep' },
      (i) => sortedKeys(i.sphereCounts).length === 3,
    );
    assertNativeBallAndStickParams(waterInfo, 0.6);
    expectOncePerKey(waterInfo.sphereCounts, k.water);
    assertSmallBallRadii(waterInfo, Object.fromEntries(k.water.map((key) => [key, VDW_O])));

    const ionInfo = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks-ion/rep' },
      (i) => sortedKeys(i.sphereCounts).length === 4,
    );
    assertNativeBallAndStickParams(ionInfo, 1);
    expectOncePerKey(ionInfo.sphereCounts, k.ion);
    assertSmallBallRadii(ionInfo, {
      ...Object.fromEntries(k.zn.map((key) => [key, VDW_ZN])),
      ...Object.fromEntries(k.cl.map((key) => [key, VDW_CL])),
    });

    // Domain pure stick, water and ion bundles are pairwise disjoint.
    expect(stickMain.junctionMeshKeys).not.toHaveProperty(k.water[0]!);
    for (const wk of k.water) {
      expect(waterInfo.sphereCounts[wk]).toBe(1);
      expect(ionInfo.sphereCounts[wk]).toBeUndefined();
    }
  });

  test('undo/redo, show spheres/hide spheres, hide sticks and hide everything keep water/ions reversible without double-drawing or vanishing', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    await uploadMixedPdb(page);
    const k = (await readDomainSnapshot(page)).keys!;
    const vdwAll = vdwMapFor(k);

    // Load is one undo step; redo restores native default water/ion reps.
    await runCommand(page, 'undo');
    await expect.poll(async () => (await getState(page)).objects.length).toBe(0);
    await waitForCell(page, { kind: 'suffix', suffix: '/sticks-water/rep' }, (i) => !i.exists);
    await runCommand(page, 'redo');
    await expect.poll(async () => (await getState(page)).objects.length).toBe(1);
    await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks-water/rep' },
      (i) => sortedKeys(i.sphereCounts).length === 3,
    );
    await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks-ion/rep' },
      (i) => sortedKeys(i.sphereCounts).length === 4,
    );

    // Explicit `show spheres` on water + Zn: those 5 draw as full vdW spacefill balls
    // once each; they leave `ball-and-stick` (no double-draw) while Cl stays in ion-bs.
    await runCommand(page, 'show spheres, resn HOH or resn ZN');
    await expect.poll(async () => (await readDomainSnapshot(page)).masks?.spheres.length).toBe(5);
    expect((await readDomainSnapshot(page)).masks?.sticks).toEqual([...k.lig, ...k.ball].sort());

    const vdWSpheres = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/spheres/rep' },
      (i) => i.typeName === 'spacefill' && sortedKeys(i.sphereCounts).length === 5,
    );
    expectOncePerKey(vdWSpheres.sphereCounts, [...k.water, ...k.zn]);
    for (const key of [...k.water, ...k.zn]) {
      for (const f of vdWSpheres.sphereUSizeFactors) expect(f).toBe(1);
      for (const r of vdWSpheres.sphereEffectiveRadii[key] ?? []) {
        expect(Math.abs(r - vdwAll[key]!)).toBeLessThan(0.02);
      }
    }

    await waitForCell(page, { kind: 'suffix', suffix: '/sticks-water/rep' }, (i) => !i.exists);
    const partialIon = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks-ion/rep' },
      (i) => sortedKeys(i.sphereCounts).length === 2 && !i.sphereCounts[k.zn[0]!],
    );
    expectOncePerKey(partialIon.sphereCounts, k.cl);
    for (const key of k.cl) {
      for (const r of partialIon.sphereEffectiveRadii[key] ?? []) {
        expect(Math.abs(r - VDW_CL * BS_SIZE_FACTOR)).toBeLessThan(0.02);
      }
    }

    // `hide spheres`: water and Zn return to native ball-and-stick (never vanish) and
    // `spheres` cell disappears — each of the 7 non-stick atoms drawn exactly once overall.
    await runCommand(page, 'hide spheres');
    await expect.poll(async () => (await readDomainSnapshot(page)).masks?.spheres.length).toBe(0);
    const backWater = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks-water/rep' },
      (i) => sortedKeys(i.sphereCounts).length === 3,
    );
    const backIon = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks-ion/rep' },
      (i) => sortedKeys(i.sphereCounts).length === 4,
    );
    await waitForCell(page, { kind: 'suffix', suffix: '/spheres/rep' }, (i) => !i.exists);
    const totalBallCounts: Record<string, number> = {};
    for (const src of [backWater.sphereCounts, backIon.sphereCounts]) {
      for (const [key, n] of Object.entries(src)) totalBallCounts[key] = (totalBallCounts[key] ?? 0) + n;
    }
    expectOncePerKey(totalBallCounts, k.ball);

    // `hide sticks, resn HOH` removes only water; `undo`/`redo` toggle it reversibly.
    await runCommand(page, 'hide sticks, resn HOH');
    await expect
      .poll(async () => (await readDomainSnapshot(page)).masks?.sticks.includes(k.water[0]!))
      .toBe(false);
    await waitForCell(page, { kind: 'suffix', suffix: '/sticks-water/rep' }, (i) => !i.exists);
    const ionStillThere = await inspectCell(page, { kind: 'suffix', suffix: '/sticks-ion/rep' });
    expectOncePerKey(ionStillThere.sphereCounts, k.ion);
    const spheresStillAbsent = await inspectCell(page, { kind: 'suffix', suffix: '/spheres/rep' });
    expect(spheresStillAbsent.exists).toBe(false);

    await runCommand(page, 'undo');
    const undoneWater = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks-water/rep' },
      (i) => sortedKeys(i.sphereCounts).length === 3,
    );
    expectOncePerKey(undoneWater.sphereCounts, k.water);
    await runCommand(page, 'redo');
    await waitForCell(page, { kind: 'suffix', suffix: '/sticks-water/rep' }, (i) => !i.exists);
    await runCommand(page, 'show sticks, resn HOH');
    await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks-water/rep' },
      (i) => sortedKeys(i.sphereCounts).length === 3,
    );

    // `stick_radius` changes pure stick thickness only, never native water/ion ball sizes.
    await runCommand(page, 'set stick_radius, 0.65');
    await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks/rep' },
      (i) => i.sizeThemeValue !== undefined && Math.abs(i.sizeThemeValue - 0.65) < 1e-4,
    );
    const resizedWater = await inspectCell(page, { kind: 'suffix', suffix: '/sticks-water/rep' });
    assertNativeBallAndStickParams(resizedWater, 0.6);
    assertSmallBallRadii(resizedWater, Object.fromEntries(k.water.map((key) => [key, VDW_O])));

    // `hide everything` removes every representation cell of the object.
    await runCommand(page, 'hide everything');
    await expect
      .poll(async () => (await listProjectionRepRefs(page)).length, { timeout: 30_000 })
      .toBe(0);
  });

  test('`show sticks, all` keeps polymer/ligand pure stick-junction while water/metal use native ball-and-stick, and X-ray peek stays pure stick', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const objectId = await uploadMixedPdb(page);
    const k = (await readDomainSnapshot(page)).keys!;

    await runCommand(page, 'set stick_radius, 0.3');
    await runCommand(page, 'show sticks, all');
    await expect.poll(async () => (await readDomainSnapshot(page)).masks?.sticks.length).toBe(70);

    const mainInfo = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks/rep' },
      (i) => i.sizeThemeValue !== undefined && Math.abs(i.sizeThemeValue - 0.3) < 1e-4 && Object.keys(i.junctionMeshKeys).length > 0,
    );
    assertPureStickParams(mainInfo, 0.3);
    for (const mk of sortedKeys(mainInfo.junctionMeshKeys)) {
      expect(k.ala.includes(mk) || k.lig.includes(mk)).toBe(true);
    }
    for (const bk of k.ball) {
      expect(mainInfo.junctionMeshKeys[bk] ?? 0, `pure stick junction on ball atom ${bk}`).toBe(0);
    }

    const waterInfo = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks-water/rep' },
      (i) => sortedKeys(i.sphereCounts).length === 3,
    );
    assertNativeBallAndStickParams(waterInfo, 0.6);
    const ionInfo = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks-ion/rep' },
      (i) => sortedKeys(i.sphereCounts).length === 4,
    );
    assertNativeBallAndStickParams(ionInfo, 1);

    // Overlap of pure sticks and spheres on ALA CA is allowed (PyMOL sticks+spheres),
    // while water overlap is exclusive to `spacefill` (no double-drawn water).
    await runCommand(page, 'show spheres, name CA or resn HOH');
    await expect.poll(async () => (await readDomainSnapshot(page)).masks?.spheres.length).toBe(12 + 3);
    await waitForCell(page, { kind: 'suffix', suffix: '/sticks-water/rep' }, (i) => !i.exists);
    await waitForCell(
      page,
      { kind: 'suffix', suffix: '/spheres/rep' },
      (i) => i.typeName === 'spacefill' && sortedKeys(i.sphereCounts).length === 15,
    );
    const overlapMain = await waitForCell(
      page,
      { kind: 'suffix', suffix: '/sticks/rep' },
      (i) => i.typeName === 'stick-junction' && Object.keys(i.junctionMeshKeys).length > 0,
    );
    for (const mk of sortedKeys(overlapMain.junctionMeshKeys)) {
      expect(k.ala.includes(mk) || k.lig.includes(mk)).toBe(true);
    }
    await runCommand(page, 'hide spheres');

    // X-ray peek renders stick-junction pure sticks (PR #91), no vdW stick-ball / element-sphere.
    await runCommand(page, 'hide everything');
    await runCommand(page, 'set stick_radius, 0.4');
    const xrayKeys = [...k.lig, ...k.ball].sort();
    await page.evaluate(
      async ([objId, keys]) => {
        const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
        const viewer: any = (mod as any).session.viewer;
        viewer.setXRay(null);
        viewer.setXRay(new Map([[objId as string, new Set(keys as string[])]]));
      },
      [objectId, xrayKeys] as const,
    );

    const xrayInfo = await waitForCell(
      page,
      { kind: 'xray' },
      (i) => i.typeName === 'stick-junction' && Object.keys(i.junctionMeshKeys).length > 0,
      90_000,
    );
    assertPureStickParams(xrayInfo, 0.4);
    for (const mk of sortedKeys(xrayInfo.junctionMeshKeys)) expect(k.lig).toContain(mk);
    for (const bk of k.ball) expect(xrayInfo.junctionMeshKeys[bk] ?? 0).toBe(0);

    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const viewer: any = (mod as any).session.viewer;
      viewer.setXRay(null);
    });
  });
});
