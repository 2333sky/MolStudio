import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scoreInBackground } from '@/tmol/background';
import { setTmolFetch, type TmolFetch, type TmolResponseLike } from '@/tmol/client';
import { registerTmolJobCancel } from '@/tmol/jobs';
import { resetTmolStore, useTmolStore } from '@/tmol/store';
import { TMOL_PROTOCOL, type TmolCapabilities } from '@/tmol/types';
import { cloneDomain, emptyDomain, type DomainObject, type DomainState } from '@/domain/state';
import { session } from '@/stores/studioStore';

vi.mock('@/app/extensionHost', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/extensionHost')>()),
  tmolEnabled: true,
}));

const CRN_CIF = readFileSync(resolve(process.cwd(), 'services/tmol/fixtures/1crn.cif'), 'utf8');
const LABEL_ONLY_CIF = readFileSync(
  resolve(process.cwd(), 'services/tmol/fixtures/label_only.cif'),
  'utf8',
);
const FRAG_PDB = readFileSync(resolve(process.cwd(), 'services/tmol/fixtures/frag.pdb'), 'utf8');
const HSG_CIF = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.cif'), 'utf8');

const CAPABILITIES: TmolCapabilities = {
  protocol: TMOL_PROTOCOL,
  version: '1.1.0',
  operations: ['tmol.score'],
  platform: 'darwin',
  tmol_device: 'cpu',
  ready: true,
  formats: ['pdb', 'cif'],
  maxResidues: 1024,
  maxAtoms: 10_000,
  maxBatch: 16,
};

interface ProviderRef {
  chain: string;
  resi: string;
  resn: string;
  ins_code: string;
  auth_chain: string | null;
  auth_seq: number | null;
  label_chain: string | null;
  label_seq: number | null;
}

const STANDARD_RESN = new Set([
  'ALA', 'ARG', 'ASN', 'ASP', 'CYS', 'GLN', 'GLU', 'GLY', 'HIS', 'ILE',
  'LEU', 'LYS', 'MET', 'PHE', 'PRO', 'SER', 'THR', 'TRP', 'TYR', 'VAL',
]);

/**
 * Mirrors `services/tmol/engine.py` `_parse_cif` + `inspect` for ATOM-site rows:
 * author numbering is used only when every atom carries both author chain and
 * sequence; otherwise the whole structure falls back to label numbering.
 */
