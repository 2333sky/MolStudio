import { Search, SlidersHorizontal } from 'lucide-react';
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
 * modeled on `modules/pymol/menu.py`.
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
      title: 'Polar contacts',
      children: [
        {
          type: 'action',
          id: 'find-polar-object',
          label: 'To other atoms in object',
          hint: '3.5 Å',
          run: () => runCommand(`interactions ${defaultPolarTarget}, 3.5`),
        },
        {
          type: 'action',
          id: 'find-polar-no-solvent',
          label: 'To any atoms (excluding solvent)',
          hint: '3.5 Å',
          run: () => runCommand(`interactions (${defaultPolarTarget}) and not solvent, 3.5`),
        },
        {
          type: 'action',
          id: 'find-polar-sidechain',
          label: 'Involving side chains',
          hint: '3.5 Å',
          run: () => runCommand(`interactions ${wrapped} and sidechain, 3.5`),
        },
        {
          type: 'action',
          id: 'find-polar-solvent',
          label: 'Involving solvent',
          hint: '3.5 Å',
          run: () => runCommand(`interactions ${wrapped} and solvent, 3.5`),
        },
        {
          type: 'action',
          id: 'find-polar-within',
          label: 'Within selection',
          hint: '3.5 Å',
          run: () => runCommand(`interactions ${expression}, 3.5`),
        },
      ],
    },
    {
      type: 'action',
      id: 'find-all-nci',
      label: 'All non-covalent interactions',
      hint: '5.0 Å',
      run: () => runCommand(`interactions ${defaultPolarTarget}, 5`),
    },
    {
      type: 'action',
      id: 'find-any-contacts',
      label: 'Any contacts',
      hint: '4.0 Å',
      run: () => runCommand(`select contacts, byres (${wrapped} around 4)`),
    },
    { type: 'separator' },
    {
      type: 'action',
      id: 'find-clashes',
      label: 'Clashes (steric overlaps)',
      hint: '≤ 2.2 Å',
      run: () => runCommand(`clashes ${expression}, 2.2`),
    },
    {
      type: 'action',
      id: 'find-disulfides',
      label: 'Disulfides (S–S)',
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
      title: 'Modify around',
      children: [
        ...aroundDistances.map<ColorMenuNode>((d) => ({
          type: 'action',
          id: `modify-around-res-${d}`,
          label: `Residues within ${d} Å`,
          run: () => runCommand(selectCmd(selectionTargetName, `byres (${wrapped} around ${d})`)),
        })),
        { type: 'separator' },
        ...aroundDistances.slice(0, 4).map<ColorMenuNode>((d) => ({
          type: 'action',
          id: `modify-around-atom-${d}`,
          label: `Atoms within ${d} Å`,
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} around ${d}`)),
        })),
      ],
    },
    {
      type: 'submenu',
      id: 'modify-expand',
      label: 'Expand',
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
          label: 'By residues (byres)',
          run: () => runCommand(selectCmd(selectionTargetName, `byres ${wrapped}`)),
        },
        {
          type: 'action',
          id: 'modify-expand-bychain',
          label: 'By chains (bychain)',
          run: () => runCommand(selectCmd(selectionTargetName, `bychain ${wrapped}`)),
        },
        {
          type: 'action',
          id: 'modify-expand-bymol',
          label: 'By molecule (bymol)',
          run: () => runCommand(selectCmd(selectionTargetName, `bymolecule ${wrapped}`)),
        },
        {
          type: 'action',
          id: 'modify-expand-byobj',
          label: 'By object (byobj)',
          run: () => runCommand(selectCmd(selectionTargetName, `byobject ${wrapped}`)),
        },
      ],
    },
    {
      type: 'submenu',
      id: 'modify-restrict',
      label: 'Restrict',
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
          label: 'To organic (ligands)',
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
          label: 'To C-alpha (CA)',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and name CA`)),
        },
        {
          type: 'action',
          id: 'modify-restrict-heavy',
          label: 'To heavy atoms (not hydro)',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and not hydro`)),
        },
      ],
    },
    {
      type: 'action',
      id: 'modify-complement',
      label: 'Complement (invert)',
      run: () => runCommand(selectCmd(selectionTargetName, `not ${wrapped}`)),
    },
    { type: 'separator' },
    {
      type: 'submenu',
      id: 'modify-hydrogens',
      label: 'Hydrogens',
      title: 'Hydrogens',
      children: [
        {
          type: 'action',
          id: 'modify-h-add',
          label: 'Add (h_add)',
          run: () => {
            if (onAddHydrogens) onAddHydrogens();
            else runCommand(`h_add ${expression}`);
          },
        },
        {
          type: 'action',
          id: 'modify-h-remove',
          label: 'Remove (h_remove)',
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
      label: 'Clean for TMol (strip solvent/hetatm/alt)',
      run: () => runCommand(`remove ${wrapped} and (solvent or hetatm or not alt ""+A)`),
    },
    {
      type: 'action',
      id: 'modify-remove-atoms',
      label: 'Remove atoms',
      run: () => runCommand(`remove ${expression}`),
    },
  ];

  return [
    {
      type: 'submenu',
      id: 'action-find',
      label: 'Find',
      icon: Search,
      title: 'Find',
      children: findChildren,
    },
    {
      type: 'submenu',
      id: 'action-modify',
      label: 'Modify',
      icon: SlidersHorizontal,
      title: 'Modify',
      children: modifyChildren,
    },
  ];
}
