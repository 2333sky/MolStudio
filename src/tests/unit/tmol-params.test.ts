import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TMOL_SEED,
  buildTmolTask,
  normalizeResidueName,
  parseResidueRef,
  parseResidueRefs,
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
    const values = params(['seed=7', 'residues=[A:3,A:4]'], 'repack');
    expect(values.settings).toEqual({ seed: 7 });
    expect(values.residues).toEqual([{ chain: 'A', resi: '3' }, { chain: 'A', resi: '4' }]);
    expect(values.repackAll).toBe(false);
    expect(params(['all=true'], 'repack').repackAll).toBe(true);
  });

  it('reads minimize and relax settings', () => {
    expect(params(['space=chi', 'iterations=250'], 'minimize').settings).toEqual({
      space: 'chi',
      max_iterations: 250,
    });
    expect(params(['repeats=3'], 'relax').settings).toEqual({ num_repeats: 3 });
  });

  it('rejects a setting that does not apply to the verb', () => {
    expect(() => params(['shell=8'], 'score')).toThrow(/does not apply/);
    expect(() => params(['shell=8'], 'repack')).toThrow(/does not apply/);
    expect(() => params(['space=chi'], 'repack')).toThrow(/does not apply/);
    expect(() => params(['repeats=3'], 'minimize')).toThrow(/does not apply/);
  });

  it('rejects unknown keys, bad numbers and out-of-range values', () => {
    expect(() => params(['nope=1'], 'score')).toThrow(/unknown option/);
    // The provider has no chi-sampling knob; the old alias must not linger.
    expect(() => params(['chi=3'], 'repack')).toThrow(/unknown option/);
    expect(() => params(['seed=abc'], 'score')).toThrow(/expects a number/);
    expect(() => params(['seed=1.5'], 'score')).toThrow(/whole number/);
    expect(() => params(['shell=99'], 'mutate')).toThrow(/between 0 and 30/);
    expect(() => params(['space=torsion'], 'minimize')).toThrow(/cartesian or chi/);
    expect(() => params(['format=xyz'], 'score')).toThrow(/pdb or cif/);
    expect(() => params(['repeats=9'], 'relax')).toThrow(/between 1 and 8/);
    expect(() => params(['all=maybe'], 'repack')).toThrow(/true or false/);
    expect(() => params(['residues=[25]'], 'repack')).toThrow(/chain:resi/);
  });

  it('refuses selector combinations the provider would refuse', () => {
    expect(() => params(['residues=A:3', 'all=true'], 'repack')).toThrow(/not both/);
    expect(() => params(['mutations=A:3:VAL', 'shell=6', 'all=true'], 'mutate')).toThrow(/not both/);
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
    expect(parseResidueRef('A:102A')).toEqual({ chain: 'A', resi: '102A' });
    expect(parseResidueRef('  ')).toBeNull();
    expect(parseResidueRef('25')).toBeNull();
  });

  it('reads a residue list, insertion codes included', () => {
    expect(parseResidueRefs('[A:3, B:102A]')).toEqual([
      { chain: 'A', resi: '3' },
      { chain: 'B', resi: '102A' },
    ]);
    expect(() => parseResidueRefs('')).toThrow(/no residue given/);
  });
});

describe('buildTmolTask', () => {
  it('is flat, carries a seed and only the settings that apply', () => {
    const task = buildTmolTask({
      action: 'repack',
      structure: 'PDB TEXT',
      inputFormat: 'pdb',
      settings: { seed: 3, space: 'chi' },
      outputFormat: 'pdb',
      residues: [{ chain: 'A', resi: '3' }],
    });
    expect(task).toEqual({
      operation: 'tmol.repack',
      seed: 3,
      structure: 'PDB TEXT',
      input_format: 'pdb',
      output_format: 'pdb',
      repack: [{ chain: 'A', resi: '3' }],
    });
  });

  it('defaults the seed and maps every action onto its operation', () => {
    const base = { structure: 'x', inputFormat: 'pdb' as const, settings: {}, outputFormat: 'pdb' as const };
    expect(buildTmolTask({ ...base, action: 'score' }).operation).toBe('tmol.score');
    expect(buildTmolTask({ ...base, action: 'gradients' }).operation).toBe('tmol.gradients');
    expect(buildTmolTask({ ...base, action: 'repack' }).operation).toBe('tmol.repack');
    expect(buildTmolTask({ ...base, action: 'minimize' }).operation).toBe('tmol.minimize');
    expect(buildTmolTask({ ...base, action: 'relax' }).operation).toBe('tmol.relax');
    expect(buildTmolTask({ ...base, action: 'mutate', substitutions: [] }).operation).toBe('tmol.edit');
    expect(buildTmolTask({ ...base, action: 'score' }).seed).toBe(DEFAULT_TMOL_SEED);
  });

  it('carries the edit parameters that apply and nothing else', () => {
    expect(
      buildTmolTask({
        action: 'mutate',
        structure: 'x',
        inputFormat: 'cif',
        settings: { seed: 2, shell_angstrom: 6 },
        outputFormat: 'cif',
        substitutions: [{ chain: 'A', resi: '3', to: 'VAL' }],
      }),
    ).toEqual({
      operation: 'tmol.edit',
      seed: 2,
      structure: 'x',
      input_format: 'cif',
      output_format: 'cif',
      replacements: [{ chain: 'A', resi: '3', to: 'VAL' }],
      shell_angstrom: 6,
    });
    expect(
      buildTmolTask({
        action: 'relax',
        structure: 'x',
        inputFormat: 'pdb',
        settings: { num_repeats: 3, max_iterations: 50 },
        outputFormat: 'pdb',
        repackAll: true,
      }),
    ).toEqual({
      operation: 'tmol.relax',
      seed: DEFAULT_TMOL_SEED,
      structure: 'x',
      input_format: 'pdb',
      output_format: 'pdb',
      repack_all: true,
      num_repeats: 3,
      max_iterations: 50,
    });
    expect(
      buildTmolTask({
        action: 'minimize',
        structure: 'x',
        inputFormat: 'pdb',
        settings: { space: 'cartesian', max_iterations: 50, num_repeats: 4 },
        outputFormat: 'cif',
      }),
    ).toEqual({
      operation: 'tmol.minimize',
      seed: DEFAULT_TMOL_SEED,
      structure: 'x',
      input_format: 'pdb',
      output_format: 'cif',
      space: 'cartesian',
      max_iterations: 50,
    });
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
    expect(
      tmolCommandLine({ action: 'relax', objectName: '1ubq', settings: { num_repeats: 3 } }),
    ).toBe('tmol relax, 1ubq, repeats=3');
  });

  it('brackets a substitution list so commas survive argument splitting', () => {
    const line = tmolCommandLine({
      action: 'mutate',
      objectName: '1ubq',
      settings: { shell_angstrom: 6 },
      substitutions: [
        { chain: 'A', resi: '25', to: 'VAL' },
        { chain: 'B', resi: '30', to: 'LEU' },
      ],
    });
    expect(line).toBe('tmol mutate, 1ubq, shell=6, mutations=[A:25:VAL,B:30:LEU]');
  });

  it('names the artifact format only when the caller chose one', () => {
    expect(tmolCommandLine({ action: 'score', objectName: '1ubq', outputFormat: null })).toBe(
      'tmol score, 1ubq',
    );
    expect(tmolCommandLine({ action: 'score', objectName: '1ubq', outputFormat: 'cif' })).toBe(
      'tmol score, 1ubq, format=cif',
    );
  });
});
