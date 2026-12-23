import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import { buildReproducibleCsv, REPRODUCIBLE_EXPORT_FORMAT } from '@/tools/resultExport';
import type { AnalysisResultInternal, DomainObject } from '@/domain/state';

// ---------------------------------------------------------------------------
// B1 (minimal): the reproducible export carries the display table plus the
// machine columns and manifest needed to re-run the same calculation, never
// writes tokens or local paths, and marks results written before row identity
// existed as `not_recorded` instead of pretending they are reproducible.
// ---------------------------------------------------------------------------

const OBJECTS = [
  {
    id: '1hsg',
    name: '1hsg',
    sourceHash: 'sha256:d430675c',
    revision: 1,
    atoms: new Array(1686).fill(null),
  },
] as unknown as DomainObject[];

function pocketResult(identity: boolean): AnalysisResultInternal {
  return {
    id: 'res-7',
    tool: 'pocket',
    title: 'Ligand neighborhood · 5 Å',
    subtitle: '45 reference atoms',
    columns: [
      { key: 'residue', label: 'Residue' },
      { key: 'distance', label: 'Min distance (Å)', align: 'right' },
    ],
    rows: [
      {
        id: 'r1',
        values: { residue: 'ASP 25', distance: 2.63 },
        members: new Map([['1hsg', new Set(['B:25:ASP:OD1'])]]),
        ...(identity
          ? {
              identity: {
                ends: [
                  {
                    role: 'environment',
                    objectId: '1hsg',
                    objectName: '1hsg',
                    key: 'B:25:ASP:OD1',
                    chain: 'B',
                    resi: '25',
                    resn: 'ASP',
                    name: 'OD1',
                    altloc: '',
                  },
                ],
                machine: { distance_A: 2.626447, member_atoms: 8 },
              },
            }
          : {}),
      },
    ],
    warnings: [
      'Fetched https://files.rcsb.org/download/1HSG.pdb?token=secret123',
      'Loaded /home/user/private/1hsg.pdb',
    ],
    canExportCsv: true,
    canSaveSelection: true,
    canShowSticks: true,
    provenance: {
      toolId: 'pocket',
      algorithm: 'pocket-contact',
      algorithmVersion: '2.0.0',
      parameters: {
        cutoff: 5,
        heavyOnly: true,
        scope: 'reference-objects',
        aggregation: 'one row per object + residue, nearest reference heavy-atom distance',
        source: 'https://example.org/structure?token=abc',
      },
      units: ['Å'],
      objectIds: ['1hsg'],
      topologyRevisions: { '1hsg': 1 },
      structureSignatures: { '1hsg': 'abc123' },
    },
  } as unknown as AnalysisResultInternal;
}

