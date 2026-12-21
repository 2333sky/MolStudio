import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TMOL_SEED,
  buildTmolTask,
  normalizeResidueName,
  parseResidueRef,
  parseSubstitution,
  parseSubstitutions,
  readTmolParams,
  splitTmolArgs,
} from '@/tmol/params';
import { tmolCommandLine } from '@/tmol/command';

/**
 * Argument grammar of `tmol <verb> [object[, key=value …]]`: what is accepted,
 * what is rejected, and which settings end up in the flat task.
 */

function params(args: string[], verb: string) {
  return readTmolParams(splitTmolArgs(args, 'tmol').options, verb, 'tmol');
}

describe('splitTmolArgs', () => {
  it('reads one positional and key=value pairs', () => {
    const parsed = splitTmolArgs(['1ubq', 'seed=42', 'shell=8.5']);
    expect(parsed.object).toBe('1ubq');
    expect([...parsed.options.entries()]).toEqual([
      ['seed', '42'],
      ['shell', '8.5'],
    ]);
  });

  it('accepts a command with no object', () => {
    const parsed = splitTmolArgs(['seed=1']);
    expect(parsed.object).toBeNull();
    expect(parsed.options.get('seed')).toBe('1');
  });

  it('rejects a second positional and a repeated key', () => {
    expect(() => splitTmolArgs(['a', 'b'])).toThrow(/unexpected argument/);
    expect(() => splitTmolArgs(['seed=1', 'seed=2'])).toThrow(/given twice/);
  });
});

describe('readTmolParams', () => {
  it('maps aliases onto the typed settings', () => {
    const values = params(['seed=7', 'shell=8', 'chi=3'], 'repack');
    expect(values.settings).toEqual({ seed: 7, shell_angstrom: 8, chi_iterations: 3 });
  });

  it('reads minimize settings', () => {
    const values = params(['space=chi', 'iterations=250'], 'minimize');
    expect(values.settings).toEqual({ space: 'chi', max_iterations: 250 });
  });

  it('rejects a setting that does not apply to the verb', () => {
    expect(() => params(['shell=8'], 'score')).toThrow(/does not apply/);
    expect(() => params(['space=chi'], 'repack')).toThrow(/does not apply/);
  });

  it('rejects unknown keys, bad numbers and out-of-range values', () => {
    expect(() => params(['nope=1'], 'score')).toThrow(/unknown option/);
    expect(() => params(['seed=abc'], 'score')).toThrow(/expects a number/);
    expect(() => params(['seed=1.5'], 'score')).toThrow(/whole number/);
    expect(() => params(['shell=99'], 'repack')).toThrow(/between 0 and 30/);
    expect(() => params(['space=torsion'], 'minimize')).toThrow(/cartesian or chi/);
    expect(() => params(['format=xyz'], 'score')).toThrow(/pdb or cif/);
  });

  it('requires a substitution for mutate', () => {
    expect(() => params([], 'mutate')).toThrow(/at least one substitution/);
    expect(params(['mutations=A:25:VAL'], 'mutate').substitutions).toEqual([
      { chain: 'A', resi: '25', to: 'VAL' },
    ]);
  });

  it('reads the colour range and the revision number', () => {
    expect(params(['range=2.5'], 'color').range).toBe(2.5);
    expect(params(['revision=3'], 'show').revision).toBe(3);
    expect(() => params(['range=0'], 'color')).toThrow(/greater than 0/);
  });
});

describe('substitutions', () => {
  it('accepts explicit, one-letter and compact forms', () => {
    expect(parseSubstitution('A:25:VAL')).toEqual({ chain: 'A', resi: '25', to: 'VAL' });
    expect(parseSubstitution('A:25:V')).toEqual({ chain: 'A', resi: '25', to: 'VAL' });
    expect(parseSubstitution('A25V')).toEqual({ chain: 'A', resi: '25', to: 'VAL' });
    expect(parseSubstitution('B30LEU')).toEqual({ chain: 'B', resi: '30', to: 'LEU' });
  });

  it('rejects malformed tokens', () => {
    expect(() => parseSubstitution('A:25')).toThrow(/chain:resi:to/);
    expect(() => parseSubstitution('')).toThrow(/empty substitution/);
    expect(() => normalizeResidueName('XYZ1')).toThrow(/three-letter/);
    expect(() => normalizeResidueName('J')).toThrow(/unknown residue/);
  });

  it('reads a bracketed list', () => {
    expect(parseSubstitutions('[A:25:VAL, B:30:LEU]')).toEqual([
      { chain: 'A', resi: '25', to: 'VAL' },
      { chain: 'B', resi: '30', to: 'LEU' },
    ]);
  });

  it('parses a residue reference for the panel', () => {
    expect(parseResidueRef('A:25')).toEqual({ chain: 'A', resi: '25' });
    expect(parseResidueRef('A25')).toEqual({ chain: 'A', resi: '25' });
    expect(parseResidueRef('  ')).toBeNull();
    expect(parseResidueRef('25')).toBeNull();
  });
});

describe('buildTmolTask', () => {
  it('is flat, carries a seed and only the settings that apply', () => {
    const task = buildTmolTask({
      action: 'repack',
      pdb: 'PDB TEXT',
      settings: { seed: 3, shell_angstrom: 8, space: 'chi' },
      outputFormat: 'pdb',
    });
    expect(task).toEqual({
      operation: 'tmol.edit',
      seed: 3,
      output_format: 'pdb',
      pdb: 'PDB TEXT',
      shell_angstrom: 8,
    });
  });

  it('defaults the seed and maps the four actions onto operations', () => {
    const base = { pdb: 'x', settings: {}, outputFormat: 'pdb' as const };
    expect(buildTmolTask({ ...base, action: 'score' }).operation).toBe('tmol.score');
    expect(buildTmolTask({ ...base, action: 'repack' }).operation).toBe('tmol.edit');
    expect(buildTmolTask({ ...base, action: 'minimize' }).operation).toBe('tmol.minimize');
    expect(buildTmolTask({ ...base, action: 'mutate', substitutions: [] }).operation).toBe('tmol.edit');
    expect(buildTmolTask({ ...base, action: 'score' }).seed).toBe(DEFAULT_TMOL_SEED);
  });

  it('accepts an artifact reference as the structure', () => {
    const task = buildTmolTask({
      action: 'minimize',
      pdb: { job_id: 'job-1', artifact: 'final.pdb' },
      settings: { space: 'cartesian', max_iterations: 50 },
      outputFormat: 'cif',
    });
    expect(task.pdb).toEqual({ job_id: 'job-1', artifact: 'final.pdb' });
    expect(task.output_format).toBe('cif');
    expect(task.space).toBe('cartesian');
    expect(task.max_iterations).toBe(50);
  });
});

describe('tmolCommandLine', () => {
  it('quotes the object name and only passes applicable settings', () => {
    expect(
      tmolCommandLine({
        action: 'minimize',
        objectName: 'my protein',
        settings: { seed: 2, shell_angstrom: 8, space: 'chi' },
      }),
    ).toBe('tmol minimize, "my protein", seed=2, space=chi');
  });

  it('brackets a substitution list so commas survive argument splitting', () => {
    const line = tmolCommandLine({
      action: 'mutate',
      objectName: '1ubq',
      substitutions: [
        { chain: 'A', resi: '25', to: 'VAL' },
        { chain: 'B', resi: '30', to: 'LEU' },
      ],
    });
    expect(line).toBe('tmol mutate, 1ubq, mutations=[A:25:VAL,B:30:LEU]');
  });
});
