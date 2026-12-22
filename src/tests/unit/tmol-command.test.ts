import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tmolCommandSpec, tmolHandler } from '@/commands/handlers/tmol';
import type { CommandContext } from '@/commands/context';
import { parsePdbStructureFallback } from '@/domain/pdb';
import {
  createDomainObject,
  emptyDomain,
  emptyMaskRecord,
  type DomainObject,
  type DomainState,
} from '@/domain/state';
import { setTmolFetch, type TmolFetch, type TmolResponseLike } from '@/tmol/client';
import { scoreColor, TMOL_COLOR_NEUTRAL } from '@/tmol/colors';
import { cancelActiveTmolJob } from '@/tmol/jobs';
import { sha256Hex } from '@/tmol/sha256';
import { resetTmolStore, useTmolStore } from '@/tmol/store';

/**
 * `tmol` command contract, driven end to end against a fake backend: no
 * network, no invented results. The two rules that matter are checked here —
 * a read-only job leaves the input coordinates and the parent revision alone,
 * and an edit only replaces the displayed structure after its artifact passes
 * the SHA-256 check.
 */

const SOURCE = [
  'ATOM      1  N   ALA A   1      11.104   6.134  -6.504  1.00  0.00           N',
  'ATOM      2  CA  ALA A   1      11.639   6.071  -5.147  1.00  0.00           C',
  'ATOM      3  N   ASP A   2      11.352   4.040  -3.839  1.00  0.00           N',
  'ATOM      4  CA  ASP A   2      11.606   2.655  -3.459  1.00  0.00           C',
  'END',
  '',
].join('\n');

const EDITED = [
  'ATOM      1  N   ALA A   1      12.104   7.134  -5.504  1.00  0.00           N',
  'ATOM      2  CA  ALA A   1      12.639   7.071  -4.147  1.00  0.00           C',
  'ATOM      3  N   ASP A   2      12.352   5.040  -2.839  1.00  0.00           N',
  'ATOM      4  CA  ASP A   2      12.606   3.655  -2.459  1.00  0.00           C',
  'END',
  '',
].join('\n');

/** Same residues as EDITED, with A:1 rebuilt as VAL (a point mutation). */
const MUTATED = [
  'ATOM      1  N   VAL A   1      12.104   7.134  -5.504  1.00  0.00           N',
  'ATOM      2  CA  VAL A   1      12.639   7.071  -4.147  1.00  0.00           C',
  'ATOM      3  N   ASP A   2      12.352   5.040  -2.839  1.00  0.00           N',
  'ATOM      4  CA  ASP A   2      12.606   3.655  -2.459  1.00  0.00           C',
  'END',
  '',
].join('\n');

const SCORE_RESULT = {
  total_score: -12.5,
  score_function: 'beta2016',
  terms: [{ name: 'fa_atr', value: -30.2, weight: 1 }],
  residues: [
    { chain: 'A', resi: '1', resn: 'ALA', score: -2 },
    { chain: 'A', resi: '2', resn: 'ASP', score: 4 },
  ],
  pairs: [{ a: { chain: 'A', resi: '1', resn: 'ALA' }, b: { chain: 'A', resi: '2', resn: 'ASP' }, score: -1.5 }],
  artifacts: [],
};

function makeObject(text: string, id = 'obj', name = '1ubq'): DomainObject {
  const parsed = parsePdbStructureFallback(text, id);
  return createDomainObject({
    id,
    name,
    format: 'pdb',
    sourceText: text,
    revision: 1,
    info: {
      table: parsed.table,
      warnings: parsed.warnings,
      title: parsed.title,
      hasLigand: parsed.hasLigand,
      hasPlddt: parsed.hasPlddt,
    },
  }).object;
}

function makeState(): DomainState {
  const state = emptyDomain();
  state.objects.push(makeObject(SOURCE));
  return state;
}