function providerInspect(structure: string, inputFormat: string) {
  if (inputFormat === 'pdb') {
    const refs: ProviderRef[] = [];
    const seen = new Map<string, ProviderRef>();
    for (const line of structure.split('\n')) {
      const group = line.slice(0, 6).trim();
      if (!group) continue;
      if (group === 'HETATM') {
        return { ok: false, blockers: ['Remove non-protein components before computing'] };
      }
      if (group !== 'ATOM') continue;
      const chain = line.slice(21, 22).trim();
      const seq = Number(line.slice(22, 26).trim());
      const ins = line.slice(26, 27).trim();
      const insCode = ins && ins !== '.' && ins !== '?' ? ins : '';
      const resn = line.slice(17, 20).trim();
      const key = `${chain}|${seq}${insCode}`;
      if (!seen.has(key)) {
        const ref: ProviderRef = {
          chain,
          resi: `${seq}${insCode}`,
          resn,
          ins_code: insCode,
          auth_chain: chain,
          auth_seq: seq,
          label_chain: null,
          label_seq: null,
        };
        seen.set(key, ref);
        refs.push(ref);
      }
    }
    return {
      ok: true,
      atom_count: structure.split('\n').filter((l) => l.startsWith('ATOM')).length,
      residue_count: refs.length,
      chains: [...new Set(refs.map((r) => r.chain))].sort(),
      identity: 'auth',
      refs,
    };
  }

  const lines = structure.split('\n');
  const colNames: string[] = [];
  const rows: string[][] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== 'loop_') continue;
    const cols: string[] = [];
    let j = i + 1;
    while (j < lines.length && lines[j].trim().startsWith('_atom_site.')) {
      cols.push(lines[j].trim().slice('_atom_site.'.length).toLowerCase());
      j++;
    }
    if (cols.length === 0) continue;
    if (colNames.length === 0) {
      colNames.push(...cols);
      while (j < lines.length && lines[j].trim() && lines[j].trim() !== '#') {
        rows.push(lines[j].trim().split(/\s+/));
        j++;
      }
      break;
    }
  }
  const col = (name: string) => colNames.indexOf(name.toLowerCase());
  const val = (row: string[], ...names: string[]) => {
    for (const name of names) {
      const idx = col(name);
      if (idx < 0) continue;
      const raw = row[idx]?.trim();
      if (raw && raw !== '.' && raw !== '?') return raw;
    }
    return null;
  };
  const records: { resn: string; authChain: string | null; authSeq: string | null; labelChain: string | null; labelSeq: string | null; ins: string }[] = [];
  for (const row of rows) {
    if (val(row, 'group_PDB') !== 'ATOM') {
      return { ok: false, blockers: ['Remove non-protein components before computing'] };
    }
    const resn = val(row, 'auth_comp_id', 'label_comp_id') ?? '';
    if (!STANDARD_RESN.has(resn)) {
      return { ok: false, blockers: ['Only standard amino acids are supported'] };
    }
    records.push({
      resn,
      authChain: val(row, 'auth_asym_id'),
      authSeq: val(row, 'auth_seq_id'),
      labelChain: val(row, 'label_asym_id'),
      labelSeq: val(row, 'label_seq_id'),
      ins: val(row, 'pdbx_PDB_ins_code') ?? '',
    });
  }
  const author = records.every((r) => r.authChain && r.authSeq);
  const authority = author ? 'auth' : 'label';
  const refs: ProviderRef[] = [];
  const indexByKey = new Map<string, number>();
  for (const r of records) {
    const authSeq = r.authSeq !== null ? Number(r.authSeq) : null;
    const labelSeq = r.labelSeq !== null ? Number(r.labelSeq) : null;
    const chain = (authority === 'auth' ? r.authChain : r.labelChain) ?? '';
    const seq = (authority === 'auth' ? authSeq : labelSeq) ?? 0;
    const resi = `${seq}${r.ins}`;
    const key = `${chain}|${resi}`;
    if (!indexByKey.has(key)) {
      indexByKey.set(key, refs.length);
      refs.push({
        chain,
        resi,
        resn: r.resn,
        ins_code: r.ins,
        auth_chain: r.authChain,
        auth_seq: authSeq,
        label_chain: r.labelChain,
        label_seq: labelSeq,
      });
    }
  }
  return {
    ok: true,
    atom_count: records.length,
    residue_count: refs.length,
    chains: [...new Set(refs.map((r) => r.chain))].sort(),
    identity: authority,
    refs,
  };
}

interface FakeBackendOptions {
  /** Extra provider residue scores; defaults to refs derived by providerInspect. */
  scoreRefs?: (input: { structure: string; input_format: string }) => Array<Record<string, unknown>>;
  onPoll?: (pollCount: number) => void;
}

