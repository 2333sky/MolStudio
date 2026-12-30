import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import { parsePdbRawAtomsFallback } from '@/domain/pdb';
import { buildAuditCsv } from '@/tools/resultExport';
import { serializeProject } from '@/persistence/project';
import { deriveProjection } from '@/stores/derive';
import { MolstarAdapter } from '@/engine/molstarAdapter';
import { addRecord, makeAdapterFixture } from './adapter-harness';
import type { AnalysisResultInternal, DomainState } from '@/domain/state';
import type {
  ViewerCallbacks,
  ViewerLoadParams,
  ViewerLoadedObject,
  ViewerNativeInteraction,
  ViewerPort,
  ViewerProjection,
} from '@/engine/types';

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

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

class StubNativeViewer {
  computeCalls = 0;
  describeInteractionThresholds?: () => { provider: string; enabled: boolean; distanceMax: number | null }[];
  constructor(
    private readonly contacts: ViewerNativeInteraction[],
    includeThresholds = true,
  ) {
    if (includeThresholds) {
      this.describeInteractionThresholds = () => [
        { provider: 'hydrogen-bonds', enabled: true, distanceMax: 3.5 },
      ];
    }
  }
  async mount(_c: HTMLElement, _cb: ViewerCallbacks): Promise<void> {}
  async unmount(): Promise<void> {}
  isMounted(): boolean {
    return true;
  }
  async loadObject(_id: string, params: ViewerLoadParams): Promise<ViewerLoadedObject> {
    return { rawAtoms: parsePdbRawAtomsFallback(params.sourceText), bonds: [], title: params.name ?? 'lig' };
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
    return null;
  }
  setCameraSnapshot(): void {}
  async computeInteractions(): Promise<ViewerNativeInteraction[]> {
    this.computeCalls += 1;
    return this.contacts;
  }
}

const SIMPLE_PDB = [
  atomLine('HETATM', 1, 'O1', 'LIG', 'L', 1, 0, 0, 0, 'O'),
  atomLine('ATOM  ', 2, 'O', 'ALA', 'A', 1, 3, 0, 0, 'O'),
].join('\n');

async function nativeSession(
  pdb: string,
  contacts: ViewerNativeInteraction[],
  includeThresholds = true,
): Promise<{ session: StudioSession; viewer: StubNativeViewer }> {
  const viewer = new StubNativeViewer(contacts, includeThresholds);
  const session = new StudioSession({ createViewer: async () => viewer as unknown as ViewerPort });
  await session.mountViewer({} as HTMLElement);
  await session.openPdbText(pdb, 'lig');
  return { session, viewer };
}

describe('PR #15 review fixes — argument parsing & cutoff validation (P1)', () => {
  it('rejects conflicting engine or scope keywords instead of silently choosing one', async () => {
    const session = new StudioSession();
    await session.openPdbText(SIMPLE_PDB, 'lig');

    for (const cmd of [
      'interactions resn LIG, 5, engine=native, geometric',
      'interactions resn LIG, 5, engine=geometric, engine=native',
      'interactions resn LIG, 5, scope=reference-objects, scope=all-objects',
      'pocket resn LIG, 5, scope=reference-objects, scope=all-objects',
      'pocket resn LIG, 5, all_objects, reference-objects',
    ]) {
      const outcome = await session.executeCommand(cmd);
      expect(outcome.status).toBe('error');
      expect(outcome.message).toMatch(/Usage:/);
    }
    expect(domainOf(session).results).toHaveLength(0);
  });

  it('rejects non-positive and oversized cutoffs on the native interactions path', async () => {
    const { session, viewer } = await nativeSession(SIMPLE_PDB, []);
    for (const badCutoff of ['-5', '0', '25']) {
      const outcome = await session.executeCommand(`interactions resn LIG, ${badCutoff}`);
      expect(outcome.status).toBe('error');
      expect(outcome.message).toMatch(/cutoff/i);
    }
    expect(viewer.computeCalls).toBe(0);
    expect(domainOf(session).results).toHaveLength(0);
  });
});

