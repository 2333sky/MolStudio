import { describe, expect, it } from 'vitest';
import {
  REU_CAVEAT,
  batchSummary,
  compareResults,
  convergenceView,
  energySeries,
  formatBytes,
  gradientSeries,
  paginate,
  pairMatrixView,
  planBatches,
  termSeries,
} from '@/tmol/analysis';
import { buildResidueCsv, buildResultJson, provenanceRows } from '@/tmol/export';
import type { TmolBatchEntry, TmolJobResult } from '@/tmol/types';

/**
 * Analysis and export are pure projections: a field the provider did not send
 * yields an empty view, never a guess, and an export always carries its source.
 */

function result(overrides: Partial<TmolJobResult> = {}): TmolJobResult {
  return {
    operation: 'tmol.score',
    inputSha256: 'a'.repeat(64),
    seed: 1,
    totalScore: 3,
    scoreFunction: 'beta2016',
    terms: [
      { name: 'fa_atr', value: -30, weight: 1 },
      { name: 'fa_rep', value: 12, weight: 1 },
    ],
    residues: [
      { chain: 'A', resi: '1', resn: 'ALA', score: -2 },
      { chain: 'A', resi: '2', resn: 'GLY', score: 5 },
    ],
    pairs: [],
    artifacts: [],
    device: 'cpu',
    tmolVersion: '1.1.0',
    torchVersion: '2.15.0+cpu',
    computeMs: 120.5,
    parseMs: 1.5,
    peakRssBytes: 2 * 1024 * 1024 * 1024,
    ...overrides,
  };
}

