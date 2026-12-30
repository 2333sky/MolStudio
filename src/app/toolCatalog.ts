import {
  Box,
  Camera,
  CheckCircle2,
  Circle,
  Dna,
  Droplets,
  Ellipsis,
  Grid3x3,
  Hexagon,
  Layers2,
  LineChart,
  Link2,
  List,
  MousePointer2,
  Network,
  Ruler,
  Scissors,
  Search,
  Send,
  Sparkles,
  Sun,
  Table2,
  type LucideIcon,
} from 'lucide-react';
import type { OverlayInfo, PickGranularity, ToolId } from '@/domain/types';

export type ToolPhase = 'P0' | 'P1' | 'P2' | 'P3';
export type ToolAvailability = 'available' | 'unimplemented';
export type ToolAction = 'tool' | 'panel' | 'sequence' | 'more';
export type RailGroup = 'select' | 'analyze' | 'view' | 'recipe' | 'extend';

export interface ToolMeta {
  /** Rail / panel id when the tool is backed by a ToolId; catalogue entries may use P2 ids. */
  id: string;
  toolId?: ToolId;
  label: string;
  hint: string;
  description: string;
  icon: LucideIcon;
  phase: ToolPhase;
  availability: ToolAvailability;
  action?: ToolAction;
  railGroup?: RailGroup;
  rail?: boolean;
  keywords?: string[];
}

/** Pick granularity, shared by the Pick panel and the rail's Pick glyph. */
export const PICK_GRANULARITIES: PickGranularity[] = ['atom', 'residue', 'chain', 'object'];

export const PICK_GRANULARITY_LABEL: Record<PickGranularity, string> = {
  atom: 'Atom',
  residue: 'Residue',
  chain: 'Chain',
  object: 'Object',
};

/**
 * One small glyph per granularity. The rail draws it as a badge on the pointer
 * so the current mode reads without a single word of text.
 */
export const PICK_GRANULARITY_ICON: Record<PickGranularity, LucideIcon> = {
  atom: Circle,
  residue: Hexagon,
  chain: Link2,
  object: Box,
};

export const RAIL_TOOLS: ToolMeta[] = [
  {
    id: 'pick',
    toolId: 'pick',
    label: 'Pick',
    hint: 'Atom, residue, chain, object',
    description: 'Pick atoms, residues, chains or objects.',
    icon: MousePointer2,
    phase: 'P0',
    availability: 'available',
    action: 'tool',
    railGroup: 'select',
    rail: true,
    keywords: ['select', 'selection', 'mouse', 'atom', 'residue', 'chain', 'object'],
  },
  {
    id: 'measure',
    toolId: 'measure',
    label: 'Measure',
    hint: 'Distance, angle and dihedral',
    description: 'Distance, angle and dihedral between clicked atoms.',
    icon: Ruler,
    phase: 'P0',
    availability: 'available',
    action: 'tool',
    railGroup: 'analyze',
    rail: true,
    keywords: ['distance', 'angle', 'dihedral', 'ruler', 'snap', 'xray'],
  },
  {
    id: 'interactions',
    toolId: 'interactions',
    label: 'Interactions',
    hint: 'Ligand contacts and distances',
    description: 'Hydrogen bonds, hydrophobic contacts, and ionic contacts.',
    icon: Network,
    phase: 'P1',
    availability: 'available',
    action: 'panel',
    railGroup: 'analyze',
    rail: true,
    keywords: ['contacts', 'hydrogen', 'hbond', 'hydrophobic', 'polar', 'ligand'],
  },
  {
    id: 'superpose',
    toolId: 'superpose',
    label: 'Superpose',
    hint: 'Align one object onto another',
    description: 'Rigid-body fit by sequence alignment or atom pairs.',
    icon: Layers2,
    phase: 'P1',
    availability: 'available',
    action: 'panel',
    railGroup: 'analyze',
    rail: true,
    keywords: ['align', 'alignment', 'overlay', 'fit'],
  },
  {
    id: 'clipping',
    toolId: 'clipping',
    label: 'Clipping',
    hint: 'Near, far and slab planes',
    description: 'Cut the view with near, far, or slab planes.',
    icon: Scissors,
    phase: 'P1',
    availability: 'available',
    action: 'panel',
    railGroup: 'view',
    rail: true,
    keywords: ['clip', 'plane', 'slab', 'section'],
  },
  {
    id: 'lighting',
    toolId: 'lighting',
    label: 'Graphics',
    hint: 'Lighting, camera, and presets',
    description: 'Lighting presets, silhouettes, projection, and background.',
    icon: Sun,
    phase: 'P0',
    availability: 'available',
    action: 'panel',
    railGroup: 'view',
    rail: true,
    keywords: ['background', 'shadows', 'outline', 'publication', 'style', 'chimerax'],
  },
  {
    id: 'scenes',
    toolId: 'scenes',
    label: 'Scenes',
    hint: 'Capture and recall named views',
    description: 'Save and recall camera, clip, and style states.',
    icon: Camera,
    phase: 'P1',
    availability: 'available',
    action: 'panel',
    railGroup: 'view',
    rail: true,
    keywords: ['camera', 'view', 'bookmark', 'snapshot'],
  },
  {
    id: 'sequence',
    toolId: 'sequence',
    label: 'Sequence',
    hint: 'Show or hide the sequence bar',
    description: 'Toggle the 1D sequence bar and its analysis track.',
    icon: List,
    phase: 'P0',
    availability: 'available',
    action: 'sequence',
    railGroup: 'view',
    rail: true,
    keywords: ['1d', 'chain', 'residues', 'track'],
  },
  {
    id: 'recipes',
    toolId: 'recipes',
    label: 'Recipes',
    hint: 'One-click scientific views',
    description: 'Reproducible multi-command views in one undo step.',
    icon: Sparkles,
    phase: 'P0',
    availability: 'available',
    action: 'panel',
    railGroup: 'recipe',
    rail: true,
    keywords: ['workflow', 'preset', 'pml', 'publication'],
  },
  {
    id: 'more',
    toolId: 'more',
    label: 'More',
    hint: 'All tools and extensions',
    description: 'Searchable catalogue of tools and roadmap items.',
    icon: Ellipsis,
    phase: 'P0',
    availability: 'available',
    action: 'more',
    railGroup: 'extend',
    rail: true,
    keywords: ['tools', 'catalog', 'sasa', 'density', 'mutate', 'validation', 'msa'],
  },
];

