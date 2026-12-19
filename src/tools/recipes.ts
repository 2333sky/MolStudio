import {
  selectionIsEmpty,
  selectionSize,
  type AtomSelection,
} from '../domain/atoms';
import type { DomainObject, DomainState } from '../domain/state';
import type { RecipeInfo, TargetRef } from '../domain/types';

export interface CompiledRecipe {
  id: string;
  title: string;
  commands: string[];
  /** Recipe should open the Results drawer when it finishes (ligand-interactions). */
  openResults?: boolean;
}

export interface RecipeStateView {
  objects: Pick<DomainObject, 'id' | 'name' | 'atoms' | 'hasPlddt' | 'ligandInstances'>[];
  currentSelection: AtomSelection;
}

function quoteValue(value: string): string {
  if (/^[A-Za-z0-9_.:]+$/.test(value)) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

interface LigandChoice {
  objectId: string;
  chain: string;
  resi: string;
  resn: string;
  label: string;
}

function ligandKey(objectId: string, chain: string, resi: string, resn: string): string {
  return `${objectId}|${chain}|${resi}|${resn}`;
}

function enumerateLigands(state: RecipeStateView): LigandChoice[] {
  const out: LigandChoice[] = [];
  const seen = new Set<string>();
  for (const obj of state.objects) {
    for (const inst of obj.ligandInstances) {
      const key = ligandKey(obj.id, inst.chain, inst.resi, inst.resn);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        objectId: obj.id,
        chain: inst.chain,
        resi: inst.resi,
        resn: inst.resn,
        label: `${inst.resn} ${inst.resi}${inst.chain ? ` (chain ${inst.chain})` : ''} · ${obj.name}`,
      });
    }
  }
  return out;
}

function ligandExpression(lig: LigandChoice): string {
  const parts = [`object ${quoteValue(lig.objectId)}`, `resn ${quoteValue(lig.resn)}`, `resi ${lig.resi}`];
  if (lig.chain) parts.push(`chain ${quoteValue(lig.chain)}`);
  return parts.join(' and ');
}

/**
 * Decide which ligand a recipe should target. When the user's current selection
 * touches exactly one ligand instance that is used; otherwise only a structure
 * with exactly one ligand is auto-selected (never a silent guess among several).
 */
function resolveRecipeLigand(
  state: RecipeStateView,
): { ligand: LigandChoice } | { error: string } {
  const ligands = enumerateLigands(state);
  if (ligands.length === 0) {
    return { error: 'No ligand found: load a structure containing a non-polymer organic residue.' };
  }
  if (!selectionIsEmpty(state.currentSelection)) {
    const lookup = new Map<string, LigandChoice>();
    for (const lig of ligands) lookup.set(ligandKey(lig.objectId, lig.chain, lig.resi, lig.resn), lig);
    const touched = new Set<string>();
    let nonLigand = false;
    for (const obj of state.objects) {
      const keys = state.currentSelection.get(obj.id);
      if (!keys || keys.size === 0) continue;
      const atomByKey = new Map(obj.atoms.map((a) => [a.key, a]));
      for (const key of keys) {
        const atom = atomByKey.get(key);
        if (!atom || !atom.isOrganic) {
          nonLigand = true;
          continue;
        }
        touched.add(ligandKey(obj.id, atom.chain, atom.resi, atom.resn));
      }
    }
    if (touched.size === 1 && !nonLigand) {
      const only = [...touched][0];
      const hit = lookup.get(only);
      if (hit) return { ligand: hit };
    }
  }
  if (ligands.length === 1) return { ligand: ligands[0] };
  const labels = ligands.slice(0, 4).map((l) => l.label).join('; ');
  return {
    error: `Recipe requires a target ligand: ${ligands.length} ligands found (${labels}${ligands.length > 4 ? '; …' : ''}). Select one ligand residue and run the recipe again.`,
  };
}

function ligandPocketCommands(lig: LigandChoice): string[] {
  return [
    'hide everything',
    'show cartoon, polymer',
    'color gray80, polymer',
    `select ligand, ${ligandExpression(lig)}`,
    'show sticks, ligand',
    'color yellow, ligand',
    'select pocket, byres (polymer within 5 of ligand)',
    'show sticks, pocket',
    'color cyan, pocket',
    'count_atoms pocket',
    'zoom ligand, 8',
    'bg_color white',
  ];
}

