import {
  Atom,
  CircleAlert,
  Crosshair,
  Eraser,
  Filter,
  Layers,
  Link2,
  Minus,
  Plus,
  Repeat,
  Search,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import type { ColorMenuNode } from '@/components/common/colorMenuTree';

export interface ActionMenuParams {
  /** Command-layer selection expression for this row (e.g. `1hsg`, `(sele)`, `ligand`). */
  expression: string;
  /** Target name when modifying a selection in-place (named selection name, or empty to update `(sele)`). */
  selectionTargetName: string | null;
  /** True when the row is a structure object rather than a selection. */
  isObject: boolean;
  /** True when the object has organic ligands. */
  hasLigand: boolean;
  /** Run a PyMOL command from GUI. */
  runCommand: (cmd: string) => void;
  /** Object-specific hydrogen helpers (fall back to CLI commands for selections). */
  onAddHydrogens?: () => void;
  onRemoveHydrogens?: () => void;
}

function selectCmd(targetName: string | null, expr: string): string {
  return targetName ? `select ${targetName}, ${expr}` : `select ${expr}`;
}

/**
 * Build PyMOL-compatible `A -> Find` and `A -> Modify` cascade submenus
 * modeled on `modules/pymol/menu.py`. Labels stay short and unique per level
 * (action aria-labels equal their label); cutoffs ride in right-aligned chips.
 */
export function buildActionFindModifyNodes(params: ActionMenuParams): ColorMenuNode[] {
  const { expression, selectionTargetName, isObject, hasLigand, runCommand, onAddHydrogens, onRemoveHydrogens } =
    params;
  const wrapped = `(${expression})`;
  const defaultPolarTarget = isObject && hasLigand ? `${wrapped} and organic` : expression;

  const findChildren: ColorMenuNode[] = [
    {
      type: 'submenu',
      id: 'find-polar-contacts',
      label: 'Polar contacts',
      icon: Crosshair,
      hint: 'Hydrogen bonds & polar contacts',
      title: 'Polar contacts',
      children: [
        {
          type: 'action',
          id: 'find-polar-object',
          label: 'To object atoms',
          icon: Atom,
          hint: '3.5 Å',
          run: () => runCommand(`interactions ${defaultPolarTarget}, 3.5`),
        },
        {
          type: 'action',
          id: 'find-polar-no-solvent',
          label: 'To non-solvent',
          icon: Filter,
          hint: '3.5 Å',
          run: () => runCommand(`interactions (${defaultPolarTarget}) and not solvent, 3.5`),
        },
        {
          type: 'action',
          id: 'find-polar-sidechain',
          label: 'Side chains',
          icon: Layers,
          hint: '3.5 Å',
          run: () => runCommand(`interactions ${wrapped} and sidechain, 3.5`),
        },
        {
          type: 'action',
          id: 'find-polar-solvent',
          label: 'With solvent',
          icon: Layers,
          hint: '3.5 Å',
          run: () => runCommand(`interactions ${wrapped} and solvent, 3.5`),
        },
        {
          type: 'action',
          id: 'find-polar-within',
          label: 'Within selection',
          icon: Crosshair,
          hint: '3.5 Å',
          run: () => runCommand(`interactions ${expression}, 3.5`),
        },
      ],
    },
    {
      type: 'action',
      id: 'find-all-nci',
      label: 'Non-covalent contacts',
      icon: Link2,
      hint: '5.0 Å',
      run: () => runCommand(`interactions ${defaultPolarTarget}, 5`),
    },
    {
      type: 'action',
      id: 'find-any-contacts',
      label: 'Any contacts',
      icon: Crosshair,
      hint: '4.0 Å',
      run: () => runCommand(`select contacts, byres (${wrapped} around 4)`),
    },
    { type: 'separator' },
    {
      type: 'action',
      id: 'find-clashes',
      label: 'Clashes',
      icon: CircleAlert,
      hint: '≤ 2.2 Å',
      run: () => runCommand(`clashes ${expression}, 2.2`),
    },
    {
      type: 'action',
      id: 'find-disulfides',
      label: 'Disulfides',
      icon: Link2,
      hint: 'S–S bridges',
      run: () =>
        runCommand(`select disulfides, ${wrapped} and resn CYS and name SG and bound_to (resn CYS and name SG)`),
    },
  ];

  const aroundDistances = [4, 5, 6, 8, 12];
  const expandDistances = [4, 5, 6, 8];

  const modifyChildren: ColorMenuNode[] = [
    {
      type: 'submenu',
      id: 'modify-around',
      label: 'Around',
      icon: Crosshair,
      hint: 'Shell distance from target',
      title: 'Modify around',
      children: [
        ...aroundDistances.map<ColorMenuNode>((d) => ({
          type: 'action',
          id: `modify-around-res-${d}`,
          label: `Residues ${d} Å`,
          icon: Layers,
          run: () => runCommand(selectCmd(selectionTargetName, `byres (${wrapped} around ${d})`)),
        })),
        { type: 'separator' },
        ...aroundDistances.slice(0, 4).map<ColorMenuNode>((d) => ({
          type: 'action',
          id: `modify-around-atom-${d}`,
          label: `Atoms ${d} Å`,
          icon: Atom,
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} around ${d}`)),
        })),
      ],
    },
    {
      type: 'submenu',
      id: 'modify-expand',
      label: 'Expand',
      icon: Plus,
      hint: 'Grow selection outward',
      title: 'Expand selection',
      children: [
        ...expandDistances.map<ColorMenuNode>((d) => ({
          type: 'action',
          id: `modify-expand-${d}`,
          label: `By ${d} Å`,
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} expand ${d}`)),
        })),
        { type: 'separator' },
        {
          type: 'action',
          id: 'modify-expand-byres',
          label: 'By residues',
          hint: 'byres',
          icon: Layers,
          run: () => runCommand(selectCmd(selectionTargetName, `byres ${wrapped}`)),
        },
        {
          type: 'action',
          id: 'modify-expand-bychain',
          label: 'By chains',
          hint: 'bychain',
          icon: Link2,
          run: () => runCommand(selectCmd(selectionTargetName, `bychain ${wrapped}`)),
        },
        {
          type: 'action',
          id: 'modify-expand-bymol',
          label: 'By molecule',
          hint: 'bymolecule',
          icon: Atom,
          run: () => runCommand(selectCmd(selectionTargetName, `bymolecule ${wrapped}`)),
        },
        {
          type: 'action',
          id: 'modify-expand-byobj',
          label: 'By object',
          hint: 'byobject',
          icon: Layers,
          run: () => runCommand(selectCmd(selectionTargetName, `byobject ${wrapped}`)),
        },
      ],
    },
    {
      type: 'submenu',
      id: 'modify-restrict',
      label: 'Restrict',
      icon: Filter,
      hint: 'Keep matching subset',
      title: 'Restrict selection',
      children: [
        {
          type: 'action',
          id: 'modify-restrict-polymer',
          label: 'To polymer',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and polymer`)),
        },
        {
          type: 'action',
          id: 'modify-restrict-organic',
          label: 'To organic',
          hint: 'Ligands',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and organic`)),
        },
        {
          type: 'action',
          id: 'modify-restrict-solvent',
          label: 'To solvent',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and solvent`)),
        },
        {
          type: 'action',
          id: 'modify-restrict-backbone',
          label: 'To backbone',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and backbone`)),
        },
        {
          type: 'action',
          id: 'modify-restrict-sidechain',
          label: 'To sidechain',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and sidechain`)),
        },
        {
          type: 'action',
          id: 'modify-restrict-ca',
          label: 'To C-alpha',
          hint: 'name CA',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and name CA`)),
        },
        {
          type: 'action',
          id: 'modify-restrict-heavy',
          label: 'To heavy atoms',
          hint: 'No hydrogens',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and not hydro`)),
        },
      ],
    },
    {
      type: 'action',
      id: 'modify-complement',
      label: 'Invert selection',
      icon: Repeat,
      hint: 'Complement (not)',
      run: () => runCommand(selectCmd(selectionTargetName, `not ${wrapped}`)),
    },
    { type: 'separator' },
    {
      type: 'submenu',
      id: 'modify-hydrogens',
      label: 'Hydrogens',
      icon: Atom,
      hint: 'Add or remove H',
      title: 'Hydrogens',
      children: [
        {
          type: 'action',
          id: 'modify-h-add',
          label: 'Add hydrogens',
          icon: Plus,
          hint: 'h_add',
          run: () => {
            if (onAddHydrogens) onAddHydrogens();
            else runCommand(`h_add ${expression}`);
          },
        },
        {
          type: 'action',
          id: 'modify-h-remove',
          label: 'Remove hydrogens',
          icon: Minus,
          hint: 'h_remove',
          run: () => {
            if (onRemoveHydrogens) onRemoveHydrogens();
            else runCommand(`remove ${wrapped} and hydro`);
          },
        },
      ],
    },
    {
      type: 'action',
      id: 'modify-clean-tmol',
      label: 'Clean structure',
      icon: Eraser,
      hint: 'Strip solvent, het, alt',
      run: () => runCommand(`remove ${wrapped} and (solvent or hetatm or not alt ""+A)`),
    },
    {
      type: 'action',
      id: 'modify-remove-atoms',
      label: 'Remove atoms',
      icon: Trash2,
      hint: 'remove',
      run: () => runCommand(`remove ${expression}`),
    },
  ];

  return [
    {
      type: 'submenu',
      id: 'action-find',
      label: 'Find',
      icon: Search,
      hint: 'Contacts, clashes, disulfides',
      title: 'Find',
      children: findChildren,
    },
    {
      type: 'submenu',
      id: 'action-modify',
      label: 'Modify',
      icon: SlidersHorizontal,
      hint: 'Expand, restrict, clean',
      title: 'Modify',
      children: modifyChildren,
    },
  ];
}
