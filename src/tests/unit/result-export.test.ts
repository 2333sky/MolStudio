import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import { buildAuditCsv, AUDIT_EXPORT_FORMAT } from '@/tools/resultExport';
import { structureSignature, type AnalysisResultInternal, type DomainObject } from '@/domain/state';

// ---------------------------------------------------------------------------
// B1 (minimal): the audit export carries the display table plus machine columns
// and a manifest that records the inputs (resolved selections and the
// computation-time snapshot of every input object next to its current state),
// the parameters and thresholds, both atom ends of every row and the unrounded
// values. It never writes tokens or local paths, says `no_rows` for a negative
// result, `incomplete` for an identity that does not satisfy its tool's shape,
// and `not_recorded` for results written before row identity existed.
// ---------------------------------------------------------------------------

interface FakeAtom {
  key: string;
  name: string;
  elem: string;
  resn: string;
  chain: string;
  resi: string;
  altloc: string;
  x: number;
  y: number;
  z: number;
}

function atom(key: string, x: number): FakeAtom {
  const [chain, resi, resn, name] = key.split(':');
  return { key, name: name ?? 'C', elem: 'C', resn: resn ?? 'ALA', chain: chain ?? 'A', resi: resi ?? '1', altloc: '', x, y: 0, z: 0 };
}

function objectOf(id: string, revision: number, atoms: FakeAtom[]): DomainObject {
  return {
    id,
    name: id,
    format: 'pdb',
    sourceHash: 'sha256:d430675c',
    revision,
    atoms,
    byKey: new Map(atoms.map((a) => [a.key, a])),
    bonds: [],
  } as unknown as DomainObject;
}

const REFERENCE_KEY = 'B:1:MK1:C1';
const ENVIRONMENT_KEY = 'B:25:ASP:OD1';
const COMPUTED_ATOMS = [atom(REFERENCE_KEY, 0), atom(ENVIRONMENT_KEY, 2.626447)];

function pocketResult(options?: {
  identity?: 'full' | 'legacy' | 'none';
  rows?: boolean;
}): AnalysisResultInternal {
  const identityMode = options?.identity ?? 'full';
  const withRows = options?.rows ?? true;
  const source = objectOf('1hsg', 1, COMPUTED_ATOMS);
  return {
    id: 'res-7',
    tool: 'pocket',
    title: 'Ligand neighborhood · 5 Å',
    subtitle: '45 reference atoms',
    columns: [
      { key: 'residue', label: 'Residue' },
      { key: 'distance', label: 'Min distance (Å)', align: 'right' },
    ],
    rows: withRows
      ? [
          {
            id: 'r1',
            values: { residue: 'ASP 25', distance: 2.63 },
            members: new Map([['1hsg', new Set([ENVIRONMENT_KEY])]]),
            ...(identityMode === 'none'
              ? {}
              : {
                  identity: {
                    ends: [
                      ...(identityMode === 'full'
                        ? [
                            {
                              role: 'reference',
                              objectId: '1hsg',
                              objectName: '1hsg',
                              key: REFERENCE_KEY,
                              chain: 'B',
                              resi: '1',
                              resn: 'MK1',
                              name: 'C1',
                              altloc: '',
                            },
                          ]
                        : []),
                      {
                        role: 'environment',
                        objectId: '1hsg',
                        objectName: '1hsg',
                        key: ENVIRONMENT_KEY,
                        chain: 'B',
                        resi: '25',
                        resn: 'ASP',
                        name: 'OD1',
                        altloc: '',
                      },
                    ],
                    machine: { distance_A: 2.626447, member_atoms: 8 },
                    ...(identityMode === 'legacy' ? { incomplete: ['missing endpoint: reference'] } : {}),
                  },
                }),
          },
        ]
      : [],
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
      structureSignatures: { '1hsg': structureSignature(source) },
      inputSources: { '1hsg': { name: '1hsg', sourceHash: 'sha256:d430675c', atomCount: COMPUTED_ATOMS.length } },
      inputSelections: [
        { role: 'reference', expression: 'resn MK1', atoms: { '1hsg': [REFERENCE_KEY] } },
      ],
    },
  } as unknown as AnalysisResultInternal;
}