function json(body: unknown, status = 200): TmolResponseLike {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

function sha256HexNode(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeFakeBackend(options: FakeBackendOptions = {}) {
  const calls: { url: string; method: string; body: Record<string, unknown> | null }[] = [];
  const jobs = new Map<string, { body: Record<string, unknown>; sha256: string }>();
  let pollCount = 0;

  const fetchImpl: TmolFetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ url, method, body });

    if (method === 'GET' && url.includes('/v1/capabilities')) {
      return json({
        protocol: TMOL_PROTOCOL,
        version: '1.1.0',
        operations: ['tmol.score'],
        platform: 'darwin',
        tmol_device: 'cpu',
        ready: true,
        formats: ['pdb', 'cif'],
        max_residues: 1024,
        max_atoms: 10000,
        max_batch: 16,
      });
    }
    if (method === 'POST' && url.endsWith('/v1/inspect')) {
      const report = providerInspect(
        String(body?.structure ?? ''),
        String(body?.input_format ?? 'pdb'),
      );
      const { refs: _refs, ...payload } = report as Record<string, unknown> & { refs?: ProviderRef[] };
      return json(payload);
    }
    if (method === 'POST' && url.endsWith('/v1/jobs')) {
      // server.py uses Literal["pdb", "cif"] — anything else is a 422.
      const fmt = body?.input_format;
      const outFmt = body?.output_format;
      if ((fmt !== 'pdb' && fmt !== 'cif') || (outFmt !== 'pdb' && outFmt !== 'cif')) {
        return json({ detail: `Unsupported format: ${String(fmt)} / ${String(outFmt)}` }, 422);
      }
      const jobId = '0123456789abcdef0123456789abcdef';
      jobs.set(jobId, {
        body: body ?? {},
        sha256: sha256HexNode(String(body?.structure ?? '')),
      });
      return json({ job_id: jobId }, 202);
    }
    if (method === 'POST' && url.endsWith('/cancel')) {
      return json({ ok: true });
    }
    const statusMatch = /\/v1\/jobs\/([^/?]+)(?:\?.*)?$/.exec(url);
    if (method === 'GET' && statusMatch) {
      const job = jobs.get(statusMatch[1]);
      if (!job) return json({ detail: 'not found' }, 404);
      pollCount += 1;
      options.onPoll?.(pollCount);
      const structure = String(job.body.structure);
      const inputFormat = String(job.body.input_format);
      const refs = options.scoreRefs
        ? options.scoreRefs({ structure, input_format: inputFormat })
        : (providerInspect(structure, inputFormat) as { refs?: ProviderRef[] }).refs ?? [];
      const scored = refs.map((ref, i) => ({ ...ref, score: i % 2 === 0 ? -1.5 : 2.25 }));
      return json({
        job_id: statusMatch[1],
        state: 'succeeded',
        result: {
          operation: 'tmol.score',
          input_sha256: job.sha256,
          input_format: inputFormat,
          seed: job.body.seed ?? 1,
          total_score: 31.165,
          score_function: 'beta2016',
          terms: [{ name: 'fa_atr', value: -30.2, weight: 1 }],
          residues: scored,
          pairs: [],
          artifacts: [],
        },
      });
    }
    throw new Error(`unexpected request ${method} ${url}`);
  };

  return {
    fetchImpl,
    calls,
    submissions: () =>
      calls.filter((c) => c.method === 'POST' && c.url.endsWith('/v1/jobs')).map((c) => c.body!),
    inspectCalls: () =>
      calls.filter((c) => c.method === 'POST' && c.url.endsWith('/v1/inspect')).map((c) => c.body!),
  };
}

/** Multi-chain CIF with label_seq != auth_seq, insertion codes, and partial auth numbering. */
function multiInsPartialCif(): string {
  const cols = [
    'group_PDB', 'type_symbol', 'label_atom_id', 'label_comp_id', 'label_asym_id', 'label_entity_id',
    'label_seq_id', 'pdbx_PDB_ins_code', 'Cartn_x', 'Cartn_y', 'Cartn_z', 'auth_seq_id',
    'auth_asym_id', 'auth_atom_id', 'pdbx_PDB_model_num',
  ];
  const residues: [string, string, string, string, string, string][] = [
    ['L1', '1', 'A', '10', 'HA', 'ALA'],
    ['L1', '2', '.', '20', 'HA', 'GLY'],
    ['L2', '1', '.', '101', 'HB', 'SER'],
    // Partial author sequence: the provider scores the whole structure on label ids.
    ['L2', '2', 'B', '?', 'HB', 'VAL'],
  ];
  return makeCifLines(cols, residues);
}

