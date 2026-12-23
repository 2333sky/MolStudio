import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import { analyzePocket } from '@/tools/pocket';
import { analyzeInteractions } from '@/tools/interactions';
import { buildAuditCsv } from '@/tools/resultExport';
import { finalizeAtoms, type AtomSelection, type RawAtom } from '@/domain/atoms';
import {
  createDomainObject,
  statusOfResult,
  structureSignature,
  type DomainObject,
  type DomainState,
} from '@/domain/state';
import {
  computeHeadlessInteractions,
  loadHeadlessStructure,
} from '@/engine/molstarCore';
import { MolstarAdapter } from '@/engine/molstarAdapter';
import { addRecord } from './adapter-harness';
import type {
  ViewerCallbacks,
  ViewerLoadParams,
  ViewerLoadedObject,
  ViewerPort,
} from '@/engine/types';

const ROOT = process.cwd();
const PDB_1HSG = readFileSync(resolve(ROOT, 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');

function atomLine(
  record: 'ATOM  ' | 'HETATM',
  serial: number,
  name: string,
  resn: string,
  chain: string,
  resi: number,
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
  put(22, String(resi).padStart(4));
  put(30, x.toFixed(3).padStart(8));
  put(38, y.toFixed(3).padStart(8));
  put(46, z.toFixed(3).padStart(8));
  put(54, '  1.00');
  put(60, ' 20.00');
  put(76, elem.padStart(2));
  return line.join('');
}

function makeObject(id: string, rawAtoms: RawAtom[], sourceText = ''): DomainObject {
  const table = finalizeAtoms(id, rawAtoms);
  return createDomainObject({
    id,
    name: id,
    format: 'pdb',
    sourceText,
    info: {
      table,
      warnings: [],
      hasLigand: table.atoms.some((a) => a.isOrganic),
      hasPlddt: false,
    },
  }).object;
}

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

function sortPocketRows(rows: ReturnType<typeof analyzePocket>['rows']) {
  return [...rows]
    .map((r) => ({
      objectId: r.objectId,
      residueId: r.residueId,
      chain: r.chain,
      minDistance: r.minDistance,
      nearestKey: r.nearestKey,
      nearestReference: r.nearestReference,
    }))
    .sort((a, b) => a.objectId.localeCompare(b.objectId) || a.residueId.localeCompare(b.residueId));
}

describe('P0.1 — pocket object independence under scope=reference-objects', () => {
  it('keeps polymer and non-polymer-only objects independent', () => {
    const objPoly = makeObject('poly', [
      { chain: 'L', resSeq: 1, insCode: '', resn: 'LIG', name: 'O1', altloc: '', elem: 'O', x: 0, y: 0, z: 0, isPolymer: false, isSolvent: false },
      { chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 3.0, y: 0, z: 0, isPolymer: true, isSolvent: false },
      { chain: 'W', resSeq: 1, insCode: '', resn: 'HOH', name: 'O', altloc: '', elem: 'O', x: 2.5, y: 0, z: 0, isPolymer: false, isSolvent: true },
    ]);
    const objNonPoly = makeObject('nonpoly', [
      { chain: 'L', resSeq: 1, insCode: '', resn: 'LIG', name: 'O1', altloc: '', elem: 'O', x: 0, y: 0, z: 0, isPolymer: false, isSolvent: false },
      { chain: 'W', resSeq: 1, insCode: '', resn: 'HOH', name: 'O', altloc: '', elem: 'O', x: 2.8, y: 0, z: 0, isPolymer: false, isSolvent: true },
    ]);

    const refPoly: AtomSelection = new Map([['poly', new Set(['L:1:LIG:O1'])]]);
    const refNonPoly: AtomSelection = new Map([['nonpoly', new Set(['L:1:LIG:O1'])]]);
    const refBoth: AtomSelection = new Map([
      ['poly', new Set(['L:1:LIG:O1'])],
      ['nonpoly', new Set(['L:1:LIG:O1'])],
    ]);

    const alonePoly = analyzePocket([objPoly], refPoly, { cutoff: 5, heavyOnly: true, byres: true, scope: 'reference-objects' });
    const aloneNonPoly = analyzePocket([objNonPoly], refNonPoly, { cutoff: 5, heavyOnly: true, byres: true, scope: 'reference-objects' });
    const joint = analyzePocket([objPoly, objNonPoly], refBoth, { cutoff: 5, heavyOnly: true, byres: true, scope: 'reference-objects' });

    expect(alonePoly.rows).toHaveLength(1);
    expect(alonePoly.rows[0]!.residueId).toBe('ALA 1');
    expect(aloneNonPoly.rows).toHaveLength(1);
    expect(aloneNonPoly.rows[0]!.residueId).toBe('HOH 1');

    expect(sortPocketRows(joint.rows.filter((r) => r.objectId === 'poly'))).toEqual(sortPocketRows(alonePoly.rows));
    expect(sortPocketRows(joint.rows.filter((r) => r.objectId === 'nonpoly'))).toEqual(sortPocketRows(aloneNonPoly.rows));
  });

  it('applies hydrogen-only reference fallback per object instead of globally', () => {
    const objHeavy = makeObject('heavy', [
      { chain: 'L', resSeq: 1, insCode: '', resn: 'LIG', name: 'O1', altloc: '', elem: 'O', x: 0, y: 0, z: 0, isPolymer: false, isSolvent: false },
      { chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'O', altloc: '', elem: 'O', x: 3.0, y: 0, z: 0, isPolymer: true, isSolvent: false },
    ]);
    const objHOnly = makeObject('honly', [
      { chain: 'L', resSeq: 1, insCode: '', resn: 'LIG', name: 'H1', altloc: '', elem: 'H', x: 0, y: 0, z: 0, isPolymer: false, isSolvent: false },
      { chain: 'A', resSeq: 1, insCode: '', resn: 'SER', name: 'OG', altloc: '', elem: 'O', x: 2.2, y: 0, z: 0, isPolymer: true, isSolvent: false },
    ]);

    const refHeavy: AtomSelection = new Map([['heavy', new Set(['L:1:LIG:O1'])]]);
    const refHOnly: AtomSelection = new Map([['honly', new Set(['L:1:LIG:H1'])]]);
    const refBoth: AtomSelection = new Map([
      ['heavy', new Set(['L:1:LIG:O1'])],
      ['honly', new Set(['L:1:LIG:H1'])],
    ]);

    const aloneHeavy = analyzePocket([objHeavy], refHeavy, { cutoff: 5, heavyOnly: true, byres: true, scope: 'reference-objects' });
    const aloneHOnly = analyzePocket([objHOnly], refHOnly, { cutoff: 5, heavyOnly: true, byres: true, scope: 'reference-objects' });
    const joint = analyzePocket([objHeavy, objHOnly], refBoth, { cutoff: 5, heavyOnly: true, byres: true, scope: 'reference-objects' });

    expect(aloneHeavy.rows).toHaveLength(1);
    expect(aloneHOnly.rows).toHaveLength(1);
    expect(sortPocketRows(joint.rows.filter((r) => r.objectId === 'heavy'))).toEqual(sortPocketRows(aloneHeavy.rows));
    expect(sortPocketRows(joint.rows.filter((r) => r.objectId === 'honly'))).toEqual(sortPocketRows(aloneHOnly.rows));
  });

  it('preserves shared-frame semantics under scope=all-objects', () => {
    const objPoly = makeObject('poly', [
      { chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 3.0, y: 0, z: 0, isPolymer: true, isSolvent: false },
    ]);
    const objLig = makeObject('lig', [
      { chain: 'L', resSeq: 1, insCode: '', resn: 'LIG', name: 'O1', altloc: '', elem: 'O', x: 0, y: 0, z: 0, isPolymer: false, isSolvent: false },
    ]);
    const ref: AtomSelection = new Map([['lig', new Set(['L:1:LIG:O1'])]]);
    const analysis = analyzePocket([objPoly, objLig], ref, { cutoff: 5, heavyOnly: true, byres: true, scope: 'all-objects' });
    expect(analysis.rows).toHaveLength(1);
    expect(analysis.rows[0]!.objectId).toBe('poly');
    expect(analysis.rows[0]!.nearestReference.objectId).toBe('lig');
    expect(analysis.warnings.join(' ')).toMatch(/shared coordinate frame/i);
  });
});

describe('P0.2 & P1.4 — feature-selection semantics and unified Mol* interaction extraction', () => {
  it('distinguishes selected atom, full feature, and representative atom on partial aromatic ring selection', async () => {
    const loaded = await loadHeadlessStructure('1hsg', 'pdb', PDB_1HSG);
    // TRP 42 in 1HSG forms a real Mol* Cation-Pi interaction via its 5-atom indole ring with ARG 57.
    const trp42 = loaded.table.atoms.filter((a) => a.chain === 'A' && a.resi === '42' && a.resn === 'TRP');
    const fullContacts = await computeHeadlessInteractions(
      new Map([['1hsg', loaded]]),
      new Map([['1hsg', new Set(trp42.map((a) => a.key))]]),
      6,
    );
    const multiAtomContact = fullContacts.find(
      (c) => (c.ligandFeatureKeys?.length ?? 0) > 1,
    );
    expect(multiAtomContact).toBeTruthy();
    expect(multiAtomContact!.partialFeatureMatch).toBe(false);
    expect(multiAtomContact!.representativeSelected).toBe(true);
    const featureKeys = multiAtomContact!.ligandFeatureKeys!;
    // Pick one atom from the ring feature that is NOT the closest representative atom.
    const nonRepKey = featureKeys.find((k) => k !== multiAtomContact!.ligandKey);
    expect(nonRepKey).toBeTruthy();

    const partialContacts = await computeHeadlessInteractions(
      new Map([['1hsg', loaded]]),
      new Map([['1hsg', new Set([nonRepKey!])]]),
      6,
    );
    const matched = partialContacts.find(
      (c) =>
        c.category === multiAtomContact!.category &&
        c.partnerKey === multiAtomContact!.partnerKey &&
        c.ligandKey === multiAtomContact!.ligandKey,
    );
    expect(matched).toBeTruthy();
    expect(matched!.ligandFeatureKeys).toEqual(featureKeys);
    expect(matched!.ligandSelectedKeys).toEqual([nonRepKey!]);
    expect(matched!.partialFeatureMatch).toBe(true);
    expect(matched!.representativeSelected).toBe(false);
  });

  it('records partial feature provenance in result rows and audit CSV', async () => {
    const loaded = await loadHeadlessStructure('1hsg', 'pdb', PDB_1HSG);
    const trp42 = loaded.table.atoms.filter((a) => a.chain === 'A' && a.resi === '42' && a.resn === 'TRP');
    const fullContacts = await computeHeadlessInteractions(
      new Map([['1hsg', loaded]]),
      new Map([['1hsg', new Set(trp42.map((a) => a.key))]]),
      6,
    );
    const multi = fullContacts.find((c) => (c.ligandFeatureKeys?.length ?? 0) > 1);
    expect(multi).toBeTruthy();
    const nonRepKey = multi!.ligandFeatureKeys!.find((k) => k !== multi!.ligandKey)!;
    const nonRepAtom = loaded.table.byKey.get(nonRepKey)!;

    const session = new StudioSession();
    await session.openPdbText(PDB_1HSG, '1hsg');
    const outcome = await session.executeCommand(
      `interactions chain ${nonRepAtom.chain} and resi ${nonRepAtom.resi} and name ${nonRepAtom.name}, 6, engine=native`,
    );
    expect(outcome.status).toBe('ok');
    const result = domainOf(session).results.at(-1)!;
    const row = result.rows.find(
      (r) =>
        r.values.interaction === multi!.category &&
        r.identity?.ends.find((e) => e.role === 'partner')?.key === multi!.partnerKey,
    );
    expect(row).toBeTruthy();
    expect(row!.identity?.machine.ligand_feature_match).toBe('partial');
    expect(row!.identity?.machine.representative_in_selection).toBe('false');
    expect(row!.identity?.machine.ligand_selected_keys).toBe(nonRepKey);
    expect(result.warnings.join(' ')).toMatch(/partial/i);

    const { csv } = buildAuditCsv({ result, objects: domainOf(session).objects, appVersion: '1.0.0' });
    expect(csv).toContain('ligand_feature_match');
    expect(csv).toContain('representative_in_selection');
    expect(csv).toContain('ligand_selected_keys');
    expect(csv).toContain(nonRepKey);
  });

  it('produces identical native interactions from headless core and MolstarAdapter', async () => {
    const loaded = await loadHeadlessStructure('1hsg', 'pdb', PDB_1HSG);
    const mk1Keys = new Set(loaded.table.atoms.filter((a) => a.resn === 'MK1').map((a) => a.key));
    const headless = await computeHeadlessInteractions(
      new Map([['1hsg', loaded]]),
      new Map([['1hsg', mk1Keys]]),
      5,
    );

    const adapter = new MolstarAdapter();
    addRecord(adapter, '1hsg', loaded.table.atoms, {
      structure: loaded.structure,
      atomsByUnit: loaded.atomsByUnit,
    });
    // Use headless computeInteractions directly as the provider runner to verify shared extraction/dedupe parity.
    const { computeInteractions } = await import('molstar/lib/mol-model-props/computed/interactions/interactions.js');
    const { SyncRuntimeContext } = await import('molstar/lib/mol-task/execution/synchronous.js');
    const { AssetManager } = await import('molstar/lib/mol-util/assets.js');
    (adapter as any).runInteractionProviders = async (record: any, providers: any) =>
      computeInteractions(
        { runtime: SyncRuntimeContext, assetManager: new AssetManager() } as any,
        record.structure,
        { providers } as any,
      );

    const viaAdapter = await adapter.computeInteractions(new Map([['1hsg', mk1Keys]]), 5);
    expect(viaAdapter.length).toBe(headless.length);
    for (let i = 0; i < headless.length; i++) {
      expect(viaAdapter[i]!.category).toBe(headless[i]!.category);
      expect(viaAdapter[i]!.ligandKey).toBe(headless[i]!.ligandKey);
      expect(viaAdapter[i]!.partnerKey).toBe(headless[i]!.partnerKey);
      expect(viaAdapter[i]!.distance).toBeCloseTo(headless[i]!.distance, 9);
      expect(viaAdapter[i]!.ligandFeatureKeys).toEqual(headless[i]!.ligandFeatureKeys);
      expect(viaAdapter[i]!.ligandSelectedKeys).toEqual(headless[i]!.ligandSelectedKeys);
    }
  });
});

describe('P1.3 — headless Mol* native interactions and valence hints wired in StudioSession', () => {
  it('uses Mol* native core headlessly for both default and engine=native interactions', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB_1HSG, '1hsg');

    const defaultRun = await session.executeCommand('interactions resn MK1, 5');
    expect(defaultRun.status).toBe('ok');
    const defaultResult = domainOf(session).results.at(-1)!;
    expect(defaultResult.provenance.algorithm).toBe('molstar-nci');
    expect(defaultResult.provenance.parameters.engine).toBe('molstar-native');
    expect(defaultResult.provenance.parameters['threshold.hydrogen-bonds']).toBe(3.5);
    expect(defaultResult.rows.some((r) => r.values.interaction === 'Hydrogen Bond')).toBe(true);

    const explicitNative = await session.executeCommand('interactions resn MK1, 5, engine=native');
    expect(explicitNative.status).toBe('ok');
    const nativeResult = domainOf(session).results.at(-1)!;
    expect(nativeResult.provenance.algorithm).toBe('molstar-nci');
    expect(nativeResult.rows.length).toBe(defaultResult.rows.length);
  });

  it('uses current transformed/edited state rather than stale raw sourceText in headless mode', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB_1HSG, '1hsg');
    const beforeRun = await session.executeCommand('interactions resn MK1, 5');
    expect(beforeRun.status).toBe('ok');
    const beforeResult = domainOf(session).results.at(-1)!;
    const beforeCount = beforeResult.rows.length;
    expect(beforeCount).toBeGreaterThan(0);

    // Move ligand away inside the same object (simulate structural update / coordinate edit).
    const obj = domainOf(session).objects[0]!;
    const movedText = obj.sourceText
      .split(/\r?\n/)
      .map((line) => {
        if (line.startsWith('HETATM') && line.slice(17, 20).trim() === 'MK1') {
          const x = parseFloat(line.slice(30, 38)) + 50;
          return line.slice(0, 30) + x.toFixed(3).padStart(8) + line.slice(38);
        }
        return line;
      })
      .join('\n');
    const { parsePdbStructureFallback } = await import('@/domain/pdb');
    const parsed = parsePdbStructureFallback(movedText, obj.id);
    obj.sourceText = movedText;
    obj.atoms = parsed.table.atoms;
    obj.byKey = parsed.table.byKey;
    obj.bonds = parsed.table.bonds;
    obj.revision += 1;

    expect(statusOfResult(beforeResult, domainOf(session))).toBe('stale');

    const afterRun = await session.executeCommand('interactions resn MK1, 5');
    expect(afterRun.status).toBe('ok');
    const afterResult = domainOf(session).results.at(-1)!;
    expect(afterResult.rows).toHaveLength(0);
    expect(statusOfResult(afterResult, domainOf(session))).toBe('ready');
  });

  it('computes ValenceModel hints headlessly during h_add', async () => {
    const session = new StudioSession();
    const pdb = [
      atomLine('HETATM', 1, 'C1', 'CAR', 'L', 1, 0.0, 0.0, 0.0, 'C'),
      atomLine('HETATM', 2, 'C2', 'CAR', 'L', 1, 1.5, 0.0, 0.0, 'C'),
      atomLine('HETATM', 3, 'O1', 'CAR', 'L', 1, 2.2, 1.1, 0.0, 'O'),
      atomLine('HETATM', 4, 'O2', 'CAR', 'L', 1, 2.2, -1.1, 0.0, 'O'),
      'CONECT    1    2',
      'CONECT    2    1    3    3    4',
      'CONECT    3    2    2',
      'CONECT    4    2',
    ].join('\n');
    await session.openPdbText(pdb, 'car');
    const ctx = (session as any).makeCommandContext(domainOf(session), 'cli', {
      markChanged: () => {},
      isChanged: () => false,
      setActiveResult: () => {},
      setCameraSnapshot: () => {},
    });
    const hints = await ctx.computeValenceHints('car');
    expect(hints).toBeTruthy();
    expect(hints!.size).toBeGreaterThan(0);
  });
});