function makeCtx(state: DomainState) {
  let changed = false;
  let stale = false;
  const activeResults: (string | null)[] = [];
  const ctx: CommandContext = {
    state,
    source: 'cli',
    markChanged: () => {
      changed = true;
    },
    isChanged: () => changed,
    isStale: () => stale,
    resolveSelection: () => new Map(),
    selectionText: () => '',
    parseStructure: async (params) => {
      const parsed = parsePdbStructureFallback(params.sourceText, params.objectId);
      return createDomainObject({
        id: params.objectId,
        name: params.name,
        format: params.format === 'unknown' ? 'pdb' : params.format,
        sourceText: params.sourceText,
        sourceHash: params.sourceHash,
        revision: params.revision,
        info: {
          table: parsed.table,
          warnings: parsed.warnings,
          title: parsed.title,
          hasLigand: parsed.hasLigand,
          hasPlddt: parsed.hasPlddt,
        },
      });
    },
    focusAtoms: async () => {},
    resetCamera: async () => {},
    capturePng: async () => {},
    openFilePicker: () => {},
    setActiveResult: (id) => {
      activeResults.push(id);
    },
    setDrawer: () => {},
    notify: () => {},
    hasViewer: () => false,
    computeInteractions: async () => null,
    getCameraSnapshot: () => null,
    setCameraSnapshot: () => {},
    undo: () => false,
    redo: () => false,
  };
  return {
    ctx,
    activeResults,
    get changed() {
      return changed;
    },
    /** Simulates another commit landing while the command was awaiting. */
    setStale(value: boolean) {
      stale = value;
    },
  };
}

function json(body: unknown, status = 200): TmolResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

interface BackendOptions {
  inspect?: unknown;
  result?: unknown;
  state?: string;
  artifactText?: string;
  artifactName?: string;
  /** Digest the job result advertises (defaults to the real one). */
  artifactDigest?: string;
  /** HTTP status the cancel endpoint answers with (defaults to 200). */
  cancelStatus?: number;
}

function makeBackend(options: BackendOptions = {}) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetchImpl: TmolFetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (url.endsWith('/v1/inspect')) {
      return json(options.inspect ?? { ok: true, atom_count: 4, residue_count: 2, chains: ['A'] });
    }
    if (url.endsWith('/v1/jobs')) return json({ job_id: 'job-1' });
    if (url.endsWith('/cancel')) return json({ ok: true }, options.cancelStatus ?? 200);
    if (url.includes('/artifacts/')) {
      return {
        ok: true,
        status: 200,
        text: async () => options.artifactText ?? '',
      };
    }
    if (url.includes('/v1/jobs/job-1')) {
      return json({ job_id: 'job-1', state: options.state ?? 'succeeded', result: options.result });
    }
    if (url.endsWith('/v1/capabilities')) {
      return json({ version: '0.4.2', operations: ['tmol.score'], platform: 'linux', tmol_device: 'cpu' });
    }
    throw new Error(`unexpected request ${method} ${url}`);
  };
  return { fetchImpl, calls };
}

async function useBackend(options: BackendOptions = {}) {
  const backend = makeBackend(options);
  setTmolFetch(backend.fetchImpl);
  useTmolStore.getState().setBackendUrl('http://tmol.test');
  return backend;
}

function run(ctx: CommandContext, args: string[]) {
  return tmolHandler(ctx, args, args.join(', '));
}

beforeEach(() => {
  resetTmolStore();
});

afterEach(() => {
  setTmolFetch(null);
  resetTmolStore();
});

describe('tmol command spec', () => {
  it('is a registered-shape extension spec', () => {
    expect(tmolCommandSpec.name).toBe('tmol');
    expect(tmolCommandSpec.compatibility).toBe('extension');
    expect(tmolCommandSpec.phase).toBe('extension');
    expect(tmolCommandSpec.usage).toContain('tmol <score|repack|minimize|mutate');
  });
});

describe('tmol without a backend', () => {
  it('says so plainly and changes nothing', async () => {
    const state = makeState();
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['score', '1ubq'])).rejects.toThrow(/no backend configured/);
    expect(state.results).toHaveLength(0);
    expect(state.objects[0].sourceText).toBe(SOURCE);
  });

  it('reports the missing backend for every job verb', async () => {
    const state = makeState();
    const { ctx } = makeCtx(state);
    for (const verb of ['repack', 'minimize', 'mutate', 'inspect', 'capabilities']) {
      await expect(run(ctx, [verb, '1ubq'])).rejects.toThrow(/no backend configured/);
    }
  });
});

