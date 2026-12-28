import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tmolHandler } from '@/commands/handlers/tmol';
import type { CommandContext, CommandRunResult } from '@/commands/context';
import { parsePdbStructureFallback } from '@/domain/pdb';
import {
  createDomainObject,
  emptyDomain,
  type DomainObject,
  type DomainState,
} from '@/domain/state';
import {
  parseCapabilities,
  parseJobStatus,
  TmolClient,
  TmolHttpError,
  TmolJobError,
  setTmolFetch,
  type TmolFetch,
  type TmolResponseLike,
} from '@/tmol/client';
import { HETEROGENEOUS_SCORE_CAVEAT, REU_CAVEAT } from '@/tmol/analysis';
import { resetTmolStore, useTmolStore } from '@/tmol/store';
import { sha256Hex } from '@/tmol/sha256';
import type { TmolTask } from '@/tmol/types';

const ZN_CIF = readFileSync(
  resolve(process.cwd(), 'services/tmol/fixtures/components/1ca2_zn_context.cif'),
  'utf8',
);
const MK1_CIF = readFileSync(
  resolve(process.cwd(), 'services/tmol/fixtures/components/1hsg_chainA_mk1.cif'),
  'utf8',
);

const SEVEN_CLASSES = [
  'protein',
  'water',
  'ion',
  'ligand',
  'cofactor',
  'modified residue',
  'nucleic acid',
];

const BACKEND_MK1_REASON =
  'Remove non-protein components before computing: ligand component MK1 (B:902) is unsupported: ' +
  'default pose construction silently drops organic ligands and returns a protein-only score, ' +
  'while prepare_ligands=True fails with missing beta2016 Elec charge atom parameters (no ligand charge model).';
const BACKEND_DNA_REPACK_REASON =
  'Operation tmol.repack is not supported on structures with nucleic acid components ' +
  '(DNA packer/editing semantics are unverified); use tmol.score or tmol.gradients with hetero components.';

function json(body: unknown, status = 200): TmolResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

function baseCapsPayload() {
  return {
    protocol: 'molstudio.compute/1',
    version: '1.1.0',
    operations: ['tmol.score', 'tmol.gradients', 'tmol.repack'],
    tmol_device: 'cpu',
    ready: true,
    formats: ['pdb', 'cif'],
    max_residues: 1024,
    max_atoms: 10000,
    max_batch: 16,
  };
}

function componentSupportPayload() {
  const out: Record<string, unknown> = {};
  for (const key of SEVEN_CLASSES) {
    out[key] = {
      status: key === 'protein' ? 'supported' : key === 'ion' || key === 'nucleic acid' ? 'partial' : 'rejected',
      supported_operations: key === 'protein' ? ['tmol.score'] : key === 'ion' || key === 'nucleic acid' ? ['tmol.score', 'tmol.gradients'] : [],
      batch_supported: key === 'protein' || key === 'ion' || key === 'nucleic acid',
      scope: `${key} scope`,
      reason: `${key} reason`,
      energy_terms: `${key} terms`,
    };
  }
  return out;
}

function task(overrides: Partial<TmolTask> = {}): TmolTask {
  return {
    operation: 'tmol.score',
    seed: 1,
    structure: ZN_CIF,
    input_format: 'cif',
    output_format: 'cif',
    ...overrides,
  };
}

