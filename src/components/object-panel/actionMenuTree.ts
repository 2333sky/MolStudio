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
      label: 'polar contacts',
      title: 'Polar contacts',
      children: [
        {
          type: 'action',
          id: 'find-polar-object',
          label: 'to other atoms in object',
          hint: '3.5 Å',
          run: () => runCommand(`interactions ${defaultPolarTarget}, 3.5`),
        },
        {
          type: 'action',
          id: 'find-polar-no-solvent',
          label: 'to any atoms (excluding solvent)',
          hint: '3.5 Å',
          run: () => runCommand(`interactions (${defaultPolarTarget}) and not solvent, 3.5`),
        },
        {
          type: 'action',
          id: 'find-polar-sidechain',
          label: 'involving side chains',
          hint: '3.5 Å',
          run: () => runCommand(`interactions ${wrapped} and sidechain, 3.5`),
        },
        {
          type: 'action',
          id: 'find-polar-solvent',
          label: 'involving solvent',
          hint: '3.5 Å',
          run: () => runCommand(`interactions ${wrapped} and solvent, 3.5`),
        },
        {
          type: 'action',
          id: 'find-polar-within',
          label: 'within selection',
          hint: '3.5 Å',
          run: () => runCommand(`interactions ${expression}, 3.5`),
        },
      ],
    },
    {
      type: 'action',
      id: 'find-all-nci',
      label: 'all non-covalent interactions',
      hint: '5.0 Å',
      run: () => runCommand(`interactions ${defaultPolarTarget}, 5`),
    },
    {
      type: 'action',
      id: 'find-any-contacts',
      label: 'any contacts (within 4 Å)',
      hint: 'select',
      run: () => runCommand(`select contacts, byres (${wrapped} around 4)`),
    },
    { type: 'separator' },
    {
      type: 'action',
      id: 'find-clashes',
      label: 'clashes (steric overlaps)',
      hint: '≤ 2.2 Å',
      run: () => runCommand(`clashes ${expression}, 2.2`),
    },
    {
      type: 'action',
      id: 'find-disulfides',
      label: 'disulfides (S–S)',
      hint: 'select',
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
      label: 'around',
      title: 'Modify around',
      children: [
        ...aroundDistances.map<ColorMenuNode>((d) => ({
          type: 'action',
          id: `modify-around-res-${d}`,
          label: `residues within ${d} Å`,
          run: () => runCommand(selectCmd(selectionTargetName, `byres (${wrapped} around ${d})`)),
        })),
        { type: 'separator' },
        ...aroundDistances.slice(0, 4).map<ColorMenuNode>((d) => ({
          type: 'action',
          id: `modify-around-atom-${d}`,
          label: `atoms within ${d} Å`,
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} around ${d}`)),
        })),
      ],
    },
    {
      type: 'submenu',
      id: 'modify-expand',
      label: 'expand',
      title: 'Expand selection',
      children: [
        ...expandDistances.map<ColorMenuNode>((d) => ({
          type: 'action',
          id: `modify-expand-${d}`,
          label: `by ${d} Å`,
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} expand ${d}`)),
        })),
        { type: 'separator' },
        {
          type: 'action',
          id: 'modify-expand-byres',
          label: 'by residues (byres)',
          run: () => runCommand(selectCmd(selectionTargetName, `byres ${wrapped}`)),
        },
        {
          type: 'action',
          id: 'modify-expand-bychain',
          label: 'by chains (bychain)',
          run: () => runCommand(selectCmd(selectionTargetName, `bychain ${wrapped}`)),
        },
        {
          type: 'action',
          id: 'modify-expand-bymol',
          label: 'by molecule (bymol)',
          run: () => runCommand(selectCmd(selectionTargetName, `bymolecule ${wrapped}`)),
        },
        {
          type: 'action',
          id: 'modify-expand-byobj',
          label: 'by object (byobj)',
          run: () => runCommand(selectCmd(selectionTargetName, `byobject ${wrapped}`)),
        },
      ],
    },
    {
      type: 'submenu',
      id: 'modify-restrict',
      label: 'restrict',
      title: 'Restrict selection',
      children: [
        {
          type: 'action',
          id: 'modify-restrict-polymer',
          label: 'to polymer',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and polymer`)),
        },
        {
          type: 'action',
          id: 'modify-restrict-organic',
          label: 'to organic (ligands)',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and organic`)),
        },
        {
          type: 'action',
          id: 'modify-restrict-solvent',
          label: 'to solvent',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and solvent`)),
        },
        {
          type: 'action',
          id: 'modify-restrict-backbone',
          label: 'to backbone',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and backbone`)),
        },
        {
          type: 'action',
          id: 'modify-restrict-sidechain',
          label: 'to sidechain',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and sidechain`)),
        },
        {
          type: 'action',
          id: 'modify-restrict-ca',
          label: 'to C-alpha (CA)',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and name CA`)),
        },
        {
          type: 'action',
          id: 'modify-restrict-heavy',
          label: 'to heavy atoms (not hydro)',
          run: () => runCommand(selectCmd(selectionTargetName, `${wrapped} and not hydro`)),
        },
      ],
    },
    {
      type: 'action',
      id: 'modify-complement',
      label: 'complement (invert)',
      run: () => runCommand(selectCmd(selectionTargetName, `not ${wrapped}`)),
    },
    { type: 'separator' },
    {
      type: 'submenu',
      id: 'modify-hydrogens',
      label: 'hydrogens',
      title: 'Hydrogens',
      children: [
        {
          type: 'action',
          id: 'modify-h-add',
          label: 'add (h_add)',
          run: () => {
            if (onAddHydrogens) onAddHydrogens();
            else runCommand(`h_add ${expression}`);
          },
        },
        {
          type: 'action',
          id: 'modify-h-remove',
          label: 'remove (h_remove)',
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
      label: 'clean for TMol (strip solvent/hetatm/alt)',
      hint: 'remove',
      run: () => runCommand(`remove ${wrapped} and (solvent or hetatm or not alt ""+A)`),
    },
    {
      type: 'action',
      id: 'modify-remove-atoms',
      label: 'remove atoms',
      hint: 'remove',
      run: () => runCommand(`remove ${expression}`),
    },
  ];

  return [
    {
      type: 'submenu',
      id: 'action-find',
      label: 'find',
      title: 'Find',
      children: findChildren,
    },
    {
      type: 'submenu',
      id: 'action-modify',
      label: 'modify',
      title: 'Modify',
      children: modifyChildren,
    },
  ];
}
