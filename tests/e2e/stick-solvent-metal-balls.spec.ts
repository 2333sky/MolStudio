import { expect, test, type Page } from '@playwright/test';
import { getState, openApp, runCommand } from './helpers';

/**
 * Real-browser regression coverage for PyMOL-classified ingest defaults and
 * vdW balls for water/solvent/metal/inorganic atoms in every pure-Stick context
 * (domain `sticks`, Modern focus target/surroundings, X-ray peek):
 * - polymer -> cartoon (`sticks` too when the object has `< 50` atoms)
 * - organic -> sticks; water/solvent/metal/inorganic -> spheres (never default sticks)
 * - in `stick-junction` contexts, ball atoms render via `stick-ball` (`Spheres`
 *   impostor at vdW radius, `uSizeFactor === 1`, independent of `stick_radius`),
 *   never as stick-radius junction spheres and never disappearing.
 * - domain `sticks` excludes ball keys already drawn by `masks.spheres`
 *   (`spacefill`) so overlap never double-draws a vdW sphere, while `hide spheres`
 *   hands them back to `stick-ball` so they never disappear either.
 */

const VDW_O = 1.52;
const VDW_ZN = 2.1;
const VDW_CL = 1.75;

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
 * - chain B: LIG C1(61), O1(62), C2(63) bonded organic ligand -> default sticks
 * - chain C: 3 HOH waters (64..66) -> default spheres
 * - chain D: 2 ZN ions (67..68, bondless) -> default spheres
 * - chain E: 2 CL ions (69..70, bondless) -> default spheres
 */
function makeMixedPdb(): string {
  const lines = ['HEADER    STICK SOLVENT METAL BALLS E2E'];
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
    return {
      objectIds: objs.map((o) => o.id),
      objectId: obj.id,
      masks: m
        ? { cartoon: sortedSet(m.cartoon), sticks: sortedSet(m.sticks), spheres: sortedSet(m.spheres) }
        : null,
      keys: {
        ala: byRes('ALA'),
        lig: byRes('LIG'),
        water,
        zn,
        cl,
        ball: [...water, ...zn, ...cl].sort(),
      },
    };
  });
}

type InspectMode = 'domain-sticks' | 'domain-spheres' | 'focus-target' | 'focus-surr' | 'xray';

interface RepInspection {
  typeName: string | undefined;
  sizeThemeName: string | undefined;
  sizeThemeValue: number | undefined;
  sizeFactor: number | undefined;
  visuals: string[];
  sphereRoCount: number;
  sphereCounts: Record<string, number>;
  sphereRadiiByKey: Record<string, number[]>;
  meshElementCounts: Record<string, number>;
  allElementCounts: Record<string, number>;
  sphereUSizeFactors: number[];
  sphereDSizeTypes: string[];
  sphereInstanceGran: string[];
}