describe('TMol heterogeneous capabilities and result parsing', () => {
  it('omits componentSupport when backend does not advertise component_support', () => {
    const caps = parseCapabilities(baseCapsPayload());
    expect('componentSupport' in caps).toBe(false);
  });

  it('parses all 7 component_support entries with camelCase fields', () => {
    const caps = parseCapabilities({
      ...baseCapsPayload(),
      component_support: componentSupportPayload(),
    });
    expect(caps.componentSupport && Object.keys(caps.componentSupport).sort()).toEqual(
      [...SEVEN_CLASSES].sort(),
    );
    expect(caps.componentSupport?.ion).toEqual({
      status: 'partial',
      supportedOperations: ['tmol.score', 'tmol.gradients'],
      batchSupported: true,
      scope: 'ion scope',
      reason: 'ion reason',
      energyTerms: 'ion terms',
    });
    expect(caps.componentSupport?.water?.status).toBe('rejected');
  });

  it('client.capabilities() reads component_support from backend fetch', async () => {
    const fetchImpl: TmolFetch = async () =>
      json({ ...baseCapsPayload(), component_support: componentSupportPayload() });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const caps = await client.capabilities();
    expect(Object.keys(caps.componentSupport ?? {})).toHaveLength(7);
  });

  it('parses scoreScope, energyCoverage, scoreCaveat and residue metadata from job result', () => {
    const status = parseJobStatus('job-9', {
      state: 'succeeded',
      result: {
        operation: 'tmol.score',
        total_score: 94.6976,
        terms: [],
        residues: [
          {
            chain: 'A', resi: '262', resn: 'ZN', score: -3.1, block: 17,
            chem_comp_id: 'ZN', component_kind: 'ion',
          },
        ],
        pairs: [],
        artifacts: [],
        score_scope: 'heterogeneous-mapped-pose-potential-energy',
        energy_coverage: {
          component_kinds: ['ion', 'protein'],
          instance_counts: { ZN: 1, ALA: 17 },
          nonzero_terms: ['metal_coordination', 'fa_elec'],
          na_torsion: 0,
          na_torsion_well: 0,
          metal_coordination: -7.6389,
          solvent_included: false,
          note: 'beta2016 potential energy over mapped pose components',
        },
        score_caveat: HETEROGENEOUS_SCORE_CAVEAT,
      },
    });
    const result = status.result;
    expect(result?.scoreScope).toBe('heterogeneous-mapped-pose-potential-energy');
    expect(result?.energyCoverage?.naTorsion).toBe(0);
    expect(result?.energyCoverage?.metalCoordination).toBeCloseTo(-7.6389, 4);
    expect(result?.energyCoverage?.instanceCounts).toEqual({ ZN: 1, ALA: 17 });
    expect(result?.energyCoverage?.solventIncluded).toBe(false);
    expect(result?.scoreCaveat).toBe(HETEROGENEOUS_SCORE_CAVEAT);
    expect(result?.residues[0]?.chemCompId).toBe('ZN');
    expect(result?.residues[0]?.componentKind).toBe('ion');
  });

  it('pure-protein result omits heterogeneous optional fields', () => {
    const status = parseJobStatus('job-p', {
      state: 'succeeded',
      result: {
        operation: 'tmol.score',
        total_score: -12.5,
        terms: [],
        residues: [{ chain: 'A', resi: '1', resn: 'ALA', score: -1, block: 0 }],
        pairs: [],
        artifacts: [],
      },
    });
    const result = status.result;
    expect(result).not.toBeNull();
    expect('scoreScope' in (result as object)).toBe(false);
    expect('energyCoverage' in (result as object)).toBe(false);
    expect('scoreCaveat' in (result as object)).toBe(false);
    expect('componentKind' in (result?.residues[0] as object)).toBe(false);
  });
});