describe('P1.5 — multi-ligand instance aggregation in geometric screen', () => {
  it('does not merge two distinct ligand instances contacting the same environment residue', () => {
    const obj = makeObject('complex', [
      { chain: 'L', resSeq: 1, insCode: '', resn: 'LIG', name: 'O1', altloc: '', elem: 'O', x: -2.8, y: 0, z: 0, isPolymer: false, isSolvent: false },
      { chain: 'M', resSeq: 1, insCode: '', resn: 'LIG', name: 'O1', altloc: '', elem: 'O', x: 3.1, y: 0, z: 0, isPolymer: false, isSolvent: false },
      { chain: 'A', resSeq: 10, insCode: '', resn: 'ASP', name: 'OD1', altloc: '', elem: 'O', x: 0, y: 0, z: 0, isPolymer: true, isSolvent: false },
    ]);
    const ligand: AtomSelection = new Map([
      ['complex', new Set(['L:1:LIG:O1', 'M:1:LIG:O1'])],
    ]);
    const analysis = analyzeInteractions([obj], ligand, { cutoff: 5, scope: 'reference-objects' });
    expect(analysis.rows).toHaveLength(2);
    expect(analysis.rows.map((r) => r.ligand.key).sort()).toEqual(['L:1:LIG:O1', 'M:1:LIG:O1']);
  });
});