async function inspectRepr(page: Page, mode: InspectMode): Promise<RepInspection | null> {
  return page.evaluate(async (inspectMode: InspectMode): Promise<RepInspection | null> => {
    try {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const session: any = (mod as any).session;
      const viewer: any = session.viewer;
      const plugin = viewer?.plugin;
      if (!plugin) return null;

      const cells: Map<string, any> = plugin.state.data.cells;
      let cell: any;
      if (inspectMode === 'domain-sticks' || inspectMode === 'domain-spheres') {
        const suffix = inspectMode === 'domain-sticks' ? '/sticks/rep' : '/spheres/rep';
        for (const [ref, c] of cells.entries()) {
          if (String(ref).endsWith(suffix)) {
            cell = c;
            break;
          }
        }
      } else if (inspectMode === 'focus-target' || inspectMode === 'focus-surr') {
        const tag =
          inspectMode === 'focus-target' ? 'structure-focus-target-repr' : 'structure-focus-surr-repr';
        for (const [, c] of cells.entries()) {
          const tags = c?.transform?.tags ?? [];
          if (tags.includes(tag)) {
            cell = c;
            break;
          }
        }
      } else if (inspectMode === 'xray') {
        const refs: string[] = viewer.xrayRefs ?? [];
        for (const ref of refs) {
          const c = cells.get(ref);
          if (c?.transform?.params?.type?.name === 'stick-junction' && c?.obj?.data?.repr) {
            cell = c;
            break;
          }
        }
      }
      if (!cell?.obj?.data?.repr) return null;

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

      const repr: any = cell.obj.data.repr;
      const tp = cell.transform?.params ?? {};
      const sphereCounts: Record<string, number> = {};
      const sphereRadiiByKey: Record<string, number[]> = {};
      const meshElementCounts: Record<string, number> = {};
      const allElementCounts: Record<string, number> = {};
      const sphereUSizeFactors: number[] = [];
      const sphereDSizeTypes: string[] = [];
      const sphereInstanceGran: string[] = [];
      let sphereRoCount = 0;

      for (const ro of repr.renderObjects ?? []) {
        if (!ro || ro.state?.visible === false) continue;
        const isSpheres = ro.type === 'spheres';
        const groupCount = Number(ro.values?.uGroupCount?.ref?.value ?? 0);
        const instanceCount = Number(ro.values?.instanceCount?.ref?.value ?? 1);
        if (groupCount <= 0 || instanceCount <= 0) continue;
        const dSizeType = String(ro.values?.dSizeType?.ref?.value ?? '');
        if (isSpheres) {
          sphereRoCount++;
          sphereUSizeFactors.push(Number(ro.values?.uSizeFactor?.ref?.value ?? NaN));
          sphereDSizeTypes.push(dSizeType);
          sphereInstanceGran.push(String(ro.values?.instanceGranularity?.ref?.value));
        }
        const tSizeArr = ro.values?.tSize?.ref?.value?.array as ArrayLike<number> | undefined;
        for (let inst = 0; inst < instanceCount; inst++) {
          for (let g = 0; g < groupCount; g++) {
            const l = repr.getLoci({ objectId: ro.id, instanceId: inst, groupId: g });
            if (l?.kind !== 'element-loci') continue;
            for (const e of l.elements ?? []) {
              if (!e?.unit || e.indices === undefined) continue;
              const elems: ArrayLike<number> = e.unit.elements;
              for (const localIdx of indexValues(e.indices)) {
                const globalElem = elems[localIdx];
                if (typeof globalElem !== 'number') continue;
                const key = keyByElement.get(globalElem) ?? `elem:${globalElem}`;
                allElementCounts[key] = (allElementCounts[key] ?? 0) + 1;
                if (isSpheres) {
                  sphereCounts[key] = (sphereCounts[key] ?? 0) + 1;
                  if (dSizeType === 'group' && tSizeArr && g * 3 + 2 < tSizeArr.length) {
                    const packed =
                      Number(tSizeArr[g * 3]) * 65536 +
                      Number(tSizeArr[g * 3 + 1]) * 256 +
                      Number(tSizeArr[g * 3 + 2]) -
                      1;
                    (sphereRadiiByKey[key] ??= []).push(packed / 100);
                  }
                } else if (ro.type === 'mesh') {
                  meshElementCounts[key] = (meshElementCounts[key] ?? 0) + 1;
                }
              }
            }
          }
        }
      }

      return {
        typeName: tp.type?.name,
        sizeThemeName: tp.sizeTheme?.name,
        sizeThemeValue: tp.sizeTheme?.params?.value,
        sizeFactor: tp.type?.params?.sizeFactor,
        visuals: tp.type?.params?.visuals ?? [],
        sphereRoCount,
        sphereCounts,
        sphereRadiiByKey,
        meshElementCounts,
        allElementCounts,
        sphereUSizeFactors,
        sphereDSizeTypes,
        sphereInstanceGran,
      };
    } catch (err) {
      // State-tree rebuild in flight (cell deleted/replaced): caller retries.
      (globalThis as any).__stickBallInspectError = String((err as any)?.stack ?? err);
      return null;
    }
  }, mode);
}

