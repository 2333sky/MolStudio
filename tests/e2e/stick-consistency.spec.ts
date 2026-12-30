import { expect, test, type Page } from '@playwright/test';
import { getState, loadStructure, openApp, runCommand } from './helpers';

/**
 * Minimal mmCIF non-polymer MOL with CCD bond table entries:
 * - C1=O1 (doub): terminal O1 with only a double bond
 * - C2#N1 (trip): terminal nitrile N1 with only a triple bond
 * - C3=C4 (doub): alkene carbons
 * - R1..R6 ring with pdbx_aromatic_flag Y / value_order arom
 */
function makeMultiBondCif(): string {
  const atoms: Array<[string, string, number, number, number]> = [
    ['C1', 'C', 0, 0, 0],
    ['O1', 'O', 1.23, 0, 0],
    ['C2', 'C', 12, 0, 0],
    ['N1', 'N', 13.16, 0, 0],
    ['C3', 'C', 24, 0, 0],
    ['C4', 'C', 25.34, 0, 0],
  ];
  const cx = 36;
  for (let i = 0; i < 6; i++) {
    const angle = (i * Math.PI) / 3;
    atoms.push([
      `R${i + 1}`,
      'C',
      Number((cx + 1.4 * Math.cos(angle)).toFixed(4)),
      Number((1.4 * Math.sin(angle)).toFixed(4)),
      0,
    ]);
  }
  const bonds: Array<[string, string, string, string]> = [
    ['C1', 'O1', 'doub', 'N'],
    ['C2', 'N1', 'trip', 'N'],
    ['C3', 'C4', 'doub', 'N'],
    ['R1', 'R2', 'arom', 'Y'],
    ['R2', 'R3', 'arom', 'Y'],
    ['R3', 'R4', 'arom', 'Y'],
    ['R4', 'R5', 'arom', 'Y'],
    ['R5', 'R6', 'arom', 'Y'],
    ['R6', 'R1', 'arom', 'Y'],
  ];
  const lines = [
    'data_multi',
    '#',
    'loop_',
    '_chem_comp.id',
    '_chem_comp.type',
    'MOL "non-polymer"',
    '#',
    'loop_',
    '_chem_comp_atom.comp_id',
    '_chem_comp_atom.atom_id',
    '_chem_comp_atom.type_symbol',
  ];
  for (const [id, el] of atoms) lines.push(`MOL ${id} ${el}`);
  lines.push(
    '#',
    'loop_',
    '_chem_comp_bond.comp_id',
    '_chem_comp_bond.atom_id_1',
    '_chem_comp_bond.atom_id_2',
    '_chem_comp_bond.value_order',
    '_chem_comp_bond.pdbx_aromatic_flag',
  );
  for (const [a, b, order, arom] of bonds) lines.push(`MOL ${a} ${b} ${order} ${arom}`);
  lines.push(
    '#',
    'loop_',
    '_atom_site.group_PDB',
    '_atom_site.id',
    '_atom_site.type_symbol',
    '_atom_site.label_atom_id',
    '_atom_site.label_alt_id',
    '_atom_site.label_comp_id',
    '_atom_site.label_asym_id',
    '_atom_site.label_entity_id',
    '_atom_site.label_seq_id',
    '_atom_site.Cartn_x',
    '_atom_site.Cartn_y',
    '_atom_site.Cartn_z',
    '_atom_site.occupancy',
    '_atom_site.B_iso_or_equiv',
  );
  atoms.forEach(([id, el, x, y, z], i) => {
    lines.push(
      `HETATM ${i + 1} ${el} ${id} . MOL A 1 . ${x.toFixed(3)} ${y.toFixed(3)} ${z.toFixed(3)} 1.00 20.00`,
    );
  });
  lines.push('#', '');
  return lines.join('\n');
}

/**
 * Read live WebGL mesh buffers for the `sticks` (`stick-junction`) representation:
 * - every junction sphere group's mean radius from its exact atom locus position
 * - every bond cylinder mesh vertex's perpendicular distance to its exact bond axis
 */
