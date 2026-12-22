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
  operation: 'tmol.score',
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
  /** Result of the n-th submitted job, in order; falls back to `result`. */
  results?: unknown[];
  state?: string;
  artifactText?: string;
  artifactName?: string;
  /** Digest the job result advertises (defaults to the real one). */
  artifactDigest?: string;
  /** Protocol the provider claims; the default is the one MolStudio speaks. */
  protocol?: string;
  /** Runs while the job is being polled, i.e. while the command is awaiting. */
  onPoll?: () => void;
  /** HTTP status the cancel endpoint answers with (defaults to 200). */
  cancelStatus?: number;
}

function makeBackend(options: BackendOptions = {}) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  let submitted: { structure?: string } | null = null;
  let submissions = 0;
  const fetchImpl: TmolFetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (url.endsWith('/v1/inspect')) {
      return json(
        options.inspect ?? { ok: true, atom_count: 4, residue_count: 2, chains: ['A'], identity: 'auth' },
      );
    }
    if (url.endsWith('/v1/jobs')) {
      submitted = body as { structure?: string };
      submissions += 1;
      return json({ job_id: 'job-1' });
    }
    if (url.endsWith('/cancel')) return json({ ok: true }, options.cancelStatus ?? 200);
    if (url.includes('/artifacts/')) {
      return {
        ok: true,
        status: 200,
        text: async () => options.artifactText ?? '',
      };
    }
    if (url.includes('/v1/jobs/job-1')) {
      options.onPoll?.();
      // The provider digests what it received; a test may override it.
      const reported = options.results ? options.results[submissions - 1] : options.result;
      const result = reported
        ? { input_sha256: await sha256Hex(submitted?.structure ?? ''), ...(reported as object) }
        : reported;
      return json({ job_id: 'job-1', state: options.state ?? 'succeeded', result });
    }
    if (url.endsWith('/v1/capabilities')) {
      return json({
        protocol: options.protocol ?? 'molstudio.compute/1',
        version: '1.1.0',
        operations: [
          'tmol.score',
          'tmol.gradients',
          'tmol.repack',
          'tmol.minimize',
          'tmol.relax',
          'tmol.edit',
        ],
        tmol_device: 'cpu',
        ready: true,
        formats: ['pdb', 'cif'],
        max_residues: 1024,
        max_atoms: 10000,
        max_batch: 16,
      });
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
    expect(tmolCommandSpec.usage).toContain('tmol <score|gradients|repack|minimize|relax|mutate');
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
    for (const verb of ['gradients', 'repack', 'minimize', 'relax', 'mutate', 'inspect', 'capabilities']) {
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
    expect(submitted?.body).toMatchObject({
      operation: 'tmol.score',
      seed: 7,
      structure: SOURCE,
      input_format: 'pdb',
      output_format: 'pdb',
    });
  });

  it('runs gradients with its own operation', async () => {
    const backend = await useBackend({ result: { ...SCORE_RESULT, operation: 'tmol.gradients' } });
    const state = makeState();
    const { ctx } = makeCtx(state);
    await run(ctx, ['gradients', '1ubq']);
    const submitted = backend.calls.filter((call) => call.url.endsWith('/v1/jobs')).at(-1);
    expect(submitted?.body).toMatchObject({ operation: 'tmol.gradients' });
    expect(state.objects[0].sourceText).toBe(SOURCE);
    // The pushed tables carry the operation that ran, not a hard-coded score.
    expect(state.results.map((result) => result.provenance.parameters)).toEqual(
      state.results.map(() => ({ action: 'gradients', operation: 'tmol.gradients' })),
    );
  });

  it('refuses a provider that speaks another protocol', async () => {
    await useBackend({ result: SCORE_RESULT, protocol: 'molstudio.score/1' });
    const state = makeState();
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['score', '1ubq'])).rejects.toThrow(/Unsupported provider protocol/);
    expect(state.results).toHaveLength(0);
    expect(state.objects[0].sourceText).toBe(SOURCE);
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
  async function repack(overrides: BackendOptions = {}, operation = 'tmol.repack') {
    const digest = overrides.artifactDigest ?? (await sha256Hex(overrides.artifactText ?? EDITED));
    const backend = await useBackend({
      result: {
        ...SCORE_RESULT,
        operation,
        artifacts: [{ name: overrides.artifactName ?? 'final.pdb', sha256: digest }],
        writeback: { safe: true, reason: null, identity: 'auth', notes: [] },
      },
      artifactText: EDITED,
      ...overrides,
    });
    const state = makeState();
    const { ctx } = makeCtx(state);
    return { backend, state, ctx };
  }

  it('replaces the object only after the artifact verifies', async () => {
    const { backend, state, ctx } = await repack();
    const outcome = await run(ctx, ['repack', '1ubq', 'residues=[A:1]']);

    expect(outcome?.status).toBe('ok');
    const submitted = backend.calls.filter((call) => call.url.endsWith('/v1/jobs')).at(-1);
    expect(submitted?.body).toMatchObject({
      operation: 'tmol.repack',
      repack: [{ chain: 'A', resi: '1' }],
    });
    expect(state.objects[0].sourceText).toBe(EDITED);
    expect(state.objects[0].revision).toBe(2);
    const revisions = useTmolStore.getState().revisions.obj;
    expect(revisions.entries.map((entry) => entry.label)).toEqual(['Input', 'Repack']);
    expect(revisions.entries[1].verified).toBe(true);
    expect(revisions.index).toBe(1);
  });

  it('runs relax with its own operation and repeats', async () => {
    const { backend, state, ctx } = await repack({}, 'tmol.relax');
    const outcome = await run(ctx, ['relax', '1ubq', 'repeats=3']);
    expect(outcome?.status).toBe('ok');
    expect(state.objects[0].sourceText).toBe(EDITED);
    const submitted = backend.calls.filter((call) => call.url.endsWith('/v1/jobs')).at(-1);
    expect(submitted?.body).toMatchObject({ operation: 'tmol.relax', num_repeats: 3 });
  });

  it('leaves the scene untouched when the provider refuses the writeback', async () => {
    const digest = await sha256Hex(EDITED);
    const backend = await useBackend({
      result: {
        ...SCORE_RESULT,
        operation: 'tmol.repack',
        artifacts: [{ name: 'final.pdb', sha256: digest }],
        writeback: {
          safe: false,
          reason: 'PDB cannot carry label numbering',
          identity: 'label',
          notes: [],
        },
      },
      artifactText: EDITED,
    });
    const state = makeState();
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['repack', '1ubq'])).rejects.toThrow(/refused to write the result back/);
    expect(state.objects[0].sourceText).toBe(SOURCE);
    expect(state.objects[0].revision).toBe(1);
    expect(useTmolStore.getState().revisions.obj.entries).toHaveLength(1);
    expect(backend.calls.some((call) => call.url.includes('/artifacts/'))).toBe(false);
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
      result: {
        ...SCORE_RESULT,
        operation: 'tmol.repack',
        artifacts: [{ name: 'final.pdb', sha256: digest }],
        writeback: { safe: true, reason: null, identity: 'auth', notes: [] },
      },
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

    // The next action answers with its own result, not the failed edit's.
    await useBackend({ result: SCORE_RESULT });
    const next = await run(ctx, ['score', '1ubq']);
    expect(next?.status).toBe('ok');
    expect(useTmolStore.getState().job).toBeNull();
  });

  it('carries masks, colours, rep colours and labels onto a mutated residue', async () => {
    const digest = await sha256Hex(MUTATED);
    await useBackend({
      result: {
        ...SCORE_RESULT,
        operation: 'tmol.edit',
        artifacts: [{ name: 'final.pdb', sha256: digest }],
        writeback: { safe: true, reason: null, identity: 'auth', notes: [] },
      },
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

describe('a result is bound to the structure it was computed from', () => {
  const OTHER = EDITED.replace('12.104', '14.104');

  async function editJob(onPoll: () => void, overrides: BackendOptions = {}) {
    const text = overrides.artifactText ?? EDITED;
    return useBackend({
      result: {
        ...SCORE_RESULT,
        operation: 'tmol.repack',
        artifacts: [{ name: 'final.pdb', sha256: await sha256Hex(text) }],
        writeback: { safe: true, reason: null, identity: 'auth', notes: [] },
      },
      artifactText: EDITED,
      onPoll,
      ...overrides,
    });
  }

  it('refuses to apply an edit onto an object that was deleted meanwhile', async () => {
    const state = makeState();
    await editJob(() => {
      state.objects.length = 0;
    });
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['repack', '1ubq'])).rejects.toThrow(/was deleted while the job ran/);
    expect(state.objects).toHaveLength(0);
    expect(state.results).toHaveLength(0);
    expect(useTmolStore.getState().revisions.obj.entries).toHaveLength(1);
  });

  it('refuses to apply an edit onto an object that was reloaded meanwhile', async () => {
    const state = makeState();
    const reloaded = makeObject(OTHER, 'obj', '1ubq');
    reloaded.revision = 2;
    await editJob(() => {
      state.objects[0] = reloaded;
    });
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['repack', '1ubq'])).rejects.toThrow(/changed while the job ran/);
    expect(state.objects[0].sourceText).toBe(OTHER);
    expect(state.objects[0].revision).toBe(2);
    expect(state.results).toHaveLength(0);
  });

  it('refuses to apply an edit onto an object that was edited meanwhile', async () => {
    const state = makeState();
    await editJob(() => {
      state.objects[0].sourceText = OTHER;
    });
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['repack', '1ubq'])).rejects.toThrow(/was edited while the job ran/);
    expect(state.objects[0].sourceText).toBe(OTHER);
    expect(state.objects[0].revision).toBe(1);
    expect(state.results).toHaveLength(0);
  });

  it('refuses a writeback if the object changes during artifact download', async () => {
    const state = makeState();
    const backend = await editJob(() => {});
    const { ctx } = makeCtx(state);
    setTmolFetch(async (url, init) => {
      if (url.includes('/artifacts/')) state.objects[0].sourceText = OTHER;
      return backend.fetchImpl(url, init);
    });
    await expect(run(ctx, ['repack', '1ubq'])).rejects.toThrow(/was edited while the job ran/);
    expect(state.objects[0].sourceText).toBe(OTHER);
    expect(state.results).toHaveLength(0);
  });

  it('refuses to file a score against an object that changed meanwhile', async () => {
    const state = makeState();
    await useBackend({
      result: SCORE_RESULT,
      onPoll: () => {
        state.objects[0].sourceText = OTHER;
      },
    });
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['score', '1ubq'])).rejects.toThrow(/was edited while the job ran/);
    expect(state.results).toHaveLength(0);
    expect(useTmolStore.getState().scores.obj).toBeUndefined();
  });

  it('refuses a result that reports another operation', async () => {
    const state = makeState();
    const backend = await editJob(() => {}, {
      result: {
        ...SCORE_RESULT,
        operation: 'tmol.score',
        artifacts: [{ name: 'final.pdb', sha256: await sha256Hex(EDITED) }],
        writeback: { safe: true, reason: null, identity: 'auth', notes: [] },
      },
    });
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['repack', '1ubq'])).rejects.toThrow(/reported operation 'tmol.score'/);
    expect(state.objects[0].sourceText).toBe(SOURCE);
    expect(backend.calls.some((call) => call.url.includes('/artifacts/'))).toBe(false);
  });

  it('refuses an artifact whose residues are not the caller’s residues', async () => {
    const state = makeState();
    const text = EDITED.replace(/ASP A   2/g, 'ASP B   2');
    await editJob(() => {}, { artifactText: text });
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['repack', '1ubq'])).rejects.toThrow(/does not map onto/);
    expect(state.objects[0].sourceText).toBe(SOURCE);
    expect(state.objects[0].revision).toBe(1);
    expect(useTmolStore.getState().revisions.obj.entries).toHaveLength(1);
  });

  it('refuses a mutation that did not build the requested residue', async () => {
    const state = makeState();
    await useBackend({
      result: {
        ...SCORE_RESULT,
        operation: 'tmol.edit',
        artifacts: [{ name: 'final.pdb', sha256: await sha256Hex(EDITED) }],
        writeback: { safe: true, reason: null, identity: 'auth', notes: [] },
      },
      artifactText: EDITED,
    });
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['mutate', '1ubq', 'mutations=[A:1:VAL]'])).rejects.toThrow(/expected VAL/);
    expect(state.objects[0].sourceText).toBe(SOURCE);
    expect(state.objects[0].revision).toBe(1);
  });

  it('applies a mutation that built the requested residue', async () => {
    const state = makeState();
    const text = EDITED.replace(/ALA A   1/g, 'VAL A   1');
    await useBackend({
      result: {
        ...SCORE_RESULT,
        operation: 'tmol.edit',
        artifacts: [{ name: 'final.pdb', sha256: await sha256Hex(text) }],
        writeback: { safe: true, reason: null, identity: 'auth', notes: [] },
      },
      artifactText: text,
    });
    const { ctx } = makeCtx(state);
    const outcome = await run(ctx, ['mutate', '1ubq', 'mutations=[A:1:VAL]']);
    expect(outcome?.status).toBe('ok');
    expect(state.objects[0].sourceText).toBe(text);
    expect(state.objects[0].revision).toBe(2);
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
    expect(outcome?.message).toMatch(/1\.1\.0/);
    expect(useTmolStore.getState().capabilities?.tmol_device).toBe('cpu');

    const cleared = await run(ctx, ['backend', 'off']);
    expect(cleared?.status).toBe('ok');
    expect(useTmolStore.getState().backendUrl).toBe('');
  });

  it('rejects an unknown verb and an unknown option', async () => {
    await useBackend({ result: SCORE_RESULT });
    const state = makeState();
    const { ctx } = makeCtx(state);
    await expect(run(ctx, ['nope', '1ubq'])).rejects.toThrow(/unknown verb/);
    await expect(run(ctx, ['score', '1ubq', 'nope=1'])).rejects.toThrow(/unknown option/);
    await expect(run(ctx, ['score', 'nope'])).rejects.toThrow(/no object named/);
  });
});