describe('analysis views', () => {
  it('reads the per-residue series in block order', () => {
    expect(energySeries(result())).toEqual([
      { index: 0, chain: 'A', resi: '1', resn: 'ALA', label: 'ALA A:1', value: -2 },
      { index: 1, chain: 'A', resi: '2', resn: 'GLY', label: 'GLY A:2', value: 5 },
    ]);
    expect(energySeries(null)).toEqual([]);
    expect(gradientSeries(result())).toEqual([]);
  });

  it('sorts the weighted terms by magnitude', () => {
    expect(termSeries(result()).map((term) => term.name)).toEqual(['fa_atr', 'fa_rep']);
  });

  it('reads gradient norms when the job produced them', () => {
    const view = gradientSeries(
      result({ gradients: [{ chain: 'A', resi: '1', resn: 'ALA', block: 0, gradient: 18.5 }] }),
    );
    expect(view).toEqual([
      { index: 0, chain: 'A', resi: '1', resn: 'ALA', label: 'ALA A:1', value: 18.5 },
    ]);
  });

  it('colours the sparse pair matrix on one symmetric scale', () => {
    const view = pairMatrixView(
      result({
        pairMatrix: {
          size: 2,
          threshold: 0.05,
          kept: 1,
          total: 1,
          truncated: false,
          sumKept: 4,
          sumPairs: 4,
          sumIntra: -1,
          entries: [{ a: 0, b: 1, value: 4 }],
        },
      }),
    );
    expect(view?.maxAbs).toBe(4);
    expect(view?.cells).toEqual([
      { a: 0, b: 1, value: 4, aLabel: 'ALA A:1', bLabel: 'GLY A:2', color: '#dc2626' },
    ]);
    expect(pairMatrixView(result())).toBeNull();
  });

  it('drops a pair matrix whose size no longer matches the residue rows', () => {
    const dropped = result({
      pairMatrix: {
        // The provider scored two residues; one row the client could not read
        // was dropped, so block 1 no longer names the residue the engine meant.
        size: 3,
        threshold: 0.05,
        kept: 1,
        total: 1,
        truncated: false,
        sumKept: 4,
        sumPairs: 4,
        sumIntra: -1,
        entries: [{ a: 0, b: 2, value: 4 }],
      },
    });
    expect(pairMatrixView(dropped)).toBeNull();
  });

  it('summarises every convergence run on one scale', () => {
    const view = convergenceView(
      result({
        convergence: {
          kind: 'minimize',
          truncated: true,
          runs: [{ index: 0, iterations: 4, evaluations: 9, points: [[0, 3], [9, 1]] }],
        },
      }),
    );
    expect(view).toEqual({
      kind: 'minimize',
      truncated: true,
      maxAbs: 3,
      runs: [{ index: 0, iterations: 4, evaluations: 9, points: [[0, 3], [9, 1]], start: 3, end: 1, drop: 2 }],
    });
    expect(convergenceView(result())).toBeNull();
  });

  const UNVERIFIED =
    'The provider did not verify which residues it computed on both sides, so a residue cannot be matched with certainty.';

  /** A result whose provenance, parameters and residue identifiers are complete. */
  function controlled(overrides: Partial<TmolJobResult> = {}): TmolJobResult {
    return result({
      identity: { authority: 'auth', verified: true, reason: null },
      parameters: { groups: [] },
      residues: [
        { chain: 'A', resi: '1', resn: 'ALA', score: -2, insCode: '', authChain: 'A', authSeq: 1 },
        { chain: 'A', resi: '2', resn: 'GLY', score: 5, insCode: '', authChain: 'A', authSeq: 2 },
      ],
      ...overrides,
    });
  }

  it('refuses to compare two results that used different methods', () => {
    const a = result();
    const b = result({ operation: 'tmol.minimize', seed: 2, device: 'cuda:0' });
    const comparison = compareResults(a, b);
    expect(comparison.comparable).toBe(false);
    expect(comparison.reasons).toEqual(['Different operations: tmol.score and tmol.minimize.']);
    // Exploratory keeps the pair and shows every difference, including the one
    // that would block a controlled comparison.
    expect(comparison.notes).toEqual([
      'Different devices: cpu and cuda:0.',
      'Different seeds: 1 and 2.',
      UNVERIFIED,
    ]);
    expect(comparison.mode).toBe('exploratory');
  });

  it('reports a controlled comparison only when both sides are complete and equal', () => {
    const same = compareResults(controlled(), controlled(), { mode: 'controlled' });
    expect(same.mode).toBe('controlled');
    expect(same.comparable).toBe(true);
    expect(same.reasons).toEqual([]);
    expect(same.notes).toEqual([]);

    // Same parameters, but the two sides were numbered by different authorities.
    const mixed = compareResults(
      controlled(),
      controlled({ identity: { authority: 'label', verified: true, reason: null } }),
      { mode: 'controlled' },
    );
    expect(mixed.mode).toBe('exploratory');
    expect(mixed.comparable).toBe(false);
    expect(mixed.reasons).toContain('Different numbering authorities: auth and label.');

    // A controlled comparison with no authority reported cannot match residues.
    const unknown = compareResults(
      controlled({ identity: { authority: null, verified: true, reason: null } }),
      controlled(),
      { mode: 'controlled' },
    );
    expect(unknown.mode).toBe('exploratory');
    expect(unknown.comparable).toBe(false);
    expect(unknown.reasons).toContain(
      'The provider did not report which numbering authority it used, so chain and residue numbers cannot be compared.',
    );

    // A correspondence the provider did not verify is never controlled.
    const unverified = compareResults(
      controlled(),
      controlled({ identity: { authority: 'auth', verified: false, reason: 'reordered' } }),
      { mode: 'controlled' },
    );
    expect(unverified.mode).toBe('exploratory');
    expect(unverified.comparable).toBe(false);
    expect(unverified.reasons).toContain(UNVERIFIED);
  });

  it('treats provenance that is missing on both sides as missing, never equal', () => {
    const blind = { device: undefined, seed: undefined, tmolVersion: undefined, torchVersion: undefined };
    const comparison = compareResults(controlled(blind), controlled(blind), { mode: 'controlled' });
    // Nothing is ever labelled controlled unless it is: the pair is downgraded
    // and refused, and every missing field is a reason of its own.
    expect(comparison.mode).toBe('exploratory');
    expect(comparison.comparable).toBe(false);
    expect(comparison.reasons).toContain(
      'The provider did not report the device on either side, so the two runs cannot be shown to be like for like.',
    );
    expect(comparison.reasons).toContain(
      'The provider did not report the seed on either side, so the two runs cannot be shown to be like for like.',
    );
    expect(comparison.reasons).toContain(
      'The provider did not report the TMol version on either side, so the two runs cannot be shown to be like for like.',
    );
    expect(comparison.reasons).toContain(
      'The provider did not report the PyTorch version on either side, so the two runs cannot be shown to be like for like.',
    );
    // Two absent values never read as "equal", and the rows are still built.
    expect(comparison.reasons.some((reason) => reason.startsWith('Different '))).toBe(false);
    expect(comparison.rows.map((row) => row.delta)).toEqual([0, 0]);
    // The same pair read exploratorily is unchanged.
    expect(compareResults(controlled(blind), controlled(blind)).comparable).toBe(true);
  });

  it('treats provenance that is missing on one side as missing', () => {
    const comparison = compareResults(controlled({ seed: undefined }), controlled(), { mode: 'controlled' });
    expect(comparison.mode).toBe('exploratory');
    expect(comparison.comparable).toBe(false);
    expect(comparison.reasons).toContain(
      'The provider did not report the seed on the first side, so the two runs cannot be shown to be like for like.',
    );

    const other = compareResults(controlled(), controlled({ tmolVersion: undefined }), { mode: 'controlled' });
    expect(other.mode).toBe('exploratory');
    expect(other.reasons).toContain(
      'The provider did not report the TMol version on the second side, so the two runs cannot be shown to be like for like.',
    );
    // The same pair in the default mode is untouched by any of it: it reports
    // the difference the way it always did and stays comparable.
    const exploratory = compareResults(controlled({ seed: undefined }), controlled());
    expect(exploratory.mode).toBe('exploratory');
    expect(exploratory.comparable).toBe(true);
    expect(exploratory.notes).toEqual(['Different seeds: unknown and 1.']);
  });

  it('compares the whole accepted parameter set, not a subset of it', () => {
    const minimize = (parameters: Record<string, unknown>) =>
      controlled({ operation: 'tmol.minimize', parameters });

    // A provider that echoes no parameters cannot be shown to match at all.
    const silent = compareResults(controlled({ parameters: undefined }), controlled(), { mode: 'controlled' });
    expect(silent.mode).toBe('exploratory');
    expect(silent.comparable).toBe(false);
    expect(silent.reasons).toContain(
      'The provider did not report the parameters one or both runs were computed with, ' +
        'so the two runs cannot be shown to have used the same settings.',
    );

    // One changed parameter is enough, and the reason names it.
    const changed = compareResults(
      minimize({ repack: [], repack_all: false, space: 'cartesian', max_iterations: 50 }),
      minimize({ repack: [], repack_all: false, space: 'chi', max_iterations: 50 }),
      { mode: 'controlled' },
    );
    expect(changed.mode).toBe('exploratory');
    expect(changed.comparable).toBe(false);
    expect(changed.reasons).toContain('Different parameters: space ("cartesian" and "chi").');

    // A parameter only one side reports is a difference too: the fingerprint is
    // the whole accepted set, so a shorter one cannot match a longer one.
    const partial = compareResults(
      minimize({ repack: [], repack_all: false, space: 'cartesian', max_iterations: 50 }),
      minimize({ repack: [], repack_all: false, space: 'cartesian' }),
      { mode: 'controlled' },
    );
    expect(partial.mode).toBe('exploratory');
    expect(partial.reasons).toContain('Different parameters: max_iterations (50 and null).');

    // Key order and default spelling are not differences.
    const same = compareResults(
      minimize({ space: 'cartesian', max_iterations: 50, repack_all: false, repack: [] }),
      minimize({ repack: [], repack_all: false, space: 'cartesian', max_iterations: 50 }),
      { mode: 'controlled' },
    );
    expect(same.mode).toBe('controlled');
  });

  it('refuses an ambiguous residue mapping instead of matching the first one', () => {
    const duplicate = controlled({
      residues: [
        { chain: 'A', resi: '1', resn: 'ALA', score: -2, insCode: '', authChain: 'A', authSeq: 1 },
        { chain: 'A', resi: '1', resn: 'ALA', score: 9, insCode: '', authChain: 'A', authSeq: 1 },
      ],
    });
    const ambiguous = compareResults(controlled(), duplicate, { mode: 'controlled' });
    expect(ambiguous.mode).toBe('exploratory');
    expect(ambiguous.comparable).toBe(false);
    expect(ambiguous.reasons).toContain(
      'The provider reported the residue A:1 more than once on the second side, so residues cannot be matched with certainty.',
    );

    // The full identifier decides: an insertion code the two sides disagree on
    // is not the same residue, whatever `chain|resi` says.
    const coded = controlled({
      residues: [
        { chain: 'A', resi: '1', resn: 'ALA', score: -2, insCode: '', authChain: 'A', authSeq: 1 },
        { chain: 'A', resi: '2A', resn: 'GLY', score: 5, insCode: 'A', authChain: 'A', authSeq: 2 },
      ],
    });
    const shifted = compareResults(controlled(), coded, { mode: 'controlled' });
    expect(shifted.mode).toBe('exploratory');
    expect(shifted.reasons).toContain(
      'The two results do not carry the same residues in the same order (residue 2 is A:2 on the first side ' +
        'and A:2A on the second), so no residue can be matched with certainty.',
    );

    // The same residues in another order are not a correspondence either.
    const reordered = controlled({
      residues: [
        { chain: 'A', resi: '2', resn: 'GLY', score: 5, insCode: '', authChain: 'A', authSeq: 2 },
        { chain: 'A', resi: '1', resn: 'ALA', score: -2, insCode: '', authChain: 'A', authSeq: 1 },
      ],
    });
    const outOfOrder = compareResults(controlled(), reordered, { mode: 'controlled' });
    expect(outOfOrder.mode).toBe('exploratory');
    expect(outOfOrder.reasons).toContain(
      'The two results do not carry the same residues in the same order (residue 1 is A:1 on the first side ' +
        'and A:2 on the second), so no residue can be matched with certainty.',
    );

    // A residue whose full identifier the provider did not report cannot be matched.
    const bare = result({ identity: { authority: 'auth', verified: true, reason: null }, parameters: { groups: [] } });
    const incomplete = compareResults(bare, controlled(), { mode: 'controlled' });
    expect(incomplete.mode).toBe('exploratory');
    expect(incomplete.reasons).toContain(
      'The provider did not report the full residue identifier (numbering authority, chain, sequence number and ' +
        'insertion code) of every residue on the first side, so residues cannot be matched with certainty.',
    );

    // Exploratory still matches them the way it always did.
    expect(compareResults(controlled(), duplicate).rows).toHaveLength(2);
  });

  it('compares like for like and colours every row on one fixed scale', () => {
    const a = result();
    const b = result({ residues: [{ chain: 'A', resi: '1', resn: 'ALA', score: -1 }] });
    const comparison = compareResults(a, b, { range: 2 });
    expect(comparison.comparable).toBe(true);
    expect(comparison.range).toBe(2);
    expect(comparison.totalDelta).toBe(0);
    expect(comparison.rows.map((row) => row.delta)).toEqual([1, null]);
    // One residue is missing on the right; it is reported, never invented.
    expect(comparison.rows[1]).toMatchObject({ a: 5, b: null, delta: null, kind: 'removed' });
    expect(comparison.change).toEqual({ conformation: 1, sequence: 0, added: 0, removed: 1 });
    expect(comparison.caveat).toBe(REU_CAVEAT);
    expect(compareResults(a, null).reasons).toEqual(['Two results are needed to compare.']);
  });

  it('tells a sequence change apart from a conformational one', () => {
    const a = result();
    const b = result({
      residues: [
        { chain: 'A', resi: '1', resn: 'VAL', score: -1 },
        { chain: 'A', resi: '2', resn: 'GLY', score: 5 },
        { chain: 'A', resi: '3', resn: 'SER', score: 2 },
      ],
    });
    const comparison = compareResults(a, b);
    expect(comparison.rows.map((row) => row.kind)).toEqual(['sequence', 'conformation', 'added']);
    expect(comparison.rows[0]).toMatchObject({ resnA: 'ALA', resnB: 'VAL' });
    expect(comparison.change).toEqual({ conformation: 1, sequence: 1, added: 1, removed: 0 });
    expect(comparison.notes).toContain(
      'The two results are not the same sequence: 1 residue changed name, 1 only in the second, 0 only in the first. ' +
        'A Δ across those rows mixes a sequence change with a conformational one.',
    );
  });

  it('clamps a page instead of rejecting it', () => {
    const page = paginate([1, 2, 3, 4, 5], 9, 2);
    expect(page).toEqual({ items: [5], page: 3, pages: 3, total: 5, pageSize: 2 });
    expect(paginate([], 1, 0).pages).toBe(1);
  });

  it('plans batches by size, drops duplicates and reports oversized inputs', () => {
    const plan = planBatches(
      [
        { key: 'a', atoms: 100 },
        { key: 'a', atoms: 100 },
        { key: 'b', atoms: 50 },
        { key: 'c', atoms: 20_000 },
      ],
      { maxBatch: 16, maxAtoms: 10_000, maxAtomsPerBatch: 120 },
    );
    expect(plan.total).toBe(4);
    expect(plan.duplicates).toBe(1);
    expect(plan.oversized.map((entry) => entry.item.key)).toEqual(['c']);
    expect(plan.batches.map((batch) => batch.map((entry) => entry.item.key))).toEqual([['a'], ['b']]);
    // The duplicate keeps the position it was planned for.
    expect(plan.batches[0][0].positions).toEqual([0, 1]);
  });

  it('flattens a batch result into one row per input', () => {
    const entries: TmolBatchEntry[] = [
      { index: 0, ok: true, error: null, result: result() },
      { index: 1, ok: false, error: 'Invalid atom', result: null },
    ];
    const summary = batchSummary('tmol.score', entries, 1);
    expect(summary.inputs).toBe(2);
    expect(summary.succeeded).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.duplicates).toBe(1);
    expect(summary.rows[0]).toMatchObject({ ok: true, totalScore: 3, inputSha256: 'a'.repeat(64) });
    expect(summary.rows[1]).toMatchObject({ ok: false, error: 'Invalid atom', totalScore: null });
  });

  it('formats a missing size as a dash', () => {
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe('2.0 GB');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(null)).toBe('—');
  });
});

