import { describe, expect, it } from 'vitest';

import { transformSourceCoordinates } from '@/domain/sourceTransform';
import { matchSequencePairs } from '@/domain/superpose';
import { createDomainObject, emptyDomain, type DomainState } from '@/domain/state';
import { parsePdbRawAtomsFallback, parsePdbStructureFallback } from '@/domain/pdb';
import type { RigidTransform } from '@/domain/rigid';
import { buildSuperposePlan, applySuperposeToState } from '@/tools/superposeRun';
import { StudioSession } from '@/stores/session';
import type { ViewerPort } from '@/engine/types';

const SHIFT: RigidTransform = {
  rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  translation: [1, 2, 3],
};

// ---------------------------------------------------------------------------
// CIF fixtures
// ---------------------------------------------------------------------------

const CIF_HEADERS = [
  '_atom_site.id',
  '_atom_site.type_symbol',
  '_atom_site.label_atom_id',
  '_atom_site.label_comp_id',
  '_atom_site.label_asym_id',
  '_atom_site.label_seq_id',
  '_atom_site.Cartn_x',
  '_atom_site.Cartn_y',
  '_atom_site.Cartn_z',
  '_atom_site.auth_asym_id',
  '_atom_site.auth_seq_id',
  '_atom_site.auth_atom_id',
  '_atom_site.label_alt_id',
  '_atom_site.pdbx_PDB_ins_code',
];

function cifRow(id: number, name: string, x: number, y: number, z: number, chain = 'A', resi = 1): string[] {
  return [
    String(id),
    'C',
    name,
    'ALA',
    chain,
    String(resi),
    x.toFixed(3),
    y.toFixed(3),
    z.toFixed(3),
    chain,
    String(resi),
    name,
    '.',
    '?',
  ];
}

function cifLoop(rows: string[][], separator = '\n'): string {
  return `data_test\n#\nloop_\n${CIF_HEADERS.join('\n')}\n${rows.map((r) => r.join(' ')).join(separator)}\n#\n`;
}

/** Coordinate values are the only 3-decimal numbers in these fixtures. */
function cifCoords(text: string): number[] {
  return (text.match(/-?\d+\.\d{3}/g) ?? []).map(Number);
}