async function waitForRepr(
  page: Page,
  mode: InspectMode,
  predicate: (info: RepInspection) => boolean,
  timeoutMs = 60_000,
): Promise<RepInspection> {
  const deadline = Date.now() + timeoutMs;
  let lastInfo: RepInspection | null = null;
  while (Date.now() < deadline) {
    const info = await inspectRepr(page, mode);
    if (info) {
      lastInfo = info;
      if (predicate(info)) return info;
    }
    await page.waitForTimeout(400);
  }
  const lastErr = await page.evaluate(() => (globalThis as any).__stickBallInspectError ?? null);
  const summary = lastInfo
    ? JSON.stringify({
        typeName: lastInfo.typeName,
        visuals: lastInfo.visuals,
        sphereCountsKeys: sortedKeys(lastInfo.sphereCounts),
        sphereRadiiByKey: lastInfo.sphereRadiiByKey,
        meshCountsKeys: sortedKeys(lastInfo.meshElementCounts),
        allElementCountsKeys: sortedKeys(lastInfo.allElementCounts),
        sphereDSizeTypes: lastInfo.sphereDSizeTypes,
        sphereUSizeFactors: lastInfo.sphereUSizeFactors,
      })
    : 'null (cell missing or threw)';
  throw new Error(`waitForRepr(${mode}) timed out after ${timeoutMs}ms. last=${summary} lastErr=${lastErr}`);
}

function sortedKeys(rec: Record<string, unknown>): string[] {
  return Object.keys(rec).sort();
}

function expectKeySetsEqual(actualKeys: string[], expectedKeys: string[]): void {
  expect([...actualKeys].sort()).toEqual([...expectedKeys].sort());
}

/**
 * Invariants that hold for every `stick-junction` representation on this fixture:
 * - `stick-ball` impostor spheres draw ONLY water/metal/inorganic (`ballKeys`) atoms,
 *   each at most once, each at its exact vdW radius (never `stick_radius`), with
 *   `uSizeFactor === 1`, `dSizeType === 'group'`, `instanceGranularity === false`.
 * - junction sphere meshes never draw a ball atom (`meshElementCounts` has 0 balls).
 */
function assertStickBallInvariants(
  info: RepInspection,
  ballKeySet: Set<string>,
  expectedRadius: (key: string) => number,
): void {
  for (const key of Object.keys(info.sphereCounts)) {
    expect(ballKeySet.has(key), `stick-ball must not draw stick atom ${key}`).toBe(true);
    expect(info.sphereCounts[key]).toBe(1);
    const radii = info.sphereRadiiByKey[key] ?? [];
    expect(radii.length, `vdW tSize samples for ${key}`).toBeGreaterThan(0);
    const exp = expectedRadius(key);
    for (const r of radii) expect(Math.abs(r - exp), `radius of ${key} vs vdW ${exp}`).toBeLessThan(0.02);
  }
  for (const f of info.sphereUSizeFactors) expect(f).toBe(1);
  for (const t of info.sphereDSizeTypes) expect(t).toBe('group');
  for (const g of info.sphereInstanceGran) expect(g).toBe('false');
  for (const bKey of ballKeySet) {
    expect(info.meshElementCounts[bKey] ?? 0, `junction sphere count on ball atom ${bKey}`).toBe(0);
  }
}