/** Full author numbering with insertion codes and label_seq != auth_seq. */
function multiChainFullAuthCif(): string {
  const cols = [
    'group_PDB', 'type_symbol', 'label_atom_id', 'label_comp_id', 'label_asym_id', 'label_entity_id',
    'label_seq_id', 'pdbx_PDB_ins_code', 'Cartn_x', 'Cartn_y', 'Cartn_z', 'auth_seq_id',
    'auth_asym_id', 'auth_atom_id', 'pdbx_PDB_model_num',
  ];
  const residues: [string, string, string, string, string, string][] = [
    ['L1', '1', '.', '10', 'HA', 'ALA'],
    ['L1', '2', 'A', '10', 'HA', 'GLY'],
    ['L2', '1', '.', '101', 'HB', 'SER'],
    ['L2', '2', '.', '102', 'HB', 'VAL'],
  ];
  return makeCifLines(cols, residues);
}

function makeCifLines(
  cols: string[],
  residues: [string, string, string, string, string, string][],
): string {
  const coords: Record<string, [number, number, number]> = {
    N: [0, 0, 0],
    CA: [1.458, 0, 0],
    C: [2.009, 1.42, 0],
    O: [1.38, 2.44, 0],
  };
  const elems: Record<string, string> = { N: 'N', CA: 'C', C: 'C', O: 'O' };
  const lines = ['data_multi_ins', '#', 'loop_', ...cols.map((c) => `_atom_site.${c}`)];
  residues.forEach(([la, ls, ins, aseq, ach, resn], i) => {
    const ang = i * 1.745;
    const cx = 5 * Math.cos(ang);
    const cy = 5 * Math.sin(ang);
    const cz = i * 1.5;
    for (const [atom, [dx, dy, dz]] of Object.entries(coords)) {
      const rx = dx * Math.cos(ang) - dy * Math.sin(ang);
      const ry = dx * Math.sin(ang) + dy * Math.cos(ang);
      const row = [
        'ATOM', elems[atom], atom, resn, la, '1', ls, ins,
        (cx + rx).toFixed(3), (cy + ry).toFixed(3), (cz + dz).toFixed(3),
        aseq, ach, atom, '1',
      ];
      lines.push(row.join(' '));
    }
  });
  lines.push('#', '');
  return lines.join('\n');
}

function sessionDomain(): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

function commitSessionDomain(next: DomainState): void {
  (session as unknown as { commitDomain(next: DomainState): void }).commitDomain(next);
}

async function loadObject(text: string, filename: string): Promise<DomainObject> {
  const outcome = await session.loadFile(new File([text], filename));
  if (outcome.status !== 'ok') throw new Error(`load failed: ${outcome.message}`);
  const found = sessionDomain().objects.find((o) => o.sourceText === text);
  if (!found) throw new Error('loaded object missing from session');
  return found;
}

function atomKeysFor(obj: DomainObject, chain: string, resi: string): string[] {
  return obj.atoms
    .filter((a) => a.chain === chain && a.resi === resi)
    .map((a) => a.key)
    .sort();
}

function residueResultFor() {
  const result = sessionDomain().results.find(
    (r) => r.title === 'TMol score · residues',
  );
  if (!result) throw new Error('residue score result not pushed');
  return result;
}

function memberKeys(members: Map<string, Set<string>>, objectId: string): string[] {
  return [...(members.get(objectId) ?? [])].sort();
}

const NO_MATCH_WARNING =
  'No scored residue matched an atom of this object; run the job on the same structure again.';

beforeEach(() => {
  resetTmolStore();
  commitSessionDomain(emptyDomain());
  useTmolStore.getState().setBackendUrl('http://tmol.test');
  useTmolStore.getState().setCapabilities(CAPABILITIES);
});