describe('tmol results per revision', () => {
  /**
   * v1 is scored, a repack makes v2 and v2 is scored again, so both revisions
   * carry a result of the same method and v2 is the one on display.
   */
  async function twoScores() {
    const digest = await sha256Hex(EDITED);
    await useBackend({
      results: [
        { ...SCORE_RESULT, operation: 'tmol.score' },
        {
          ...SCORE_RESULT,
          operation: 'tmol.repack',
          artifacts: [{ name: 'final.pdb', sha256: digest }],
          writeback: { safe: true, reason: null, identity: 'auth', notes: [] },
        },
        {
          ...SCORE_RESULT,
          operation: 'tmol.score',
          residues: [
            { chain: 'A', resi: '1', resn: 'ALA', score: -1 },
            { chain: 'A', resi: '2', resn: 'ASP', score: 4 },
          ],
        },
      ],
      artifactText: EDITED,
    });
    const state = makeState();
    const { ctx } = makeCtx(state);
    await run(ctx, ['score', '1ubq']);
    await run(ctx, ['repack', '1ubq']);
    await run(ctx, ['score', '1ubq']);
    return { state, ctx };
  }

  it('files every result under the revision it was computed for', async () => {
    await twoScores();

    const results = useTmolStore.getState().results;
    expect(Object.keys(results).sort()).toEqual(['obj#1', 'obj#2']);
    expect(results['obj#1'].revisionIndex).toBe(1);
    expect(results['obj#1'].result?.operation).toBe('tmol.score');
    expect(results['obj#2'].revisionIndex).toBe(2);
    // The snapshot the panel reads keeps the whole payload, not just the scores.
    expect(useTmolStore.getState().scores.obj?.result?.residues).toHaveLength(2);
  });

  it('compares the revision on display with another one on one fixed scale', async () => {
    const { state, ctx } = await twoScores();

    const outcome = await run(ctx, ['compare', '1ubq', 'revision=1']);

    expect(outcome?.status).toBe('ok');
    expect(outcome?.message).toContain('Comparing v2 with v1');
    const table = state.results.at(-1);
    expect(table?.title).toBe('TMol compare v2 vs v1');
    expect(table?.columns.map((column) => column.label)).toEqual(['Residue', 'Change', 'v2', 'v1', 'Δ']);
    expect(table?.rows.map((row) => row.values)).toEqual([
      { residue: 'ALA A:1', change: 'conformation', base: -1, other: -2, delta: -1 },
      { residue: 'ASP A:2', change: 'conformation', base: 4, other: 4, delta: 0 },
    ]);
    expect(useTmolStore.getState().compare).toEqual({
      objectId: 'obj', revision: 1, range: null, mode: 'exploratory',
    });
    // Every comparison states what its unit is not.
    expect(table?.warnings).toContain(
      'REU is the score unit of the energy function the provider reports; it is not an experimental ΔG and not a binding affinity.',
    );
  });

  it('honours a fixed Δ scale given on the command line', async () => {
    const { ctx } = await twoScores();

    await run(ctx, ['compare', '1ubq', 'revision=1', 'range=10']);

    expect(useTmolStore.getState().compare).toEqual({
      objectId: 'obj', revision: 1, range: 10, mode: 'exploratory',
    });
  });

  it('refuses a controlled comparison whose residue correspondence is unverified', async () => {
    const { ctx } = await twoScores();

    // The fixture results carry no verified identity, so an exploratory
    // comparison is kept and a controlled one is refused.
    await expect(run(ctx, ['compare', '1ubq', 'revision=1', 'mode=controlled'])).rejects.toThrow(
      /did not verify which residues it computed/,
    );
    await expect(run(ctx, ['compare', '1ubq', 'revision=1', 'mode=strict'])).rejects.toThrow(
      /mode must be exploratory or controlled/,
    );
  });

  it('marks a renamed residue as a sequence change, not a conformational one', async () => {
    const digest = await sha256Hex(EDITED);
    await useBackend({
      results: [
        { ...SCORE_RESULT, operation: 'tmol.score' },
        {
          ...SCORE_RESULT,
          operation: 'tmol.repack',
          artifacts: [{ name: 'final.pdb', sha256: digest }],
          writeback: { safe: true, reason: null, identity: 'auth', notes: [] },
        },
        {
          ...SCORE_RESULT,
          operation: 'tmol.score',
          residues: [
            { chain: 'A', resi: '1', resn: 'VAL', score: -1 },
            { chain: 'A', resi: '2', resn: 'ASP', score: 4 },
          ],
        },
      ],
      artifactText: EDITED,
    });
    const state = makeState();
    const { ctx } = makeCtx(state);
    await run(ctx, ['score', '1ubq']);
    await run(ctx, ['repack', '1ubq']);
    await run(ctx, ['score', '1ubq']);

    await run(ctx, ['compare', '1ubq', 'revision=1']);

    const table = state.results.at(-1);
    expect(table?.rows.map((row) => row.values.change)).toEqual(['sequence VAL → ALA', 'conformation']);
    expect(table?.warnings).toContain(
      'The two results are not the same sequence: 1 residue changed name, 0 only in the second, 0 only in the first. ' +
        'A Δ across those rows mixes a sequence change with a conformational one.',
    );
  });

  it('refuses two sides that did not use the same method', async () => {
    const digest = await sha256Hex(EDITED);
    await useBackend({
      results: [
        { ...SCORE_RESULT, operation: 'tmol.score' },
        {
          ...SCORE_RESULT,
          operation: 'tmol.repack',
          artifacts: [{ name: 'final.pdb', sha256: digest }],
          writeback: { safe: true, reason: null, identity: 'auth', notes: [] },
        },
      ],
      artifactText: EDITED,
    });
    const state = makeState();
    const { ctx } = makeCtx(state);
    await run(ctx, ['score', '1ubq']);
    await run(ctx, ['repack', '1ubq']);

    await expect(run(ctx, ['compare', '1ubq', 'revision=1'])).rejects.toThrow(
      /not a like-for-like comparison/,
    );
    expect(useTmolStore.getState().compare).toBeNull();
    expect(state.results.at(-1)?.title).not.toContain('compare');
  });

  it('names what is missing instead of guessing', async () => {
    await useBackend({ result: SCORE_RESULT });
    const state = makeState();
    const { ctx } = makeCtx(state);

    await expect(run(ctx, ['compare', '1ubq'])).rejects.toThrow(/give revision=<n>/);
    await expect(run(ctx, ['compare', '1ubq', 'revision=1'])).rejects.toThrow(/no TMol revisions/);

    await run(ctx, ['score', '1ubq']);
    await expect(run(ctx, ['compare', '1ubq', 'revision=1'])).rejects.toThrow(
      /is the revision on display/,
    );
    await expect(run(ctx, ['compare', '1ubq', 'revision=2'])).rejects.toThrow(/no result for v2/);
    await expect(run(ctx, ['compare', '1ubq', 'revision=1', 'nope=1'])).rejects.toThrow(
      /unknown option/,
    );
  });
});