describe('TMol typed backend error propagation', () => {
  afterEach(() => {
    setTmolFetch(null);
  });

  it('submit() throws TmolHttpError(422) with exact string detail reason', async () => {
    const fetchImpl: TmolFetch = async (url) => {
      if (url.endsWith('/v1/jobs')) return json({ detail: BACKEND_MK1_REASON }, 422);
      throw new Error(`unexpected ${url}`);
    };
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const err = await client.submit(task()).then(
      () => {
        throw new Error('expected submit to reject');
      },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TmolHttpError);
    expect((err as TmolHttpError).status).toBe(422);
    expect((err as Error).message).toBe(BACKEND_MK1_REASON);
  });

  it('submit() formats array-shaped validation detail cleanly', async () => {
    const fetchImpl: TmolFetch = async () =>
      json({ detail: [{ loc: ['body', 'structure'], msg: 'Field required', type: 'missing' }] }, 422);
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await expect(client.submit(task())).rejects.toThrow(/Field required/);
  });

  it('status() surfaces non-fatal worker Rejected error verbatim and execute wraps TmolJobError', async () => {
    const fetchImpl: TmolFetch = async (url, init) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/v1/inspect') && method === 'POST') {
        return json({ ok: true, atom_count: 100, residue_count: 18, chains: ['A'], identity: 'auth' });
      }
      if (url.endsWith('/v1/jobs') && method === 'POST') return json({ job_id: 'job-1' });
      if (url.includes('/v1/jobs/job-1')) {
        return json({ job_id: 'job-1', state: 'failed', error: BACKEND_MK1_REASON });
      }
      throw new Error(`unexpected ${method} ${url}`);
    };
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const status = await client.status('job-1', 0);
    expect(status.state).toBe('failed');
    expect(status.error).toBe(BACKEND_MK1_REASON);
    await expect(client.execute(task())).rejects.toMatchObject({
      name: 'TmolJobError',
      message: BACKEND_MK1_REASON,
      state: 'failed',
    });
  });

  it('inspect() returns ok:false blockers with backend reason', async () => {
    const fetchImpl: TmolFetch = async () =>
      json({ ok: false, blockers: [BACKEND_MK1_REASON] });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const report = await client.inspect(MK1_CIF, 'cif');
    expect(report.ok).toBe(false);
    expect(report.blockers).toEqual([BACKEND_MK1_REASON]);
  });
});

describe('AC5 energy scope caveats', () => {
  it('REU_CAVEAT and HETEROGENEOUS_SCORE_CAVEAT keep not-a-binding-affinity wording and scope note', () => {
    expect(REU_CAVEAT).toContain('not a binding affinity');
    expect(HETEROGENEOUS_SCORE_CAVEAT).toContain('not a binding affinity');
    expect(HETEROGENEOUS_SCORE_CAVEAT).toContain('does not estimate complex association thermodynamics');
  });

  it('user-facing TMol client/docs sources carry zero forbidden phrases', () => {
    const forbidden = [
      'binding free ' + 'energy',
      'binding ' + 'energy',
      '\u0394g_' + 'bind',
      '\u0394g ' + 'bind',
    ];
    const files = [
      'src/tmol/types.ts',
      'src/tmol/client.ts',
      'src/tmol/analysis.ts',
      'src/commands/handlers/tmol.ts',
      'docs/tmol-component-support.md',
      'docs/tmol.md',
    ];
    for (const rel of files) {
      const lowered = readFileSync(resolve(process.cwd(), rel), 'utf8').toLowerCase();
      for (const phrase of forbidden) {
        expect(lowered.includes(phrase), `${rel} must not contain ${phrase}`).toBe(false);
      }
    }
  });
});

function makeMmcifObject(text: string, id = 'zn-obj', name = '1ca2_zn'): DomainObject {
  // Atom table is used only for result row member selection in this unit test;
  // sourceText and format are the real mmCIF payload sent to the backend.
  const parsed = parsePdbStructureFallback(
    'ATOM      1  N   ALA A   1      11.104   6.134  -6.504  1.00  0.00           N\nEND\n',
    id,
  );
  return createDomainObject({
    id,
    name,
    format: 'mmcif',
    sourceText: text,
    revision: 1,
    info: {
      table: parsed.table,
      warnings: [],
      title: name,
      hasLigand: false,
      hasPlddt: false,
    },
  }).object;
}

function makeCtx(state: DomainState) {
  const ctx: CommandContext = {
    state,
    source: 'cli',
    markChanged: () => {},
    isChanged: () => false,
    isStale: () => false,
    resolveSelection: () => new Map(),
    selectionText: () => '',
    parseStructure: async () => {
      throw new Error('not used in read-only score test');
    },
    focusAtoms: async () => {},
    resetCamera: async () => {},
    capturePng: async () => {},
    openFilePicker: () => {},
    setActiveResult: () => {},
    setDrawer: () => {},
    notify: () => {},
    hasViewer: () => false,
    computeInteractions: async () => null,
    getCameraSnapshot: () => null,
    setCameraSnapshot: () => {},
    undo: () => false,
    redo: () => false,
  };
  return ctx;
}