describe('reproducible result export (B1)', () => {
  it('writes a manifest, the display columns and the machine columns', () => {
    const { filename, csv } = buildReproducibleCsv({
      result: pocketResult(true),
      objects: OBJECTS,
      appVersion: '9.9.9',
    });

    expect(filename).toBe('ligand-neighborhood-5_res-7_reproducible.csv');
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(`# format: ${REPRODUCIBLE_EXPORT_FORMAT}`);
    expect(csv).toContain('# app_version: 9.9.9');
    expect(csv).toContain('# result_id: res-7');
    expect(csv).toContain('# engine: pocket-contact');
    expect(csv).toContain('# algorithm_version: 2.0.0');
    expect(csv).toContain('# cutoff_requested_A: 5');
    expect(csv).toContain('# cutoff_effective_A: 5');
    expect(csv).toContain('# parameter.scope: reference-objects');
    expect(csv).toContain('# input.1hsg.source_hash: sha256:d430675c');
    expect(csv).toContain('# input.1hsg.revision: 1');
    expect(csv).toContain('# input.1hsg.structure_signature: abc123');
    expect(csv).toContain('# exclusion.source_coordinates: not exported;');
    expect(csv).toContain('# identity_source: recorded');

    const header = lines.find((line) => line.startsWith('Residue,'))!;
    expect(header).toBe(
      'Residue,Min distance (Å),result_id,row_id,identity_source,environment_object_id,environment_object_name,environment_chain,environment_resi,environment_resn,environment_atom,environment_altloc,environment_atom_key,distance_A,member_atoms',
    );
    // Display cell rounded, machine cell unrounded, both atom ends identified
    // by object id + atom key (never only by the renamable object name).
    expect(lines.at(-1)).toBe(
      'ASP 25,2.63,res-7,r1,recorded,1hsg,1hsg,B,25,ASP,OD1,,B:25:ASP:OD1,2.626447,8',
    );
  });

  it('redacts URLs and local paths from the manifest', () => {
    const { csv } = buildReproducibleCsv({
      result: pocketResult(true),
      objects: OBJECTS,
      appVersion: '9.9.9',
    });

    expect(csv).toContain('<url removed>');
    expect(csv).toContain('<path removed>');
    expect(csv).not.toContain('secret123');
    expect(csv).not.toContain('token=');
    expect(csv).not.toContain('https://');
    expect(csv).not.toContain('/home/user');
  });

  it('marks a result written before row identity as not recorded', () => {
    const { csv } = buildReproducibleCsv({
      result: pocketResult(false),
      objects: OBJECTS,
      appVersion: '9.9.9',
    });

    expect(csv).toContain('# identity_source: not_recorded');
    const lines = csv.split('\r\n');
    expect(lines.find((line) => line.startsWith('Residue,'))).toBe(
      'Residue,Min distance (Å),result_id,row_id,identity_source',
    );
    expect(lines.at(-1)).toBe('ASP 25,2.63,res-7,r1,not_recorded');
  });

  it('downloads the reproducible CSV from the session', async () => {
    const blobs: Blob[] = [];
    const anchors: { download: string }[] = [];
    const g = globalThis as unknown as { document?: unknown; URL: typeof URL };
    const originalDocument = g.document;
    const originalCreate = g.URL.createObjectURL;
    const originalRevoke = g.URL.revokeObjectURL;
    g.document = {
      createElement: () => {
        const anchor = { download: '', href: '', style: {}, click() {}, remove() {} };
        anchors.push(anchor);
        return anchor;
      },
      body: { appendChild() {} },
    };
    g.URL.createObjectURL = (blob: Blob | MediaSource) => {
      blobs.push(blob as Blob);
      return 'blob:test';
    };
    g.URL.revokeObjectURL = () => undefined;
    try {
      const line = (serial: number, record: string, name: string, resn: string, chain: string, resi: number, x: number, elem: string): string => {
        const row = Array.from({ length: 80 }, () => ' ');
        const put = (start: number, value: string) => {
          for (let i = 0; i < value.length; i++) row[start + i] = value[i];
        };
        put(0, record);
        put(6, String(serial).padStart(5));
        put(12, name.padEnd(4));
        put(17, resn.padStart(3));
        put(21, chain);
        put(22, String(resi).padStart(4));
        put(30, x.toFixed(3).padStart(8));
        put(38, '   0.000');
        put(46, '   0.000');
        put(54, '  1.00');
        put(60, ' 20.00');
        put(76, elem.padStart(2));
        return row.join('');
      };
      const pdb = [
        line(1, 'HETATM', 'C1', 'LIG', 'L', 1, 0, 'C'),
        line(2, 'ATOM  ', 'CA', 'ALA', 'A', 1, 3, 'C'),
      ].join('\n');

      const session = new StudioSession();
      await session.openPdbText(pdb, 'lig');
      const outcome = await session.executeCommand('pocket resn LIG, 5');
      expect(outcome.status).toBe('ok');
      const result = session.getView().results[0]!;
      session.exportResultReproducible(result.id);

      expect(anchors[0]?.download).toBe(`ligand-neighborhood-5_${result.id}_reproducible.csv`);
      const csv = await blobs[0]!.text();
      expect(csv.startsWith(`# format: ${REPRODUCIBLE_EXPORT_FORMAT}`)).toBe(true);
      expect(csv).toContain('# identity_source: recorded');
      expect(csv).toContain('# engine: pocket-contact');
      expect(csv).toContain('environment_atom_key');
      // The current-table CSV stays exactly what it was.
      session.exportResultCsv(result.id);
      expect((await blobs[1]!.text()).split('\r\n')[0]).toBe('Residue,Chain,Min distance (Å),Atoms,Object');
    } finally {
      if (originalDocument === undefined) delete g.document;
      else g.document = originalDocument;
      g.URL.createObjectURL = originalCreate;
      g.URL.revokeObjectURL = originalRevoke;
    }
  });
});