afterEach(() => {
  vi.restoreAllMocks();
  setTmolFetch(null);
  registerTmolJobCancel(null);
  resetTmolStore();
  commitSessionDomain(emptyDomain());
});

describe('session.structureSnapshot', () => {
  it('returns byte-identical source text, source format, name and revision for PDB and mmCIF', async () => {
    const pdb = await loadObject(FRAG_PDB, 'frag.pdb');
    const cif = await loadObject(CRN_CIF, '1crn.cif');
    expect(pdb.format).toBe('pdb');
    expect(cif.format).toBe('mmcif');

    expect(session.structureSnapshot(pdb.id)).toEqual({
      text: FRAG_PDB,
      format: 'pdb',
      name: pdb.name,
      revision: pdb.revision,
    });
    expect(session.structureSnapshot(cif.id)).toEqual({
      text: CRN_CIF,
      format: 'mmcif',
      name: cif.name,
      revision: cif.revision,
    });
    // Compatibility wrapper is unchanged.
    expect(session.pdbSnapshot(pdb.id)).toEqual({
      text: FRAG_PDB,
      name: pdb.name,
      revision: pdb.revision,
    });
    expect(() => session.pdbSnapshot(cif.id)).toThrow('Expected an untransformed PDB object');
  });

  it('rejects missing objects, Superpose fits and unknown formats before scoring', async () => {
    const cif = await loadObject(CRN_CIF, '1crn.cif');
    expect(() => session.structureSnapshot('nope')).toThrow("Structure object 'nope' not found");

    const work = cloneDomain(sessionDomain());
    const target = work.objects.find((o) => o.id === cif.id)!;
    target.superpose = {} as DomainObject['superpose'];
    commitSessionDomain(work);
    expect(() => session.structureSnapshot(cif.id)).toThrow(
      `'${cif.name}' carries a Superpose fit. Restore its coordinates before running a TMol job.`,
    );

    target.superpose = undefined;
    target.format = 'unknown';
    commitSessionDomain(work);
    expect(() => session.structureSnapshot(cif.id)).toThrow(
      'Expected an untransformed PDB or mmCIF object',
    );
  });
});

