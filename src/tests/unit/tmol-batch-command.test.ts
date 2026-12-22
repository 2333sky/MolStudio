import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tmolHandler } from '@/commands/handlers/tmol';
import type { CommandContext } from '@/commands/context';
import { parsePdbStructureFallback } from '@/domain/pdb';
import { createDomainObject, emptyDomain, type DomainObject, type DomainState } from '@/domain/state';
import { setTmolFetch, type TmolFetch, type TmolResponseLike } from '@/tmol/client';
import {
  readTmolBatchParams,
  readTmolJobsParams,
  splitTmolMultiArgs,
} from '@/tmol/params';
import { sha256Hex } from '@/tmol/sha256';
import { resetTmolStore, useTmolStore } from '@/tmol/store';

/**
 * `tmol batch` and `tmol jobs` contract, driven against a fake provider that
 * digests what it receives. What matters here: identical structures are sent
 * once and reported for every position, a job is sized by the provider limits
 * and the atom budget, an oversized input never leaves the app, a digest the
 * provider reports must match the bytes that were sent, and the job history is
 * the provider's own page.
 */

function atomLine(serial: number, name: string, resn: string, resi: number, x: number): string {
  return (
    `ATOM  ${String(serial).padStart(5)}  ${name.padEnd(3)} ${resn} A${String(resi).padStart(4)}    ` +
    `${x.toFixed(3).padStart(8)}${'0.000'.padStart(8)}${'0.000'.padStart(8)}  1.00  0.00           ${name[0]}`
  );
}

const SMALL = [atomLine(1, 'N', 'ALA', 1, 11.104), atomLine(2, 'CA', 'ALA', 1, 11.639), 'END', ''].join('\n');
const LARGE = [
  atomLine(1, 'N', 'ALA', 1, 11.104),
  atomLine(2, 'CA', 'ALA', 1, 11.639),
  atomLine(3, 'N', 'ASP', 2, 11.352),
  atomLine(4, 'CA', 'ASP', 2, 11.606),
  atomLine(5, 'N', 'GLY', 3, 12.352),
  atomLine(6, 'CA', 'GLY', 3, 12.606),
  'END',
  '',
].join('\n');

const INNER = {
  total_score: -12.5,
  score_function: 'beta2016',
  terms: [{ name: 'fa_atr', value: -30.2, weight: 1 }],
  residues: [{ chain: 'A', resi: '1', resn: 'ALA', score: -2 }],
  pairs: [],
  artifacts: [],
  device: 'cpu',
  tmol: '1.1.0',
  torch: '2.15.0+cpu',
};