describe('tmol score', () => {
  it('pushes results and preserves the input coordinates and revision', async () => {
    const backend = await useBackend({ result: SCORE_RESULT });
    const state = makeState();
    const { ctx, activeResults } = makeCtx(state);

    const outcome = await run(ctx, ['score', '1ubq', 'seed=7']);

    expect(outcome?.status).toBe('ok');
    expect(state.objects[0].sourceText).toBe(SOURCE);
    expect(state.objects[0].revision).toBe(1);
    expect(state.results.map((result) => result.title)).toEqual([
      'TMol score',
      'TMol score · residues',
      'TMol score · pairs',
    ]);
    expect(activeResults.at(-1)).toBe(state.results[1].id);

    const residues = state.results[1];
    expect(residues.rows).toHaveLength(2);
    expect(residues.rows[0].values).toEqual({ residue: 'ALA 1', chain: 'A', score: -2 });
    expect([...(residues.rows[0].members.get('obj') ?? [])].sort()).toEqual([
      'A:1:ALA:CA',
      'A:1:ALA:N',
    ]);

    const revisions = useTmolStore.getState().revisions.obj;
    expect(revisions.entries.map((entry) => entry.label)).toEqual(['Input']);
    expect(revisions.index).toBe(0);

    const submitted = backend.calls.find((call) => call.url.endsWith('/v1/jobs'));
    expect(submitted?.body).toMatchObject({ operation: 'tmol.score', seed: 7, output_format: 'pdb' });
  });

  it('stores the scores that the colour verb reads', async () => {
    await useBackend({ result: SCORE_RESULT });
    const state = makeState();
    const { ctx } = makeCtx(state);
    await run(ctx, ['score', '1ubq']);
    const snapshot = useTmolStore.getState().scores.obj;
    expect(snapshot?.revision).toBe(1);
    expect(snapshot?.residues).toHaveLength(2);
  });
});