export const TOOL_BY_ID = new Map<string, ToolMeta>(RAIL_TOOLS.map((tool) => [tool.id, tool]));

/** Additional P2/P3 roadmap catalogue entries shown in More. */
export const PLANNED_TOOLS: ToolMeta[] = [
  {
    id: 'sasa',
    toolId: 'sasa',
    label: 'SASA',
    hint: 'Solvent-accessible surface',
    description: 'Per-residue solvent accessibility and buried surface area.',
    icon: Droplets,
    phase: 'P2',
    availability: 'unimplemented',
    keywords: ['solvent', 'accessibility', 'surface', 'buried'],
  },
  {
    id: 'find-pockets',
    label: 'Find Pockets',
    hint: 'Cavity detection',
    description: 'Detect cavities and rank binding sites.',
    icon: Search,
    phase: 'P2',
    availability: 'unimplemented',
    keywords: ['cavity', 'site', 'pocket'],
  },
  {
    id: 'validation',
    label: 'Validation',
    hint: 'Structure quality checks',
    description: 'Ramachandran, clash and geometry validation summary.',
    icon: CheckCircle2,
    phase: 'P2',
    availability: 'unimplemented',
    keywords: ['clash', 'ramachandran', 'geometry', 'quality'],
  },
  {
    id: 'mutate',
    label: 'Mutate',
    hint: 'In-silico point mutation',
    description: 'Mutate a residue and inspect rotamer alternatives.',
    icon: Dna,
    phase: 'P2',
    availability: 'unimplemented',
    keywords: ['mutation', 'rotamer', 'residue'],
  },
  {
    id: 'density',
    label: 'Density',
    hint: 'Electron density maps',
    description: 'Load and display 2Fo-Fc / Fo-Fc density maps.',
    icon: Grid3x3,
    phase: 'P2',
    availability: 'unimplemented',
    keywords: ['map', 'ccp4', 'mmcif', 'mesh'],
  },
  {
    id: 'msa-trajectory',
    label: 'MSA & Trajectory',
    hint: 'Alignments and motions',
    description: 'Multiple sequence alignments and trajectory playback.',
    icon: LineChart,
    phase: 'P2',
    availability: 'unimplemented',
    keywords: ['sequence', 'trajectory', 'md', 'alignment'],
  },
  {
    id: 'attributes',
    label: 'Attributes',
    hint: 'Custom data tables',
    description: 'Per-residue and per-atom attribute tables.',
    icon: Table2,
    phase: 'P2',
    availability: 'unimplemented',
    keywords: ['table', 'data', 'bfactor', 'plddt'],
  },
  {
    id: 'send-to',
    label: 'Send to…',
    hint: 'Export to other tools',
    description: 'Send structure and selection to external tools.',
    icon: Send,
    phase: 'P3',
    availability: 'unimplemented',
    keywords: ['export', 'share', 'handoff', 'integrate'],
  },
];

export const MORE_CATALOG: ToolMeta[] = [...RAIL_TOOLS, ...PLANNED_TOOLS];

/**
 * More lists implemented tools grouped by task, and keeps unimplemented P2/P3
 * items in a separate Roadmap group rather than phase-named "Planned" buckets.
 */
const MORE_GROUP_TITLES: Partial<Record<RailGroup, string>> = {
  select: 'Selection',
  analyze: 'Analysis',
  view: 'View',
  recipe: 'Workflows',
};

export const MORE_AVAILABLE_GROUPS: Array<{ title: string; items: ToolMeta[] }> = (
  ['select', 'analyze', 'view', 'recipe'] as const
)
  .map((group) => ({
    title: MORE_GROUP_TITLES[group]!,
    items: RAIL_TOOLS.filter(
      (tool) =>
        tool.availability === 'available' &&
        tool.action !== 'more' &&
        tool.railGroup === group,
    ),
  }))
  .filter((group) => group.items.length > 0);

export const MORE_ROADMAP_GROUP: { title: string; items: ToolMeta[] } = {
  title: 'Roadmap',
  items: PLANNED_TOOLS.filter((tool) => tool.availability !== 'available'),
};

export const MORE_GROUPS: Array<{ title: string; items: ToolMeta[] }> = [
  ...MORE_AVAILABLE_GROUPS,
  MORE_ROADMAP_GROUP,
].filter((group) => group.items.length > 0);

/** Tools that paint their own overlay category (rail active dot). */
export const TOOL_OVERLAY_KIND: Partial<Record<ToolId, OverlayInfo['kind']>> = {
  measure: 'measurement',
  interactions: 'interactions',
  superpose: 'superpose',
};

export function availabilityLabel(meta: ToolMeta): string {
  if (meta.availability === 'available') return 'Available';
  return meta.phase === 'P3' ? 'planned' : 'not available';
}

export function paletteTools(): ToolMeta[] {
  return MORE_CATALOG.filter((tool) => tool.availability === 'available' && tool.action !== 'more');
}