describe('scoreInBackground on PDB and mmCIF (AC1, AC2, AC5)', () => {
  it('AC1: submits PDB with pdb/pdb, completes, attaches digest-checked results and clears job', async () => {
    const obj = await loadObject(FRAG_PDB, 'frag.pdb');
    const backend = makeFakeBackend();
    setTmolFetch(backend.fetchImpl);
    const execSpy = vi.spyOn(session, 'executeCommand');

    const outcome = await scoreInBackground(obj.id);

    expect(outcome.status, outcome.message).toBe('ok');
    expect(backend.submissions()).toHaveLength(1);
    const task = backend.submissions()[0];
    expect(task.operation).toBe('tmol.score');
    expect(task.input_format).toBe('pdb');
    expect(task.output_format).toBe('pdb');
    expect(task.structure).toBe(obj.sourceText);
    expect(backend.inspectCalls()[0]).toMatchObject({ input_format: 'pdb', structure: obj.sourceText });
    expect(execSpy).toHaveBeenCalledWith(`tmol attach 0123456789abcdef0123456789abcdef, ${obj.name}`, 'gui');
    expect(useTmolStore.getState().job).toBeNull();

    const residueResult = residueResultFor();
    expect(residueResult.rows).toHaveLength(12);
    expect(residueResult.warnings ?? []).not.toContain(NO_MATCH_WARNING);
    for (const row of residueResult.rows) {
      const keys = memberKeys(row.members, obj.id);
      expect(keys.length).toBeGreaterThan(0);
      const matching = obj.atoms
        .filter((a) => keys.includes(a.key))
        .every((a) => row.values.residue === `${a.resn} ${a.resi}` && row.values.chain === a.chain);
      expect(matching).toBe(true);
    }
  });

  it('AC2: submits mmCIF as cif/cif (never mmcif) with byte-identical sourceText and completes cleanly', async () => {
    const obj = await loadObject(CRN_CIF, '1crn.cif');
    expect(obj.format).toBe('mmcif');
    const backend = makeFakeBackend();
    setTmolFetch(backend.fetchImpl);

    const outcome = await scoreInBackground(obj.id);

    expect(outcome.status, outcome.message).not.toBe('error');
    expect(outcome.status, outcome.message).toBe('ok');
    const task = backend.submissions()[0];
    expect(task.input_format).toBe('cif');
    expect(task.output_format).toBe('cif');
    expect(task.input_format).not.toBe('mmcif');
    expect(task.output_format).not.toBe('mmcif');
    expect(task.structure).toBe(CRN_CIF);
    expect(backend.inspectCalls()[0]).toMatchObject({ input_format: 'cif', structure: CRN_CIF });
    expect(useTmolStore.getState().job).toBeNull();

    // Digest and input_format guards in `tmol attach` genuinely ran (no mismatch error).
    expect(outcome.message).toContain(`on '${obj.name}'`);
    expect(outcome.warnings ?? []).not.toContain(NO_MATCH_WARNING);
    const residueResult = residueResultFor();
    expect(residueResult.rows).toHaveLength(46);
    expect(residueResult.warnings ?? []).not.toContain(NO_MATCH_WARNING);
    const allMemberKeys = new Set<string>();
    for (const row of residueResult.rows) {
      const keys = memberKeys(row.members, obj.id);
      expect(keys.length).toBeGreaterThan(0);
      for (const k of keys) allMemberKeys.add(k);
    }
    expect([...allMemberKeys].sort()).toEqual(obj.atoms.map((a) => a.key).sort());
  });

  it('AC5: propagates non-protein mmCIF inspect blockers and never submits or attaches', async () => {
    const obj = await loadObject(HSG_CIF, '1hsg.cif');
    expect(obj.format).toBe('mmcif');
    const backend = makeFakeBackend();
    setTmolFetch(backend.fetchImpl);
    const execSpy = vi.spyOn(session, 'executeCommand');

    await expect(scoreInBackground(obj.id)).rejects.toThrow(
      /Remove non-protein components before computing/,
    );

    expect(backend.inspectCalls()).toHaveLength(1);
    expect(backend.inspectCalls()[0]).toMatchObject({ input_format: 'cif', structure: obj.sourceText });
    expect(backend.submissions()).toHaveLength(0);
    expect(
      execSpy.mock.calls.some(([line]) => String(line).startsWith('tmol attach')),
    ).toBe(false);
    expect(useTmolStore.getState().job).toBeNull();
  });
});