describe('audit result export (B1)', () => {
  it('writes a manifest, the display columns and the machine columns', () => {
    const { filename, csv } = buildAuditCsv({
      result: pocketResult(),
      objects: [objectOf('1hsg', 1, COMPUTED_ATOMS)],
      appVersion: '9.9.9',
    });

    expect(filename).toBe('ligand-neighborhood-5_res-7_audit.csv');
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(`# format: ${AUDIT_EXPORT_FORMAT}`);
    expect(csv).toContain('# scope: audit trail of one result');
    expect(csv).toContain('not a replay package');
    expect(csv).toContain('# app_version: 9.9.9');
    expect(csv).toContain('# result_id: res-7');
    expect(csv).toContain('# engine: pocket-contact');
    expect(csv).toContain('# algorithm_version: 2.0.0');
    expect(csv).toContain('# result_status: ready');
    expect(csv).toContain('# cutoff_requested_A: 5');
    expect(csv).toContain('# cutoff_effective_A: 5');
    expect(csv).toContain('# parameter.scope: reference-objects');
    // Computation-time snapshot of the input, not whatever is loaded now.
    expect(csv).toContain('# input.1hsg.name: 1hsg');
    expect(csv).toContain('# input.1hsg.source_hash: sha256:d430675c');
    expect(csv).toContain(`# input.1hsg.atoms: ${COMPUTED_ATOMS.length}`);
    expect(csv).toContain('# input.1hsg.revision: 1');
    expect(csv).toContain('# input.1hsg.current_revision: 1');
    expect(csv).toContain('# input.1hsg.status: unchanged');
    // The resolved input selection, so a non-contacting reference atom is not lost.
    expect(csv).toContain('# selection.reference.expression: resn MK1');
    expect(csv).toContain('# selection.reference.atoms: 1');
    expect(csv).toContain(`# selection.reference.object.1hsg.keys: ${REFERENCE_KEY}`);
    expect(csv).toContain('# exclusion.source_coordinates: not exported;');
    expect(csv).toContain('# identity_source: recorded');

    const header = lines.find((line) => line.startsWith('Residue,'))!;
    expect(header).toBe(
      'Residue,Min distance (Å),result_id,row_id,identity_source,reference_object_id,reference_object_name,reference_chain,reference_resi,reference_resn,reference_atom,reference_altloc,reference_atom_key,environment_object_id,environment_object_name,environment_chain,environment_resi,environment_resn,environment_atom,environment_altloc,environment_atom_key,distance_A,member_atoms',
    );
    // Display cell rounded, machine cell unrounded, both atom ends identified
    // by object id + atom key (never only by the renamable object name).
    expect(lines.at(-1)).toBe(
      `ASP 25,2.63,res-7,r1,recorded,1hsg,1hsg,B,1,MK1,C1,,${REFERENCE_KEY},1hsg,1hsg,B,25,ASP,OD1,,${ENVIRONMENT_KEY},2.626447,8`,
    );
  });

  it('redacts URLs and local paths from the manifest', () => {
    const { csv } = buildAuditCsv({
      result: pocketResult(),
      objects: [objectOf('1hsg', 1, COMPUTED_ATOMS)],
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
    const { csv } = buildAuditCsv({
      result: pocketResult({ identity: 'none' }),
      objects: [objectOf('1hsg', 1, COMPUTED_ATOMS)],
      appVersion: '9.9.9',
    });

    expect(csv).toContain('# identity_source: not_recorded');
    const lines = csv.split('\r\n');
    expect(lines.find((line) => line.startsWith('Residue,'))).toBe(
      'Residue,Min distance (Å),result_id,row_id,identity_source',
    );
    expect(lines.at(-1)).toBe('ASP 25,2.63,res-7,r1,not_recorded');
  });

  it('marks an identity that misses an endpoint as incomplete, with the reason', () => {
    const { csv } = buildAuditCsv({
      result: pocketResult({ identity: 'legacy' }),
      objects: [objectOf('1hsg', 1, COMPUTED_ATOMS)],
      appVersion: '9.9.9',
    });

    expect(csv).toContain('# identity_source: incomplete');
    const lines = csv.split('\r\n');
    expect(lines.find((line) => line.startsWith('Residue,'))).toContain('identity_incomplete_reasons');
    expect(lines.at(-1)).toContain('incomplete,missing endpoint: reference');
  });

  it('exports a zero-hit result as a manifest and header with no rows', () => {
    const { csv } = buildAuditCsv({
      result: pocketResult({ rows: false }),
      objects: [objectOf('1hsg', 1, COMPUTED_ATOMS)],
      appVersion: '9.9.9',
    });

    expect(csv).toContain('# row_count: 0');
    // A negative result is a real result: it is not "identity not recorded".
    expect(csv).toContain('# identity_source: no_rows');
    expect(csv).toContain(`# selection.reference.object.1hsg.keys: ${REFERENCE_KEY}`);
    const lines = csv.split('\r\n');
    expect(lines.filter((line) => !line.startsWith('#'))).toEqual([
      'Residue,Min distance (Å),result_id,row_id,identity_source',
    ]);
  });

  it('pairs the computation-time snapshot with the current state and flags a stale input', () => {
    const moved = COMPUTED_ATOMS.map((a) => ({ ...a, x: a.x + 5 }));
    const { csv } = buildAuditCsv({
      result: pocketResult(),
      objects: [objectOf('1hsg', 2, moved)],
      appVersion: '9.9.9',
    });

    expect(csv).toContain('# result_status: stale');
    // The snapshot stays what the computation used …
    expect(csv).toContain('# input.1hsg.revision: 1');
    expect(csv).toContain(`# input.1hsg.atoms: ${COMPUTED_ATOMS.length}`);
    // … while the current state is reported separately.
    expect(csv).toContain('# input.1hsg.current_revision: 2');
    expect(csv).toContain('# input.1hsg.status: stale');
    const computed = /# input\.1hsg\.structure_signature: (\S+)/.exec(csv)?.[1];
    const current = /# input\.1hsg\.current_structure_signature: (\S+)/.exec(csv)?.[1];
    expect(computed).toBeTruthy();
    expect(current).toBeTruthy();
    expect(current).not.toBe(computed);
  });

  it('downloads the audit CSV from the session, including a zero-hit result', async () => {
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
      session.exportResultAudit(result.id);

      expect(anchors[0]?.download).toBe(`ligand-neighborhood-5_${result.id}_audit.csv`);
      const csv = await blobs[0]!.text();
      expect(csv.startsWith(`# format: ${AUDIT_EXPORT_FORMAT}`)).toBe(true);
      expect(csv).toContain('# identity_source: recorded');
      expect(csv).toContain('# engine: pocket-contact');
      expect(csv).toContain('reference_atom_key');
      expect(csv).toContain('environment_atom_key');
      expect(csv).toContain('# selection.reference.expression: resn LIG');
      // The current-table CSV stays exactly what it was.
      session.exportResultCsv(result.id);
      expect((await blobs[1]!.text()).split('\r\n')[0]).toBe('Residue,Chain,Min distance (Å),Atoms,Object');

      // A zero-hit result still exports: header only, manifest intact.
      const far = [
        line(1, 'HETATM', 'C1', 'LIG', 'L', 1, 0, 'C'),
        line(2, 'ATOM  ', 'CA', 'ALA', 'A', 1, 40, 'C'),
      ].join('\n');
      const empty = new StudioSession();
      await empty.openPdbText(far, 'lig');
      expect((await empty.executeCommand('pocket resn LIG, 5')).status).toBe('ok');
      const emptyResult = empty.getView().results[0]!;
      empty.exportResultAudit(emptyResult.id);
      const emptyCsv = await blobs[2]!.text();
      expect(emptyCsv).toContain('# identity_source: no_rows');
      expect(emptyCsv).toContain('# row_count: 0');
    } finally {
      if (originalDocument === undefined) delete g.document;
      else g.document = originalDocument;
      g.URL.createObjectURL = originalCreate;
      g.URL.revokeObjectURL = originalRevoke;
    }
  });
});