function inspectPureSticks(page: Page) {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const viewer: any = (mod.session as any).viewer;
    const cells: Map<string, any> = viewer.plugin.state.data.cells;
    let cell: any;
    for (const [ref, c] of cells.entries()) {
      if (String(ref).endsWith('/sticks/rep') && c?.transform?.params?.type?.name === 'stick-junction') {
        cell = c;
        break;
      }
    }
    if (!cell) return null;
    const tp = cell.transform.params;
    const repr = cell.obj?.data?.repr;
    const sourceData = cell.obj?.data?.sourceData;
    if (!repr || !sourceData) return null;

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

    // Bond-order statistics derived from the source structure's CCD/edge data.
    let onlyDoubleAtomCount = 0;
    let onlyTripleAtomCount = 0;
    let aromaticBondAtomCount = 0;
    let doubleBondHalfCount = 0;
    let tripleBondHalfCount = 0;
    let aromaticBondHalfCount = 0;
    for (const u of sourceData.units ?? []) {
      if (!u.bonds || !u.bonds.edgeCount) continue;
      const { a, b, edgeProps } = u.bonds;
      const inc: Array<Array<{ o: number; f: number }>> = Array.from(
        { length: u.elements.length },
        () => [],
      );
      for (let t = 0; t < a.length; t++) {
        const entry = { o: edgeProps.order[t], f: edgeProps.flags[t] };
        inc[a[t]]?.push(entry);
        inc[b[t]]?.push(entry);
        if (entry.o === 2) doubleBondHalfCount++;
        if (entry.o === 3) tripleBondHalfCount++;
        if ((entry.f & 16) !== 0) aromaticBondHalfCount++;
      }
      for (const list of inc) {
        if (!list.length) continue;
        if (list.every((x) => x.o === 2)) onlyDoubleAtomCount++;
        if (list.every((x) => x.o === 3)) onlyTripleAtomCount++;
        if (list.some((x) => (x.f & 16) !== 0)) aromaticBondAtomCount++;
      }
    }

    const junctionRadii: number[] = [];
    const junctionRadiusByLabel: Record<string, number[]> = {};
    let minMeshPerp = Infinity;
    let maxMeshPerp = 0;
    let minScale = Infinity;
    let maxScale = 0;
    let maxAxisOffset = 0;
    let measuredBondGroupCount = 0;
    let measuredBondSampleCount = 0;
    let sawMesh = false;
    let sawImpostor = false;

    const segmentAxisOffset = (x: number, y: number, z: number, pA: number[], pB: number[]) => {
      const ax = pB[0]! - pA[0]!;
      const ay = pB[1]! - pA[1]!;
      const az = pB[2]! - pA[2]!;
      const lenSq = ax * ax + ay * ay + az * az || 1;
      const rx = x - pA[0]!;
      const ry = y - pA[1]!;
      const rz = z - pA[2]!;
      const along = (rx * ax + ry * ay + rz * az) / lenSq;
      return Math.hypot(rx - along * ax, ry - along * ay, rz - along * az);
    };

    for (const ro of repr.renderObjects) {
      if (ro.state?.visible === false) continue;
      const probe = repr.getLoci({ objectId: ro.id, instanceId: 0, groupId: 0 });
      if (probe?.kind === 'element-loci') {
        const pos = ro.values?.aPosition?.ref?.value as Float32Array | undefined;
        const grp = ro.values?.aGroup?.ref?.value as ArrayLike<number> | undefined;
        const n = Number(ro.values?.uVertexCount?.ref?.value ?? 0);
        const groupCount = Number(ro.values?.uGroupCount?.ref?.value ?? 0);
        if (!pos || !grp || !n) continue;
        const bucket: Array<{ n: number }> = Array.from({ length: groupCount }, () => ({ n: 0 }));
        for (let v = 0; v < n; v++) {
          const g = grp[v]!;
          if (g < 0 || g >= groupCount) continue;
          bucket[g]!.n++;
        }
        for (let g = 0; g < groupCount; g++) {
          if (!bucket[g]!.n) continue;
          const l = repr.getLoci({ objectId: ro.id, instanceId: 0, groupId: g });
          const e = l?.kind === 'element-loci' ? l.elements?.[0] : undefined;
          if (!e?.unit || !e.indices) continue;
          const localIndices = indexValues(e.indices);
          if (localIndices.length !== 1) continue;
          const globalElem = e.unit.elements[localIndices[0]!];
          const c: number[] = Array.from(
            e.unit.conformation.invariantPosition(globalElem, [0, 0, 0]),
          );
          let rSum = 0;
          let count = 0;
          for (let v = 0; v < n; v++) {
            if (grp[v] !== g) continue;
            rSum += Math.hypot(pos[v * 3]! - c[0]!, pos[v * 3 + 1]! - c[1]!, pos[v * 3 + 2]! - c[2]!);
            count++;
          }
          if (!count) continue;
          const meanR = rSum / count;
          junctionRadii.push(meanR);
          const label = e.unit.model.atomicHierarchy.atoms.label_atom_id.value(globalElem);
          const list = junctionRadiusByLabel[label] ?? [];
          list.push(meanR);
          junctionRadiusByLabel[label] = list;
        }
      } else if (probe?.kind === 'bond-loci') {
        const grp = ro.values?.aGroup?.ref?.value as ArrayLike<number> | undefined;
        const groupCount = Number(ro.values?.uGroupCount?.ref?.value ?? 0);
        if (!grp) continue;
        const pos = ro.values?.aPosition?.ref?.value as Float32Array | undefined;
        const starts = ro.values?.aStart?.ref?.value as Float32Array | undefined;
        const ends = ro.values?.aEnd?.ref?.value as Float32Array | undefined;
        const scales = ro.values?.aScale?.ref?.value as ArrayLike<number> | undefined;
        const n = Number(ro.values?.uVertexCount?.ref?.value ?? 0);
        if (!n || (!pos && !starts)) continue;

        for (let g = 0; g < groupCount; g++) {
          const l = repr.getLoci({ objectId: ro.id, instanceId: 0, groupId: g });
          if (l?.kind !== 'bond-loci' || !l.bonds?.length) continue;
          const b0 = l.bonds[0];
          if (!b0?.aUnit || typeof b0.aIndex !== 'number' || typeof b0.bIndex !== 'number') continue;
          const uA = b0.aUnit;
          const uB = b0.bUnit ?? uA;
          const pA: number[] = Array.from(uA.conformation.invariantPosition(uA.elements[b0.aIndex], [0, 0, 0]));
          const pB: number[] = Array.from(uB.conformation.invariantPosition(uB.elements[b0.bIndex], [0, 0, 0]));

          let groupSamples = 0;
          for (let v = 0; v < n; v++) {
            if (grp[v] !== g) continue;
            if (pos) {
              sawMesh = true;
              const perp = segmentAxisOffset(pos[v * 3]!, pos[v * 3 + 1]!, pos[v * 3 + 2]!, pA, pB);
              if (perp < minMeshPerp) minMeshPerp = perp;
              if (perp > maxMeshPerp) maxMeshPerp = perp;
              measuredBondSampleCount++;
              groupSamples++;
            } else if (starts && ends && scales) {
              sawImpostor = true;
              const s = Number(scales[v]!);
              if (s < minScale) minScale = s;
              if (s > maxScale) maxScale = s;
              const offStart = segmentAxisOffset(starts[v * 3]!, starts[v * 3 + 1]!, starts[v * 3 + 2]!, pA, pB);
              const offEnd = segmentAxisOffset(ends[v * 3]!, ends[v * 3 + 1]!, ends[v * 3 + 2]!, pA, pB);
              const off = Math.max(offStart, offEnd);
              if (off > maxAxisOffset) maxAxisOffset = off;
              measuredBondSampleCount++;
              groupSamples++;
            }
          }
          if (groupSamples > 0) measuredBondGroupCount++;
        }
      }
    }

    return {
      multipleBonds: tp.type.params.multipleBonds,
      aromaticBonds: tp.type.params.aromaticBonds,
      sizeFactor: tp.type.params.sizeFactor,
      sizeAspectRatio: tp.type.params.sizeAspectRatio,
      sizeThemeName: tp.sizeTheme?.name,
      sizeThemeValue: tp.sizeTheme?.params?.value,
      visuals: tp.type.params.visuals,
      junctionCount: junctionRadii.length,
      minJunctionRadius: junctionRadii.length ? Math.min(...junctionRadii) : 0,
      maxJunctionRadius: junctionRadii.length ? Math.max(...junctionRadii) : 0,
      junctionRadiusByLabel,
      measuredBondGroupCount,
      measuredBondSampleCount,
      bondGeometryKind: sawMesh ? 'mesh' : sawImpostor ? 'impostor' : 'none',
      minMeshPerp: Number.isFinite(minMeshPerp) ? minMeshPerp : 0,
      maxMeshPerp,
      minScale: Number.isFinite(minScale) ? minScale : 0,
      maxScale,
      maxAxisOffset,
      onlyDoubleAtomCount,
      onlyTripleAtomCount,
      aromaticBondAtomCount,
      doubleBondHalfCount,
      tripleBondHalfCount,
      aromaticBondHalfCount,
    };
  });
}