describe('PR #15 review fixes — contactAngle geometry (P2)', () => {
  it('picks the best-aligned hydrogen on a multi-H donor (e.g. LYS NZ)', async () => {
    const pdb = [
      atomLine('HETATM', 1, 'O1', 'LIG', 'L', 1, 0, 0, 0, 'O'),
      atomLine('ATOM  ', 2, 'NZ', 'LYS', 'A', 1, 3, 0, 0, 'N'),
      // HZ1 points away from O1 (~45°), HZ2 points straight toward O1 (~180°).
      atomLine('ATOM  ', 3, 'HZ1', 'LYS', 'A', 1, 3.8, 0.7, 0, 'H'),
      atomLine('ATOM  ', 4, 'HZ2', 'LYS', 'A', 1, 2.0, 0, 0, 'H'),
    ].join('\n');
    const { session } = await nativeSession(pdb, [
      {
        category: 'Hydrogen Bond',
        ligandObjectId: 'lig',
        ligandKey: 'L:1:LIG:O1',
        partnerObjectId: 'lig',
        partnerKey: 'A:1:LYS:NZ',
        distance: 3,
      },
    ]);
    domainOf(session).objects[0]!.bonds = [
      { a: 'A:1:LYS:NZ', b: 'A:1:LYS:HZ1' },
      { a: 'A:1:LYS:NZ', b: 'A:1:LYS:HZ2' },
    ];
    expect((await session.executeCommand('interactions resn LIG, 5')).status).toBe('ok');
    const row = domainOf(session).results.at(-1)!.rows[0]!;
    expect(row.identity?.machine.angle_method).toBe('explicit-hydrogen');
    expect(row.identity?.machine.angle_deg).toBeCloseTo(180, 3);
  });

  it('compares bonded hydrogens on both sides instead of unconditionally favoring partner', async () => {
    const pdb = [
      atomLine('HETATM', 1, 'N1', 'LIG', 'L', 1, 0, 0, 0, 'N'),
      // Ligand H points straight toward partner OG (~180°).
      atomLine('HETATM', 2, 'H1', 'LIG', 'L', 1, 1, 0, 0, 'H'),
      atomLine('ATOM  ', 3, 'OG', 'SER', 'A', 1, 3, 0, 0, 'O'),
      // Partner HG points away from ligand N1 (~60°).
      atomLine('ATOM  ', 4, 'HG', 'SER', 'A', 1, 3.7, 0.7, 0, 'H'),
    ].join('\n');
    const { session } = await nativeSession(pdb, [
      {
        category: 'Hydrogen Bond',
        ligandObjectId: 'lig',
        ligandKey: 'L:1:LIG:N1',
        partnerObjectId: 'lig',
        partnerKey: 'A:1:SER:OG',
        distance: 3,
      },
    ]);
    domainOf(session).objects[0]!.bonds = [
      { a: 'L:1:LIG:N1', b: 'L:1:LIG:H1' },
      { a: 'A:1:SER:OG', b: 'A:1:SER:HG' },
    ];
    expect((await session.executeCommand('interactions resn LIG, 5')).status).toBe('ok');
    const row = domainOf(session).results.at(-1)!.rows[0]!;
    expect(row.identity?.machine.angle_method).toBe('explicit-hydrogen');
    expect(row.identity?.machine.angle_deg).toBeCloseTo(180, 3);
  });

  it('computes C–X···A sigma-hole angle for Halogen Bond instead of partner O–H···X', async () => {
    const pdb = [
      atomLine('HETATM', 1, 'C1', 'LIG', 'L', 1, -1.7, 0, 0, 'C'),
      atomLine('HETATM', 2, 'CL1', 'LIG', 'L', 1, 0, 0, 0, 'CL'),
      atomLine('ATOM  ', 3, 'OG', 'SER', 'A', 1, 3.1, 0, 0, 'O'),
      // Acceptor O has a bonded H pointing sideways — must NOT be used as explicit-hydrogen.
      atomLine('ATOM  ', 4, 'HG', 'SER', 'A', 1, 3.1, 1.0, 0, 'H'),
    ].join('\n');
    const { session } = await nativeSession(pdb, [
      {
        category: 'Halogen Bond',
        ligandObjectId: 'lig',
        ligandKey: 'L:1:LIG:CL1',
        partnerObjectId: 'lig',
        partnerKey: 'A:1:SER:OG',
        distance: 3.1,
      },
    ]);
    domainOf(session).objects[0]!.bonds = [
      { a: 'L:1:LIG:C1', b: 'L:1:LIG:CL1' },
      { a: 'A:1:SER:OG', b: 'A:1:SER:HG' },
    ];
    expect((await session.executeCommand('interactions resn LIG, 5')).status).toBe('ok');
    const row = domainOf(session).results.at(-1)!.rows[0]!;
    expect(row.identity?.machine.angle_method).toBe('halogen-sigma-hole');
    expect(row.identity?.machine.angle_deg).toBeCloseTo(180, 3);
  });
});