describe('mmCIF chain/residue identity through inspect, score and results (AC3)', () => {
  it('case 1: auth-numbered 1crn.cif maps every scored residue row to exact chain/residue atoms', async () => {
    const obj = await loadObject(CRN_CIF, '1crn.cif');
    const backend = makeFakeBackend();
    setTmolFetch(backend.fetchImpl);

    const outcome = await scoreInBackground(obj.id);
    expect(outcome.status, outcome.message).toBe('ok');
    expect(outcome.warnings ?? []).not.toContain(NO_MATCH_WARNING);

    const inspect = providerInspect(CRN_CIF, 'cif') as { identity: string; refs: ProviderRef[] };
    expect(inspect.identity).toBe('auth');
    const rows = residueResultFor().rows;
    expect(rows).toHaveLength(inspect.refs.length);
    inspect.refs.forEach((ref, index) => {
      expect(memberKeys(rows[index].members, obj.id)).toEqual(
        atomKeysFor(obj, ref.chain, ref.resi),
      );
    });
  });

  it('case 2: label-only CIF maps label-numbered residues to exact frontend label-fallback atoms', async () => {
    const obj = await loadObject(LABEL_ONLY_CIF, 'label_only.cif');
    const backend = makeFakeBackend();
    setTmolFetch(backend.fetchImpl);

    const outcome = await scoreInBackground(obj.id);
    expect(outcome.status, outcome.message).toBe('ok');
    expect(outcome.warnings ?? []).not.toContain(NO_MATCH_WARNING);

    const inspect = providerInspect(LABEL_ONLY_CIF, 'cif') as { identity: string; refs: ProviderRef[] };
    expect(inspect.identity).toBe('label');
    expect(inspect.refs.every((r) => r.auth_chain === null && r.auth_seq === null)).toBe(true);
    const rows = residueResultFor().rows;
    expect(rows).toHaveLength(2);
    const allMemberKeys = new Set<string>();
    inspect.refs.forEach((ref, index) => {
      const expected = atomKeysFor(obj, ref.chain, ref.resi);
      expect(expected.length).toBeGreaterThan(0);
      expect(memberKeys(rows[index].members, obj.id)).toEqual(expected);
      for (const key of expected) allMemberKeys.add(key);
    });
    expect([...allMemberKeys].sort()).toEqual(obj.atoms.map((a) => a.key).sort());
  });

  it('case 3: partial-auth CIF scored on label numbering falls back to exact auth atom keys (with insertion codes)', async () => {
    const text = multiInsPartialCif();
    const obj = await loadObject(text, 'multi_ins_partial.cif');
    // Sanity: frontend atoms carry author chain/seq while label chains stay in segi.
    expect(obj.atoms.some((a) => a.chain === 'HA' && a.resi === '10A')).toBe(true);
    expect(obj.atoms.some((a) => a.chain === 'HB' && a.resi === '101')).toBe(true);
    expect(obj.atoms.some((a) => a.chain === 'L1')).toBe(false);

    const backend = makeFakeBackend();
    setTmolFetch(backend.fetchImpl);
    const outcome = await scoreInBackground(obj.id);

    expect(outcome.status, outcome.message).toBe('ok');
    expect(backend.inspectCalls()[0]).toMatchObject({ input_format: 'cif', structure: text });
    const inspect = providerInspect(text, 'cif') as {
      identity: string;
      chains: string[];
      refs: ProviderRef[];
    };
    expect(inspect.identity).toBe('label');
    expect(inspect.chains).toEqual(['L1', 'L2']);
    // First primary lookup uses label chain/resi and misses; auth fallback hits.
    expect(inspect.refs[0]).toMatchObject({
      chain: 'L1', resi: '1A', auth_chain: 'HA', auth_seq: 10, ins_code: 'A',
    });
    expect(inspect.refs[3].auth_seq).toBeNull();

    expect(outcome.warnings ?? []).not.toContain(NO_MATCH_WARNING);
    const rows = residueResultFor().rows;
    expect(rows).toHaveLength(4);
    expect(memberKeys(rows[0].members, obj.id)).toEqual(atomKeysFor(obj, 'HA', '10A'));
    expect(memberKeys(rows[1].members, obj.id)).toEqual(atomKeysFor(obj, 'HA', '20'));
    expect(memberKeys(rows[2].members, obj.id)).toEqual(atomKeysFor(obj, 'HB', '101'));
    // A residue with no provider auth_seq must not mis-match label or auth neighbours.
    expect(memberKeys(rows[3].members, obj.id)).toEqual([]);
    for (const i of [0, 1, 2]) {
      expect(memberKeys(rows[i].members, obj.id).length).toBe(4);
    }
  });

  it('case 3b: full-auth multi-chain CIF with insertion codes and differing label/auth seq maps exactly', async () => {
    const text = multiChainFullAuthCif();
    const obj = await loadObject(text, 'multi_auth.cif');
    const backend = makeFakeBackend();
    setTmolFetch(backend.fetchImpl);

    const outcome = await scoreInBackground(obj.id);
    expect(outcome.status, outcome.message).toBe('ok');
    expect(outcome.warnings ?? []).not.toContain(NO_MATCH_WARNING);

    const inspect = providerInspect(text, 'cif') as { identity: string; refs: ProviderRef[] };
    expect(inspect.identity).toBe('auth');
    const rows = residueResultFor().rows;
    expect(rows).toHaveLength(4);
    expect(memberKeys(rows[0].members, obj.id)).toEqual(atomKeysFor(obj, 'HA', '10'));
    expect(memberKeys(rows[1].members, obj.id)).toEqual(atomKeysFor(obj, 'HA', '10A'));
    expect(memberKeys(rows[2].members, obj.id)).toEqual(atomKeysFor(obj, 'HB', '101'));
    expect(memberKeys(rows[3].members, obj.id)).toEqual(atomKeysFor(obj, 'HB', '102'));
    expect(atomKeysFor(obj, 'HA', '10A')).not.toEqual(atomKeysFor(obj, 'HA', '10'));
  });
});

