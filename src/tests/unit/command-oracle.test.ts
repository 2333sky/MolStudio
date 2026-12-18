import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { AtomSelection } from '@/domain/atoms';
import type { DomainState } from '@/domain/state';
import { StudioSession } from '@/stores/session';

interface CommandScenario {
  name: string;
  fixture: string;
  objectName?: string;
  commands: string[];
  compare: string[];
  count?: string;
  background?: boolean;
}

interface Snapshot {
  objects: { name: string; enabled: boolean }[];
  atoms: { count: number; sha256: string };
  reps: Record<string, { count: number; sha256: string }>;
  colors: { count: number; sha256: string };
  labels: { count: number; sha256: string };
  namedSelections: { name: string; atoms: { count: number; sha256: string } }[];
  currentSelection: { count: number; sha256: string };
  background: string | null;
  measurements: { name: string; kind: string; exists: boolean; value: number | null }[];
  count?: number;
  displayNames?: string[];
}

interface OracleScenario {
  commands: string[];
  snapshot?: Snapshot;
  error?: string;
}

interface OracleFile {
  source: string;
  fixtures: Record<string, { bytes: number; sha256: string }>;
  scenarios: Record<string, OracleScenario>;
}

const ROOT = process.cwd();
const SCENARIOS = JSON.parse(
  readFileSync(resolve(ROOT, 'tests/oracle/commands.json'), 'utf8'),
) as CommandScenario[];
const ORACLE = JSON.parse(
  readFileSync(resolve(ROOT, 'tests/oracle/command-oracle.json'), 'utf8'),
) as OracleFile;
const FIXTURES = resolve(ROOT, 'tests/fixtures/selection');

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

function sha256Lines(lines: Iterable<string>): { count: number; sha256: string } {
  const sorted = [...lines].sort();
  return {
    count: sorted.length,
    sha256: createHash('sha256').update(sorted.join('\n')).digest('hex'),
  };
}

function fullKey(objectId: string, atom: DomainState['objects'][number]['atoms'][number]): string {
  return [
    objectId,
    atom.segi || '',
    atom.chain,
    atom.resi,
    atom.name,
    atom.altloc || '',
    atom.elem.toUpperCase(),
    atom.id,
  ].join('|');
}

function selectionLines(sel: AtomSelection, domain: DomainState): string[] {
  const lines: string[] = [];
  for (const obj of domain.objects) {
    const keys = sel.get(obj.id);
    if (!keys) continue;
    for (const key of keys) {
      const atom = obj.byKey.get(key);
      if (atom) lines.push(fullKey(obj.id, atom));
    }
  }
  return lines;
}

function objectAtomsLines(obj: DomainState['objects'][number]): string[] {
  return obj.atoms.map((atom) => fullKey(obj.id, atom));
}

function snapshot(domain: DomainState): Snapshot {
  const objects = [...domain.objects]
    .map((obj) => ({ name: obj.id, enabled: domain.objectVisible.get(obj.id) !== false }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const atoms = sha256Lines(domain.objects.flatMap(objectAtomsLines));

  const reps: Snapshot['reps'] = {};
  for (const rep of ['cartoon', 'sticks', 'spheres', 'surface', 'lines'] as const) {
    const lines: string[] = [];
    for (const obj of domain.objects) {
      const selected = domain.masks.get(obj.id)?.[rep];
      if (!selected) continue;
      for (const key of selected) {
        const atom = obj.byKey.get(key);
        if (atom) lines.push(fullKey(obj.id, atom));
      }
    }
    reps[rep] = sha256Lines(lines);
  }

  const colorLines: string[] = [];
  const labelLines: string[] = [];
  for (const obj of domain.objects) {
    const colorMap = domain.colors.get(obj.id);
    if (colorMap) {
      for (const [key, hex] of colorMap) {
        const atom = obj.byKey.get(key);
        if (atom) colorLines.push(`${fullKey(obj.id, atom)}=${hex.toLowerCase()}`);
      }
    }
    const labelMap = domain.labels.get(obj.id);
    if (labelMap) {
      for (const [key, label] of labelMap) {
        const atom = obj.byKey.get(key);
        if (atom && label) labelLines.push(`${fullKey(obj.id, atom)}=${label}`);
      }
    }
  }

  const namedSelections = [...domain.selections]
    .map((sel) => ({ name: sel.name, atoms: sha256Lines(selectionLines(sel.members, domain)) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const currentSelection = sha256Lines(selectionLines(domain.currentSelection, domain));

  const measurements = [...domain.measurements]
    .map((m) => ({
      name: m.name,
      kind: m.kind,
      exists: true,
      value: Number(m.value.toFixed(2)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const background =
    domain.lighting.background === 'white' ? '#ffffff' : domain.lighting.background.toLowerCase();

  return {
    objects,
    atoms,
    reps,
    colors: sha256Lines(colorLines),
    labels: sha256Lines(labelLines),
    namedSelections,
    currentSelection,
    background,
    measurements,
    displayNames: domain.objects.map((o) => o.name).sort(),
  };
}

function oracleDisplayNames(snap: Snapshot): string[] {
  return snap.objects.map((o) => o.name).sort();
}

describe('P0 command oracle against PyMOL', () => {
  it('records the fixed oracle version and fixture hashes', () => {
    expect(ORACLE.source).toMatch(/^PyMOL /);
    for (const [fixture, meta] of Object.entries(ORACLE.fixtures)) {
      const bytes = readFileSync(resolve(FIXTURES, fixture));
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(meta.sha256);
      expect(bytes.length).toBe(meta.bytes);
    }
  });

  for (const scenario of SCENARIOS) {
    it(`${scenario.name} matches PyMOL`, async () => {
      const expected = ORACLE.scenarios[scenario.name];
      expect(expected, 'missing oracle scenario').toBeTruthy();
      expect(expected.error).toBeUndefined();

      const session = new StudioSession();
      const text = readFileSync(resolve(FIXTURES, scenario.fixture), 'utf8');
      await session.openPdbText(text, scenario.fixture);
      const loaded = domainOf(session).objects[0];
      expect(loaded.id).toBe(scenario.objectName ?? scenario.fixture.replace(/\.(pdb|cif|mmcif)$/i, ''));

      let lastCountMessage = '';
      for (const line of scenario.commands) {
        const outcome = await session.executeCommand(line);
        expect(outcome.status, `${scenario.name}: ${line}`).not.toBe('error');
        if (line.startsWith('count_atoms')) lastCountMessage = outcome.message;
      }

      const actual = snapshot(domainOf(session));
      if (scenario.count !== undefined) {
        const match = /(\d+) atoms/.exec(lastCountMessage);
        expect(match, `no atom count in '${lastCountMessage}'`).not.toBeNull();
        actual.count = Number(match![1]);
      }

      const expectedSnap = expected.snapshot!;
      for (const field of scenario.compare) {
        if (field === 'displayNames') {
          expect(actual.displayNames, `${scenario.name}: displayNames`).toEqual(
            oracleDisplayNames(expectedSnap),
          );
          continue;
        }
        expect(
          (actual as unknown as Record<string, unknown>)[field],
          `${scenario.name}: ${field}`,
        ).toEqual((expectedSnap as unknown as Record<string, unknown>)[field]);
      }
    });
  }
});
