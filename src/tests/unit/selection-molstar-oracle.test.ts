import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PluginContext } from 'molstar/lib/commonjs/mol-plugin/context.js';
import { DefaultPluginSpec } from 'molstar/lib/commonjs/mol-plugin/spec.js';

import { MolstarAdapter } from '@/engine/molstarAdapter';
import { selectionSize, type RawAtom, type RawBond } from '@/domain/atoms';
import { finalizeAtoms } from '@/domain/atoms';
import { MULTI_MODEL_WARNING } from '@/domain/constants';
import { detectMmcifModelCount } from '@/domain/mmcif';
import { mergePdbAnnotations, parsePdbText } from '@/domain/pdb';
import { createDomainObject, emptyDomain, type DomainState } from '@/domain/state';
import { createSelectionEvalContext, evaluateSelectionText } from '@/selection/evaluate';
import { StudioSession } from '@/stores/session';
import type { ViewerLoadedObject, ViewerLoadParams, ViewerPort } from '@/engine/types';

interface OracleQuery {
  count?: number;
  key_sha256?: string;
  error?: string;
}
interface OracleFixture {
  path: string;
  sha256: string;
  queries: Record<string, OracleQuery>;
}
interface OracleFile {
  fixtures: Record<string, OracleFixture>;
}

const ROOT = process.cwd();
const ORACLE = JSON.parse(
  readFileSync(resolve(ROOT, 'tests/oracle/selection-oracle.json'), 'utf8'),
) as OracleFile;