async function runOk(ctx: CommandContext, args: string[]): Promise<CommandRunResult> {
  const result = await tmolHandler(ctx, args, args.join(' '));
  if (!result) throw new Error('Expected tmol command to return a result');
  return result;
}

interface FakeBackendConfig {
  inspect?: unknown;
  submitStatus?: number;
  submitBody?: unknown;
  jobState?: string;
  result?: unknown;
  error?: string;
}

function fakeBackend(cfg: FakeBackendConfig = {}) {
  const calls: { url: string; method: string; body: Record<string, unknown> | null }[] = [];
  let submitted: { structure?: string } | null = null;
  const fetchImpl: TmolFetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ url, method, body });
    if (url.endsWith('/v1/inspect')) {
      return json(cfg.inspect ?? { ok: true, atom_count: 10, residue_count: 18, chains: ['A'], identity: 'auth' });
    }
    if (url.endsWith('/v1/jobs')) {
      if (cfg.submitStatus && cfg.submitStatus >= 400) {
        return json(cfg.submitBody ?? { detail: BACKEND_MK1_REASON }, cfg.submitStatus);
      }
      submitted = body as { structure?: string } | null;
      return json({ job_id: 'job-1' });
    }
    if (url.endsWith('/cancel')) return json({ ok: true });
    if (url.includes('/v1/jobs/job-1')) {
      const result = cfg.result
        ? { input_sha256: await sha256Hex(submitted?.structure ?? ''), ...(cfg.result as object) }
        : undefined;
      return json({
        job_id: 'job-1',
        state: cfg.jobState ?? 'succeeded',
        ...(result ? { result } : {}),
        ...(cfg.error ? { error: cfg.error } : {}),
      });
    }
    if (url.endsWith('/v1/capabilities')) {
      return json({ ...baseCapsPayload(), component_support: componentSupportPayload() });
    }
    throw new Error(`unexpected request ${method} ${url}`);
  };
  return { fetchImpl, calls, get submitted() { return submitted; } };
}