async function settleCamera(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const viewer = (mod.session as any).viewer;
    await new Promise<void>((resolve) => {
      viewer?.plugin?.canvas3d?.requestCameraReset?.();
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  await page.waitForTimeout(600);
}

function expectPureBondGeometry(info: NonNullable<Awaited<ReturnType<typeof inspectPureSticks>>>, radius: number): void {
  expect(info.measuredBondSampleCount).toBeGreaterThan(0);
  expect(info.measuredBondGroupCount).toBeGreaterThan(0);
  if (info.bondGeometryKind === 'impostor') {
    // Solid full-scale impostors on the exact bond axis (no multiScale 0.45/0.3 rods,
    // no dashScale 0.8 dashes, no offset aromatic dashes).
    expect(info.minScale).toBeGreaterThan(0.99);
    expect(info.maxScale).toBeLessThan(1.01);
    expect(info.maxAxisOffset).toBeLessThan(0.02);
  } else {
    expect(info.bondGeometryKind).toBe('mesh');
    expect(info.minMeshPerp).toBeGreaterThan(radius * 0.98);
    expect(info.maxMeshPerp).toBeLessThan(radius * 1.02);
  }
}

test.describe('pure Stick visual consistency (multiple bonds and focus)', () => {
  test('C=O oxygen, C#N nitrile N, C=C alkene C and aromatic ring draw single sticks matching junction radii', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await openApp(page);
    const before = (await getState(page)).objects.length;
    await page.locator('header input[type="file"]').first().setInputFiles({
      name: 'multi-bond.cif',
      mimeType: 'chemical/x-mmcif',
      buffer: Buffer.from(makeMultiBondCif(), 'utf8'),
    });
    await expect
      .poll(async () => (await getState(page)).objects.length, { timeout: 30_000 })
      .toBeGreaterThan(before);

    await runCommand(page, 'hide everything');
    await runCommand(page, 'show sticks, all');
    await runCommand(page, 'set stick_radius, 0.5');

    await expect
      .poll(
        async () => {
          const r = await inspectPureSticks(page);
          return !!(r && r.junctionCount === 12 && r.sizeThemeValue === 0.5 && r.measuredBondSampleCount > 0);
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    const info = (await inspectPureSticks(page))!;
    expect(info.multipleBonds).toBe('off');
    expect(info.aromaticBonds).toBe(false);
    expect(info.sizeFactor).toBe(1);
    expect(info.sizeAspectRatio).toBe(1);
    expect(info.sizeThemeName).toBe('uniform');
    expect(info.visuals).not.toContain('element-sphere');

    // Fixture really contains double, triple and aromatic bonds.
    expect(info.doubleBondHalfCount).toBeGreaterThan(0);
    expect(info.tripleBondHalfCount).toBeGreaterThan(0);
    expect(info.aromaticBondHalfCount).toBeGreaterThan(0);
    expect(info.onlyDoubleAtomCount).toBe(4); // C1, O1, C3, C4
    expect(info.onlyTripleAtomCount).toBe(2); // isolated C2#N1 nitrile C2 and N1

    // Every atom's junction sphere is radius 0.5, including terminal C=O oxygen O1,
    // nitrile N1, alkene carbons and aromatic ring carbons.
    for (const label of ['C1', 'O1', 'C2', 'N1', 'C3', 'C4', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6']) {
      const rs = info.junctionRadiusByLabel[label] as number[] | undefined;
      expect(rs, `junction for atom ${label}`).toBeDefined();
      expect(rs!.length).toBe(1);
      expect(rs![0]!).toBeGreaterThan(0.48);
      expect(rs![0]!).toBeLessThan(0.52);
    }
    expect(info.minJunctionRadius).toBeGreaterThan(0.48);
    expect(info.maxJunctionRadius).toBeLessThan(0.52);

    // Every drawn bond cylinder sits on its bond axis at full scale/radius 0.5: no
    // thin offset double/triple rods and no offset inner aromatic dashes.
    expectPureBondGeometry(info, 0.5);
  });

  test('1hsg.cif carbonyl oxygens, aromatic sidechains and MK1 all render pure sticks at stick_radius', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await openApp(page);
    await loadStructure(page, '1hsg.cif');
    await runCommand(page, 'hide everything');
    await runCommand(page, 'show sticks, all');
    await runCommand(page, 'set stick_radius, 0.3');

    await expect
      .poll(
        async () => {
          const r = await inspectPureSticks(page);
          return !!(r && r.junctionCount > 1000 && r.sizeThemeValue === 0.3 && r.measuredBondSampleCount > 0);
        },
        { timeout: 45_000 },
      )
      .toBe(true);

    const info = (await inspectPureSticks(page))!;
    expect(info.multipleBonds).toBe('off');
    expect(info.aromaticBonds).toBe(false);
    expect(info.visuals).not.toContain('element-sphere');

    // Real 1hsg contains hundreds of single-bonded-only carbonyl oxygens (order 2),
    // dozens of aromatic atoms and double bonds.
    expect(info.onlyDoubleAtomCount).toBeGreaterThan(200);
    expect(info.aromaticBondAtomCount).toBeGreaterThan(50);
    expect(info.doubleBondHalfCount).toBeGreaterThan(200);
    expect(info.aromaticBondHalfCount).toBeGreaterThan(100);

    expect(info.minJunctionRadius).toBeGreaterThan(0.29);
    expect(info.maxJunctionRadius).toBeLessThan(0.31);
    expectPureBondGeometry(info, 0.3);
  });

  test('Modern click focus renders stick-junction target/surroundings instead of ball-and-stick and tracks stick_radius', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await openApp(page);
    await loadStructure(page, '1hsg.pdb');
    await runCommand(page, 'hide everything');
    await runCommand(page, 'show sticks, resn MK1');
    await runCommand(page, 'set stick_radius, 0.25');
    await runCommand(page, 'zoom resn MK1, 4');
    await settleCamera(page);
    expect((await getState(page)).profile.mousePreset).toBe('modern');

    // Pick a real canvas point over a non-hydrogen MK1 atom (or its stick), verified
    // through the adapter's own GPU picking (`identifyHit`).
    const target = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const viewer: any = (mod.session as any).viewer;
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
      for (const [objectId, record] of (viewer.records as Map<string, any>).entries()) {
        for (const atom of record.atoms as any[]) {
          if (atom.resn !== 'MK1' || atom.isHydrogen) continue;
          const p = viewer.projectAtom(objectId, atom.key);
          if (!p) continue;
          for (const [dx, dy] of offsets) {
            const cssX = p.x + dx!;
            const cssY = p.y + dy!;
            const x = Math.round(rect.left + cssX);
            const y = Math.round(rect.top + cssY);
            if (x <= rect.left || x >= rect.right || y <= rect.top || y >= rect.bottom) continue;
            if (document.elementFromPoint(x, y)?.tagName !== 'CANVAS') continue;
            const hit = viewer.identifyHit(x, y, cssX, cssY);
            if (hit && hit.objectId === objectId) return { x, y };
          }
        }
      }
      return null;
    });
    expect(target).not.toBeNull();

    await page.mouse.click(target!.x, target!.y);

    const readFocusReps = () =>
      page.evaluate(async () => {
        const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
        const viewer: any = (mod.session as any).viewer;
        const plugin = viewer.plugin;
        const focused = !!plugin.managers.structure.focus.current;
        const out: Record<string, any> = { focused };
        for (const [ref, cell] of plugin.state.data.cells.entries()) {
          const tags = cell?.transform?.tags ?? [];
          let role: string | null = null;
          if (tags.includes('structure-focus-target-repr')) role = 'target';
          else if (tags.includes('structure-focus-surr-repr')) role = 'surr';
          if (!role) continue;
          const tp = cell.transform.params;
          const repr = cell.obj?.data?.repr;
          out[role] = {
            ref: String(ref),
            typeName: tp.type?.name,
            sizeThemeName: tp.sizeTheme?.name,
            sizeThemeValue: tp.sizeTheme?.params?.value,
            sizeFactor: tp.type?.params?.sizeFactor,
            multipleBonds: tp.type?.params?.multipleBonds,
            aromaticBonds: tp.type?.params?.aromaticBonds,
            visuals: tp.type?.params?.visuals,
            renderObjectCount: repr?.renderObjects?.length ?? 0,
          };
        }
        return out;
      });

    await expect
      .poll(
        async () => {
          const f = await readFocusReps();
          return (
            f.focused &&
            f.target?.typeName === 'stick-junction' &&
            f.surr?.typeName === 'stick-junction' &&
            f.target.renderObjectCount > 0 &&
            f.surr.renderObjectCount > 0
          );
        },
        { timeout: 60_000 },
      )
      .toBe(true);

    const initial = await readFocusReps();
    for (const role of ['target', 'surr']) {
      const r = initial[role];
      expect(r.typeName).toBe('stick-junction');
      expect(r.sizeThemeName).toBe('uniform');
      expect(r.sizeThemeValue).toBeCloseTo(0.25, 5);
      expect(r.sizeFactor).toBe(1);
      expect(r.multipleBonds).toBe('off');
      expect(r.aromaticBonds).toBe(false);
      expect(r.visuals).not.toContain('element-sphere');
    }

    // stick_radius changes propagate into the live focus representation without clearing focus.
    await runCommand(page, 'set stick_radius, 0.42');
    await expect
      .poll(
        async () => {
          const f = await readFocusReps();
          return f.focused && f.target?.sizeThemeValue === 0.42 && f.surr?.sizeThemeValue === 0.42;
        },
        { timeout: 60_000 },
      )
      .toBe(true);
  });
});