describe('P1.6 — cache, signature, and viewer reload consistency after structural edits', () => {
  it('includes bond order and aromaticity in structureSignature', () => {
    const a = makeObject('x', [
      { chain: 'L', resSeq: 1, insCode: '', resn: 'LIG', name: 'C1', altloc: '', elem: 'C', x: 0, y: 0, z: 0, isPolymer: false, isSolvent: false },
      { chain: 'L', resSeq: 1, insCode: '', resn: 'LIG', name: 'O1', altloc: '', elem: 'O', x: 1.2, y: 0, z: 0, isPolymer: false, isSolvent: false },
    ]);
    const b = { ...a, bonds: [{ a: 'L:1:LIG:C1', b: 'L:1:LIG:O1', order: 1 }] };
    const c = { ...a, bonds: [{ a: 'L:1:LIG:C1', b: 'L:1:LIG:O1', order: 2 }] };
    const d = { ...a, bonds: [{ a: 'L:1:LIG:C1', b: 'L:1:LIG:O1', order: 1, aromatic: true }] };
    expect(structureSignature(b)).not.toBe(structureSignature(c));
    expect(structureSignature(b)).not.toBe(structureSignature(d));
  });

  it('reloads viewer when revision/sourceHash changes on undo/redo of h_add (not only superpose)', async () => {
    const loadedCalls: { id: string; text: string }[] = [];
    const viewer: ViewerPort = {
      async mount(_c: HTMLElement, _cb: ViewerCallbacks) {},
      async unmount() {},
      isMounted: () => true,
      async loadObject(id: string, params: ViewerLoadParams): Promise<ViewerLoadedObject> {
        loadedCalls.push({ id, text: params.sourceText });
        const loaded = await loadHeadlessStructure(id, params.format, params.sourceText);
        return { rawAtoms: loaded.rawAtoms, bonds: loaded.bonds, title: id };
      },
      async removeObject() {},
      async clearObjects() {},
      project() {},
      focusSelection() {},
      resetCamera() {},
      setMousePreset() {},
      setPointerIntent() {},
      async capturePng() {},
      setXRay() {},
      pickAtomAt: () => undefined,
      findAtom: () => undefined,
      projectAtom: () => undefined,
      getCameraSnapshot: () => null,
      setCameraSnapshot() {},
    };
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    const simple = [
      atomLine('ATOM  ', 1, 'N', 'ALA', 'A', 1, 0, 0, 0, 'N'),
      atomLine('ATOM  ', 2, 'CA', 'ALA', 'A', 1, 1.46, 0, 0, 'C'),
      atomLine('ATOM  ', 3, 'C', 'ALA', 'A', 1, 2.0, 1.4, 0, 'C'),
      atomLine('ATOM  ', 4, 'O', 'ALA', 'A', 1, 1.3, 2.4, 0, 'O'),
    ].join('\n');
    await session.openPdbText(simple, 'ala');
    const initialAtoms = domainOf(session).objects[0]!.atoms.length;
    expect((await session.executeCommand('h_add')).status).toBe('ok');
    const protonatedAtoms = domainOf(session).objects[0]!.atoms.length;
    expect(protonatedAtoms).toBeGreaterThan(initialAtoms);

    const loadsBeforeUndo = loadedCalls.length;
    await session.undo();
    // Allow async viewer sync to flush.
    await new Promise((r) => setTimeout(r, 20));
    expect(domainOf(session).objects[0]!.atoms.length).toBe(initialAtoms);
    expect(loadedCalls.length).toBeGreaterThan(loadsBeforeUndo);
    expect(loadedCalls.at(-1)!.text).not.toMatch(/^\s*HETATM.*H|^ATOM  .{6}\s*H/m);
  });

  it('prunes repColors for removed hydrogens during removeHydrogens', async () => {
    const session = new StudioSession();
    const pdb = [
      atomLine('ATOM  ', 1, 'N', 'ALA', 'A', 1, 0, 0, 0, 'N'),
      atomLine('ATOM  ', 2, 'H', 'ALA', 'A', 1, 0.9, 0, 0, 'H'),
      atomLine('ATOM  ', 3, 'CA', 'ALA', 'A', 1, 1.46, 0, 0, 'C'),
    ].join('\n');
    await session.openPdbText(pdb, 'ala');
    const domain = domainOf(session);
    const stickColors = new Map([
      ['A:1:ALA:H', '#ff0000'],
      ['A:1:ALA:CA', '#00ff00'],
    ]);
    domain.repColors.set('ala', new Map([['sticks', stickColors]]));

    await session.removeHydrogens('ala');
    const after = domainOf(session).repColors.get('ala')?.get('sticks');
    expect(after?.has('A:1:ALA:H')).toBe(false);
    expect(after?.get('A:1:ALA:CA')).toBe('#00ff00');
  });

  it('passes probe=true through CommandContext.parseStructure without touching the live viewer', async () => {
    const loadIds: string[] = [];
    const removedIds: string[] = [];
    const viewer: ViewerPort = {
      async mount(_c: HTMLElement, _cb: ViewerCallbacks) {},
      async unmount() {},
      isMounted: () => true,
      async loadObject(id: string, params: ViewerLoadParams): Promise<ViewerLoadedObject> {
        loadIds.push(id);
        const loaded = await loadHeadlessStructure(id, params.format, params.sourceText);
        return { rawAtoms: loaded.rawAtoms, bonds: loaded.bonds, title: id };
      },
      async removeObject(id: string) {
        removedIds.push(id);
      },
      async clearObjects() {},
      project() {},
      focusSelection() {},
      resetCamera() {},
      setMousePreset() {},
      setPointerIntent() {},
      async capturePng() {},
      setXRay() {},
      pickAtomAt: () => undefined,
      findAtom: () => undefined,
      projectAtom: () => undefined,
      getCameraSnapshot: () => null,
      setCameraSnapshot() {},
    };
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    const simple = atomLine('ATOM  ', 1, 'CA', 'ALA', 'A', 1, 0, 0, 0, 'C');
    await session.openPdbText(simple, 'ala');
    loadIds.length = 0;

    const ctx = (session as any).makeCommandContext(domainOf(session), 'cli', {
      markChanged: () => {},
      isChanged: () => false,
      setActiveResult: () => {},
      setCameraSnapshot: () => {},
    });
    await ctx.parseStructure({
      objectId: 'ala',
      name: 'ala',
      format: 'pdb',
      sourceText: atomLine('ATOM  ', 1, 'CA', 'TYR', 'A', 1, 0, 0, 0, 'C'),
      revision: 2,
      probe: true,
    });
    expect(loadIds).toEqual(['__project_probe__ala']);
    expect(removedIds).toEqual(['__project_probe__ala']);
  });
});