describe('review fixes 2: CIF tokenizer-based coordinate rewrite', () => {
  it('handles records wrapped across lines, several records per line and blank lines', () => {
    const r1 = cifRow(1, 'N', 0, 0, 0);
    const r2 = cifRow(2, 'CA', 1, 0, 0);
    const r3 = cifRow(3, 'C', 2, 1, 0);
    // Row 1 split across two physical lines; rows 2+3 share one line; blank
    // lines inside the loop body must not terminate it.
    const body = `${r1.slice(0, 7).join(' ')}\n${r1.slice(7).join(' ')}\n\n${r2.join(' ')} ${r3.join(' ')}\n\n`;
    const text = `data_test\n#\nloop_\n${CIF_HEADERS.join('\n')}\n${body}#\n`;
    const result = transformSourceCoordinates('mmcif', text, SHIFT, 3);
    expect(result.changed).toBe(3);
    const coords = cifCoords(result.text);
    expect(coords).toEqual([1, 2, 3, 2, 2, 3, 3, 3, 3]);
    // Non-coordinate bytes are preserved verbatim.
    expect(result.text.startsWith(`data_test\n#\nloop_\n${CIF_HEADERS.join('\n')}\n`)).toBe(true);
    expect(result.text.endsWith('\n#\n')).toBe(true);
  });

  it('ignores fake loops/tags inside ; text fields and quoted strings', () => {
    const rows = [cifRow(1, 'N', 0, 0, 0), cifRow(2, 'CA', 1, 0, 0), cifRow(3, 'C', 2, 1, 0)];
    const text =
      'data_test\n_struct.title\n;\nloop_\n_atom_site.Cartn_x 99 99 99\nfake row inside text\n;\n' +
      "_struct.keywords 'loop_ _atom_site.Cartn_x'\n" +
      cifLoop(rows).replace('data_test\n#\n', '');
    const result = transformSourceCoordinates('mmcif', text, SHIFT, 3);
    expect(result.changed).toBe(3);
    expect(result.text).toContain('loop_\n_atom_site.Cartn_x 99 99 99\nfake row inside text\n;');
    expect(result.text).toContain("_struct.keywords 'loop_ _atom_site.Cartn_x'");
  });

  it('processes atom_site inside save_ frames and stops at stop_/global_', () => {
    const rows = [cifRow(1, 'N', 0, 0, 0), cifRow(2, 'CA', 1, 0, 0), cifRow(3, 'C', 2, 1, 0)];
    const text =
      'data_test\nsave_frame1\n' +
      cifLoop(rows).replace('data_test\n#\n', '') +
      'save_\nstop_\nglobal_\n';
    const result = transformSourceCoordinates('mmcif', text, SHIFT, 3);
    expect(result.changed).toBe(3);
    expect(result.text).toContain('save_frame1');
    expect(result.text).toContain('save_\nstop_\nglobal_\n');
  });

  it('skips comments inside the loop body', () => {
    const rows = [cifRow(1, 'N', 0, 0, 0), cifRow(2, 'CA', 1, 0, 0), cifRow(3, 'C', 2, 1, 0)];
    const text = cifLoop(rows, '\n# a comment between rows\n');
    const result = transformSourceCoordinates('mmcif', text, SHIFT, 3);
    expect(result.changed).toBe(3);
    expect(result.text).toContain('# a comment between rows');
  });

  it('rejects a truncated final row instead of silently dropping it', () => {
    const rows = [cifRow(1, 'N', 0, 0, 0), cifRow(2, 'CA', 1, 0, 0)];
    const truncated = cifLoop(rows).trimEnd() + '\n3 C C ALA A 2\n';
    expect(() => transformSourceCoordinates('mmcif', truncated, SHIFT, 3)).toThrow(
      /ends mid-row|interrupted by a tag or reserved word/,
    );
  });

  it('rejects a row interrupted by a tag or reserved word', () => {
    const full = cifRow(1, 'N', 0, 0, 0);
    const partial = cifRow(2, 'CA', 1, 0, 0).slice(0, 10);
    // 10 values then a tag plus enough tokens to fill a 14-column row: the
    // tag lands inside the row instead of cleanly ending the loop.
    const text =
      `data_test\nloop_\n${CIF_HEADERS.join('\n')}\n${full.join(' ')}\n${partial.join(' ')} _atom_site.oops 1 2 3 4\n#\n`;
    expect(() => transformSourceCoordinates('mmcif', text, SHIFT, 2)).toThrow(
      /interrupted by a tag or reserved word/,
    );
  });

  it('reconciles atom identities and rejects same-count different-atom sources', () => {
    const rows = [cifRow(1, 'N', 0, 0, 0), cifRow(2, 'CA', 1, 0, 0), cifRow(3, 'C', 2, 1, 0)];
    const text = cifLoop(rows);
    const identities = rows.map((r) => `${r[9]}|${r[10]}|ALA|${r[11]}|`);
    expect(transformSourceCoordinates('mmcif', text, SHIFT, 3, identities).changed).toBe(3);
    const wrong = [...identities];
    wrong[2] = 'A|1|ALA|O|';
    expect(() => transformSourceCoordinates('mmcif', text, SHIFT, 3, wrong)).toThrow(
      /does not match any loaded atom/,
    );
  });

  it('accepts label-column identities when auth columns differ (Mol* fallback)', () => {
    // label_asym_id B / label_seq_id 7 while auth stays A / 1: the loaded atom
    // may carry either naming, both candidate sets must reconcile.
    const row = cifRow(1, 'N', 0, 0, 0);
    row[4] = 'B';
    row[5] = '7';
    const text = cifLoop([row, cifRow(2, 'CA', 1, 0, 0), cifRow(3, 'C', 2, 1, 0)]);
    const authIdentities = ['A|1|ALA|N|', 'A|1|ALA|CA|', 'A|1|ALA|C|'];
    expect(transformSourceCoordinates('mmcif', text, SHIFT, 3, authIdentities).changed).toBe(3);
    const labelIdentities = ['B|7|ALA|N|', 'A|1|ALA|CA|', 'A|1|ALA|C|'];
    expect(transformSourceCoordinates('mmcif', text, SHIFT, 3, labelIdentities).changed).toBe(3);
  });
});