function makeObject(text: string, id: string, name: string): DomainObject {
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

function makeCtx(objects: DomainObject[]) {
  const state: DomainState = emptyDomain();
  state.objects.push(...objects);
  const ctx: CommandContext = {
    state,
    source: 'cli',
    markChanged: () => {},
    isChanged: () => false,
    isStale: () => false,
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
  return { ctx, state };
}

function json(body: unknown, status = 200): TmolResponseLike {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

interface BackendOptions {
  maxAtoms?: number;
  maxBatch?: number;
  /** Input positions the provider refuses. */
  refuse?: number[];
  /** Report a digest that is not the one that was sent. */
  wrongDigest?: boolean;
  history?: { total: number; jobs: unknown[] };
}

function makeBackend(options: BackendOptions = {}) {
  const calls: { url: string; method: string; body: any }[] = [];
  const submitted = new Map<string, any>();
  let counter = 0;
  const fetchImpl: TmolFetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (url.endsWith('/v1/inspect')) {
      return json({ ok: true, atom_count: 2, residue_count: 1, chains: ['A'], identity: 'auth' });
    }
    if (url.endsWith('/v1/capabilities')) {
      return json({
        protocol: 'molstudio.compute/1',
        version: '1.1.0',
        operations: ['tmol.score', 'tmol.gradients', 'tmol.batch'],
        tmol_device: 'cpu',
        ready: true,
        formats: ['pdb', 'cif'],
        max_residues: 1024,
        max_atoms: options.maxAtoms ?? 10_000,
        max_batch: options.maxBatch ?? 16,
      });
    }
    if (method === 'POST' && url.endsWith('/v1/jobs')) {
      counter += 1;
      const jobId = `job-${counter}`;
      submitted.set(jobId, body);
      return json({ job_id: jobId });
    }
    if (method === 'GET' && url.includes('/v1/jobs?')) {
      const history = options.history ?? { total: 0, jobs: [] };
      return json({ total: history.total, limit: 20, offset: 0, jobs: history.jobs });
    }
    const status = /\/v1\/jobs\/([^?]+)/.exec(url);
    if (status) {
      const jobId = status[1];
      const task = submitted.get(jobId);
      const digests: string[] = [];
      for (const input of task.inputs) digests.push(await sha256Hex(input.structure));
      if (options.wrongDigest) digests[0] = 'f'.repeat(64);
      const results = task.inputs.map((_input: unknown, index: number) =>
        options.refuse?.includes(index)
          ? { index, ok: false, error: 'Invalid atom', result: null }
          : { index, ok: true, error: null, result: INNER },
      );
      return json({
        job_id: jobId,
        state: 'succeeded',
        result: {
          operation: 'tmol.batch',
          batch_operation: task.batch_operation,
          seed: task.seed,
          device: 'cpu',
          tmol: '1.1.0',
          torch: '2.15.0+cpu',
          inputs_sha256: digests,
          succeeded: results.filter((row: any) => row.ok).length,
          failed: results.filter((row: any) => !row.ok).length,
          duplicates: 0,
          results,
        },
      });
    }
    throw new Error(`unexpected request ${method} ${url}`);
  };
  return { fetchImpl, calls };
}

function useBackend(options: BackendOptions = {}) {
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

describe('batch and jobs arguments', () => {
  it('reads every positional as an input and keeps the options apart', () => {
    const parsed = splitTmolMultiArgs(['1ubq', '1hsg', 'seed=3', 'atoms=500'], 'tmol batch');
    expect(parsed.objects).toEqual(['1ubq', '1hsg']);
    expect([...parsed.options]).toEqual([
      ['seed', '3'],
      ['atoms', '500'],
    ]);
    expect(() => splitTmolMultiArgs(['seed=1', 'seed=2'])).toThrow(/given twice/);
  });

  it('defaults a batch to score and refuses an edit', () => {
    expect(readTmolBatchParams(new Map())).toEqual({
      action: 'score',
      seed: 1,
      outputFormat: null,
      atomsBudget: null,
      idempotencyKey: null,
    });
    expect(readTmolBatchParams(new Map([['action', 'gradients']])).action).toBe('gradients');
    expect(() => readTmolBatchParams(new Map([['action', 'repack']]))).toThrow(
      /an edit is never batched/,
    );
    expect(() => readTmolBatchParams(new Map([['atoms', '0']]))).toThrow(/atoms must be 1/);
    expect(() => readTmolBatchParams(new Map([['nope', '1']]))).toThrow(/unknown option 'nope'/);
  });

  it('validates the paging options of the job history', () => {
    expect(readTmolJobsParams(new Map())).toEqual({ limit: 20, offset: 0, state: null });
    expect(readTmolJobsParams(new Map([['limit', '5'], ['offset', '10'], ['state', 'failed']]))).toEqual({
      limit: 5,
      offset: 10,
      state: 'failed',
    });
    expect(() => readTmolJobsParams(new Map([['limit', '101']]))).toThrow(/between 1 and 100/);
    expect(() => readTmolJobsParams(new Map([['offset', '-1']]))).toThrow(/0 or greater/);
    expect(() => readTmolJobsParams(new Map([['state', 'nope']]))).toThrow(/state must be one of/);
  });
});

describe('tmol batch', () => {
  it('says so plainly without a backend', async () => {
    const { ctx } = makeCtx([makeObject(SMALL, 'obj', '1ubq')]);
    await expect(run(ctx, ['batch', '1ubq'])).rejects.toThrow(/no backend configured/);
  });

  it('sends identical structures once and reports every position', async () => {
    const backend = useBackend();
    const { ctx, state } = makeCtx([
      makeObject(SMALL, 'obj', '1ubq'),
      makeObject(SMALL, 'obj2', '1ubq-2'),
    ]);

    const outcome = await run(ctx, ['batch', '1ubq', '1ubq-2']);

    expect(outcome?.status).toBe('ok');
    expect(outcome?.message).toContain('2 succeeded, 0 failed, 1 job, 1 duplicate');
    expect(outcome?.warnings?.join(' ')).toContain('repeated an earlier structure');
    const posts = backend.calls.filter((call) => call.method === 'POST' && call.url.endsWith('/v1/jobs'));
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toMatchObject({
      operation: 'tmol.batch',
      batch_operation: 'tmol.score',
      seed: 1,
      output_format: 'pdb',
    });
    expect(posts[0].body.inputs).toHaveLength(1);

    const table = state.results.at(-1);
    expect(table?.title).toBe('TMol batch score');
    expect(table?.rows.map((row) => row.values)).toEqual([
      { input: '1ubq', status: 'ok', total: '-12.50', device: 'cpu', compute: '—', peak: '—' },
      { input: '1ubq-2', status: 'ok', total: '-12.50', device: 'cpu', compute: '—', peak: '—' },
    ]);
    // Both objects can be coloured and analysed from the one computation.
    expect(useTmolStore.getState().scores.obj?.totalScore).toBe(-12.5);
    expect(useTmolStore.getState().scores.obj2?.totalScore).toBe(-12.5);
  });

  it('sizes the jobs by the atom budget', async () => {
    const backend = useBackend();
    const { ctx } = makeCtx([makeObject(SMALL, 'obj', '1ubq'), makeObject(LARGE, 'obj2', '1hsg')]);

    const outcome = await run(ctx, ['batch', '1ubq', '1hsg', 'atoms=4']);

    expect(outcome?.message).toContain('2 succeeded, 0 failed, 2 jobs');
    const posts = backend.calls.filter((call) => call.method === 'POST' && call.url.endsWith('/v1/jobs'));
    expect(posts).toHaveLength(2);
    expect(posts.map((call) => call.body.inputs.length)).toEqual([1, 1]);
  });

  it('names an oversized input and never submits it', async () => {
    const backend = useBackend({ maxAtoms: 4 });
    const { ctx, state } = makeCtx([makeObject(LARGE, 'obj', '1hsg')]);

    const outcome = await run(ctx, ['batch', '1hsg']);

    expect(outcome?.status).toBe('noop');
    expect(outcome?.warnings?.join(' ')).toContain('over the atom limit');
    expect(backend.calls.some((call) => call.method === 'POST' && call.url.endsWith('/v1/jobs'))).toBe(false);
    expect(state.results).toHaveLength(0);
  });

  it('refuses to report a job whose input digest is not the one that was sent', async () => {
    useBackend({ wrongDigest: true });
    const { ctx, state } = makeCtx([makeObject(SMALL, 'obj', '1ubq')]);

    await expect(run(ctx, ['batch', '1ubq'])).rejects.toThrow(/ran on a different structure/);
    expect(state.results).toHaveLength(0);
    expect(useTmolStore.getState().scores.obj).toBeUndefined();
  });

  it('reports a refused input by name and keeps the others', async () => {
    useBackend({ refuse: [1] });
    const { ctx, state } = makeCtx([
      makeObject(SMALL, 'obj', '1ubq'),
      makeObject(LARGE, 'obj2', '1hsg'),
    ]);

    const outcome = await run(ctx, ['batch', '1ubq', '1hsg']);

    expect(outcome?.status).toBe('ok');
    expect(outcome?.message).toContain('1 succeeded, 1 failed');
    const table = state.results.at(-1);
    expect(table?.rows.map((row) => row.values.status)).toEqual(['ok', 'Invalid atom']);
  });

  it('refuses an edit action before anything is sent', async () => {
    const backend = useBackend();
    const { ctx } = makeCtx([makeObject(SMALL, 'obj', '1ubq')]);
    await expect(run(ctx, ['batch', '1ubq', 'action=minimize'])).rejects.toThrow(
      /an edit is never batched/,
    );
    expect(backend.calls.some((call) => call.method === 'POST')).toBe(false);
  });
});

describe('tmol jobs', () => {
  it('reads one page of the provider history', async () => {
    const backend = useBackend({
      history: {
        total: 3,
        jobs: [
          {
            job_id: 'job-3',
            state: 'succeeded',
            operation: 'tmol.score',
            device: 'cpu',
            cache_hit: true,
          },
        ],
      },
    });
    const { ctx } = makeCtx([makeObject(SMALL, 'obj', '1ubq')]);

    const outcome = await run(ctx, ['jobs', 'limit=1', 'offset=2']);

    expect(outcome?.status).toBe('ok');
    expect(outcome?.message).toContain('job-3 · succeeded · tmol.score · cpu · cache hit');
    expect(outcome?.message).toContain('of 3');
    const page = backend.calls.find((call) => call.url.includes('/v1/jobs?'));
    expect(page?.url).toContain('limit=1');
    expect(page?.url).toContain('offset=2');
  });

  it('names no object, because the history is the provider\'s', async () => {
    useBackend();
    const { ctx } = makeCtx([makeObject(SMALL, 'obj', '1ubq')]);
    await expect(run(ctx, ['jobs', '1ubq'])).rejects.toThrow(/name no object/);
  });

  it('says so plainly without a backend', async () => {
    const { ctx } = makeCtx([makeObject(SMALL, 'obj', '1ubq')]);
    await expect(run(ctx, ['jobs'])).rejects.toThrow(/no backend configured/);
  });
});