describe('tmol edits', () => {
  it('refuses a stale score after the object is replaced while polling', async () => {
    const state = makeState();
    const { ctx } = makeCtx(state);
    const backend = await useBackend({ result: SCORE_RESULT });
    setTmolFetch(async (url, init) => {
      if (url.includes('/v1/jobs/job-1')) state.objects[0] = makeObject(EDITED);
      return backend.fetchImpl(url, init);
    });
    await expect(run(ctx, ['score', '1ubq'])).rejects.toThrow(/edited while the job ran/);
    expect(state.objects[0].sourceText).toBe(EDITED);
  });

  async function repack(overrides: BackendOptions = {}) {
    const digest = overrides.artifactDigest ?? (await sha256Hex(EDITED));
    const backend = await useBackend({
      result: {
        ...SCORE_RESULT,
        artifacts: [{ name: overrides.artifactName ?? 'final.pdb', sha256: digest }],
      },
      artifactText: EDITED,
      ...overrides,
    });
    const state = makeState();
    const { ctx } = makeCtx(state);
    return { backend, state, ctx };
  }

  it('replaces the object only after the artifact verifies', async () => {
    const { state, ctx } = await repack();
    const outcome = await run(ctx, ['repack', '1ubq', 'shell=8']);

    expect(outcome?.status).toBe('ok');
    expect(state.objects[0].sourceText).toBe(EDITED);
    expect(state.objects[0].revision).toBe(2);
    const revisions = useTmolStore.getState().revisions.obj;
    expect(revisions.entries.map((entry) => entry.label)).toEqual(['Input', 'Repack']);
    expect(revisions.entries[1].verified).toBe(true);
    expect(revisions.index).toBe(1);
  });

  it('leaves the scene untouched when the artifact digest does not match', async () => {
    const { state, ctx } = await repack({ artifactDigest: 'a'.repeat(64) });
    await expect(run(ctx, ['repack', '1ubq'])).rejects.toThrow(/SHA-256/);
    expect(state.objects[0].sourceText).toBe(SOURCE);
    expect(state.objects[0].revision).toBe(1);
    expect(useTmolStore.getState().revisions.obj.entries).toHaveLength(1);
  });

  it('switches revisions with undo and redo, re-verifying the stored text', async () => {
    const { state, ctx } = await repack();
    await run(ctx, ['repack', '1ubq']);

    const undone = await run(ctx, ['undo', '1ubq']);
    expect(undone?.status).toBe('ok');
    expect(state.objects[0].sourceText).toBe(SOURCE);
    expect(useTmolStore.getState().revisions.obj.index).toBe(0);

    const redone = await run(ctx, ['redo', '1ubq']);
    expect(redone?.status).toBe('ok');
    expect(state.objects[0].sourceText).toBe(EDITED);
    expect(useTmolStore.getState().revisions.obj.index).toBe(1);

    const shown = await run(ctx, ['show', '1ubq', 'revision=1']);
    expect(shown?.status).toBe('ok');
    expect(state.objects[0].sourceText).toBe(SOURCE);
  });

  it('refuses to switch to a revision whose text no longer matches its digest', async () => {
    const { state, ctx } = await repack();
    await run(ctx, ['repack', '1ubq']);
    const history = useTmolStore.getState().revisions.obj;
    history.entries[0].text = 'TAMPERED';

    await expect(run(ctx, ['undo', '1ubq'])).rejects.toThrow(/no longer matches its SHA-256/);
    expect(state.objects[0].sourceText).toBe(EDITED);
  });

  it('refuses to switch revisions when the object no longer shows one', async () => {
    const { state, ctx } = await repack();
    await run(ctx, ['repack', '1ubq']);
    // `h_add` (or any other command) rewrites the source text outside the tool.
    state.objects[0] = makeObject(`${EDITED}REMARK hydrogens added\n`);

    await expect(run(ctx, ['undo', '1ubq'])).rejects.toThrow(/no longer shows a TMol revision/);
    await expect(run(ctx, ['show', '1ubq', 'revision=1'])).rejects.toThrow(
      /no longer shows a TMol revision/,
    );
    expect(state.objects[0].sourceText).toContain('REMARK hydrogens added');
    expect(useTmolStore.getState().revisions.obj.index).toBe(1);
  });

  it('refuses to write back when another commit landed while the job ran', async () => {
    const state = makeState();
    const { ctx, setStale } = makeCtx(state);
    const digest = await sha256Hex(EDITED);
    const backend = await useBackend({
      result: { ...SCORE_RESULT, artifacts: [{ name: 'final.pdb', sha256: digest }] },
      artifactText: EDITED,
    });
    // A concurrent batch commits while the job polls; the transaction's private
    // working copy cannot see it, so only the commit epoch can.
    setTmolFetch(async (url, init) => {
      if (url.includes('/v1/jobs/job-1')) setStale(true);
      return backend.fetchImpl(url, init);
    });

    await expect(run(ctx, ['repack', '1ubq'])).rejects.toThrow(
      /the scene changed while the job ran; nothing was changed/,
    );
    expect(state.objects[0].sourceText).toBe(SOURCE);
    expect(state.objects[0].revision).toBe(1);
    // Fail fast: the artifact was never downloaded and no revision was filed.
    expect(backend.calls.some((call) => call.url.includes('/artifacts/'))).toBe(false);
    expect(useTmolStore.getState().revisions.obj.entries).toHaveLength(1);
    expect(useTmolStore.getState().job).toBeNull();
  });

  it('leaves no job state behind when the writeback fails, so the next action runs', async () => {
    const { ctx } = await repack({ artifactDigest: 'a'.repeat(64) });

    await expect(run(ctx, ['repack', '1ubq'])).rejects.toThrow(/SHA-256/);

    expect(useTmolStore.getState().job).toBeNull();
    expect(cancelActiveTmolJob()).toBe(false);

    const next = await run(ctx, ['score', '1ubq']);
    expect(next?.status).toBe('ok');
    expect(useTmolStore.getState().job).toBeNull();
  });

  it('carries masks, colours, rep colours and labels onto a mutated residue', async () => {
    const digest = await sha256Hex(MUTATED);
    await useBackend({
      result: { ...SCORE_RESULT, artifacts: [{ name: 'final.pdb', sha256: digest }] },
      artifactText: MUTATED,
    });
    const state = makeState();
    const { ctx } = makeCtx(state);
    const masks = emptyMaskRecord();
    masks.cartoon = new Set(['A:1:ALA:N', 'A:1:ALA:CA']);
    state.masks.set('obj', masks);
    state.colors.set('obj', new Map([['A:1:ALA:CA', '#ff0000']]));
    state.repColors.set('obj', new Map([['cartoon', new Map([['A:1:ALA:N', '#00ff00']])]]));
    state.labels.set('obj', new Map([['A:1:ALA:CA', 'A1']]));

    const outcome = await run(ctx, ['mutate', '1ubq', 'mutations=A:1:VAL']);

    expect(outcome?.status).toBe('ok');
    expect(state.objects[0].sourceText).toBe(MUTATED);
    expect([...state.masks.get('obj')!.cartoon].sort()).toEqual(['A:1:VAL:CA', 'A:1:VAL:N']);
    expect(state.colors.get('obj')!.get('A:1:VAL:CA')).toBe('#ff0000');
    expect(state.repColors.get('obj')!.get('cartoon')!.get('A:1:VAL:N')).toBe('#00ff00');
    expect(state.labels.get('obj')!.get('A:1:VAL:CA')).toBe('A1');
    // Nothing keeps pointing at the residue name that no longer exists.
    expect(state.masks.get('obj')!.cartoon.has('A:1:ALA:N')).toBe(false);
    expect(state.colors.get('obj')!.has('A:1:ALA:CA')).toBe(false);
  });

  it('says the job may still be running when the backend does not confirm the cancel', async () => {
    const backend = await useBackend({
      result: SCORE_RESULT,
      state: 'running',
      cancelStatus: 500,
    });
    const state = makeState();
    const { ctx } = makeCtx(state);
    let cancelled = false;
    setTmolFetch(async (url, init) => {
      if (!cancelled && url.includes('?wait_s=')) {
        cancelled = true;
        cancelActiveTmolJob();
      }
      return backend.fetchImpl(url, init);
    });

    await expect(run(ctx, ['score', '1ubq'])).rejects.toThrow(/may still be running/);
    expect(backend.calls.some((call) => call.url.endsWith('/cancel'))).toBe(true);
    expect(useTmolStore.getState().job).toBeNull();
  });

  it('requires a substitution for mutate and reports nothing to undo on a fresh object', async () => {
    await useBackend({ result: SCORE_RESULT });
    const state = makeState();
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['mutate', '1ubq'])).rejects.toThrow(/at least one substitution/);
    const outcome = await run(ctx, ['undo', '1ubq']);
    expect(outcome?.status).toBe('noop');
  });
});