describe('tmol command handler on heterogeneous mmCIF objects', () => {
  beforeEach(() => {
    resetTmolStore();
  });

  afterEach(() => {
    setTmolFetch(null);
    resetTmolStore();
  });

  it('sends verbatim mmCIF sourceText (HETATM preserved) and surfaces hetero score scope warnings', async () => {
    const heteroResult = {
      operation: 'tmol.score',
      total_score: 94.6976,
      score_function: 'beta2016',
      terms: [{ name: 'metal_coordination', value: -7.6389, weight: 1 }],
      residues: [{ chain: 'A', resi: '262', resn: 'ZN', score: -7.6, chem_comp_id: 'ZN', component_kind: 'ion' }],
      pairs: [],
      artifacts: [],
      score_scope: 'heterogeneous-mapped-pose-potential-energy',
      score_caveat: HETEROGENEOUS_SCORE_CAVEAT,
      energy_coverage: {
        component_kinds: ['ion', 'protein'],
        instance_counts: { ZN: 1 },
        nonzero_terms: ['metal_coordination'],
        metal_coordination: -7.6389,
        solvent_included: false,
        note: 'solvent waters excluded; potential energy in REU',
      },
    };
    const backend = fakeBackend({ result: heteroResult });
    setTmolFetch(backend.fetchImpl);
    useTmolStore.getState().setBackendUrl('http://tmol.test');

    const obj = makeMmcifObject(ZN_CIF);
    const state = emptyDomain();
    state.objects.push(obj);
    const ctx = makeCtx(state);

    const outcome: CommandRunResult = await runOk(ctx, ['score', 'zn-obj']);
    expect(outcome.status).toBe('ok');
    expect(ZN_CIF).toContain('HETATM');
    const posted = backend.calls.find((c) => c.method === 'POST' && c.url.endsWith('/v1/jobs'));
    expect(posted?.body?.structure).toBe(ZN_CIF);
    expect(posted?.body?.input_format).toBe('cif');
    expect(posted?.body?.output_format).toBe('cif');
    expect(posted?.body?.operation).toBe('tmol.score');

    expect(outcome.warnings).toContain(HETEROGENEOUS_SCORE_CAVEAT);
    expect(outcome.warnings?.some((w: string) => w.includes('does not estimate complex association thermodynamics'))).toBe(true);
    const residueTable = state.results.find((r) => r.title.includes('residues'));
    expect(residueTable?.warnings).toContain(HETEROGENEOUS_SCORE_CAVEAT);
  });

  it('pure-protein score result without scoreScope does not gain hetero caveat warning', async () => {
    const pureResult = {
      operation: 'tmol.score',
      total_score: -12.5,
      score_function: 'beta2016',
      terms: [],
      residues: [{ chain: 'A', resi: '1', resn: 'ALA', score: -1 }],
      pairs: [],
      artifacts: [],
    };
    const backend = fakeBackend({ result: pureResult });
    setTmolFetch(backend.fetchImpl);
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    const pdbText =
      'ATOM      1  N   ALA A   1      11.104   6.134  -6.504  1.00  0.00           N\n' +
      'ATOM      2  CA  ALA A   1      11.639   6.071  -5.147  1.00  0.00           C\nEND\n';
    const parsed = parsePdbStructureFallback(pdbText, 'p-obj');
    const obj = createDomainObject({
      id: 'p-obj', name: 'prot', format: 'pdb', sourceText: pdbText, revision: 1,
      info: { table: parsed.table, warnings: [], title: 'prot', hasLigand: false, hasPlddt: false },
    }).object;
    const state = emptyDomain();
    state.objects.push(obj);
    const outcome = await runOk(makeCtx(state), ['score', 'p-obj']);
    expect(outcome.warnings ?? []).not.toContain(HETEROGENEOUS_SCORE_CAVEAT);
  });

  it('preflight blockers from backend surface MK1 reason and never submit a job', async () => {
    const backend = fakeBackend({ inspect: { ok: false, blockers: [BACKEND_MK1_REASON] } });
    setTmolFetch(backend.fetchImpl);
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    const obj = makeMmcifObject(MK1_CIF, 'mk1-obj', '1hsg_mk1');
    const state = emptyDomain();
    state.objects.push(obj);
    await expect(tmolHandler(makeCtx(state), ['score', 'mk1-obj'], 'tmol score mk1-obj')).rejects.toThrow(/MK1/);
    expect(backend.calls.some((c) => c.method === 'POST' && c.url.endsWith('/v1/jobs'))).toBe(false);
  });

  it('HTTP 422 on submit and failed job Rejected both surface exact backend reasons', async () => {
    const b422 = fakeBackend({ submitStatus: 422, submitBody: { detail: BACKEND_DNA_REPACK_REASON } });
    setTmolFetch(b422.fetchImpl);
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    const obj = makeMmcifObject(ZN_CIF);
    const s1 = emptyDomain();
    s1.objects.push(obj);
    await expect(tmolHandler(makeCtx(s1), ['score', 'zn-obj'], 'tmol score zn-obj')).rejects.toThrow(
      new RegExp('tmol.repack is not supported'),
    );

    const bFail = fakeBackend({ jobState: 'failed', error: BACKEND_MK1_REASON });
    setTmolFetch(bFail.fetchImpl);
    const s2 = emptyDomain();
    s2.objects.push(obj);
    await expect(tmolHandler(makeCtx(s2), ['score', 'zn-obj'], 'tmol score zn-obj')).rejects.toThrow(
      /MK1.*Elec charge/,
    );
  });
});