// Muted, print-friendly chain palette in the spirit of Baker-lab / IPD figures:
// soft desaturated hues that stay separable on white without neon contrast.
const PUBLICATION_CHAIN_COLORS = [
  '#6f9fd8', // dusty blue
  '#e2908f', // salmon
  '#8fc79a', // sage
  '#dfc06a', // sand
  '#a996d6', // lavender
  '#7fc7c0', // muted teal
  '#d5a2bd', // rose
  '#a9bd7f', // moss
];

// Element (CPK-style) colors for ligand sticks, tuned for white backgrounds.
const PUBLICATION_ELEMENT_COLORS: Record<string, string> = {
  H: '#d9d9d9',
  C: '#8a8f98',
  N: '#3b5bdb',
  O: '#e03131',
  S: '#d9a520',
  P: '#e8710a',
  F: '#69b34c',
  CL: '#37b24d',
  BR: '#a62929',
  I: '#7048e8',
};

function publicationCommands(state: RecipeStateView): string[] {
  const commands: string[] = ['hide everything', 'show cartoon, polymer'];
  const seen = new Set<string>();
  let colorIndex = 0;
  for (const obj of state.objects) {
    const chains: string[] = [];
    for (const atom of obj.atoms) {
      if (!atom.isPolymer) continue;
      if (!chains.includes(atom.chain)) chains.push(atom.chain);
    }
    for (const chain of chains) {
      const key = `${obj.id}|${chain}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const color = PUBLICATION_CHAIN_COLORS[colorIndex % PUBLICATION_CHAIN_COLORS.length];
      colorIndex++;
      const chainTerm = chain ? `chain ${quoteValue(chain)}` : 'not chain *';
      commands.push(`color ${quoteValue(color)}, (object ${quoteValue(obj.id)} and ${chainTerm})`);
    }
  }
  // Ligands as clean element-colored sticks, the way published design figures
  // highlight bound small molecules against the pastel cartoon.
  const organicElements = new Set<string>();
  for (const obj of state.objects) {
    for (const atom of obj.atoms) {
      if (atom.isOrganic) organicElements.add(atom.elem.toUpperCase());
    }
  }
  if (organicElements.size > 0) {
    commands.push('show sticks, organic', 'set stick_radius, 0.16');
    for (const elem of [...organicElements].sort()) {
      const color = PUBLICATION_ELEMENT_COLORS[elem] ?? '#b8c0cc';
      commands.push(`color ${quoteValue(color)}, (organic and elem ${elem})`);
    }
  }
  commands.push(
    'bg_color white',
    'style lighting, publication',
    'set orthoscopic, on',
    'clip off',
    'zoom all',
  );
  return commands;
}

const PLDDT_BINS: { min: number; color: string; name: string }[] = [
  { min: 90, color: '#0053d6', name: 'very high' },
  { min: 70, color: '#65b0f6', name: 'confident' },
  { min: 50, color: '#ffdb00', name: 'low' },
  { min: 0, color: '#ff7d45', name: 'very low' },
];

function plddtBin(value: number): number {
  for (let i = 0; i < PLDDT_BINS.length; i++) {
    if (value >= PLDDT_BINS[i].min) return i;
  }
  return PLDDT_BINS.length - 1;
}

function plddtCommands(state: RecipeStateView): string[] {
  const commands: string[] = ['hide everything', 'show cartoon, polymer', 'bg_color white'];
  for (const obj of state.objects) {
    if (!obj.hasPlddt) continue;
    // Mean B-factor (pLDDT) per residue, then group residues of each chain into bins.
    const residueValues = new Map<string, { chain: string; resi: string; sum: number; count: number }>();
    for (const atom of obj.atoms) {
      if (!atom.isPolymer) continue;
      const key = `${atom.chain}|${atom.resi}`;
      const entry = residueValues.get(key);
      if (entry) {
        entry.sum += atom.bfactor;
        entry.count += 1;
      } else {
        residueValues.set(key, { chain: atom.chain, resi: atom.resi, sum: atom.bfactor, count: 1 });
      }
    }
    const grouped = new Map<string, Map<string, { chain: string; resis: string[] }>>();
    for (const entry of residueValues.values()) {
      const mean = entry.count > 0 ? entry.sum / entry.count : 0;
      const bin = PLDDT_BINS[plddtBin(mean)].color;
      let byChain = grouped.get(bin);
      if (!byChain) {
        byChain = new Map();
        grouped.set(bin, byChain);
      }
      let row = byChain.get(entry.chain);
      if (!row) {
        row = { chain: entry.chain, resis: [] };
        byChain.set(entry.chain, row);
      }
      row.resis.push(entry.resi);
    }
    for (const bin of PLDDT_BINS) {
      const byChain = grouped.get(bin.color);
      if (!byChain) continue;
      for (const row of byChain.values()) {
        const parts = [`object ${quoteValue(obj.id)}`];
        if (row.chain) parts.push(`chain ${quoteValue(row.chain)}`);
        // Only plain numeric resis can live in a resi value list; use per-residue commands otherwise.
        const numeric = row.resis.every((r) => /^\d+$/.test(r));
        if (numeric) {
          parts.push(`resi ${row.resis.join('+')}`);
          commands.push(`color ${quoteValue(bin.color)}, (${parts.join(' and ')})`);
        } else {
          for (const resi of row.resis) {
            const per = [...parts, `resi ${resi}`];
            commands.push(`color ${quoteValue(bin.color)}, (${per.join(' and ')})`);
          }
        }
      }
    }
  }
  return commands;
}

const RECIPE_DEFS: {
  id: string;
  title: string;
  category: RecipeInfo['category'];
  description: string;
}[] = [
  {
    id: 'ligand-pocket-view',
    title: 'Ligand Pocket View',
    category: 'ligand',
    description:
      'Cartoon polymer + ligand sticks + 5 Å byres pocket (cyan), counts the pocket atoms and zooms on the ligand.',
  },
  {
    id: 'publication-cartoon',
    title: 'Publication Cartoon',
    category: 'publication',
    description:
      'Baker-lab figure style: pastel per-chain cartoon, element-colored ligand sticks, white background, ambient occlusion and an orthographic fitted camera.',
  },
  {
    id: 'plddt-confidence',
    title: 'pLDDT Confidence',
    category: 'confidence',
    description:
      'Cartoon colored by AlphaFold/ESMFold pLDDT confidence bins (very high, confident, low, very low).',
  },
  {
    id: 'ligand-interactions',
    title: 'Ligand Interactions',
    category: 'ligand',
    description:
      'Ligand pocket view plus classified ligand–protein contacts and an opened Results panel.',
  },
];

function plddtReason(state: RecipeStateView): string | undefined {
  if (state.objects.length === 0) return 'Load a structure with pLDDT confidence data first.';
  if (state.objects.some((o) => o.hasPlddt)) return undefined;
  return `${state.objects[0].name} has no pLDDT confidence data`;
}

export function listRecipes(state: RecipeStateView): RecipeInfo[] {
  const ligandCheck = resolveRecipeLigand(state);
  return RECIPE_DEFS.map((def) => {
    if (def.id === 'plddt-confidence') {
      const reason = plddtReason(state);
      return {
        ...def,
        available: !reason,
        reason,
      };
    }
    if (def.id === 'ligand-pocket-view' || def.id === 'ligand-interactions') {
      const available = 'ligand' in ligandCheck;
      return {
        ...def,
        available,
        reason: available ? undefined : (ligandCheck as { error: string }).error,
      };
    }
    return { ...def, available: state.objects.length > 0, reason: state.objects.length ? undefined : 'Load a structure first.' };
  });
}

export function compileRecipe(id: string, state: RecipeStateView): CompiledRecipe {
  const def = RECIPE_DEFS.find((r) => r.id === id);
  if (!def) {
    throw new Error(
      `Unknown recipe '${id}'. Supported recipes: ${RECIPE_DEFS.map((r) => r.id).join(', ')}.`,
    );
  }
  if (state.objects.length === 0) {
    throw new Error(`Recipe '${def.id}' requires a loaded structure.`);
  }
  if (def.id === 'plddt-confidence') {
    const reason = plddtReason(state);
    if (reason) throw new Error(`Recipe '${def.id}' is not available: ${reason}.`);
    return { id: def.id, title: def.title, commands: plddtCommands(state) };
  }
  if (def.id === 'publication-cartoon') {
    return { id: def.id, title: def.title, commands: publicationCommands(state) };
  }
  const ligand = resolveRecipeLigand(state);
  if ('error' in ligand) throw new Error(`Recipe '${def.id}' is not available: ${ligand.error}`);
  const base = ligandPocketCommands(ligand.ligand);
  if (def.id === 'ligand-pocket-view') {
    return { id: def.id, title: def.title, commands: base };
  }
  return {
    id: def.id,
    title: def.title,
    commands: [...base, 'interactions ligand'],
    openResults: true,
  };
}

export type { TargetRef };