describe('tmol color', () => {
  it('colours atoms by score and restores the previous colours', async () => {
    await useBackend({ result: SCORE_RESULT });
    const state = makeState();
    const { ctx } = makeCtx(state);
    await run(ctx, ['score', '1ubq']);

    const colored = await run(ctx, ['color', '1ubq']);
    expect(colored?.status).toBe('ok');
    const colors = state.colors.get('obj');
    expect(colors?.get('A:1:ALA:N')).toBe(scoreColor(-2, 4));
    expect(colors?.get('A:2:ASP:CA')).toBe(scoreColor(4, 4));
    expect(colors?.size).toBe(4);

    const cleared = await run(ctx, ['color', 'off', '1ubq']);
    expect(cleared?.status).toBe('ok');
    expect(colors?.size).toBe(0);
  });

  it('honours a fixed symmetric range and a neutral zero', async () => {
    await useBackend({
      result: { ...SCORE_RESULT, residues: [{ chain: 'A', resi: '1', resn: 'ALA', score: 0 }] },
    });
    const state = makeState();
    const { ctx } = makeCtx(state);
    await run(ctx, ['score', '1ubq']);
    await run(ctx, ['color', '1ubq', 'range=10']);
    expect(state.colors.get('obj')?.get('A:1:ALA:N')).toBe(TMOL_COLOR_NEUTRAL);
  });

  it('refuses to colour without scores for the current revision', async () => {
    await useBackend({ result: SCORE_RESULT });
    const state = makeState();
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['color', '1ubq'])).rejects.toThrow(/no TMol scores/);
  });
});

describe('tmol inspect, capabilities and backend', () => {
  it('reports blockers without submitting a job', async () => {
    const backend = await useBackend({
      inspect: { ok: false, blockers: ['missing backbone'], warnings: [], atom_count: 4, residue_count: 2 },
      result: SCORE_RESULT,
    });
    const state = makeState();
    const { ctx } = makeCtx(state);

    const outcome = await run(ctx, ['inspect', '1ubq']);
    expect(outcome?.status).toBe('ok');
    expect(outcome?.message).toMatch(/blocked/);
    expect(outcome?.warnings).toContain('missing backbone');
    expect(backend.calls.some((call) => call.url.endsWith('/v1/jobs'))).toBe(false);
  });

  it('stores capabilities and the backend URL', async () => {
    await useBackend();
    const state = makeState();
    const { ctx } = makeCtx(state);
    const outcome = await run(ctx, ['capabilities']);
    expect(outcome?.message).toMatch(/0\.4\.2/);
    expect(useTmolStore.getState().capabilities?.tmol_device).toBe('cpu');

    const cleared = await run(ctx, ['backend', 'off']);
    expect(cleared?.status).toBe('ok');
    expect(useTmolStore.getState().backendUrl).toBe('');
  });

  it('rejects an unknown verb and an unknown option', async () => {
    await useBackend({ result: SCORE_RESULT });
    const state = makeState();
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['relax', '1ubq'])).rejects.toThrow(/unknown verb/);
    await expect(run(ctx, ['score', '1ubq', 'nope=1'])).rejects.toThrow(/unknown option/);
    await expect(run(ctx, ['score', 'nope'])).rejects.toThrow(/no object named/);
  });
});