describe('tmol batch', () => {
  /** A provider that answers one batch job and digests what it was sent. */
  function batchBackend(mutate?: (digests: string[]) => void): TmolFetch {
    let task: { inputs: { structure: string }[] } | null = null;
    return async (url, init) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/v1/capabilities')) {
        return json({
          protocol: 'molstudio.compute/1',
          version: '1.1.0',
          operations: ['tmol.score', 'tmol.gradients', 'tmol.batch'],
          tmol_device: 'cpu',
          ready: true,
          formats: ['pdb', 'cif'],
          max_residues: 1024,
          max_atoms: 10000,
          max_batch: 16,
        });
      }
      if (url.endsWith('/v1/inspect')) {
        return json({ ok: true, atom_count: 4, residue_count: 2, chains: ['A'], identity: 'auth' });
      }
      if (method === 'POST' && url.endsWith('/v1/jobs')) {
        task = JSON.parse(init?.body ?? '{}');
        return json({ job_id: 'job-1' });
      }
      if (url.includes('/v1/jobs/job-1')) {
        const inputs = task?.inputs ?? [];
        const digests: string[] = [];
        for (const input of inputs) digests.push(await sha256Hex(input.structure));
        mutate?.(digests);
        return json({
          job_id: 'job-1',
          state: 'succeeded',
          result: {
            operation: 'tmol.batch',
            batch_operation: 'tmol.score',
            seed: 1,
            inputs_sha256: digests,
            results: inputs.map((_input, index) => ({
              index,
              ok: true,
              error: null,
              result: SCORE_RESULT,
            })),
          },
        });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    };
  }

  it('files nothing when a later input of the batch does not verify', async () => {
    // The provider answers a digest for the second input that never left the app.
    setTmolFetch(batchBackend((digests) => (digests[1] = 'f'.repeat(64))));
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    const state = emptyDomain();
    state.objects.push(makeObject(SOURCE, 'obj', '1ubq'), makeObject(EDITED, 'obj2', '1hsg'));
    const { ctx } = makeCtx(state);

    await expect(run(ctx, ['batch', '1ubq', '1hsg'])).rejects.toThrow(/ran on a different structure/);

    // The command errored and added no table, so it must not have filed the
    // result of the input that did verify either.
    expect(state.results).toHaveLength(0);
    expect(useTmolStore.getState().scores).toEqual({});
    expect(useTmolStore.getState().results).toEqual({});
    expect(useTmolStore.getState().job).toBeNull();
  });

  it('files every result once the whole batch verified', async () => {
    setTmolFetch(batchBackend());
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    const state = emptyDomain();
    state.objects.push(makeObject(SOURCE, 'obj', '1ubq'), makeObject(EDITED, 'obj2', '1hsg'));
    const { ctx } = makeCtx(state);

    const outcome = await run(ctx, ['batch', '1ubq', '1hsg']);

    expect(outcome?.status).toBe('ok');
    expect(state.results.at(-1)?.title).toBe('TMol batch score');
    expect(useTmolStore.getState().scores.obj?.totalScore).toBe(-12.5);
    expect(useTmolStore.getState().scores.obj2?.totalScore).toBe(-12.5);
  });
});