describe('stale-result and preflight guards during background Score (AC4)', () => {
  it('throws Provider or revision changed and never attaches when structure revision changes mid-job', async () => {
    const obj = await loadObject(CRN_CIF, '1crn.cif');
    const backend = makeFakeBackend({
      onPoll(poll) {
        if (poll !== 1) return;
        const work = cloneDomain(sessionDomain());
        const live = work.objects.find((o) => o.id === obj.id)!;
        live.sourceText = live.sourceText.replace('17.047', '18.123');
        live.revision += 1;
        commitSessionDomain(work);
      },
    });
    setTmolFetch(backend.fetchImpl);
    const execSpy = vi.spyOn(session, 'executeCommand');

    await expect(scoreInBackground(obj.id)).rejects.toThrow(
      'Provider or revision changed. Original job: 0123456789abcdef0123456789abcdef',
    );
    expect(
      execSpy.mock.calls.some(([line]) => String(line).startsWith('tmol attach')),
    ).toBe(false);
    expect(useTmolStore.getState().job).toBeNull();
    expect(sessionDomain().results).toHaveLength(0);
  });

  it('throws Provider or revision changed and never attaches when backendUrl changes mid-job', async () => {
    const obj = await loadObject(CRN_CIF, '1crn.cif');
    const backend = makeFakeBackend({
      onPoll(poll) {
        if (poll === 1) useTmolStore.getState().setBackendUrl('http://other-tmol.test');
      },
    });
    setTmolFetch(backend.fetchImpl);
    const execSpy = vi.spyOn(session, 'executeCommand');

    await expect(scoreInBackground(obj.id)).rejects.toThrow(
      'Provider or revision changed. Original job: 0123456789abcdef0123456789abcdef',
    );
    expect(
      execSpy.mock.calls.some(([line]) => String(line).startsWith('tmol attach')),
    ).toBe(false);
    expect(useTmolStore.getState().job).toBeNull();
    expect(sessionDomain().results).toHaveLength(0);
  });

  it('rejects a Superpose-fitted object before any HTTP request or attach', async () => {
    const obj = await loadObject(CRN_CIF, '1crn.cif');
    const work = cloneDomain(sessionDomain());
    work.objects.find((o) => o.id === obj.id)!.superpose = {} as DomainObject['superpose'];
    commitSessionDomain(work);

    const backend = makeFakeBackend();
    setTmolFetch(backend.fetchImpl);
    const execSpy = vi.spyOn(session, 'executeCommand');

    await expect(scoreInBackground(obj.id)).rejects.toThrow(
      `'${obj.name}' carries a Superpose fit. Restore its coordinates before running a TMol job.`,
    );
    expect(backend.calls).toHaveLength(0);
    expect(execSpy).not.toHaveBeenCalled();
    expect(useTmolStore.getState().job).toBeNull();
  });
});