async function settleCamera(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const viewer = (mod as any).session.viewer;
    await new Promise<void>((resolve) => {
      viewer?.plugin?.canvas3d?.requestCameraReset?.();
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  await page.waitForTimeout(600);
}

async function findClickPointForAtoms(
  page: Page,
  matchResn: string,
): Promise<{ x: number; y: number; key: string } | null> {
  return page.evaluate(async (resnFilter: string) => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const session: any = (mod as any).session;
    const viewer: any = session.viewer;
    const rect = viewer.container.getBoundingClientRect();
    const offsets = [
      [0, 0],
      [3, 0],
      [-3, 0],
      [0, 3],
      [0, -3],
      [6, 0],
      [-6, 0],
      [0, 6],
      [0, -6],
    ];
    for (const obj of session.domain.objects as any[]) {
      for (const atom of obj.atoms as any[]) {
        if (atom.resn !== resnFilter) continue;
        const p = viewer.projectAtom(obj.id, atom.key);
        if (!p) continue;
        for (const [dx, dy] of offsets) {
          const cssX = p.x + dx!;
          const cssY = p.y + dy!;
          const x = Math.round(rect.left + cssX);
          const y = Math.round(rect.top + cssY);
          if (x <= rect.left || x >= rect.right || y <= rect.top || y >= rect.bottom) continue;
          if (document.elementFromPoint(x, y)?.tagName !== 'CANVAS') continue;
          const hit = viewer.identifyHit(x, y, cssX, cssY);
          if (hit && hit.objectId === obj.id && hit.key === atom.key) {
            return { x, y, key: atom.key };
          }
        }
      }
    }
    return null;
  }, matchResn);
}

test.describe('PyMOL classified defaults and water/metal vdW balls in stick contexts', () => {
  test('ingest defaults and domain sticks keep water/metal/ions as vdW balls without double-drawing', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const objectId = await uploadMixedPdb(page);

    const initial = await readDomainSnapshot(page);
    const k = initial.keys!;
    expect(k.ala).toHaveLength(60);
    expect(k.lig).toHaveLength(3);
    expect(k.ball).toHaveLength(7); // 3 HOH + 2 ZN + 2 CL
    expect(initial.masks?.cartoon).toEqual(k.ala);
    expect(initial.masks?.sticks).toEqual(k.lig);
    expect(initial.masks?.spheres).toEqual(k.ball);

    const activeReps = (await getState(page)).outliner.find((r) => r.id === `obj:${objectId}`)?.activeReps;
    expect(activeReps).toEqual(expect.arrayContaining(['cartoon', 'sticks', 'spheres']));

    const ballSet = new Set(k.ball);
    const expectedRadius = (key: string): number => {
      if (k.water.includes(key)) return VDW_O;
      if (k.zn.includes(key)) return VDW_ZN;
      if (k.cl.includes(key)) return VDW_CL;
      throw new Error(`Unexpected non-ball key in stick-ball: ${key}`);
    };

    // Default `spheres` draws all 7 ball atoms once; default `sticks` draws LIG only (0 balls).
    const initSpheres = await waitForRepr(
      page,
      'domain-spheres',
      (info) => sortedKeys(info.allElementCounts).length === 7,
    );
    expectKeySetsEqual(sortedKeys(initSpheres.allElementCounts), k.ball);
    for (const bk of k.ball) expect(initSpheres.allElementCounts[bk]).toBe(1);

    const initSticks = await waitForRepr(page, 'domain-sticks', () => true);
    expect(initSticks.typeName).toBe('stick-junction');
    expect(initSticks.sphereCounts).toEqual({});
    assertStickBallInvariants(initSticks, ballSet, expectedRadius);

    // Defaults belong to the load transaction: undo removes object + masks, redo restores them.
    await runCommand(page, 'undo');
    await expect.poll(async () => (await getState(page)).objects.length).toBe(0);
    await runCommand(page, 'redo');
    await expect.poll(async () => (await getState(page)).objects.length).toBe(1);
    const afterRedo = await readDomainSnapshot(page);
    expect(afterRedo.masks?.cartoon).toEqual(k.ala);
    expect(afterRedo.masks?.sticks).toEqual(k.lig);
    expect(afterRedo.masks?.spheres).toEqual(k.ball);

    // Add water/Zn/Cl to `sticks` while `spheres` is still shown: real set masks keep
    // both memberships, but rendering must not double-draw the vdW spheres and must
    // not put junction balls on them.
    await runCommand(page, 'show sticks, resn HOH or resn ZN or resn CL');
    await expect
      .poll(async () => (await readDomainSnapshot(page)).masks?.sticks.length)
      .toBe(10);
    await page.waitForTimeout(800);
    const overlapSticks = await inspectRepr(page, 'domain-sticks');
    expect(overlapSticks).not.toBeNull();
    // All 7 ball atoms are still covered by `masks.spheres`, so `sticks` excludes them
    // from its bundle: `stick-ball` draws 0 (no duplicates).
    expect(overlapSticks!.sphereCounts).toEqual({});
    assertStickBallInvariants(overlapSticks!, ballSet, expectedRadius);
    const overlapSpheres = await inspectRepr(page, 'domain-spheres');
    expect(overlapSpheres).not.toBeNull();
    expectKeySetsEqual(sortedKeys(overlapSpheres!.allElementCounts), k.ball);

    // `hide spheres, all`: water/metal/ions must NOT disappear — `stick-ball` now draws
    // all 7 at full vdW radius, once each, and junction meshes still never touch them.
    await runCommand(page, 'hide spheres, all');
    await expect.poll(async () => (await readDomainSnapshot(page)).masks?.spheres.length).toBe(0);
    const hiddenSpheresSticks = await waitForRepr(
      page,
      'domain-sticks',
      (info) => sortedKeys(info.sphereCounts).length === 7,
    );
    expectKeySetsEqual(sortedKeys(hiddenSpheresSticks.sphereCounts), k.ball);
    assertStickBallInvariants(hiddenSpheresSticks, ballSet, expectedRadius);
    expect(hiddenSpheresSticks.sphereRoCount).toBeGreaterThan(0);
    expect(hiddenSpheresSticks.visuals).toContain('stick-ball');
    expect(hiddenSpheresSticks.visuals).not.toContain('element-sphere');
    // LIG still draws junction spheres (pure Stick on organic atoms untouched).
    expect(sortedKeys(hiddenSpheresSticks.meshElementCounts).length).toBeGreaterThan(0);
    for (const mk of sortedKeys(hiddenSpheresSticks.meshElementCounts)) {
      expect(k.lig).toContain(mk);
    }
    // The `spheres` representation cell is gone, so each ball is on screen exactly once.
    expect(await inspectRepr(page, 'domain-spheres')).toBeNull();

    // Partial re-show of spheres (water + Zn) splits ball drawing cleanly between
    // `spacefill` (5 shown) and `stick-ball` (remaining 2 Cl): disjoint, union = 7.
    await runCommand(page, 'show spheres, resn HOH or resn ZN');
    await expect.poll(async () => (await readDomainSnapshot(page)).masks?.spheres.length).toBe(5);
    const splitSticks = await waitForRepr(
      page,
      'domain-sticks',
      (info) => sortedKeys(info.sphereCounts).length === 2,
    );
    expectKeySetsEqual(sortedKeys(splitSticks.sphereCounts), k.cl);
    assertStickBallInvariants(splitSticks, ballSet, expectedRadius);

    const splitSpheres = await waitForRepr(
      page,
      'domain-spheres',
      (info) => sortedKeys(info.allElementCounts).length === 5,
    );
    const spacefillKeys = sortedKeys(splitSpheres.allElementCounts);
    const stickBallKeys = sortedKeys(splitSticks.sphereCounts);
    expectKeySetsEqual(spacefillKeys, [...k.water, ...k.zn]);
    for (const key of stickBallKeys) expect(spacefillKeys).not.toContain(key);
    expectKeySetsEqual([...spacefillKeys, ...stickBallKeys], k.ball);

    // Changing `stick_radius` must not change water/metal/ion vdW ball radii.
    await runCommand(page, 'hide spheres, all');
    await expect.poll(async () => (await readDomainSnapshot(page)).masks?.spheres.length).toBe(0);
    await runCommand(page, 'set stick_radius, 0.65');
    const resized = await waitForRepr(
      page,
      'domain-sticks',
      (info) =>
        sortedKeys(info.sphereCounts).length === 7 &&
        typeof info.sizeThemeValue === 'number' &&
        Math.abs(info.sizeThemeValue - 0.65) < 1e-5,
    );
    expectKeySetsEqual(sortedKeys(resized.sphereCounts), k.ball);
    assertStickBallInvariants(resized, ballSet, expectedRadius);
  });

  test('Modern focus target renders focused metal ion and water as full vdW balls in stick-junction', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    await uploadMixedPdb(page);
    await runCommand(page, 'hide everything');
    await runCommand(page, 'show spheres, resn ZN');
    await runCommand(page, 'set stick_radius, 0.3');
    await runCommand(page, 'zoom resn ZN, 5');
    await settleCamera(page);
    expect((await getState(page)).profile.mousePreset).toBe('modern');

    const znSnap = await readDomainSnapshot(page);
    const k = znSnap.keys!;
    const ballSet = new Set(k.ball);
    const expectedRadius = (key: string): number => {
      if (k.water.includes(key)) return VDW_O;
      if (k.zn.includes(key)) return VDW_ZN;
      if (k.cl.includes(key)) return VDW_CL;
      throw new Error(`Unexpected non-ball key: ${key}`);
    };

    const znPoint = await findClickPointForAtoms(page, 'ZN');
    expect(znPoint).not.toBeNull();
    await page.mouse.click(znPoint!.x, znPoint!.y);

    const znFocus = await waitForRepr(
      page,
      'focus-target',
      (info) =>
        info.typeName === 'stick-junction' && sortedKeys(info.sphereCounts).length > 0,
      90_000,
    );
    expect(znFocus.visuals).toContain('stick-ball');
    expect(znFocus.visuals).not.toContain('element-sphere');
    expect(znFocus.sizeThemeValue).toBeCloseTo(0.3, 5);
    assertStickBallInvariants(znFocus, ballSet, expectedRadius);
    // Focus target is the clicked Zn (drawn as a vdW ball, never a junction sphere).
    expectKeySetsEqual(sortedKeys(znFocus.sphereCounts), [znPoint!.key]);
    expect(Math.abs((znFocus.sphereRadiiByKey[znPoint!.key]?.[0] ?? 0) - VDW_ZN)).toBeLessThan(0.02);

    // Surroundings (if present as stick-junction) also never draw small vdW-scaled balls.
    const znSurr = await inspectRepr(page, 'focus-surr');
    if (znSurr && znSurr.typeName === 'stick-junction') {
      assertStickBallInvariants(znSurr, ballSet, expectedRadius);
    }

    // Now focus a water molecule: it too must be drawn by `stick-ball` at vdW O radius.
    await runCommand(page, 'hide spheres, all');
    await runCommand(page, 'show spheres, resn HOH');
    await runCommand(page, 'zoom resn HOH, 5');
    await settleCamera(page);

    const waterPoint = await findClickPointForAtoms(page, 'HOH');
    expect(waterPoint).not.toBeNull();
    await page.mouse.click(waterPoint!.x, waterPoint!.y);

    const waterFocus = await waitForRepr(
      page,
      'focus-target',
      (info) =>
        info.typeName === 'stick-junction' &&
        sortedKeys(info.sphereCounts).includes(waterPoint!.key) &&
        Object.keys(info.sphereCounts).every((key) => k.water.includes(key)),
      90_000,
    );
    assertStickBallInvariants(waterFocus, ballSet, expectedRadius);
    for (const key of Object.keys(waterFocus.sphereCounts)) {
      for (const r of waterFocus.sphereRadiiByKey[key] ?? []) {
        expect(Math.abs(r - VDW_O)).toBeLessThan(0.02);
      }
    }
  });

  test('X-ray peek stick-junction renders solvent/metal/ions as vdW balls without connector junctions', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const objectId = await uploadMixedPdb(page);
    await runCommand(page, 'set stick_radius, 0.4');
    await runCommand(page, 'hide everything');

    const snap = await readDomainSnapshot(page);
    const k = snap.keys!;
    const ballSet = new Set(k.ball);
    const expectedRadius = (key: string): number => {
      if (k.water.includes(key)) return VDW_O;
      if (k.zn.includes(key)) return VDW_ZN;
      if (k.cl.includes(key)) return VDW_CL;
      throw new Error(`Unexpected non-ball key: ${key}`);
    };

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

    const xrayInfo = await waitForRepr(
      page,
      'xray',
      (info) => sortedKeys(info.sphereCounts).length === 7,
      90_000,
    );
    expect(xrayInfo.typeName).toBe('stick-junction');
    expect(xrayInfo.sizeThemeValue).toBeCloseTo(0.4, 5);
    expect(xrayInfo.visuals).toContain('stick-ball');
    expect(xrayInfo.visuals).not.toContain('element-sphere');
    expectKeySetsEqual(sortedKeys(xrayInfo.sphereCounts), k.ball);
    assertStickBallInvariants(xrayInfo, ballSet, expectedRadius);

    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const viewer: any = (mod as any).session.viewer;
      viewer.setXRay(null);
    });
  });
});
