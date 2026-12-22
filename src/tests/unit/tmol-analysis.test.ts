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

  it('refuses a controlled comparison until the correspondence is verified', () => {
    const a = result();
    const b = result({ seed: 2, device: 'cuda:0', tmolVersion: '1.2.0', torchVersion: '2.16.0+cpu' });
    const controlled = compareResults(a, b, { mode: 'controlled' });
    expect(controlled.comparable).toBe(false);
    expect(controlled.reasons).toEqual([
      'Different devices: cpu and cuda:0.',
      'Different seeds: 1 and 2.',
      'Different TMol versions: 1.1.0 and 1.2.0.',
      'Different PyTorch versions: 2.15.0+cpu and 2.16.0+cpu.',
      UNVERIFIED,
    ]);
    expect(controlled.notes).toEqual([]);

    const verified = { authority: 'auth', verified: true, reason: null };
    const same = compareResults(
      result({ identity: verified }),
      result({ identity: verified }),
      { mode: 'controlled' },
    );
    expect(same.comparable).toBe(true);
    expect(same.reasons).toEqual([]);

    // Same parameters, but the two sides were numbered by different authorities.
    const mixed = compareResults(
      result({ identity: verified }),
      result({ identity: { authority: 'label', verified: true, reason: null } }),
      { mode: 'controlled' },
    );
    expect(mixed.comparable).toBe(false);
    expect(mixed.reasons).toEqual(['Different numbering authorities: auth and label.']);

    // A controlled comparison with no authority reported cannot match residues.
    const unknown = compareResults(
      result({ identity: { authority: null, verified: true, reason: null } }),
      result({ identity: verified }),
      { mode: 'controlled' },
    );
    expect(unknown.comparable).toBe(false);
    expect(unknown.reasons).toEqual([
      'The provider did not report which numbering authority it used, so chain and residue numbers cannot be compared.',
    ]);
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