describe('review fixes 2: PDB identity reconciliation', () => {
  function pdbLine(serial: number, name: string, x: number): string {
    return (
      'ATOM  ' +
      String(serial).padStart(5) +
      ' ' +
      (name.length < 4 ? ` ${name.padEnd(3)}` : name.padEnd(4)) +
      ' ALA A   1    ' +
      x.toFixed(3).padStart(8) +
      '   0.000   0.000  1.00  0.00           C'
    );
  }

  it('rejects a source whose rows match the count but describe different atoms', () => {
    const text = [pdbLine(1, 'N', 0), pdbLine(2, 'CA', 1), 'END'].join('\n');
    const good = ['A|1|ALA|N|', 'A|1|ALA|CA|'];
    expect(transformSourceCoordinates('pdb', text, SHIFT, 2, good).changed).toBe(2);
    const bad = ['A|1|ALA|N|', 'A|1|ALA|O|'];
    expect(() => transformSourceCoordinates('pdb', text, SHIFT, 2, bad)).toThrow(
      /does not match any loaded atom/,
    );
  });
});

// ---------------------------------------------------------------------------
// Superpose chain-pair ambiguity
// ---------------------------------------------------------------------------

function chainPdb(chain: string, resn: string[]): string {
  const lines: string[] = [];
  let serial = 1;
  resn.forEach((residue, index) => {
    for (const name of ['N', 'CA', 'C', 'O']) {
      lines.push(
        'ATOM  ' +
          String(serial++).padStart(5) +
          ' ' +
          (name.length < 4 ? ` ${name.padEnd(3)}` : name.padEnd(4)) +
          ` ${residue.padStart(3)} ${chain}${String(index + 1).padStart(4)}    ` +
          (index * 3.8).toFixed(3).padStart(8) +
          (index * 1.2).toFixed(3).padStart(8) +
          (index * index * 0.4).toFixed(3).padStart(8) +
          '  1.00  0.00           ' +
          (name === 'N' ? 'N' : name === 'O' ? 'O' : 'C'),
      );
    }
  });
  lines.push('END');
  return lines.join('\n');
}

function stateFromPdb(objectId: string, text: string): DomainState {
  const parsed = parsePdbStructureFallback(text, objectId);
  const { object } = createDomainObject({
    id: objectId,
    name: objectId,
    format: 'pdb',
    sourceText: text,
    info: { ...parsed, warnings: parsed.warnings },
  });
  const state = emptyDomain();
  state.objects.push(object);
  return state;
}

