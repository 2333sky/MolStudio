# covpl.cif provenance

- File: `tests/fixtures/covalent/covpl.cif`
- SHA-256: `fc32ff434830fa45c1c03f76c92a4f5db0106f6935a4a8777d97cac18bef84f2`
- Origin: **Synthetic minimal PDBx/mmCIF constructed specifically for MolStudio issue #32** (not downloaded from RCSB PDB and not a real PDB accession). No external source URL exists; this file is authored in-repo.
- Format basis: standard PDBx/mmCIF `_atom_site`, `_entity`, and `_struct_conn` categories with `conn_type_id = covale` covalent records (the same convention written by MolStudio's `serializeAtomsToMmcif` in `src/commands/handlers/pymolOps.ts`).
- Contents:
  - Protein chain A (auth chain A): CYS 1 (N, CA, C, O, CB, SG) and ALA 2 (CA, placed at 2.10 Å from ligand atom C9 as an ordinary nonbonded cross-object contact).
  - Ligand LIG (auth chain L, resi 101, non-polymer entity 2): C1, C2, C9 (no coordinates in the public CCD needed).
  - Explicit `_struct_conn` `covale` bonds: CYS A 1 SG – LIG L 101 C1 (protein–ligand covalent bond) and LIG C1 – LIG C2 (intra-ligand bond). After `extract`, the SG–C1 bond becomes a `cut-bond` inter-object link and C1–C2 remains an intra-ligand bond in the new ligand object.