describe('PR #15 review fixes — audit export & persistence (P2/P3)', () => {
  it('preserves PyMOL slash-path selection expressions while redacting object paths in CSV cells', async () => {
    const session = new StudioSession();
    await session.openPdbText(SIMPLE_PDB, '/home/alice/secret/complex.pdb');
    expect((await session.executeCommand('pocket /home/alice/secret/complex.pdb//L/1/O1, 5')).status).toBe('error');
    // Standard PyMOL 4-part slash path on a clean object id:
    const s2 = new StudioSession();
    await s2.openPdbText(SIMPLE_PDB, 'complex');
    expect((await s2.executeCommand('pocket /complex/L/1/O1, 5')).status).toBe('ok');
    const result = domainOf(s2).results[0]!;
    // Simulate a local path in object name on both provenance and row cells.
    result.rows[0]!.values.object = '/Users/alice/private/complex.pdb';
    result.rows[0]!.identity!.ends[0]!.objectName = '/Users/alice/private/complex.pdb';
    result.rows[0]!.identity!.ends[1]!.objectName = 'https://internal.example/dl?token=topsecret';
    const { csv } = buildAuditCsv({ result, objects: domainOf(s2).objects, appVersion: '1.0.0' });

    expect(csv).toContain('# selection.reference.expression: /complex/L/1/O1');
    expect(csv).not.toContain('/Users/alice');
    expect(csv).not.toContain('topsecret');
    expect(csv).toContain('<path removed>');
    expect(csv).toContain('<url removed>');
  });

  it('does not invent cutoff_effective_A for molstar-native when thresholds are absent', async () => {
    const { session } = await nativeSession(SIMPLE_PDB, [], false);
    expect((await session.executeCommand('interactions resn LIG, 5')).status).toBe('ok');
    const result = domainOf(session).results[0]!;
    const { csv } = buildAuditCsv({ result, objects: domainOf(session).objects, appVersion: '1.0.0' });
    expect(csv).toContain('# cutoff_requested_A: 5');
    expect(csv).toContain('# cutoff_effective_A: (not recorded)');
    expect(csv).toContain('# cutoff_provider_cap_A: (not recorded)');
  });

  it('flags empty required endpoint fields as incomplete when reopening a project', async () => {
    const session = new StudioSession();
    await session.openPdbText(SIMPLE_PDB, 'lig');
    expect((await session.executeCommand('interactions resn LIG, 5')).status).toBe('ok');
    const view = session.getView();
    const data = serializeProject(domainOf(session), {
      profile: view.profile,
      activeResultId: view.activeResultId,
    });
    const row = data.results[0]!.rows[0] as { identity?: any };
    row.identity.ends[0].objectId = '';
    row.identity.ends[0].key = '';
    const reopened = new StudioSession();
    await reopened.openProjectFile({
      name: 'blank-end.molstudio.json',
      text: async () => JSON.stringify(data),
    } as unknown as File);
    const restored = domainOf(reopened).results[0]!.rows[0]!.identity!;
    expect(restored.incomplete).toEqual(
      expect.arrayContaining(['empty required endpoint field on role: ligand']),
    );
  });

  it('marks geometric interactions overlay as geometric and skips Mol* native NCI representation', async () => {
    const { session } = await nativeSession(SIMPLE_PDB, []);
    expect((await session.executeCommand('interactions resn LIG, 5, engine=geometric')).status).toBe('ok');
    const projection = deriveProjection(domainOf(session));
    const overlay = projection.overlays.find((o) => o.kind === 'interactions')!;
    expect(overlay.engine).toBe('geometric');
    expect(overlay.segments).toHaveLength(1);

    const { adapter, plugin, deleted } = makeAdapterFixture();
    const applied: { ref?: string; params: any }[] = [];
    plugin.state.data.build = () => {
      const b: any = {
        to: () => ({
          apply: (_t: any, params: any, opts?: { ref?: string }) => {
            applied.push({ ref: opts?.ref, params });
            return b;
          },
        }),
        delete: (ref: string) => {
          deleted.push(ref);
          return b;
        },
        commit: async () => undefined,
      };
      return b;
    };
    const provider = (name: string) => ({
      name,
      defaultColorTheme: { name: 'element-symbol', props: {} },
      defaultSizeTheme: { name: 'physical', props: {} },
      getParams: () => ({}),
    });
    plugin.representation = {
      structure: {
        registry: { get: (n: string) => provider(n), default: { provider: provider('ball-and-stick') } },
        themes: {
          colorThemeRegistry: { get: (n: string) => ({ name: n, getParams: () => ({}) }) },
          sizeThemeRegistry: { get: (n: string) => ({ name: n, getParams: () => ({}) }) },
        },
      },
    };
    addRecord(adapter, 'lig', domainOf(session).objects[0]!.atoms, {
      structure: {
        currentPropertyData: {},
        customPropertyDescriptors: { reference: () => {}, add: () => {}, assets: () => {} },
      },
    });
    (adapter as any).bundleForStructure = () => ({ elements: [{ unit: {}, indices: {} }] });

    await (adapter as any).syncNativeInteractions(projection as ViewerProjection);
    expect(applied.some((a) => a.params?.type?.name === 'stick-junction')).toBe(true);
    expect(
      applied.find((a) => a.params?.type?.name === 'stick-junction')?.params?.type?.params?.visuals,
    ).not.toContain('element-sphere');
    // Must NOT attach Mol* native NCI representation for a geometric-engine overlay.
    expect(applied.some((a) => a.params?.type?.name === 'interactions')).toBe(false);
  });

  it('uses row.identity endpoints in overlaySegments even for non-organic ligands', async () => {
    const pdb = [
      atomLine('ATOM  ', 1, 'CA', 'ALA', 'A', 1, 0, 0, 0, 'C'),
      atomLine('ATOM  ', 2, 'O', 'HOH', 'W', 1, 2.8, 0, 0, 'O'),
    ].join('\n');
    const { session } = await nativeSession(pdb, [
      {
        category: 'Hydrogen Bond',
        ligandObjectId: 'lig',
        ligandKey: 'A:1:ALA:CA',
        partnerObjectId: 'lig',
        partnerKey: 'W:1:HOH:O',
        distance: 2.8,
      },
    ]);
    expect((await session.executeCommand('interactions chain A, 5')).status).toBe('ok');
    const projection = deriveProjection(domainOf(session));
    const overlay = projection.overlays.find((o) => o.kind === 'interactions')!;
    expect(overlay.segments).toHaveLength(1);
    expect(overlay.segments[0]!.from).toEqual({ objectId: 'lig', key: 'A:1:ALA:CA' });
    expect(overlay.segments[0]!.to).toEqual({ objectId: 'lig', key: 'W:1:HOH:O' });
  });

  it('aligns audit export result_status with statusOfResult when an extra row member object is missing', () => {
    const result = {
      id: 'res-1',
      tool: 'interactions',
      title: 'Test',
      subtitle: '',
      columns: [],
      rows: [
        {
          id: 'r1',
          values: {},
          members: new Map([['missing-obj', new Set(['A:1:ALA:CA'])]]),
        },
      ],
      warnings: [],
      canExportCsv: true,
      canSaveSelection: true,
      canShowSticks: true,
      provenance: {
        toolId: 'interactions',
        algorithm: 'contacts-heuristic',
        algorithmVersion: '2.0.0',
        parameters: {},
        units: ['Å'],
        objectIds: [],
        topologyRevisions: {},
      },
    } as unknown as AnalysisResultInternal;
    const { csv } = buildAuditCsv({ result, objects: [], appVersion: '1.0.0' });
    expect(csv).toContain('# result_status: stale');
  });
});