describe('export', () => {
  const provenance = {
    objectName: '1ubq',
    objectId: 'obj-1',
    revision: 2,
    jobId: 'job-9',
    exportedAt: '2026-12-22T00:00:00.000Z',
  };

  it('carries the source of the numbers', () => {
    expect(provenanceRows(result(), provenance)).toContainEqual(['operation', 'tmol.score']);
    expect(provenanceRows(result(), provenance)).toContainEqual(['input_sha256', 'a'.repeat(64)]);
    expect(provenanceRows(result(), provenance)).toContainEqual(['job_id', 'job-9']);
    expect(provenanceRows(result(), provenance)).toContainEqual(['revision', '2']);
  });

  it('writes a CSV whose header is the provenance and whose rows are the residues', () => {
    const file = buildResidueCsv(result(), provenance);
    expect(file.filename).toBe('1ubq_tmol-score_residues.csv');
    const lines = file.text.split('\r\n');
    expect(lines[0]).toBe('# object: 1ubq');
    expect(lines).toContain('# exported_at: 2026-12-22T00:00:00.000Z');
    expect(lines).toContain('chain,resi,resn,score');
    expect(lines).toContain('A,1,ALA,-2');
    expect(lines).toContain('A,2,GLY,5');
  });

  it('escapes a residue name that would break the CSV', () => {
    const file = buildResidueCsv(
      result({ residues: [{ chain: 'A', resi: '1', resn: 'A,B', score: 1 }] }),
      provenance,
    );
    expect(file.text).toContain('A,1,"A,B",1');
  });

  it('keeps the whole result in JSON next to its provenance', () => {
    const file = buildResultJson(result(), provenance);
    expect(file.filename).toBe('1ubq_tmol-score.json');
    const parsed = JSON.parse(file.text);
    expect(parsed.provenance.object).toBe('1ubq');
    expect(parsed.provenance.score_function).toBe('beta2016');
    expect(parsed.result.residues).toHaveLength(2);
    expect(parsed.result.parseMs).toBe(1.5);
  });

  it('leaves a field the provider did not send empty', () => {
    const rows = provenanceRows(result({ device: undefined, tmolVersion: undefined }), provenance);
    expect(rows).toContainEqual(['device', '']);
    expect(rows).toContainEqual(['tmol', '']);
  });
});