function selectedKeyHash(sel: Map<string, Set<string>>, state: DomainState): string {
  const lines: string[] = [];
  for (const obj of state.objects) {
    const keys = sel.get(obj.id);
    if (!keys) continue;
    for (const atom of obj.atoms) {
      if (!keys.has(atom.key)) continue;
      lines.push(
        [obj.id, atom.segi, atom.chain, atom.resi, atom.name, atom.altloc, atom.elem.toUpperCase(), atom.id].join('|'),
      );
    }
  }
  lines.sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/**
 * Verifies the production Mol* extraction path (atoms, altloc names, PDB
 * annotations and runtime bonds) against the frozen PyMOL oracle. The
 * companion selection.test.ts exercises the same oracle through the pure
 * headless fallback so both load paths are covered.
 */
describe('Mol* extraction against PyMOL oracle', () => {
  it('matches all fixtures including neighbor/bound_to', async () => {
    const plugin = new PluginContext(DefaultPluginSpec());
    await plugin.init();
    try {
      const adapter = new MolstarAdapter() as unknown as {
        extractRawAtoms(structure: unknown): { rawAtoms: RawAtom[]; bonds: RawBond[] };
      };
      const mismatches: string[] = [];
      for (const [objectId, fixture] of Object.entries(ORACLE.fixtures)) {
        const text = readFileSync(resolve(ROOT, fixture.path), 'utf8');
        const data = await plugin.builders.data.rawData({ data: text, label: objectId });
        const trajectory = await plugin.builders.structure.parseTrajectory(data, 'pdb');
        const model = await plugin.builders.structure.createModel(trajectory);
        const structure = await plugin.builders.structure.createStructure(model);
        if (!structure.obj) throw new Error(`Mol* did not build a structure for ${objectId}`);
        const extracted = adapter.extractRawAtoms(structure.obj.data);
        const precheck = parsePdbText(text);
        const raw = mergePdbAnnotations(extracted.rawAtoms, precheck);
        const table = finalizeAtoms(objectId, raw, extracted.bonds);
        const { object } = createDomainObject({
          id: objectId,
          name: objectId,
          format: 'pdb',
          sourceText: text,
          info: {
            table,
            warnings: precheck.warnings,
            title: precheck.title,
            hasLigand: precheck.hasLigand,
            hasPlddt: precheck.hasPlddt,
          },
        });
        const state = emptyDomain();
        state.objects.push(object);
        const ctx = createSelectionEvalContext(state);
        for (const [expr, expected] of Object.entries(fixture.queries)) {
          if (expected.error) continue;
          const sel = evaluateSelectionText(expr, ctx);
          const count = selectionSize(sel);
          const hash = selectedKeyHash(sel, state);
          if (count !== expected.count || hash !== expected.key_sha256) {
            mismatches.push(`${objectId} '${expr}': expected ${expected.count}/${expected.key_sha256}, got ${count}/${hash}`);
          }
        }
      }
      expect(mismatches).toEqual([]);
    } finally {
      await plugin.dispose();
    }
  }, 30000);
});

/** Minimal ViewerPort whose loadObject runs the real Mol* mmCIF/PDB extraction. */
class MolstarExtractionViewer implements ViewerPort {
  private mounted = false;
  private adapter = new MolstarAdapter() as unknown as {
    extractRawAtoms(structure: unknown): { rawAtoms: RawAtom[]; bonds: RawBond[] };
  };

  constructor(private readonly plugin: PluginContext) {}

  async mount(): Promise<void> {
    this.mounted = true;
  }
  async unmount(): Promise<void> {
    this.mounted = false;
  }
  isMounted(): boolean {
    return this.mounted;
  }
  async loadObject(objectId: string, params: ViewerLoadParams): Promise<ViewerLoadedObject> {
    const data = await this.plugin.builders.data.rawData({ data: params.sourceText, label: params.name });
    const trajectory = await this.plugin.builders.structure.parseTrajectory(data, params.format);
    const model = await this.plugin.builders.structure.createModel(trajectory);
    const structure = await this.plugin.builders.structure.createStructure(model);
    if (!structure.obj) throw new Error(`Mol* did not build a structure for ${objectId}`);
    const extracted = this.adapter.extractRawAtoms(structure.obj.data);
    return { rawAtoms: extracted.rawAtoms, bonds: extracted.bonds };
  }
  async removeObject(): Promise<void> {}
  async clearObjects(): Promise<void> {}
  project(): void {}
  focusSelection(): void {}
  resetCamera(): void {}
  setMousePreset(): void {}
  setPointerIntent(): void {}
  async capturePng(): Promise<void> {}
  setXRay(): void {}
  pickAtomAt(): undefined {
    return undefined;
  }
  findAtom(): undefined {
    return undefined;
  }
  projectAtom(): undefined {
    return undefined;
  }
  getCameraSnapshot(): unknown {
    return undefined;
  }
  setCameraSnapshot(): void {}
}

describe('multi-model loading through Mol*', () => {
  it('loads only the first model and emits the explicit warning for PDB and mmCIF', async () => {
    const pdbText = readFileSync(resolve(ROOT, 'tests/fixtures/selection/multimodel.pdb'), 'utf8');
    const cifText = readFileSync(resolve(ROOT, 'tests/fixtures/selection/multimodel.cif'), 'utf8');
    expect(detectMmcifModelCount(cifText)).toBe(2);
    expect(parsePdbText(pdbText).warnings).toContain(MULTI_MODEL_WARNING);
    expect(detectMmcifModelCount(readFileSync(resolve(ROOT, 'tests/e2e/fixtures/1hsg.cif'), 'utf8'))).toBe(1);
    expect(parsePdbText(readFileSync(resolve(ROOT, 'tests/e2e/fixtures/1hsg.pdb'), 'utf8')).warnings)
      .not.toContain(MULTI_MODEL_WARNING);

    const plugin = new PluginContext(DefaultPluginSpec());
    await plugin.init();
    try {
      const viewer = new MolstarExtractionViewer(plugin);
      const session = new StudioSession({ createViewer: async () => viewer });
      await session.mountViewer({} as HTMLElement);

      const pdbOutcome = await session.openPdbText(pdbText, 'mm-pdb.pdb');
      expect(pdbOutcome.status).toBe('ok');
      expect(pdbOutcome.warnings).toEqual([MULTI_MODEL_WARNING]);
      const cifOutcome = await session.openPdbText(cifText, 'mm-cif.cif');
      expect(cifOutcome.status).toBe('ok');
      expect(cifOutcome.warnings).toEqual([MULTI_MODEL_WARNING]);

      const view = session.getView();
      expect(view.objects.map((obj) => [obj.name, obj.format, obj.atomCount])).toEqual([
        ['mm-pdb', 'pdb', 1],
        ['mm-cif', 'mmcif', 1],
      ]);
      const domain = (session as unknown as { domain: DomainState }).domain;
      for (const obj of domain.objects) {
        expect(obj.atoms).toHaveLength(1);
        expect(obj.atoms[0]?.x).toBe(0);
      }
    } finally {
      await plugin.dispose();
    }
  }, 30000);
});

describe('mmCIF extraction path', () => {
  it('extracts atoms, secondary structure, segi and bonds from 1HSG mmCIF', async () => {
    const plugin = new PluginContext(DefaultPluginSpec());
    await plugin.init();
    try {
      const adapter = new MolstarAdapter() as unknown as {
        extractRawAtoms(structure: unknown): { rawAtoms: RawAtom[]; bonds: RawBond[] };
      };
      const text = readFileSync(resolve(ROOT, 'tests/e2e/fixtures/1hsg.cif'), 'utf8');
      const data = await plugin.builders.data.rawData({ data: text, label: '1hsg' });
      const trajectory = await plugin.builders.structure.parseTrajectory(data, 'mmcif');
      const model = await plugin.builders.structure.createModel(trajectory);
      const structure = await plugin.builders.structure.createStructure(model);
      if (!structure.obj) throw new Error('Mol* did not build a structure for 1hsg.cif');
      const extracted = adapter.extractRawAtoms(structure.obj.data);
      const table = finalizeAtoms('1hsg', extracted.rawAtoms, extracted.bonds);
      const { object } = createDomainObject({
        id: '1hsg',
        name: '1hsg',
        format: 'mmcif',
        sourceText: text,
        info: { table, warnings: [], hasLigand: true, hasPlddt: false },
      });
      const state = emptyDomain();
      state.objects.push(object);
      const ctx = createSelectionEvalContext(state);
      expect(table.atoms).toHaveLength(1686);
      expect(selectionSize(evaluateSelectionText('ss H', ctx))).toBe(70);
      expect(selectionSize(evaluateSelectionText('ss S', ctx))).toBe(694);
      expect(selectionSize(evaluateSelectionText('ss ""', ctx))).toBe(922);
      expect(selectionSize(evaluateSelectionText('segi A', ctx))).toBe(757);
      expect(selectionSize(evaluateSelectionText('segi E', ctx))).toBe(83);
      expect(table.bonds.length).toBeGreaterThan(0);
      expect(selectionSize(evaluateSelectionText('neighbor (resi 10 & chain A)', ctx))).toBeGreaterThan(0);
    } finally {
      await plugin.dispose();
    }
  }, 30000);
});