describe('review fixes 2: superpose chain-pair tie ambiguity', () => {
  const twoIdenticalChains = chainPdb('A', ['ALA', 'GLY', 'SER']) + '\n' + chainPdb('B', ['ALA', 'GLY', 'SER']);

  it('reports equally scoring chain pairs instead of silently picking one', () => {
    const mobile = stateFromPdb('m', twoIdenticalChains).objects[0];
    const reference = stateFromPdb('r', twoIdenticalChains).objects[0];
    const matched = matchSequencePairs(mobile, reference, 'ca');
    expect(matched.chainPair).toEqual(['A', 'A']);
    expect(matched.ambiguousChainPairs).toBeDefined();
    expect(matched.ambiguousChainPairs!.length).toBe(4);
  });

  it('surfaces the ambiguity as a warning in the plan, outcome and result rows', () => {
    const state = stateFromPdb('m', twoIdenticalChains);
    state.objects.push(stateFromPdb('r', twoIdenticalChains).objects[0]);
    const params = { mobileId: 'm', referenceId: 'r', method: 'sequence', fitAtoms: 'ca' } as const;
    const plan = buildSuperposePlan(state, params);
    expect(plan.ok).toBe(true);
    expect(plan.warnings?.some((w) => w.includes('equally scoring chain pairs'))).toBe(true);
    const outcome = applySuperposeToState(state, params, plan);
    expect(outcome.ok).toBe(true);
    const result = state.results.find((r) => r.id === outcome.resultId)!;
    expect(result.warnings.some((w) => w.includes('equally scoring chain pairs'))).toBe(true);
  });

  it('does not warn when one chain pair clearly wins', () => {
    const state = stateFromPdb('m', chainPdb('A', ['ALA', 'GLY', 'SER']));
    state.objects.push(stateFromPdb('r', chainPdb('A', ['ALA', 'GLY', 'SER']) + '\n' + chainPdb('B', ['VAL', 'LEU', 'ILE'])).objects[0]);
    const plan = buildSuperposePlan(state, { mobileId: 'm', referenceId: 'r', method: 'sequence', fitAtoms: 'ca' });
    expect(plan.ok).toBe(true);
    expect(plan.warnings ?? []).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Atomic scripts: history rejection and deferred irreversible effects
// ---------------------------------------------------------------------------

function makeFakeViewer() {
  const loads: { id: string; format: string; sourceText: string }[] = [];
  const removed: string[] = [];
  const state = {
    camera: { camera: 'before' } as unknown,
    focused: 0,
    resets: 0,
    captures: 0,
  };
  const viewer = {
    mount: async () => {},
    unmount: async () => {},
    isMounted: () => true,
    loadObject: async (id: string, params: { format?: string; sourceText: string }) => {
      loads.push({ id, format: params.format ?? 'pdb', sourceText: params.sourceText });
      return {
        rawAtoms: params.format === 'mmcif' ? [] : parsePdbRawAtomsFallback(params.sourceText),
        bonds: [],
      };
    },
    removeObject: async (id: string) => {
      removed.push(id);
    },
    clearObjects: async () => {},
    project: () => {},
    focusSelection: () => {
      state.focused += 1;
    },
    resetCamera: () => {
      state.resets += 1;
    },
    setMousePreset: () => {},
    setPointerIntent: () => {},
    capturePng: async () => {
      state.captures += 1;
    },
    setXRay: () => {},
    pickAtomAt: () => undefined,
    findAtom: () => undefined,
    projectAtom: () => undefined,
    getCameraSnapshot: () => state.camera,
    setCameraSnapshot: (snapshot: unknown) => {
      state.camera = snapshot;
    },
  } as unknown as ViewerPort;
  return { viewer, loads, removed, state };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const SMALL_PDB = [
  'ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00  0.00           N',
  'ATOM      2  CA  ALA A   1       1.500   0.000   0.000  1.00  0.00           C',
  'ATOM      3  C   ALA A   1       2.000   1.400   0.000  1.00  0.00           C',
  'ATOM      4  O   ALA A   1       1.400   2.400   0.000  1.00  0.00           O',
  'END',
].join('\n');

describe('review fixes 2: atomic script history and side effects', () => {
  it('rejects undo/redo inside an atomic script and rolls the whole batch back', async () => {
    const session = new StudioSession();
    await session.openPdbText(SMALL_PDB, 's');
    await session.executeCommand('color red, all');
    const view = session.getView();
    const domainOf = (s: StudioSession) => (s as unknown as { domain: DomainState }).domain;
    const colorSnapshot = () =>
      JSON.stringify([...domainOf(session).colors].map(([id, m]) => [id, [...m]]));
    const undoDepthBefore = (session as unknown as { undoStack: unknown[] }).undoStack.length;
    const colorsBefore = colorSnapshot();
    const outcomes = await session.executeScript('color blue, all\nundo', { atomic: true });
    expect(outcomes.at(-1)?.status).toBe('error');
    expect(outcomes.at(-1)?.message).toContain("'undo' cannot run inside an atomic script");
    // The earlier successful line was rolled back with the batch.
    expect(session.getView().objects[0].id).toBe(view.objects[0].id);
    expect((session as unknown as { undoStack: unknown[] }).undoStack.length).toBe(undoDepthBefore);
    expect(colorSnapshot()).toBe(colorsBefore);
  });

  it('still allows undo as a standalone command and in non-atomic scripts', async () => {
    const session = new StudioSession();
    await session.openPdbText(SMALL_PDB, 's');
    await session.executeCommand('color red, all');
    expect((await session.executeCommand('undo')).status).toBe('ok');
    const outcomes = await session.executeScript('color red, all\nundo');
    expect(outcomes.every((o) => o.status === 'ok' || o.status === 'noop')).toBe(true);
  });

  it('defers focus/reset/png until the atomic batch commits and drops them on failure', async () => {
    const fake = makeFakeViewer();
    const session = new StudioSession({ createViewer: async () => fake.viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(SMALL_PDB, 's');
    await settle();

    const failed = await session.executeScript('zoom all\nreset\npng\nnot_a_command', { atomic: true });
    expect(failed.at(-1)?.status).toBe('error');
    expect(fake.state.focused).toBe(0);
    expect(fake.state.resets).toBe(0);
    expect(fake.state.captures).toBe(0);

    const ok = await session.executeScript('zoom all\nreset\npng', { atomic: true });
    expect(ok.every((o) => o.status === 'ok' || o.status === 'noop')).toBe(true);
    expect(fake.state.focused).toBe(1);
    expect(fake.state.resets).toBe(1);
    expect(fake.state.captures).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// openProjectFile: single load per structure, camera preserved on failure
// ---------------------------------------------------------------------------

function projectJson(objects: { id: string; sourceText: string; format?: string }[], camera?: unknown): string {
  return JSON.stringify({
    format: 'molstudio-project',
    schemaVersion: 1,
    projectName: 'test',
    objects: objects.map((o) => ({
      id: o.id,
      name: o.id,
      format: o.format ?? 'pdb',
      sourceText: o.sourceText,
      revision: 1,
      visible: true,
      masks: {},
      colors: {},
      labels: {},
    })),
    currentSelection: [],
    selections: [],
    measurements: [],
    results: [],
    overlays: [],
    activeResultId: null,
    ...(camera !== undefined ? { camera } : {}),
  });
}

const fileOf = (json: string) => ({ name: 'p.molstudio.json', text: async () => json }) as unknown as File;

describe('review fixes 2: openProjectFile load accounting and camera rollback', () => {
  it('loads each non-colliding structure exactly once and applies the project camera', async () => {
    const fake = makeFakeViewer();
    const session = new StudioSession({ createViewer: async () => fake.viewer });
    await session.mountViewer({} as HTMLElement);
    const camera = { camera: 'project' };
    await session.openProjectFile(fileOf(projectJson([
      { id: 'one', sourceText: SMALL_PDB },
      { id: 'two', sourceText: SMALL_PDB },
    ], camera)));
    await settle();
    expect(fake.loads.filter((l) => l.id === 'one').length).toBe(1);
    expect(fake.loads.filter((l) => l.id === 'two').length).toBe(1);
    expect(fake.state.camera).toEqual(camera);
    expect(session.getView().objects.map((o) => o.id).sort()).toEqual(['one', 'two']);
  });

  it('keeps the committed scene and camera when a later object fails to parse', async () => {
    const fake = makeFakeViewer();
    const session = new StudioSession({ createViewer: async () => fake.viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(SMALL_PDB, 'one');
    await settle();
    const cameraBefore = fake.state.camera;
    const loadsBefore = fake.loads.length;

    await expect(
      session.openProjectFile(fileOf(projectJson([
        { id: 'one', sourceText: SMALL_PDB },
        { id: 'bad', sourceText: 'BROKEN_SOURCE' },
      ], { camera: 'new' }))),
    ).rejects.toThrow('No ATOM/HETATM records');
    await settle();

    // The committed object was probe-parsed under a transient id, then the
    // probe removed; the original scene cell was never replaced.
    expect(fake.removed).toContain('__project_probe__one');
    expect(fake.state.camera).toBe(cameraBefore);
    expect(session.getView().objects.map((o) => o.id)).toEqual(['one']);
    // No extra load happened under the final id for the colliding object.
    expect(fake.loads.filter((l) => l.id === 'one').length).toBe(1);
    expect(fake.loads.length).toBe(loadsBefore + 1); // only the probe load
  });

  it('replaces a colliding structure via probe + single sync reload on success', async () => {
    const fake = makeFakeViewer();
    const session = new StudioSession({ createViewer: async () => fake.viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(SMALL_PDB, 'one');
    await settle();
    const moved = SMALL_PDB.replace('0.000   0.000   0.000', '5.000   0.000   0.000');
    await session.openProjectFile(fileOf(projectJson([
      { id: 'one', sourceText: moved },
      { id: 'two', sourceText: SMALL_PDB },
    ])));
    await settle();
    expect(fake.removed).toContain('__project_probe__one');
    expect(fake.removed).toContain('one'); // old cell dropped, then reloaded
    const oneLoads = fake.loads.filter((l) => l.id === 'one');
    expect(oneLoads.length).toBe(2); // original + sync reload (probe uses transient id)
    expect(fake.loads.filter((l) => l.id === '__project_probe__one').length).toBe(1);
    expect(oneLoads.at(-1)?.sourceText).toBe(moved);
    expect(fake.loads.filter((l) => l.id === 'two').length).toBe(1);
    expect(session.getView().objects.map((o) => o.id).sort()).toEqual(['one', 'two']);
  });
});