describe('the job guard', () => {
  it('is held until the command has finished committing', async () => {
    const digest = await sha256Hex(EDITED);
    await useBackend({
      result: {
        ...SCORE_RESULT,
        operation: 'tmol.repack',
        artifacts: [{ name: 'final.pdb', sha256: digest }],
        writeback: { safe: true, reason: null, identity: 'auth', notes: [] },
      },
      artifactText: EDITED,
    });
    const state = makeState();
    const { ctx } = makeCtx(state);
    // The replacement is parsed after the artifact was downloaded, so the
    // command is still committing when this runs.
    const parse = ctx.parseStructure;
    let guardWhileCommitting: unknown = 'unset';
    let refused = false;
    ctx.parseStructure = async (params) => {
      guardWhileCommitting = useTmolStore.getState().job;
      try {
        await run(ctx, ['score', '1ubq']);
      } catch (error) {
        refused = /Another TMol job is active/.test(
          error instanceof Error ? error.message : String(error),
        );
      }
      return parse(params);
    };

    const outcome = await run(ctx, ['repack', '1ubq', 'residues=[A:1]']);

    expect(outcome?.status).toBe('ok');
    expect(guardWhileCommitting).not.toBeNull();
    expect(guardWhileCommitting).not.toBe('unset');
    expect(refused).toBe(true);
    // Released again once the command is done.
    expect(useTmolStore.getState().job).toBeNull();
  });
});
