/**
 * Synthetic mmCIF with auth chains `AA`/`AB` and distinct `label_asym_id`s
 * (`X1`, `X2` for polymer, `Z9` for Zn on auth chain AA, `W9` for water on AB).
 * Used by PDB representability and metal-aware h_add command round-trip tests.
 */
export function syntheticMultiChainCif(): string {
  const cols = [
    'group_PDB', 'id', 'type_symbol', 'label_atom_id', 'label_alt_id', 'label_comp_id',
    'label_asym_id', 'label_entity_id', 'label_seq_id', 'pdbx_PDB_ins_code',
    'Cartn_x', 'Cartn_y', 'Cartn_z', 'occupancy', 'B_iso_or_equiv',
    'auth_seq_id', 'auth_asym_id', 'pdbx_PDB_model_num',
  ];
  const rows: string[] = [];
  let id = 1;
  const add = (
    group: string, elem: string, name: string, comp: string,
    labelAsym: string, entity: string, labelSeq: string,
    x: number, y: number, z: number, authSeq: number, authAsym: string,
  ) => {
    rows.push(
      `${group} ${id++} ${elem} ${name} . ${comp} ${labelAsym} ${entity} ${labelSeq} . ` +
        `${x.toFixed(3)} ${y.toFixed(3)} ${z.toFixed(3)} 1.00 20.00 ${authSeq} ${authAsym} 1`,
    );
  };
  for (const [seq, dx] of [[1, 0], [2, 4]] as const) {
    const ls = String(seq);
    add('ATOM', 'N', 'N', 'ALA', 'X1', '1', ls, dx + 0, 0, 0, seq, 'AA');
    add('ATOM', 'C', 'CA', 'ALA', 'X1', '1', ls, dx + 1.45, 0.2, 0, seq, 'AA');
    add('ATOM', 'C', 'C', 'ALA', 'X1', '1', ls, dx + 2.4, 1.1, 0.3, seq, 'AA');
    add('ATOM', 'O', 'O', 'ALA', 'X1', '1', ls, dx + 2.5, 2.2, 0.3, seq, 'AA');
    add('ATOM', 'C', 'CB', 'ALA', 'X1', '1', ls, dx + 1.5, -1.2, -1.2, seq, 'AA');
  }
  for (const [seq, dx] of [[1, 0], [2, 4]] as const) {
    const ls = String(seq);
    add('ATOM', 'N', 'N', 'ALA', 'X2', '2', ls, 100 + dx + 0, 0, 0, seq, 'AB');
    add('ATOM', 'C', 'CA', 'ALA', 'X2', '2', ls, 100 + dx + 1.45, 0.2, 0, seq, 'AB');
    add('ATOM', 'C', 'C', 'ALA', 'X2', '2', ls, 100 + dx + 2.4, 1.1, 0.3, seq, 'AB');
    add('ATOM', 'O', 'O', 'ALA', 'X2', '2', ls, 100 + dx + 2.5, 2.2, 0.3, seq, 'AB');
    add('ATOM', 'C', 'CB', 'ALA', 'X2', '2', ls, 100 + dx + 1.5, -1.2, -1.2, seq, 'AB');
  }
  add('HETATM', 'ZN', 'ZN', 'ZN', 'Z9', '3', '.', 30, 10, 10, 50, 'AA');
  add('HETATM', 'O', 'O', 'HOH', 'W9', '4', '.', 32, 10, 10, 60, 'AB');

  return [
    'data_multi',
    '#',
    'loop_',
    '_entity.id',
    '_entity.type',
    '1 polymer',
    '2 polymer',
    '3 non-polymer',
    '4 water',
    '#',
    'loop_',
    ...cols.map((c) => `_atom_site.${c}`),
    ...rows,
    '#',
  ].join('\n');
}
